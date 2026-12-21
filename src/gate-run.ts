// gateRun: the approved command of a runAs owner's gate (a worker running as another OS user, which must not run it
// with anyone else's rights itself), run by coban through the config's fixed executor: `<cmd…> <seq> -- <run…>`, no
// shell, in the config's fixed directory (never the worker's), with a clean environment (PATH, HOME, LANG and the main
// socket, so the executor can gate_claim / gate_report). The result (exit code; output redacted, last 8 KB) goes back
// to the worker through gate_wait.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.ts';
import { redact } from './redact.ts';

export type GateRun = { cmd: string[]; cwd: string; timeoutMs: number };
export type GateRunResult = { code: number | null; out: string };

const DEFAULT_TIMEOUT = 30 * 60_000;
const KEEP_OUT = 8192;               // bytes of output handed back
const READ_OUT = 64 * 1024;          // bytes kept while reading (redaction needs some context before the tail)
const SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

// The config's executor, or undefined when it is missing or unusable (a non-empty argv of strings, an absolute cwd).
export function gateRunOf(cfg: Config): GateRun | undefined {
  const g: any = cfg?.gateRun;
  if (!g || typeof g !== 'object') return undefined;
  if (!Array.isArray(g.cmd) || !g.cmd.length || !g.cmd.every((a: unknown) => typeof a === 'string' && a.length) || !path.isAbsolute(g.cmd[0])) return undefined;
  if (typeof g.cwd !== 'string' || !path.isAbsolute(g.cwd)) return undefined;
  const t = Number(g.timeoutMs);
  return { cmd: [...g.cmd], cwd: g.cwd, timeoutMs: Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT };
}

// The last `max` bytes of s, cut on a character boundary.
function tailBytes(s: string, max: number): string {
  const b = Buffer.from(s);
  if (b.length <= max) return s;
  let i = b.length - max;
  while (i < b.length && (b[i] & 0xc0) === 0x80) i++;   // skip UTF-8 continuation bytes
  return b.subarray(i).toString();
}

// Runs the executor for gate `seq`; never rejects. Killed (with its process group) after timeoutMs: code null.
export function runGate(g: GateRun, seq: number, run: readonly string[], sock: string): Promise<GateRunResult> {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH || SAFE_PATH, HOME: os.homedir(), LANG: process.env.LANG || 'C.UTF-8', COBAN_SOCK: sock };
    let buf = Buffer.alloc(0), done = false, killed = false;
    const keep = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length <= READ_OUT) return;
      let i = buf.length - READ_OUT;
      while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;   // start on a character, not inside one ('�')
      buf = buf.subarray(i);
    };
    const finish = (code: number | null, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: killed ? null : code, out: tailBytes(redact(buf.toString() + extra), KEEP_OUT) });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(g.cmd[0], [...g.cmd.slice(1), String(seq), '--', ...run], { cwd: g.cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e: any) { resolve({ code: null, out: `yürütücü başlatılamadı: ${redact(String(e?.message ?? e))}` }); return; }
    const timer = setTimeout(() => {
      killed = true;
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      setTimeout(() => finish(null, `\nzaman aşımı (${Math.round(g.timeoutMs / 1000)} sn): süreç öldürüldü`), 2000).unref?.();   // a grandchild outside the group may hold the pipes
    }, g.timeoutMs);
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    child.on('error', (e) => finish(null, `\nyürütücü başlatılamadı: ${e.message}`));
    child.on('close', (code) => finish(code, killed ? `\nzaman aşımı (${Math.round(g.timeoutMs / 1000)} sn): süreç öldürüldü` : ''));
  });
}
