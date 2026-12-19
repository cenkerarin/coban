// External update source (config telegram.source): instead of long-polling getUpdates, coban runs a command that
// hands it Telegram updates, so the updates can come from anywhere (a queue, a relay) without coban knowing where.
// Protocol, one JSON object per line:
//   command → coban (stdout): {"ack": "<opaque, 1–2048 chars>", "update": <Telegram Update>}
//   coban → command (stdin):  {"ack": "<the same>"}   written only after the update was handled
// The command removes an acked update from wherever it keeps it; one never acked comes again: at-least-once delivery,
// and coban drops an update_id it has already seen. Updates are handled one at a time, in order.
// A line that can't be used (not JSON, no update, over 1 MB) is dropped and acked if it has an ack; onError gets one
// line saying so, never the content. A message older than maxAgeSec is acked, not handled, and onStale is told.
// So is a button press (callback_query) on a message sent before this loop started: the numbers in button data
// (gate #, plan #) start again with each process, so an old press could otherwise decide a new, unrelated item.
// The command runs without a shell, with coban's environment. When it exits it is started again after
// min(60, 2^(n-1)) s (n = exits in a row; an update handled resets it). Its stderr is redacted and passed to onError,
// at most 10 lines a minute (the rest are counted). pause() stops it (SIGTERM) until resume(); abort ends the loop.
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { redact } from './redact.ts';
import { parseUpdate, type TgUpdate } from './telegram-api.ts';

export const MAX_LINE = 1 << 20;     // bytes
const MAX_ACK = 2048;
const SEEN = 2000;                   // update_ids remembered for duplicates
const STDERR_PER_MIN = 10;
const MAX_STDERR = 300;              // chars of one stderr line passed on
const KILL_AFTER = 5000;

export type SourceOpts = {
  maxAgeSec: number;
  onStale?: (u: TgUpdate, ageSec: number) => unknown;
  onError?: (e: Error, fails: number) => void;
  spawn?: typeof nodeSpawn;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};
// The loop's promise (settles when `signal` aborts and the command is gone) and its controls.
export type SourceRun = Promise<void> & { pause(): void; resume(): void; readonly paused: boolean };

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function sourceLoop(cmd: string[], onUpdate: (u: TgUpdate) => unknown, signal: AbortSignal, opts: SourceOpts): SourceRun {
  const spawn = opts.spawn ?? nodeSpawn;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? delay;
  const seen = new Set<number>();
  const seenOrder: number[] = [];
  let fails = 0;
  let paused = false;
  let child: ChildProcess | null = null;
  let gen = 0;                                   // which child a line belongs to: a stopped one's lines are not handled
  let wake: (() => void) | null = null;          // resume() while paused
  const startSec = Math.floor(now() / 1000);
  const err = (m: string) => { try { opts.onError?.(new Error(m), fails); } catch {} };

  const stop = (c: ChildProcess | null) => {
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    try { c.kill('SIGTERM'); } catch {}
    const t = setTimeout(() => { if (c.exitCode === null && c.signalCode === null) try { c.kill('SIGKILL'); } catch {} }, KILL_AFTER);
    t.unref?.();
    c.once('close', () => clearTimeout(t));
  };
  signal.addEventListener('abort', () => { stop(child); wake?.(); }, { once: true });

  const remember = (id: number) => {
    seen.add(id);
    seenOrder.push(id);
    if (seenOrder.length > SEEN) seen.delete(seenOrder.shift()!);
  };

  // One stdout line of child `c`. Returns once handled and acked.
  const handle = async (c: ChildProcess, raw: string) => {
    const ack = (a: string) => {
      if (!c.stdin || c.stdin.destroyed || !c.stdin.writable) return;   // stopped meanwhile: it comes again, the duplicate is dropped
      try { c.stdin.write(JSON.stringify({ ack: a }) + '\n'); } catch {}
    };
    let obj: unknown;
    try { obj = JSON.parse(raw); } catch { return err('kaynak: JSON olmayan satır atıldı'); }
    const a = isObj(obj) && typeof obj.ack === 'string' && obj.ack.length >= 1 && obj.ack.length <= MAX_ACK ? obj.ack : undefined;
    if (a === undefined) return err('kaynak: ack alanı olmayan satır atıldı');
    const up = (obj as any).update;
    if (!isObj(up) || !Number.isSafeInteger(up.update_id)) { ack(a); return err('kaynak: ayrıştırılamayan güncelleme atıldı'); }
    let u: TgUpdate;
    try { u = parseUpdate(up); } catch { ack(a); return err('kaynak: ayrıştırılamayan güncelleme atıldı'); }
    fails = 0;
    if (seen.has(u.id)) return ack(a);
    remember(u.id);
    const stale = async (date: unknown) => {
      try { await opts.onStale?.(u, typeof date === 'number' && Number.isFinite(date) ? Math.max(0, Math.floor(now() / 1000 - date)) : 0); } catch {}
      ack(a);
    };
    if (up.callback_query) {
      const md = up.callback_query.message?.date;   // when the message with the button was sent (0: no longer accessible)
      if (typeof md !== 'number' || !Number.isFinite(md) || md < startSec) return stale(md);
    } else {
      const date = up.message?.date;
      if (typeof date === 'number' && Number.isFinite(date) && Math.floor(now() / 1000 - date) > opts.maxAgeSec) return stale(date);
    }
    try { await onUpdate(u); } catch {}
    ack(a);
  };

  // Runs the command once; resolves when it has closed and every line it gave was dealt with.
  const runOnce = () => new Promise<void>((resolve) => {
    const g = ++gen;
    let c: ChildProcess;
    try {
      c = spawn(cmd[0], cmd.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: process.env, shell: false });
    } catch (e: any) {
      err(`kaynak başlatılamadı: ${redact(String(e?.code ?? e?.message ?? e)).slice(0, MAX_STDERR)}`);
      return resolve();
    }
    child = c;
    c.stdin?.on('error', () => {});
    let chain = Promise.resolve();
    // stdout: lines, a line over MAX_LINE skipped up to its end
    let buf: Buffer[] = [];
    let size = 0;
    let skipping = false;
    c.stdout?.on('data', (d: Buffer) => {
      let start = 0;
      for (let i = d.indexOf(10); ; i = d.indexOf(10, start)) {
        const end = i < 0 ? d.length : i;
        if (!skipping) {
          size += end - start;
          if (size > MAX_LINE) { skipping = true; buf = []; err('kaynak: 1 MB\'tan uzun satır atıldı'); }
          else buf.push(d.subarray(start, end));
        }
        if (i < 0) break;
        if (!skipping) {
          const line = Buffer.concat(buf).toString('utf8').trim();
          if (line) chain = chain.then(() => (g === gen && !paused && !signal.aborted ? handle(c, line) : undefined));
        }
        buf = []; size = 0; skipping = false;
        start = i + 1;
      }
    });
    // stderr: redacted, rate-limited
    let ebuf = '';
    let windowAt = now();
    let inWindow = 0;
    let dropped = 0;
    const flushDropped = () => { if (dropped) { err(`kaynak stderr: ${dropped} satır daha atlandı`); dropped = 0; } };
    c.stderr?.setEncoding('utf8');
    c.stderr?.on('data', (d: string) => {
      ebuf += d;
      if (ebuf.length > MAX_LINE) ebuf = ebuf.slice(-MAX_LINE);
      let i;
      while ((i = ebuf.indexOf('\n')) >= 0) {
        const l = ebuf.slice(0, i).trim();
        ebuf = ebuf.slice(i + 1);
        if (!l) continue;
        if (now() - windowAt >= 60_000) { flushDropped(); windowAt = now(); inWindow = 0; }
        if (inWindow >= STDERR_PER_MIN) { dropped++; continue; }
        inWindow++;
        err(`kaynak: ${redact(l).slice(0, MAX_STDERR)}`);
      }
    });
    let done = false;
    const finish = (why: string | null) => {
      if (done) return;
      done = true;
      if (child === c) child = null;
      void chain.then(() => { flushDropped(); resolve(); });
      if (why) lastExit = why;
    };
    c.once('error', (e: any) => finish(`başlatılamadı (${String(e?.code ?? 'hata')})`));
    c.once('close', (code, sig) => finish(sig ? `sinyal ${sig}` : `çıkış kodu ${code}`));
  });

  let lastExit = '';
  let stoppedByPause = false;
  const loop = (async () => {
    while (!signal.aborted) {
      if (paused) {
        await new Promise<void>((r) => { wake = r; if (!paused || signal.aborted) r(); });
        wake = null;
        continue;
      }
      stoppedByPause = false;
      lastExit = '';
      await runOnce();
      if (signal.aborted) break;
      if (stoppedByPause) continue;
      fails++;
      err(`kaynak komutu bitti (${lastExit}); ${Math.min(60, 2 ** (fails - 1))} sn sonra yeniden başlıyor`);
      await sleep(Math.min(60, 2 ** (fails - 1)) * 1000, signal);
    }
  })();

  return Object.assign(loop, {
    pause() {
      if (paused) return;
      paused = true;
      if (child) { stoppedByPause = true; gen++; stop(child); }
    },
    resume() {
      if (!paused) return;
      paused = false;
      wake?.();
    },
    get paused() { return paused; },
  });
}
