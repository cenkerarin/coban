// External update source (src/update-source.ts, config telegram.source): a command prints one {ack, update} per line,
// coban acks on its stdin once the update is handled. Order, duplicates, age filter, bad lines, restarts, pause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sourceLoop } from '../src/update-source.ts';
import { telegramSource } from '../src/config.ts';
import { Bridge } from '../src/telegram.ts';
import type { TgApi, TgUpdate } from '../src/telegram-api.ts';
import { ROOT, until, sleep } from './helpers.ts';

const FIX = path.join(ROOT, 'test', 'fixtures', 'update-source', 'source.mjs');
const NOW = 1_800_000_000_000;
const nowSec = Math.floor(NOW / 1000);

function scenario(sc: { lines?: string[]; stderr?: string[]; exitAfter?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-src-'));
  fs.writeFileSync(path.join(dir, 'sc.json'), JSON.stringify(sc));
  const read = (f: string) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return { dir, cmd: [process.execPath, FIX, path.join(dir, 'sc.json'), dir], acks: () => read('acks'), runs: () => read('runs') };
}
const msg = (id: number, opts: { date?: number; chat?: number; text?: string } = {}) => ({
  update_id: id,
  message: { message_id: id, date: opts.date ?? nowSec, chat: { id: opts.chat ?? 7, type: 'private' }, from: { id: opts.chat ?? 7 }, text: opts.text ?? `m${id}` },
});
const line = (ack: string, update: unknown) => JSON.stringify({ ack, update });

test('line → onUpdate → ack, in order; the ack only after onUpdate resolved', async () => {
  const s = scenario({ lines: [line('a1', msg(1)), line('a2', msg(2))] });
  const ac = new AbortController();
  const seen: string[] = [];
  const run = sourceLoop(s.cmd, async (u) => {
    seen.push(`start:${u.id}`);
    await sleep(300);
    seen.push(`end:${u.id}:${s.acks().join(',')}`);   // the source has had time to log an ack, if one came early
  }, ac.signal, { maxAgeSec: 900, now: () => NOW });
  try {
    await until(() => s.acks().length === 2, 5000, 20);
    assert.deepEqual(s.acks(), ['a1', 'a2']);
    assert.deepEqual(seen, ['start:1', 'end:1:', 'start:2', 'end:2:a1']);
  } finally { ac.abort(); await run; }
});

test('same update_id twice: handled once, both acked', async () => {
  const s = scenario({ lines: [line('x', msg(5)), line('y', msg(5)), line('z', msg(6))] });
  const ac = new AbortController();
  const ids: number[] = [];
  const run = sourceLoop(s.cmd, (u) => { ids.push(u.id); }, ac.signal, { maxAgeSec: 900, now: () => NOW });
  await until(() => s.acks().length === 3, 5000, 20);
  assert.deepEqual(ids, [5, 6]);
  assert.deepEqual(s.acks(), ['x', 'y', 'z']);
  ac.abort();
  await run;
});

test('stale message: onStale(age), acked, not handled; a button counts only on a message sent since the start', async () => {
  const cb = (id: number, date?: number) => ({ update_id: id, callback_query: { id: `c${id}`, data: 'g:1:yes', from: { id: 7 }, message: { message_id: 3, ...(date === undefined ? {} : { date }), chat: { id: 7, type: 'private' } } } });
  // a button on a message from before this process: its gate number may now be another gate's
  const s = scenario({ lines: [line('old', msg(10, { date: nowSec - 1200 })), line('cb', cb(11, nowSec)), line('cbOld', cb(13, nowSec - 5)), line('cbGone', cb(14)), line('new', msg(12, { date: nowSec - 30 }))] });
  const ac = new AbortController();
  const ids: number[] = [];
  const stale: [number, number][] = [];
  const run = sourceLoop(s.cmd, (u) => { ids.push(u.id); }, ac.signal, { maxAgeSec: 900, now: () => NOW, onStale: (u, age) => { stale.push([u.id, age]); } });
  await until(() => s.acks().length === 5, 5000, 20);
  assert.deepEqual(stale, [[10, 1200], [13, 5], [14, 0]]);
  assert.deepEqual(ids, [11, 12]);
  assert.deepEqual(s.acks(), ['old', 'cb', 'cbOld', 'cbGone', 'new']);
  ac.abort();
  await run;
});

test('bad JSON / line without ack / unparseable update / 1 MB+ line: dropped, onError never carries the content', async () => {
  const big = JSON.stringify({ ack: 'big', update: { update_id: 99, message: { text: 'SIRRIM'.repeat(200_000) } } });
  const s = scenario({ lines: ['SIRRIM bu json değil', JSON.stringify({ update: msg(20) }), line('bozuk', 5), line('kimliksiz', { message: {} }), big, line('ok', msg(21))] });
  const ac = new AbortController();
  const ids: number[] = [];
  const errs: string[] = [];
  const run = sourceLoop(s.cmd, (u) => { ids.push(u.id); }, ac.signal, { maxAgeSec: 900, now: () => NOW, onError: (e) => { errs.push(e.message); } });
  await until(() => s.acks().includes('ok'), 5000, 20);
  assert.deepEqual(ids, [21]);
  assert.deepEqual(s.acks(), ['bozuk', 'kimliksiz', 'ok'], 'only lines with an ack are acked; the 1 MB line is not read at all');
  assert.equal(errs.length, 5);
  for (const e of errs) { assert.doesNotMatch(e, /SIRRIM|m20/); assert.ok(e.length < 200); }
  ac.abort();
  await run;
});

test('command exits → backoff 1, 2, 4 s → started again; abort → SIGTERM', async () => {
  const s = scenario({ exitAfter: 3 });
  const ac = new AbortController();
  const sleeps: number[] = [];
  const fails: number[] = [];
  const run = sourceLoop(s.cmd, () => {}, ac.signal, { maxAgeSec: 900, now: () => NOW, sleep: async (ms) => { sleeps.push(ms); }, onError: (_e, n) => { fails.push(n); } });
  await until(() => s.runs().filter((r) => r === 'start').length >= 4, 8000, 20);
  ac.abort();
  await run;
  assert.deepEqual(sleeps.slice(0, 3), [1000, 2000, 4000]);
  assert.deepEqual(fails.slice(0, 3), [1, 2, 3]);

  const s2 = scenario({ lines: [line('a', msg(1))] });
  const ac2 = new AbortController();
  const run2 = sourceLoop(s2.cmd, () => {}, ac2.signal, { maxAgeSec: 900, now: () => NOW });
  await until(() => s2.acks().length === 1, 5000, 20);
  ac2.abort();
  await run2;
  await until(() => s2.runs().includes('term'), 5000, 20);
});

test('a successful update resets the failure count', async () => {
  const s = scenario({ lines: [line('a', msg(1))], exitAfter: 0 });
  const ac = new AbortController();
  const sleeps: number[] = [];
  const run = sourceLoop(s.cmd, () => {}, ac.signal, { maxAgeSec: 900, now: () => NOW, sleep: async (ms) => { sleeps.push(ms); } });
  await until(() => sleeps.length >= 3, 8000, 20);
  ac.abort();
  await run;
  assert.deepEqual(sleeps.slice(0, 3), [1000, 1000, 1000]);
});

test('pause → command stopped, not restarted; resume → started again', async () => {
  const s = scenario({ lines: [line('a', msg(1))] });
  const ac = new AbortController();
  const run = sourceLoop(s.cmd, () => {}, ac.signal, { maxAgeSec: 900, now: () => NOW });
  await until(() => s.acks().length === 1, 5000, 20);
  run.pause();
  await until(() => s.runs().includes('term'), 5000, 20);
  await sleep(400);
  assert.deepEqual(s.runs(), ['start', 'term']);
  run.resume();
  await until(() => s.runs().length === 3, 5000, 20);
  assert.equal(s.runs()[2], 'start');
  ac.abort();
  await run;
});

test('stderr: redacted, at most 10 lines a minute, the rest counted', async () => {
  const lines = Array.from({ length: 15 }, (_, i) => `hata ${i} sk-abcdefghijklmnopqrstuvwxyz${i}`);
  const s = scenario({ stderr: lines, exitAfter: 1 });
  const ac = new AbortController();
  const errs: string[] = [];
  const run = sourceLoop(s.cmd, () => {}, ac.signal, { maxAgeSec: 900, now: () => NOW, sleep: async () => { ac.abort(); }, onError: (e) => { errs.push(e.message); } });
  await run;
  const stderr = errs.filter((e) => /hata \d+/.test(e));
  assert.equal(stderr.length, 10);
  for (const e of stderr) { assert.doesNotMatch(e, /sk-abcdef/); assert.match(e, /‹gizli›/); }
  assert.ok(errs.some((e) => /5 satır/.test(e)), errs.join('\n'));
});

test('config: telegram.source checked when read', () => {
  const cfg = (source: unknown) => ({ orchestrator: 'h1', profiles: [], telegram: { source } }) as any;
  assert.equal(telegramSource({ orchestrator: 'h1', profiles: [] } as any), undefined);
  assert.deepEqual(telegramSource(cfg({ cmd: ['/usr/bin/x', '--y'] })), { cmd: ['/usr/bin/x', '--y'], maxAgeSec: 900 });
  assert.deepEqual(telegramSource(cfg({ cmd: ['/x'], maxAgeSec: 60 })), { cmd: ['/x'], maxAgeSec: 60 });
  assert.throws(() => telegramSource(cfg({ cmd: ['x'] })), /mutlak/);
  assert.throws(() => telegramSource(cfg({ cmd: [] })), /cmd/);
  assert.throws(() => telegramSource(cfg({ cmd: '/x' })), /cmd/);
  assert.throws(() => telegramSource(cfg({ cmd: ['/x', 3] })), /cmd/);
  assert.throws(() => telegramSource(cfg({ cmd: ['/x'], maxAgeSec: 59 })), /maxAgeSec/);
  assert.throws(() => telegramSource(cfg({ cmd: ['/x'], maxAgeSec: 86_401 })), /maxAgeSec/);
});

// ── through the bridge ──
class SrcHub extends EventEmitter {
  calls: string[] = [];
  gates = { list: () => [{ seq: 1, from: 'w1', title: 't', detail: '' }] };
  orchestratorId = '';
  approvals() { return []; }
  async handle(_c: string, m: string) { this.calls.push(m); return {}; }
}
function fakeApi() {
  const sent: { chatId: number; text: string }[] = [];
  const answers: string[] = [];
  let polls = 0;
  let n = 0;
  const api = {
    send: async (chatId: number, text: string) => { sent.push({ chatId, text }); return ++n; },
    edit: async () => {}, answer: async (_id: string, text?: string) => { answers.push(text ?? ''); },
    getUpdates: async (_o: number, _t: number, signal?: AbortSignal) => { polls++; await new Promise((r) => signal?.addEventListener('abort', r, { once: true })); return [] as TgUpdate[]; },
  };
  return { api: api as unknown as TgApi, sent, answers, polls: () => polls };
}

test('bridge with a source: no getUpdates; stale answer only to a known chat; old button refused; lastUserActivityAt', async () => {
  const oldCb = { update_id: 4, callback_query: { id: 'c4', data: 'g:1:yes', from: { id: 7 }, message: { message_id: 3, date: nowSec - 3600, chat: { id: 7, type: 'private' } } } };
  const s = scenario({ lines: [line('s1', msg(1, { chat: 7, date: nowSec - 600 })), line('s2', msg(2, { chat: 8, date: nowSec - 600 })), line('cb', oldCb), line('f', msg(3, { chat: 7, date: nowSec - 5 }))] });
  const { api, sent, answers, polls } = fakeApi();
  const hub = new SrcHub();
  const b = new Bridge(hub as any, { users: [{ ad: 'a', chatId: 7 }], notifyDelay: 0, source: { cmd: s.cmd, maxAgeSec: 300 } }, api, () => NOW);
  assert.equal(b.lastUserActivityAt, 0);
  const ac = new AbortController();
  b.start(ac.signal);
  try {
    await until(() => s.acks().length === 4, 5000, 20);
    await until(() => sent.some((m) => /orkestratör/.test(m.text)), 2000, 20);
    assert.deepEqual(answers, ['artık geçerli değil']);
    assert.ok(!hub.calls.includes('gate_decide'), 'a button from before the start never decides gate #1');
    const stale = sent.filter((m) => /önceki mesajın işlenmedi/.test(m.text));
    assert.deepEqual(stale.map((m) => m.chatId), [7]);
    assert.match(stale[0].text, /^<b>⏳ 10 dk önceki mesajın işlenmedi; gerekiyorsa yeniden yaz\.<\/b>$/);
    assert.equal(b.lastUserActivityAt, NOW);
    assert.equal(polls(), 0);
  } finally { ac.abort(); }
});

test('bridge without a source: pollLoop with skipBacklog as before', async () => {
  const offsets: number[] = [];
  const api = {
    send: async () => 1, edit: async () => {}, answer: async () => {},
    getUpdates: async (o: number, _t: number, signal?: AbortSignal) => { offsets.push(o); await new Promise((r) => signal?.addEventListener('abort', r, { once: true })); return []; },
  };
  const b = new Bridge(new SrcHub() as any, { users: [{ ad: 'a', chatId: 7 }], notifyDelay: 0 }, api as unknown as TgApi, () => NOW);
  const ac = new AbortController();
  b.start(ac.signal);
  await until(() => offsets.length >= 1, 2000, 10);
  assert.equal(offsets[0], -1);
  ac.abort();
});

test('pauseIntake(ms): source stopped, resumes by itself; resumeIntake at once', async () => {
  const s = scenario({ lines: [] });
  const { api } = fakeApi();
  const b = new Bridge(new SrcHub() as any, { users: [{ ad: 'a', chatId: 7 }], notifyDelay: 0, source: { cmd: s.cmd, maxAgeSec: 900 } }, api, () => NOW);
  const ac = new AbortController();
  b.start(ac.signal);
  await until(() => s.runs().length === 1, 5000, 20);
  b.pauseIntake(500);
  await until(() => s.runs().includes('term'), 5000, 20);
  await sleep(150);
  assert.equal(s.runs().length, 2, 'not restarted while paused');
  await until(() => s.runs().length === 3, 5000, 20);
  b.pauseIntake(60_000);
  await until(() => s.runs().length === 4, 5000, 20);
  b.resumeIntake();
  await until(() => s.runs().length === 5, 5000, 20);
  ac.abort();
  await until(() => s.runs().length === 6, 5000, 20);
});

test('pauseIntake without a source: the poll stops and starts again', async () => {
  const offsets: number[] = [];
  const api = {
    send: async () => 1, edit: async () => {}, answer: async () => {},
    getUpdates: async (o: number, _t: number, signal?: AbortSignal) => { offsets.push(o); await new Promise((r) => signal?.addEventListener('abort', r, { once: true })); return []; },
  };
  const b = new Bridge(new SrcHub() as any, { users: [{ ad: 'a', chatId: 7 }], notifyDelay: 0 }, api as unknown as TgApi, () => NOW);
  const ac = new AbortController();
  b.start(ac.signal);
  await until(() => offsets.length === 1, 2000, 10);
  b.pauseIntake(60_000);
  await sleep(100);
  assert.equal(offsets.length, 1);
  b.resumeIntake();
  await until(() => offsets.length === 2, 2000, 10);
  assert.notEqual(offsets[1], -1, 'after a pause nothing sent meanwhile is skipped');
  ac.abort();
});

test('backoff grows to 60 s and stays there', async () => {
  const { backoffSec } = await import('../src/update-source.ts');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(backoffSec), [1, 2, 4, 8, 16, 32, 60, 60, 60]);
});

test('the command gets HOME even when coban has none', async () => {
  const { sourceEnv } = await import('../src/update-source.ts');
  const env = sourceEnv({ PATH: '/bin', AWS_PROFILE: 'p' });
  assert.equal(env.HOME, os.userInfo().homedir);
  assert.equal(env.AWS_PROFILE, 'p');
  assert.equal(sourceEnv({ HOME: '/h' }).HOME, '/h');
  const s = scenario({ lines: [] });
  const probe = path.join(s.dir, 'env.mjs');
  fs.writeFileSync(probe, `require('node:fs').writeFileSync(${JSON.stringify(path.join(s.dir, 'home'))}, String(process.env.HOME));`.replace("require('node:fs')", "(await import('node:fs'))"));
  const old = process.env.HOME;
  delete process.env.HOME;
  const ac = new AbortController();
  try {
    const run = sourceLoop([process.execPath, probe], () => {}, ac.signal, { maxAgeSec: 900, now: () => NOW, sleep: async () => { ac.abort(); } });
    await run;
  } finally { process.env.HOME = old; }
  assert.equal(fs.readFileSync(path.join(s.dir, 'home'), 'utf8'), os.userInfo().homedir);
});

test('onHealthy: once after errors, when an update is handled or the command stays up without stderr', async () => {
  const s = scenario({ stderr: ['aws SQS işlemi başarısız'], lines: [line('a', msg(1))] });
  const ac = new AbortController();
  const ev: string[] = [];
  const run = sourceLoop(s.cmd, () => {}, ac.signal, { maxAgeSec: 900, now: () => NOW, onError: (e) => { ev.push(e.message); }, onHealthy: () => { ev.push('ok'); } });
  await until(() => ev.includes('ok'), 5000, 20);
  await sleep(100);
  assert.deepEqual(ev, ['kaynak: aws SQS işlemi başarısız', 'ok']);
  ac.abort(); await run;

  const s2 = scenario({ stderr: ['geçici'] });
  const ac2 = new AbortController();
  let ok = 0;
  const run2 = sourceLoop(s2.cmd, () => {}, ac2.signal, { maxAgeSec: 900, now: () => NOW, healthyMs: 300, onHealthy: () => { ok++; } });
  await until(() => ok === 1, 5000, 20);
  await sleep(500);
  assert.equal(ok, 1, 'only once per trouble');
  ac2.abort(); await run2;

  const s3 = scenario({ lines: [] });
  const ac3 = new AbortController();
  let ok3 = 0;
  const run3 = sourceLoop(s3.cmd, () => {}, ac3.signal, { maxAgeSec: 900, now: () => NOW, healthyMs: 100, onHealthy: () => { ok3++; } });
  await sleep(400);
  assert.equal(ok3, 0, 'no trouble, nothing to report');
  ac3.abort(); await run3;
});
