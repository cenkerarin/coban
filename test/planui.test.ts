// Plan approval discoverability: clickable buttons, typed "onayla" → inline y/n, hint text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Tui, planWord, PLAN_HINT } from '../src/tui.ts';
import type { Hub } from '../src/hub.ts';

function setup() {
  const calls: string[] = [];
  const writes: string[] = [];
  const orch = { id: 'orkestra', role: 'orchestrator', status: 'idle', exitCode: null, term: { modes: { bracketedPasteMode: false } }, proc: { write: (s: string) => writes.push(s) }, type: (s: string) => writes.push(s), profile: { id: 'p', title: 'Fake', color: '#88aaff', cmd: 'x' }, inbox: [], screenText: () => '' };
  const hub = Object.assign(new EventEmitter(), {
    cfg: { profiles: [] }, agents: new Map([['orkestra', orch]]), order: ['orkestra'], log: [], board: [], focus: 'orkestra', orchestratorId: 'orkestra',
    confirms: [], confirmUI: false, boardUnread: () => 0, record: () => {},
    plan: { seq: 3, title: 'Giriş', nodes: [{ id: 'api', profile: 'p', task: 't' }], warnings: [], from: 'orkestra', at: 0 },
    approvePlan: (n: number) => { calls.push('approve' + n); }, rejectPlan: (n: number) => { calls.push('reject' + n); },
  });
  const tui = new Tui(hub as unknown as Hub);
  tui.schedule = () => {};
  tui.planSeen = { seq: 3, at: Date.now() - 5000 };
  return { hub, tui, calls, writes };
}

test('planWord: loose yes/no words only', () => {
  for (const t of ['onayla', 'Onaylıyorum.', ' EVET! ', 'onayliyorum']) assert.equal(planWord(t), 'approve', t);
  for (const t of ['reddet', 'Reddediyorum']) assert.equal(planWord(t), 'reject', t);
  for (const t of ['onayla ve başla', 'merhaba', '']) assert.equal(planWord(t), undefined, t);
});

test('plan box has clickable buttons that go through the same guarded path', () => {
  const { tui, calls } = setup();
  const L = tui.layout(100, 30);
  tui.geo = L;
  const pp = tui.planPanel(L, 30)!;
  assert.ok(Array.from({ length: pp.c.h }, (_, y) => pp.c.row(y)).join('\n').includes('[ Onayla ]'));
  const [ap, rj] = [tui.planHits.find((h) => h.act === 'approve')!, tui.planHits.find((h) => h.act === 'reject')!];
  assert.ok(ap && rj);
  tui.planSeen = { seq: 3, at: Date.now() };   // just appeared: click ignored
  tui.mouse(0, ap.x0 + 1, ap.y, true);
  assert.deepEqual(calls, []);
  tui.planSeen = { seq: 3, at: Date.now() - 5000 };
  tui.mouse(0, rj.x0 + 1, rj.y, true);
  assert.deepEqual(calls, ['reject3']);
  tui.mouse(0, ap.x0 + 1, ap.y, true);
  assert.deepEqual(calls, ['reject3', 'approve3']);
});

test('typing "onayla" + Enter asks y/n here instead of messaging the orchestrator', async () => {
  const { tui, calls, writes } = setup();
  for (const ch of 'Onayla.') tui.input(ch);
  tui.input('\r');
  assert.ok(tui.planAsk, 'asks');
  assert.ok(!writes.includes('\r'), 'Enter not forwarded');
  assert.ok(writes.includes('\x15'), 'agent line cleared');
  assert.match(tui.statusBar(200), /Planı onayla: Giriş · y evet \/ n hayır/);
  tui.input('y');   // inside the guard window: ignored
  assert.deepEqual(calls, []);
  tui.planAsk!.at -= 5000;
  tui.input('y');
  assert.deepEqual(calls, ['approve3']);
  assert.equal(tui.planAsk, undefined);
});

test('n cancels; ordinary text and other lines still reach the agent', () => {
  const { tui, calls, writes } = setup();
  for (const ch of 'reddet') tui.input(ch);
  tui.input('\r');
  assert.equal(tui.planAsk?.act, 'reject');
  tui.planAsk!.at -= 5000;
  tui.input('n');
  assert.equal(tui.planAsk, undefined);
  assert.deepEqual(calls, []);
  writes.length = 0;
  for (const ch of 'onayla bunu') tui.input(ch);
  tui.input('\r');
  assert.equal(tui.planAsk, undefined);
  assert.ok(writes.includes('\r'), 'normal message sent');
});

test('hint text is explicit', () => {
  const { tui } = setup();
  assert.equal(PLAN_HINT, 'Ctrl+B sonra p: onayla · Ctrl+B sonra P: reddet');
  assert.match(tui.statusBar(200), /Ctrl\+B sonra p: onayla · Ctrl\+B sonra P: reddet/);
});
