// Crash handoff reliability (docs/plans/2026-12-17-devir.md §1): a worker that exits non-zero before finishing is not
// done, its `--after` dependents wait for the takeover worker (or, with no takeover, for the orchestrator's
// `coban kill <id> --done|--force`); a finished worker that exits later stays done; a crash tries another account first.
// Profile "kinds" (first word of cmd) keep the scenarios apart: env = crash/handoff, nice = no account, /usr/bin/env =
// finished-then-crash, /bin/sh = clean exit.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { Hub } from '../src/hub.ts';
import type { Config } from '../src/config.ts';
import { until, sleep } from './helpers.ts';

const sh = (s: string) => `sh -c '${s}'`;
const cfg: Config = {
  orchestrator: 'o',
  profiles: [
    { id: 'o', title: 'orch', cmd: sh('sleep 60'), promptArg: '' },
    { id: 'c1', title: 'C1', cmd: `env ${sh('echo started; sleep 0.4; exit 3')}`, promptArg: '' },
    { id: 'c2', title: 'C2', cmd: `env ${sh('sleep 60')}`, promptArg: '' },
    { id: 'solo', title: 'SOLO', cmd: `nice ${sh('sleep 0.4; exit 3')}`, promptArg: '' },
    // works (spinner), goes quiet (idle after having worked = done), then exits 3
    { id: 'fin', title: 'FIN', cmd: `/usr/bin/env ${sh('printf "⠋ working (esc to interrupt)\\n"; sleep 0.6; printf "\\033[2J\\033[Hdone\\n"; sleep 6; exit 3')}`, promptArg: '' },
    { id: 'ok0', title: 'OK0', cmd: `/bin/sh -c "echo hi; sleep 0.5; exit 0"`, promptArg: '' },
    { id: 'dep', title: 'DEP', cmd: sh('sleep 60'), promptArg: '' },
  ],
};
const hub = new Hub(cfg);
hub.handoffVerifyMs = 1500;
hub.autoRemoveMs = 60_000;
const events: any[] = [];
hub.on('handoff', (h) => events.push(h));
const cwd = os.tmpdir();
const orchSaid = (...parts: string[]) => hub.log.some((m) => m.to === 'orkestra' && parts.every((p) => m.text.includes(p)));
hub.spawn({ profile: 'o', role: 'orchestrator' });
after(() => { hub.queue = []; for (const id of [...hub.order]) { try { hub.kill(id); } catch {} } });

test('crash: dependents wait for the takeover worker; another account is tried first', async () => {
  hub.spawn({ profile: 'c1', role: 'worker', name: 'c', task: 'HEDEF: x', cwd });
  hub.enqueue({ profile: 'dep', name: 'd1', task: 'y', cwd, after: ['c'] });
  let startedEarly = false;
  const t0 = Date.now();
  while (!events.some((e) => e.from === 'c')) {
    if (hub.agents.has('d1')) startedEarly = true;
    if (Date.now() - t0 > 8000) throw new Error('no handoff');
    await sleep(50);
  }
  assert.ok(!startedEarly, 'dependent must not start while the crash handoff is pending');
  const ev = events.find((e) => e.from === 'c');
  assert.equal(ev.toProfile, 'c2', 'crash moves to another eligible account first');
  assert.equal(ev.to, 'c-devir');
  await sleep(500);
  assert.ok(!hub.agents.has('d1'), 'dependent waits for the takeover worker');
  assert.deepEqual(hub.queue.find((j) => j.id === 'd1')?.after, ['c-devir']);
  hub.kill('c-devir', { done: true });
  await until(() => hub.agents.has('d1'), 5000);
  hub.kill('d1');
});

test('crash with no other account: same account; failed takeover → dependents wait, orchestrator told how to unblock', async () => {
  hub.limitedAt.set('c2', Date.now());
  hub.spawn({ profile: 'c1', role: 'worker', name: 'cc', task: 'HEDEF: x', cwd });
  hub.enqueue({ profile: 'dep', name: 'd2', task: 'y', cwd, after: ['cc'] });
  await until(() => events.some((e) => e.from === 'cc'), 8000);
  const ev = events.find((e) => e.from === 'cc');
  assert.equal(ev.toProfile, 'c1', 'only the same account is left: it is used');
  assert.equal(ev.to, null, 'the new worker crashed at launch too');
  await sleep(800);
  assert.ok(!hub.agents.has('d2') && hub.queue.some((j) => j.id === 'd2'), 'dependent keeps waiting');
  assert.ok(orchSaid('d2', 'coban kill cc --done', 'coban kill cc --force'), 'orchestrator told: dependents by name + kill path');
  hub.limitedAt.delete('c2');
  hub.kill('cc', { force: true });
  await sleep(500);
  assert.ok(!hub.agents.has('d2'), '--force: still waiting');
  hub.kill('d2');
});

test('crash with no eligible account at all: dependents wait; kill --done releases them', async () => {
  hub.limitedAt.set('solo', Date.now());
  hub.spawn({ profile: 'solo', role: 'worker', name: 's', task: 'HEDEF: x', cwd });
  hub.enqueue({ profile: 'dep', name: 'd3', task: 'y', cwd, after: ['s'] });
  await until(() => events.some((e) => e.from === 's'), 8000);
  assert.equal(events.find((e) => e.from === 's').to, null);
  await sleep(800);
  assert.ok(!hub.agents.has('d3'), 'dependent waits');
  assert.equal(hub.depDone('s'), false, 'crashed unfinished worker is not done');
  assert.ok(orchSaid('d3', 'coban kill s --done', 'coban kill s --force'));
  hub.kill('s', { done: true });
  await until(() => hub.agents.has('d3'), 5000);
  hub.kill('d3');
});

test('a takeover worker that crashes is not handed off again; dependents wait, orchestrator told', async () => {
  hub.spawn({ profile: 'c1', role: 'worker', name: 'x-devir', task: 'T', cwd });
  hub.enqueue({ profile: 'dep', name: 'd5', task: 'y', cwd, after: ['x-devir'] });
  await until(() => orchSaid('x-devir', 'tekrar devredilmedi'), 8000);
  await sleep(500);
  assert.ok(!hub.agents.has('d5'));
  assert.ok(orchSaid('d5', 'coban kill x-devir --done', 'coban kill x-devir --force'));
  hub.kill('x-devir', { force: true });
  hub.kill('d5');
});

test('a finished worker that exits non-zero later stays done', async () => {
  hub.limitedAt.set('fin', Date.now());   // no takeover target: only the done-ness is under test
  const f = hub.spawn({ profile: 'fin', role: 'worker', name: 'f', task: 'HEDEF: x', cwd });
  await until(() => f.status === 'idle' && hub.depDone('f'), 9000);
  await until(() => f.status === 'exited', 9000);
  assert.equal(f.exitCode, 3);
  assert.ok(hub.depDone('f'), 'finished before the crash: still done');
  hub.enqueue({ profile: 'dep', name: 'd4', task: 'y', cwd, after: ['f'] });
  await until(() => hub.agents.has('d4'), 5000);
  hub.kill('d4');
  if (hub.agents.has('f')) hub.kill('f');
});

test('clean exit (0) is unchanged: done, dependents start', async () => {
  hub.spawn({ profile: 'ok0', role: 'worker', name: 'k', task: 'HEDEF: x', cwd });
  hub.enqueue({ profile: 'dep', name: 'd6', task: 'y', cwd, after: ['k'] });
  await until(() => hub.agents.has('d6'), 6000);
  assert.ok(!events.some((e) => e.from === 'k'), 'no handoff on a clean exit');
  hub.kill('d6');
});
