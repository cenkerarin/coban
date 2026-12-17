// A worker cut off by a usage limit is not done until it really works again (review of the devir branch):
// - limit seen only through limitHint (session log / server, no banner): when the hint drops it looks idle, but it
//   stays unfinished (no dependents, no verify run) and the scheduled resume still takes the task over once;
// - a worker that goes back to real work by itself (BUSY on screen) is not taken over and finishes normally.
// Also: nothing in building the handoff note may stop a handoff, and an unexpected error in handoff is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { allUsage } from '../src/usage.ts';
import type { Config, Profile } from '../src/config.ts';
import { until, sleep } from './helpers.ts';

const BUSY = `printf "⠋ working (esc to interrupt)\\n"; sleep 0.6; printf "\\033[2J\\033[Hdone\\n"`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-cut-'));

function setup(profiles: Profile[]) {
  const cfg: Config = { orchestrator: 'o', profiles: [{ id: 'o', title: 'orch', cmd: 'sleep 60', promptArg: '' }, ...profiles] };
  const hub = new Hub(cfg);
  hub.handoffVerifyMs = 300;
  hub.resumeSlackMs = 0;
  const resets: Record<string, number> = {};
  hub.usage = () => allUsage(hub.cfg, hub.limitedAt).map((u) => (resets[u.profileId] ? { ...u, limitResetAt: resets[u.profileId] } : u));
  const events: any[] = [];
  hub.on('handoff', (h) => events.push(h));
  hub.spawn({ profile: 'o', role: 'orchestrator' });
  const said = (...parts: string[]) => hub.log.some((m) => m.to === 'orkestra' && parts.every((p) => m.text.includes(p)));
  const done = () => { hub.queue = []; for (const id of [...hub.order]) { try { hub.kill(id); } catch {} } };
  return { hub, resets, events, said, done };
}
const hint = { kind: '5s', resetAt: null, why: 'test' };

test('limit only from limitHint, then idle: not done, no dependents, no verify; resumed once at the reset', async () => {
  const { hub, resets, events, said, done } = setup([{ id: 'W', title: 'W', cmd: `env sh -c '${BUSY}; sleep 60'`, promptArg: '' }]);
  const cwd = tmp(), vfile = path.join(tmp(), 'verify-runs');
  try {
    const w = hub.spawn({ profile: 'W', role: 'worker', name: 'w', task: 'HEDEF: yarım', cwd, verify: `echo x >> ${vfile}` });
    hub.enqueue({ profile: 'W', name: 'd', task: 'sonra', cwd, after: ['w'] });
    await until(() => w.status === 'idle' && hub.worked.has('w') && fs.existsSync(vfile), 9000);   // worked, verify ran once
    await until(() => hub.agents.has('d'), 5000);   // before the limit it was done: the first dependent started
    hub.kill('d');
    resets.W = Date.now() + 5000;
    w.limitHint = hint;
    await until(() => events.some((e) => e.from === 'w'), 5000);
    hub.enqueue({ profile: 'W', name: 'd2', task: 'sonra', cwd, after: ['w'] });
    assert.equal(events.find((e) => e.from === 'w').to, null);
    assert.ok(said('w', 'bekliyor'));
    fs.writeFileSync(path.join(cwd, 'changed.txt'), 'x');   // so a verify run would not be skipped as "nothing changed"
    w.limitHint = null;   // the log/server hint dropped: the screen looks idle
    await until(() => w.status === 'idle', 5000);
    await sleep(1500);
    assert.equal(hub.depDone('w'), false, 'cut off by a limit: not done');
    assert.ok(!hub.agents.has('d2'), 'dependent does not start on half-done work');
    assert.equal(fs.readFileSync(vfile, 'utf8').trim().split('\n').length, 1, 'verify not run on half-done work');
    await until(() => events.some((e) => e.from === 'w' && e.to === 'w-devir'), 9000);   // the timer still resumes the task
    assert.ok(Date.now() >= resets.W);
    assert.deepEqual(hub.queue.find((j) => j.id === 'd2')?.after, ['w-devir']);
    await sleep(1000);
    assert.equal(events.filter((e) => e.to).length, 1, 'resumed once');
  } finally { done(); }
});

test('a limited worker that goes back to real work by itself is not taken over and then finishes normally', async () => {
  const { hub, resets, events, said, done } = setup([{ id: 'T', title: 'T', cmd: `env sh -c '${BUSY}; sleep 7; ${BUSY}; sleep 60'`, promptArg: '' }]);
  const cwd = tmp();
  try {
    const t = hub.spawn({ profile: 'T', role: 'worker', name: 't', task: 'HEDEF: kendi döner', cwd });
    await until(() => t.status === 'idle' && hub.worked.has('t'), 9000);
    hub.enqueue({ profile: 'T', name: 'e', task: 'sonra', cwd, after: ['t'] });
    await until(() => hub.agents.has('e'), 5000);
    hub.kill('e');
    resets.T = Date.now() + 7000;
    t.limitHint = hint;
    await until(() => events.some((e) => e.from === 't'), 5000);
    t.limitHint = null;
    hub.enqueue({ profile: 'T', name: 'e2', task: 'sonra', cwd, after: ['t'] });
    await sleep(1500);
    assert.ok(!hub.agents.has('e2'), 'idle after the limit, no real work yet: still waits');
    await until(() => said('t', 'kendiliğinden'), 12000);   // timer: it is working again by itself
    assert.ok(!hub.agents.has('t-devir'), 'not taken over');
    await until(() => hub.agents.has('e2'), 9000);   // idle again after real work: done
    assert.ok(!hub.agents.has('t-devir'));
  } finally { done(); }
});

test('an unreadable reports folder does not stop the handoff; an unexpected handoff error is reported', async () => {
  const BANNER = 'echo You have hit your usage limit · resets 3pm';
  const { hub, events, said, done } = setup([
    { id: 'R1', title: 'R1', cmd: `env sh -c 'sleep 1; ${BANNER}; sleep 60'`, promptArg: '' },
    { id: 'R2', title: 'R2', cmd: `env sh -c 'sleep 60'`, promptArg: '' },
  ]);
  const cwd = tmp(), reports = path.join(cwd, '.coban', 'reports');
  try {
    hub.spawn({ profile: 'R1', role: 'worker', name: 'r', task: 'HEDEF: rapor', cwd });
    fs.chmodSync(reports, 0o000);
    await until(() => events.some((e) => e.from === 'r'), 8000);
    assert.equal(events.find((e) => e.from === 'r').to, 'r-devir', 'handoff done despite EACCES');
    assert.ok(!/rapor:/.test(hub.get('r-devir').task));
    fs.chmodSync(reports, 0o755);
    // an unexpected error inside handoff: told to the orchestrator, a to:null event, not swallowed
    (hub as any).pickTarget = () => { throw new Error('beklenmedik-boom'); };
    hub.spawn({ profile: 'R1', role: 'worker', name: 'x', task: 'HEDEF: x', cwd });
    await until(() => events.some((e) => e.from === 'x'), 8000);
    assert.equal(events.find((e) => e.from === 'x').to, null);
    assert.ok(said('x', 'beklenmedik-boom'));
  } finally { try { fs.chmodSync(reports, 0o755); } catch {} done(); }
});
