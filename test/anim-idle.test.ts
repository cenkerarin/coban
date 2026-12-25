// A screen that never goes quiet (decoration glyphs keep moving) still settles to idle once the input box waits and
// the rest of the screen stays the same; a spinner status line above the box, or no input box at all, never does.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { until, sleep, ROOT } from './helpers.ts';

const anim = (id: string, mode: string) => ({ id, title: id, cmd: `${process.execPath} ${path.join(ROOT, 'test', 'fixtures', 'anim-agent.mjs')}`, promptArg: '', env: { ANIM: mode } });
const hubs: Hub[] = [];
after(() => { for (const h of hubs) for (const id of [...h.order]) { try { h.kill(id); } catch {} } });
const mk = (p: any) => { const h = new Hub({ orchestrator: p.id, profiles: [p] }); hubs.push(h); return h; };
// the status over a stretch of time, sampled
async function watch(a: { status: string }, ms: number) { const seen = new Set<string>(); for (let t = 0; t < ms; t += 100) { seen.add(a.status); await sleep(100); } return seen; }

test('input box + endless animation: becomes idle, a queued message is delivered, stays idle afterwards', async () => {
  const hub = mk(anim('an1', 'box'));
  const a = hub.spawn({ profile: 'an1', role: 'orchestrator', cwd: os.tmpdir() });
  const m = hub.post('user', a.id, 'KUYRUK-MESAJ-7');   // queued while starting
  assert.ok(!m.delivered);
  await sleep(1500);
  assert.equal(a.status, 'starting', 'not before the box has stood still for the startup wait');
  await until(() => m.delivered, 10000);
  await until(() => /done:.*KUYRUK-MESAJ-7/.test(a.screenText(60)), 8000);
  await until(() => a.status === 'idle', 8000);
  assert.deepEqual([...await watch(a, 2500)], ['idle'], 'animation alone does not flip idle back to working');
});

test('same animation + a spinner status line with a frozen counter: stays working', async () => {
  const hub = mk(anim('an2', 'spin'));
  const a = hub.spawn({ profile: 'an2', role: 'orchestrator', cwd: os.tmpdir() });
  await until(() => a.status === 'idle', 10000);
  hub.post('user', a.id, 'UZUN-IS');
  await until(() => a.screenText(60).includes('Puttering'), 8000);
  assert.deepEqual([...await watch(a, 6000)], ['working']);
});

test('spinner line pushed above the last 18 lines by a long task list under it: stays working', async () => {
  const hub = mk(anim('an4', 'spinlist'));
  const a = hub.spawn({ profile: 'an4', role: 'orchestrator', cwd: os.tmpdir() });
  await until(() => a.status === 'idle', 10000);
  hub.post('user', a.id, 'LISTELI-IS');
  await until(() => a.screenText(60).includes('Puttering') && !a.screenText(18).includes('Puttering'), 8000);
  assert.deepEqual([...await watch(a, 6000)], ['working']);
});

test('animation without an input box: never idle', async () => {
  const hub = mk(anim('an3', 'nobox'));
  const a = hub.spawn({ profile: 'an3', role: 'orchestrator', cwd: os.tmpdir() });
  assert.deepEqual([...await watch(a, 6000)], ['starting']);
});
