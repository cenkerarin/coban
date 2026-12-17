// kill of an unfinished agent that has `--after` dependents: refused from the CLI / orchestrator unless --done or
// --force says what the dependents should do; --done also rescues an id killed earlier. The human's own paths (TUI,
// Telegram) and the hub's own kills (handoff, auto-removal) keep today's behaviour.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import type { Config } from '../src/config.ts';
import { fakeProfile, until } from './helpers.ts';

const cfg: Config = { orchestrator: 'fake', verifyTries: 50, profiles: [fakeProfile()] };
const hub = new Hub(cfg);
after(() => { for (const id of [...hub.order]) hub.kill(id); hub.queue = []; });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-kq-'));
const said = (to: string, s: string) => hub.log.some((m) => m.to === to && m.text.includes(s));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('kill without --done/--force is refused when unfinished work has dependents; nothing is closed', async () => {
  const dir = tmp();
  hub.spawn({ profile: 'fake', role: 'worker', name: 'r', task: 'iş', cwd: dir });
  hub.enqueue({ profile: 'fake', name: 'r2', task: 'x', cwd: dir, after: ['r'] });
  hub.enqueue({ profile: 'fake', name: 'r3', task: 'x', cwd: dir, after: ['r'] });
  await assert.rejects(hub.handle('user', 'kill', { id: 'r' }), (e: any) =>
    /r2, r3/.test(e.message) && /coban kill r --done/.test(e.message) && /coban kill r --force/.test(e.message));
  assert.ok(hub.agents.has('r'), 'not closed');
  assert.ok(!hub.killed.has('r'));
  await assert.rejects(hub.handle('user', 'kill', { id: 'r', done: true, force: true }), /--done.*--force|birlikte/);
  assert.ok(hub.agents.has('r'));
  // no dependents: plain kill works as before
  hub.spawn({ profile: 'fake', role: 'worker', name: 'lone', task: 'iş', cwd: dir });
  await hub.handle('user', 'kill', { id: 'lone' });
  assert.ok(!hub.agents.has('lone'));

  // --force: today's behaviour, dependents keep waiting
  await hub.handle('user', 'kill', { id: 'r', force: true });
  assert.ok(!hub.agents.has('r') && hub.killed.has('r'));
  await sleep(800);
  assert.ok(!hub.agents.has('r2') && hub.queue.some((j) => j.id === 'r2'), 'dependents wait after --force');
  assert.ok(said('user', 'coban kill r --done'), 'the notice names the --done way out');

  // --done on an id killed earlier: rescued, the queue flows
  const r = await hub.handle('user', 'kill', { id: 'r', done: true }) as any;
  assert.ok(r.ok);
  assert.ok(!hub.killed.has('r') && hub.depDone('r'));
  await until(() => hub.agents.has('r2') && hub.agents.has('r3'), 5000);
  hub.kill('r2'); hub.kill('r3');
});

test('kill --done of a running worker: counted done, dependents start; a verify gate not passed is noted', async () => {
  const dir = tmp();
  hub.spawn({ profile: 'fake', role: 'worker', name: 'd', task: 'iş', cwd: dir, verify: 'exit 1' });
  hub.enqueue({ profile: 'fake', name: 'd2', task: 'x', cwd: dir, after: ['d'] });
  const r = await hub.handle('user', 'kill', { id: 'd', done: true }) as any;
  assert.match(r.note ?? '', /verify geçmeden bitti sayıldı/);
  assert.ok(!hub.agents.has('d') && !hub.killed.has('d'));
  await until(() => hub.agents.has('d2'), 5000);
  hub.kill('d2');
});

test('queued (never started) job with dependents: same rule', async () => {
  const dir = tmp();
  hub.spawn({ profile: 'fake', role: 'worker', name: 'qa', task: 'iş', cwd: dir });
  hub.enqueue({ profile: 'fake', name: 'qb', task: 'x', cwd: dir, after: ['qa'] });
  hub.enqueue({ profile: 'fake', name: 'qc', task: 'x', cwd: dir, after: ['qb'] });
  await assert.rejects(hub.handle('user', 'kill', { id: 'qb' }), /qc/);
  assert.ok(hub.queue.some((j) => j.id === 'qb'), 'still queued');
  await hub.handle('user', 'kill', { id: 'qb', done: true });
  assert.ok(!hub.queue.some((j) => j.id === 'qb') && hub.depDone('qb'));
  await until(() => hub.agents.has('qc'), 5000);
  // without dependents a queued job is just cancelled
  hub.enqueue({ profile: 'fake', name: 'qd', task: 'x', cwd: dir, after: ['qa'] });
  await hub.handle('user', 'kill', { id: 'qd' });
  assert.ok(!hub.queue.some((j) => j.id === 'qd'));
  hub.kill('qa'); hub.kill('qc');
});

test('the human\'s own paths (TUI hub.kill, Telegram) and hub-internal kills are not refused', async () => {
  const dir = tmp();
  hub.spawn({ profile: 'fake', role: 'worker', name: 't', task: 'iş', cwd: dir });
  hub.enqueue({ profile: 'fake', name: 't2', task: 'x', cwd: dir, after: ['t'] });
  hub.kill('t');   // what the TUI's x key, handoff and the auto-removal call
  assert.ok(!hub.agents.has('t') && hub.killed.has('t'));
  assert.ok(said('user', 'coban kill t --done'));
  hub.spawn({ profile: 'fake', role: 'worker', name: 'p', task: 'iş', cwd: dir });
  hub.enqueue({ profile: 'fake', name: 'p2', task: 'x', cwd: dir, after: ['p'] });
  await hub.handle('user', 'kill', { id: 'p', by: 'telegram:ali' });
  assert.ok(!hub.agents.has('p') && hub.killed.has('p'));
  hub.kill('t2'); hub.kill('p2');
});

test('kill request confirmation shows --done/--force', async () => {
  const { describeRequest } = await import('../src/hub.ts');
  const l = describeRequest('kill', { id: 'x', done: true, force: false });
  assert.ok(l.some((s) => /done: true/.test(s)) && l.some((s) => /force: false/.test(s)));
});
