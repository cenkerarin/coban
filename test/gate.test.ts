// User-only gates (`coban gate`): any caller may open one and wait on it; only the human decides (gate_decide USER_ONLY).
// External tools (tavan) running inside a worker use it for irreversible steps.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Gates } from '../src/gate.ts';
import { Hub } from '../src/hub.ts';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fakeProfile, ROOT, rpc, sleep, startCoban, until, type Coban } from './helpers.ts';

test('Gates: open/list/decide/wait/dropFrom', async () => {
  const g = new Gates();
  const a = g.open('w', 'gönder', 'detay');
  const b = g.open('x', 'fiyat', '');
  assert.deepEqual(g.list().map((x) => [x.seq, x.from, x.title]), [[a, 'w', 'gönder'], [b, 'x', 'fiyat']]);
  const w = g.wait(a, 5000);
  g.decide(a, 'no');
  assert.equal(await w, 'no');
  assert.equal(await g.wait(a, 10), 'no', 'a decided gate keeps its answer for later waits');
  assert.equal(await g.wait(b, 10), 'pending');
  g.dropFrom('x');
  assert.deepEqual(g.list(), []);
  assert.equal(await g.wait(b, 10), 'no', 'a dropped gate counts as refused');
  assert.throws(() => g.decide(999, 'yes'), /gate yok/);
  assert.throws(() => g.decide(a, 'maybe' as any), /yes|no/);
});

const hub = new Hub({ orchestrator: 'fake', profiles: [fakeProfile()] });
let c: Coban | undefined;
after(async () => { for (const id of [...hub.order]) hub.kill(id); await c?.stop(); });
const orch = hub.spawn({ profile: 'fake', role: 'orchestrator' });
const w = hub.spawn({ profile: 'fake', role: 'worker', name: 'gw', task: 'x' });

test('gate_decide is user-only', async () => {
  const { seq } = await hub.handle(w.id, 'gate_request', { title: 't' }) as any;
  for (const who of [orch.id, w.id]) await assert.rejects(hub.handle(who, 'gate_decide', { seq, decision: 'yes' }), /yalnız kullanıcıdan/);
  await assert.rejects(hub.handle(orch.id, 'gate_cancel', { seq }), /yalnız açan/, 'only the opener withdraws');
  await assert.rejects(hub.handle('anon', 'gate_decide', { seq, decision: 'yes' }), /yalnız kullanıcıdan/, 'no TUI: anon cannot decide');
  await hub.handle('user', 'gate_decide', { seq, decision: 'no' });
});

test('gate request round-trip', async () => {
  let notified = '';
  hub.notifier = (_t, x) => { notified = x; };
  let changed = 0;
  const onChange = () => changed++;
  hub.on('change', onChange);
  const { seq } = await hub.handle(w.id, 'gate_request', { title: 'incelemeye gönder', detail: 'v1.2' }) as any;
  hub.off('change', onChange);
  assert.ok(changed > 0, 'opening a gate redraws the TUI');
  assert.match(notified, /gate/);
  const { gates } = await hub.handle(orch.id, 'gates', {}) as any;
  const g = gates.find((x: any) => x.seq === seq);
  assert.equal(g.from, w.id);
  assert.equal(g.title, 'incelemeye gönder');
  assert.equal(g.detail, 'v1.2');
  const waiting = hub.handle(w.id, 'gate_wait', { seq, timeout: 10 });
  await hub.handle('user', 'gate_decide', { seq, decision: 'yes' });
  assert.deepEqual(await waiting, { decision: 'yes' });
  assert.ok(!((await hub.handle('user', 'gates', {})) as any).gates.some((x: any) => x.seq === seq));
});

test('gate_wait timeout', async () => {
  const { seq } = await hub.handle(w.id, 'gate_request', { title: 't2' }) as any;
  const t0 = Date.now();
  assert.deepEqual(await hub.handle(w.id, 'gate_wait', { seq, timeout: 1 }), { decision: 'pending' });
  assert.ok(Date.now() - t0 >= 900);
  await hub.handle('user', 'gate_decide', { seq, decision: 'no' });
});

test("killed agent's gates are dropped", async () => {
  const k = hub.spawn({ profile: 'fake', role: 'worker', name: 'gk', task: 'x' });
  await hub.handle(k.id, 'gate_request', { title: 't3' });
  assert.ok(((await hub.handle('user', 'gates', {})) as any).gates.some((x: any) => x.from === k.id));
  hub.kill(k.id);
  assert.ok(!((await hub.handle('user', 'gates', {})) as any).gates.some((x: any) => x.from === k.id));
});

test('e2e: coban gate exit codes, feed line, ^b g + y in the TUI, orchestrator refused', async () => {
  c = await startCoban();
  c.write('\r'); await sleep(300); c.write('1');
  await until(async () => (await c!.cli('', 'agents')).includes('★'));
  await c.cli('orkestra', 'spawn', 'fake', 'x', '--name', 'gw');
  await until(async () => /^gw /m.test(await c!.cli('', 'agents')));
  const tok = (await c.confirming(rpc(c.sock, undefined, 'agent_token', { id: 'gw' }))).token;
  await sleep(1600);
  const gate = (...args: string[]) => new Promise<number>((resolve) =>
    execFile(path.join(ROOT, 'bin', 'coban'), ['gate', ...args], { cwd: c!.dir, env: { ...c!.env, COBAN_AGENT: 'gw', COBAN_TOKEN: tok } },
      (err) => resolve(err ? (err as any).code : 0)));
  const df = path.join(c.dir, 'detail.txt');
  fs.writeFileSync(df, 'before: fiyat 9.99\nafter: fiyat 12.99');

  assert.equal(await gate('kısa', '--timeout', '1'), 2, 'no decision in time → 2');
  assert.equal(await c.cli('', 'gates'), '(bekleyen gate yok)', 'a timed-out gate is withdrawn');

  const yes = gate('fiyat değişikliği', '--detail-file', df, '--timeout', '60');
  await until(() => /⛔ gw gate #2: fiyat değişikliği/.test(c!.screen()));
  assert.match(await c.cli('gw', 'gates'), /#2 {2}gw {2}fiyat değişikliği/);
  assert.match(await c.cli('orkestra', 'gate-approve', '2'), /ERR .*yalnız kullanıcıdan/);
  assert.match(await c.cli('gw', 'gate-approve', '2'), /ERR .*yalnız kullanıcıdan/);
  c.write('\x02g');
  await until(() => c!.screen().includes('after: fiyat 12.99'));
  await sleep(800);
  c.write('y');
  assert.equal(await yes, 0, 'yes → 0');

  const no = gate('domain satın al', '--timeout', '60');
  await until(async () => /#3 /.test(await c!.cli('', 'gates')));
  assert.match(await c.cli('', 'gate-approve', '3', 'no'), /reddedildi/);
  assert.equal(await no, 1, 'no → 1');
  assert.equal(await c.cli('', 'gates'), '(bekleyen gate yok)');
});
