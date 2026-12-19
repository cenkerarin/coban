// Idle status (`coban idle`), quiesce (pause taking updates, atomically with the idle check) and resume.
import './isolate.ts';   // child processes never reach the real secret store
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Hub } from '../src/hub.ts';
import { readHistory } from '../src/history.ts';
import type { Config, TelegramUser } from '../src/config.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-idle-')));
const WRAP = path.join(tmp, 'wrap');
fs.writeFileSync(WRAP, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');

const USERS: TelegramUser[] = [
  { ad: 'alice', chatId: 1, rol: 'admin' },
  { ad: 'bob', chatId: 2, rol: 'member', runAs: WRAP },
  { ad: 'carol', chatId: 3, rol: 'member' },
];
const mk = (): Config => ({
  orchestrator: 'o',
  defaultRole: 'admin',
  telegram: { users: USERS },
  workerSocket: { path: path.join(tmp, 'w.sock') },
  profiles: [{ id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' }],
} as Config);

type Sent = { ad: string; text: string };
const hubs: Hub[] = [];
const newHub = () => {
  const h = new Hub(mk());
  h.notifier = () => {};
  let t = 1_000_000;
  h.now = () => t;
  h.startedAt = t;
  const sent: Sent[] = [];
  const bridge = {
    users: USERS,
    lastUserActivityAt: 0,
    paused: [] as number[],
    resumed: 0,
    sendTo: async (u: TelegramUser, text: string) => { sent.push({ ad: u.ad, text }); return 1; },
    pauseIntake(ms: number) { this.paused.push(ms); },
    resumeIntake() { this.resumed++; },
  };
  h.bridge = bridge;
  hubs.push(h);
  return { h, sent, bridge, tick: (ms: number) => { t += ms; } };
};
// A stand-in agent: idleStatus only reads its id and status (tick: the hub's timer must not touch it).
const fake = (h: Hub, id: string, status: string) => {
  h.agents.set(id, { id, status, tick() {}, kill() {}, inbox: [] } as any);
  h.order.push(id);
};
const dropFakes = (h: Hub) => { for (const id of [...h.order]) { const a: any = h.agents.get(id); if (a && !a.proc) { h.agents.delete(id); h.order = h.order.filter((x) => x !== id); } } };
after(() => { for (const h of hubs) { dropFakes(h); for (const id of [...h.order]) try { h.kill(id); } catch {} h.closeWorker(); } });
const MIN = 60_000;

test('açılıştan hemen sonra idle ama quietMs küçük; quiesce minQuiet\'e takılır', async () => {
  const { h, bridge, tick } = newHub();
  tick(5_000);
  const s = h.idleStatus();
  assert.equal(s.idle, true);
  assert.deepEqual(s.reasons, []);
  assert.equal(s.quietMs, 5_000);
  assert.deepEqual(s.agents, { working: 0, queued: 0, idle: 0 });
  assert.deepEqual(s.source, { kind: 'poll', up: true, paused: false });
  const r: any = await h.handle('user', 'quiesce', { forMs: 5 * MIN, minQuietMs: 10 * MIN });
  assert.equal(r.ok, false);
  assert.equal(r.status.idle, true);
  assert.deepEqual(bridge.paused, []);
  // the bridge's last user activity counts too
  tick(20 * MIN);
  bridge.lastUserActivityAt = h.now() - 2 * MIN;
  assert.equal(h.idleStatus().quietMs, 2 * MIN);
});

test('working işçi → isci:<id>; idle işçi engellemez ama agents.idle sayılır', () => {
  const { h } = newHub();
  fake(h, 'w1', 'working');
  fake(h, 'w2', 'idle');
  fake(h, 'w3', 'starting');
  const s = h.idleStatus();
  assert.equal(s.idle, false);
  assert.deepEqual(s.reasons, ['isci:w1', 'isci:w3']);
  assert.deepEqual(s.agents, { working: 2, queued: 0, idle: 1 });
  dropFakes(h);
  fake(h, 'w2', 'idle');
  assert.equal(h.idleStatus().idle, true);
  assert.equal(h.idleStatus().agents.idle, 1);
  h.queue.push({ id: 'k1', after: ['w2'], spawn: {} } as any);
  assert.deepEqual(h.idleStatus().reasons, ['kuyruk:1']);
  assert.equal(h.idleStatus().agents.queued, 1);
  h.queue.length = 0;
  dropFakes(h);
});

test('açık gate → gate:<seq>; cevap bekleyen izin → izin:1; onay bekleyen plan → plan:<seq>; süren gateRun → yurutme:<seq>', async () => {
  const { h } = newHub();
  fake(h, 'b1', 'blocked');
  const seq = h.openGate('anon', 'yayınla', '');
  (h as any).plan = { seq: 7, title: 'p', nodes: [], warnings: [] };
  (h as any).gateRuns.set(42, { done: new Promise(() => {}) });
  (h as any).gateRuns.set(43, { done: Promise.resolve({ code: 0, out: '' }), result: { code: 0, out: '' } });
  const s = h.idleStatus();
  assert.deepEqual(s.reasons, ['izin:1', `gate:${seq}`, 'plan:7', 'yurutme:42']);
  assert.equal(s.idle, false);
  assert.equal(s.approvals, 1);
  assert.equal(s.gates, 1);
  assert.equal(s.plans, 1);
  assert.equal(s.gateRuns, 1);
  // opening the gate was activity
  assert.equal(s.quietMs, 0);
  dropFakes(h);
});

test('quiesce ok → pauseIntake çağrıldı, notice yalnız notifyRoles kullanıcılarına, redakte', async () => {
  const { h, bridge, sent, tick } = newHub();
  tick(20 * MIN);
  const r: any = await h.handle('user', 'quiesce', { forMs: 5 * MIN, minQuietMs: 10 * MIN, notice: 'uyuyorum sk-sahteDEGER1234567890abcdef', notifyRoles: ['member'] });
  assert.equal(r.ok, true);
  assert.equal(r.status.idle, true);
  assert.deepEqual(bridge.paused, [5 * MIN]);
  assert.equal(h.quiescedUntil, h.now() + 5 * MIN);
  assert.equal(h.idleStatus().source.paused, true);
  assert.deepEqual(sent.map((s) => s.ad).sort(), ['bob', 'carol']);
  for (const s of sent) { assert.ok(!s.text.includes('sk-sahte'), s.text); assert.ok(s.text.includes('uyuyorum')); }
  assert.ok(readHistory(50).some((e) => /^quiesce ok/.test(e.text)));
  // no notifyRoles → defaultRole users
  sent.length = 0;
  await h.handle('user', 'quiesce', { forMs: 60_000, minQuietMs: 0, notice: 'n' });
  assert.deepEqual(sent.map((s) => s.ad), ['alice']);
  // resume
  await h.handle('user', 'resume', {});
  assert.equal(bridge.resumed, 1);
  assert.equal(h.quiescedUntil, undefined);
  assert.ok(readHistory(50).some((e) => e.text === 'resume'));
  // forMs limits
  await assert.rejects(h.handle('user', 'quiesce', { forMs: 10_000, minQuietMs: 0 }));
  await assert.rejects(h.handle('user', 'quiesce', { forMs: 16 * MIN, minQuietMs: 0 }));
  // it runs out by itself
  await h.handle('user', 'quiesce', { forMs: 60_000, minQuietMs: 0 });
  tick(61_000);
  assert.equal(h.quiescedUntil, undefined);
  assert.equal(h.idleStatus().source.paused, false);
});

test('quiesce meşgulken ok:false ve pauseIntake yok', async () => {
  const { h, bridge, sent, tick } = newHub();
  tick(30 * MIN);
  fake(h, 'w1', 'working');
  const r: any = await h.handle('user', 'quiesce', { forMs: 60_000, minQuietMs: 0, notice: 'x' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.status.reasons, ['isci:w1']);
  assert.deepEqual(bridge.paused, []);
  assert.equal(sent.length, 0);
  assert.equal(h.quiescedUntil, undefined);
  assert.ok(readHistory(50).some((e) => e.text === 'quiesce red: isci:w1'));
  dropFakes(h);
});

test('quiesce sırasında yeni gate → otomatik resume ve history satırı', async () => {
  const { h, bridge, tick } = newHub();
  tick(30 * MIN);
  assert.equal(((await h.handle('user', 'quiesce', { forMs: 5 * MIN, minQuietMs: 0 })) as any).ok, true);
  h.openGate('anon', 'yeni iş', '');
  assert.equal(bridge.resumed, 1);
  assert.equal(h.quiescedUntil, undefined);
  assert.ok(readHistory(50).some((e) => e.text === 'quiesce iptal: gate'));
  // a key in the TUI does the same
  assert.equal(((await h.handle('user', 'quiesce', { forMs: 5 * MIN, minQuietMs: 0 })) as any).ok, false);   // gate still open
  for (const g of h.gates.list()) h.decideGate(g.seq, 'no');
  tick(MIN);
  assert.equal(((await h.handle('user', 'quiesce', { forMs: 5 * MIN, minQuietMs: 0 })) as any).ok, true);
  h.noteInput();
  assert.equal(bridge.resumed, 2);
  assert.ok(readHistory(50).some((e) => e.text === 'quiesce iptal: tuş'));
  // a new permission prompt too
  tick(MIN);
  assert.equal(((await h.handle('user', 'quiesce', { forMs: 5 * MIN, minQuietMs: 0 })) as any).ok, true);
  fake(h, 'b1', 'blocked');
  h.emit('change');
  assert.equal(bridge.resumed, 3);
  assert.ok(readHistory(50).some((e) => e.text === 'quiesce iptal: izin'));
  dropFakes(h);
});

test('işçi soketinden idle/quiesce/resume ret; ana sokette ajan token\'ıyla quiesce ret (USER_ONLY)', async () => {
  const { h } = newHub();
  const w = h.spawn({ profile: 'o', role: 'worker', for: 'bob', task: 't', cwd: tmp, name: 'bw' });
  const tok = ((await h.handle('user', 'agent_token', { id: w.id })) as any).token;
  for (const m of ['idle', 'quiesce', 'resume']) await assert.rejects(h.handleWorker(tok, m, { forMs: 60_000, minQuietMs: 0 }), /izinli değil/);
  const p = h.spawn({ profile: 'o', role: 'worker', task: 't', cwd: tmp, name: 'pw' });
  await assert.rejects(h.handle(p.id, 'quiesce', { forMs: 60_000, minQuietMs: 0 }), /yalnız kullanıcıdan/);
  await assert.rejects(h.handle(p.id, 'resume', {}), /yalnız kullanıcıdan/);
  assert.ok(((await h.handle(p.id, 'idle', {})) as any).reasons);   // anyone may ask
});

const cli = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> => new Promise((resolve) => {
  execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env: { ...process.env, COBAN_TOKEN: '', ...env } }, (e: any, out) => resolve({ code: e ? e.code ?? 99 : 0, out: String(out) }));
});

test('cli çıkış kodları 0/1/2', async () => {
  const { h, bridge, tick } = newHub();
  delete (process.env as any).COBAN_TOKEN;
  h.listen();
  try {
    await new Promise((r) => setTimeout(r, 100));
    tick(30 * MIN);
    let r = await cli(['idle']);
    assert.equal(r.code, 0, r.out);
    r = await cli(['idle', '--json']);
    assert.equal(JSON.parse(r.out).idle, true);
    r = await cli(['quiesce', '--for', '60', '--min-quiet', '60', '--notice', 'iyi geceler', '--notify-role', 'member', '--notify-role', 'admin', '--json']);
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(r.out).ok, true);
    assert.deepEqual(bridge.paused, [60_000]);
    r = await cli(['resume']);
    assert.equal(r.code, 0, r.out);
    assert.equal(bridge.resumed, 1);
    r = await cli(['quiesce', '--for', '60', '--min-quiet', '3600']);
    assert.equal(r.code, 1, r.out);
    fake(h, 'w1', 'working');
    r = await cli(['idle']);
    assert.equal(r.code, 1);
    assert.match(r.out, /isci:w1/);
    r = await cli(['quiesce', '--for', '60', '--min-quiet', '0']);
    assert.equal(r.code, 1);
    r = await cli(['quiesce', '--for', '5', '--min-quiet', '0']);
    assert.equal(r.code, 2);
    r = await cli(['quiesce', '--min-quiet', '0']);
    assert.equal(r.code, 2);
    r = await cli(['quiesce', '--for', '60', '--min-quiet', '0'], { COBAN_SOCK: path.join(tmp, 'yok.sock') });
    assert.equal(r.code, 2);
    dropFakes(h);
  } finally { h.shutdown(); }
});
