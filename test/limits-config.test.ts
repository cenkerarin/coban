// Regressions: (1) an account limit seen without a banner (server usage, weekly limit, logged limit error, a
// lower-priority wait behind a spinner), (2) config.json edits reaching the next spawn without a restart,
// (3) plan nodes with their own cwd, (4) slash commands sent to a busy worker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = (p = 'coban-fix-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const cfgDir = tmp('coban-cfg-');
process.env.COBAN_CONFIG = path.join(cfgDir, 'config.json');   // before config.ts is loaded: never the user's file
process.env.COBAN_SOCK = path.join(cfgDir, 't.sock');            // not the default socket: board notes don't go to .coban/board.md

const { Hub } = await import('../src/hub.ts');
const { limitBanner } = await import('../src/agent.ts');
const { agentLimit, applyLimits, parseServerUsage, profileUsage, sortUsage, WINDOW_5H } = await import('../src/usage.ts');
const { validatePlan } = await import('../src/plan.ts');
const { fakeProfile, until, sleep } = await import('./helpers.ts');

const hubs: InstanceType<typeof Hub>[] = [];
after(() => { for (const h of hubs) { for (const id of [...h.order]) h.kill(id); for (const j of [...h.queue]) h.kill(j.id); } });

const now = Date.now();
const iso = (t: number) => new Date(t).toISOString();
const server = (at: number, five: number, week: number, extra: object = {}) => ({
  cachedUsageUtilization: {
    fetchedAtMs: at,
    utilization: {
      five_hour: { utilization: five, resets_at: iso(now + 3600_000) },
      seven_day: { utilization: week, resets_at: iso(now + 3 * 86400_000) },
      ...extra,
    },
  },
});
const limitLine = (ts: number, type = 'seven_day', resetsAt = Math.round((now + 86400_000) / 1000)) => JSON.stringify({
  type: 'assistant', timestamp: iso(ts), isApiErrorMessage: true, apiError: 'usage_limit_reached', error: 'rate_limit',
  quotaLimits: { status: 'rejected', resetsAt, rateLimitType: type },
  message: { id: `e${ts}`, model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your weekly limit · resets Mon 9am" }], usage: { input_tokens: 0, output_tokens: 0 } },
});
const realLine = (ts: number, id = `m${ts}`) => JSON.stringify({ type: 'assistant', timestamp: iso(ts), message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 10 } } });

test('limit banner: Claude Code 2.1 wordings, lower-priority wait, room for a status line', () => {
  for (const s of [
    "You've hit your session limit · resets 6:30pm (Europe/Istanbul)",
    "You've hit your weekly limit · resets Mon 9am",
    "You've hit your 5-hour limit · resets 3pm",              // used to fail: "5-" then "hour limit"
    'Opus weekly limit reached ∙ resets Nov 24',              // used to fail: two words before "limit reached"
    '⎿  Working at lower priority · waiting for capacity',
    'Continuing now at lower priority until your limit resets at 7pm. Your weekly limit still applies',
  ]) assert.ok(limitBanner(`work\n${s}`), s);
  // banner, then the prompt box and three custom status-line rows
  assert.ok(limitBanner("x\nYou've hit your weekly limit · resets Mon 9am\n╭──────────╮\n│ >        │\n╰──────────╯\nOpus 5.5 | ctx 41%\n~/piyan main\n$1.20 today"));
  assert.ok(!limitBanner('> Working at lower priority'), 'prompt echo');
  assert.ok(!limitBanner('the docs: Opus weekly limit reached sometimes'), 'mid-sentence');
});

test('usage: server utilization replaces the estimate; a full WEEK makes the account limited at 48% of 5h', () => {
  const srv = parseServerUsage(server(now - 60_000, 48, 100))!;
  assert.deepEqual([srv.pct5h, srv.pct7d], [0.48, 1]);
  const base = { profileId: 'h1', title: 'H1', used5h: 2e6, used7d: 9e7, used30m: 0, limit5h: 5e6, pct5h: 0.4, resetAt: null, limited: false,
    src: 'tahmin' as const, pct7d: null, resetAt7d: null, limitKind: null, limitResetAt: null };
  const u = applyLimits(base, srv, null, now);
  assert.equal(u.src, 'sunucu');
  assert.equal(u.pct5h, 0.48);
  assert.ok(u.limited && u.limitKind === 'haftalık' && u.limitResetAt === srv.reset7d, JSON.stringify(u));

  // session full (server) → limited '5s'; a window whose reset passed reads 0
  assert.equal(applyLimits(base, parseServerUsage(server(now, 100, 20)), null, now).limitKind, '5s');
  const reset = parseServerUsage({ cachedUsageUtilization: { fetchedAtMs: now - 1000, utilization: { five_hour: { utilization: 100, resets_at: iso(now - 10) } } } });
  assert.ok(!applyLimits(base, reset, null, now).limited);
  // a scoped weekly (Opus only) fuller than the overall one counts
  assert.equal(parseServerUsage(server(now, 10, 30, { seven_day_opus: { utilization: 97, resets_at: iso(now + 1000) } }))!.pct7d, 0.97);
  // stale 5h figure is ignored (estimate stays), the weekly one still applies until its reset
  const stale = applyLimits(base, parseServerUsage(server(now - WINDOW_5H - 1, 100, 100)), null, now);
  assert.equal(stale.src, 'tahmin');
  assert.equal(stale.pct5h, 0.4);
  assert.equal(stale.limitKind, 'haftalık');
  // sorting weighs the week: 20% of 5h but 95% of the week goes after 50%/10%
  const a = { ...base, profileId: 'a', pct5h: 0.2, pct7d: 0.95 }, b = { ...base, profileId: 'b', pct5h: 0.5, pct7d: 0.1 };
  assert.deepEqual(sortUsage([a, b]).map((x) => x.profileId), ['b', 'a']);
});

test('usage: a logged limit error marks the account limited until a real answer follows', () => {
  const d = tmp();
  const proj = path.join(d, 'projects', '-x');
  fs.mkdirSync(proj, { recursive: true });
  const p = { id: 'h9', title: 'H9', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: d } };
  fs.writeFileSync(path.join(proj, 'a.jsonl'), [realLine(now - 120_000), limitLine(now - 60_000)].join('\n'));
  let u = profileUsage(p, undefined, now);
  assert.ok(u.limited && u.limitKind === 'haftalık', JSON.stringify(u));
  assert.equal(u.used5h, 20, 'the synthetic error message is not usage');
  fs.writeFileSync(path.join(proj, 'b.jsonl'), realLine(now - 1000));
  u = profileUsage(p, undefined, now);
  assert.ok(!u.limited, 'answered again: the limit is over');
  // reset time already passed → not limited
  fs.rmSync(path.join(proj, 'b.jsonl'));
  fs.writeFileSync(path.join(proj, 'a.jsonl'), limitLine(now - 60_000, 'five_hour', Math.round((now - 1000) / 1000)));
  assert.ok(!profileUsage(p, undefined, now).limited);
});

// A stand-in `claude` on PATH: isClaude() keys on the command name. It spins like a busy Claude Code forever.
const bin = tmp('coban-bin-');
fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nwhile true; do printf "\\r✻ Waiting… (esc to interrupt) "; sleep 0.3; done\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

test('hub: a worker spinning on a limited account goes limited (log error / server + stalled log) and is handed off', async () => {
  const d1 = tmp(), d2 = tmp(), cwd = fs.realpathSync(tmp());
  const enc = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const prof = (id: string, dir: string) => ({ id, title: id, cmd: 'claude', promptArg: '', env: { CLAUDE_CONFIG_DIR: dir } });
  const hub = new Hub({ orchestrator: 'c1', profiles: [prof('c1', d1), prof('c2', d2)] });
  hubs.push(hub);
  hub.handoffVerifyMs = 300;
  const w = hub.spawn({ profile: 'c1', role: 'worker', name: 'w', task: 'iş', cwd });
  hub.enqueue({ profile: 'c2', name: 'after-w', task: 'x', cwd, after: ['w'] });
  await until(() => w.status === 'working', 5000);
  hub.checkLimits();
  await sleep(500);
  assert.equal(w.status, 'working', 'nothing logged yet: still working');

  // the session log gets a weekly limit error (no banner on screen, spinner keeps going)
  fs.mkdirSync(path.join(d1, 'projects', enc), { recursive: true });
  fs.writeFileSync(path.join(d1, 'projects', enc, 's.jsonl'), [realLine(Date.now() - 1), limitLine(Date.now())].join('\n'));
  hub.checkLimits();
  await until(() => hub.agents.has('w-devir') && !hub.agents.has('w'), 5000);
  assert.ok(hub.limitedAt.has('c1'));
  assert.equal(hub.agents.get('w-devir')!.profile.id, 'c2');
  assert.deepEqual(hub.queue.find((j) => j.id === 'after-w')?.after, ['w-devir'], 'dependents follow the task to the takeover worker');
  assert.ok(!hub.agents.has('after-w'), 'and keep waiting');

  // server side: c2 at 100% of its week, the agent's log silent → limited (no second handoff for a -devir worker)
  fs.writeFileSync(path.join(d2, '.claude.json'), JSON.stringify(server(Date.now(), 30, 100)));
  const b = hub.agents.get('w-devir')!;
  await until(() => b.status === 'working', 5000);
  hub.limitStallMs = 60_000;
  hub.checkLimits();
  await sleep(500);
  assert.equal(b.status, 'working', 'log not silent long enough yet');
  hub.limitStallMs = 0;
  hub.checkLimits();
  await until(() => b.status === 'limited', 3000);
  assert.equal(b.limitHint?.why, 'server');
  const u = hub.usage().find((x) => x.profileId === 'c2')!;
  assert.ok(u.limited && u.limitKind === 'haftalık' && u.pct7d === 1);
  assert.ok(agentLimit(hub.agents.get('w-devir')!.profile, cwd, 0) === null, 'c2 logged no error');
});

test('config: edits to config.json reach the next spawn (no restart); a broken file keeps the old one', async () => {
  const write = (model: string, extra = '') => fs.writeFileSync(process.env.COBAN_CONFIG!, JSON.stringify({
    orchestrator: 'fake', profiles: [{ ...fakeProfile(), model }, ...(extra ? [{ ...fakeProfile(extra) }] : [])],
  }));
  write('model-eski');
  const { loadConfig } = await import('../src/config.ts');
  const hub = new Hub(loadConfig());
  hubs.push(hub);
  hub.watchConfig();
  const cwd = tmp();
  assert.equal(hub.spawn({ profile: 'fake', role: 'worker', name: 'a', task: 'x', cwd }).model, 'model-eski');
  await sleep(20);
  write('model-yeni', 'yeni');
  const b = hub.spawn({ profile: 'fake', role: 'worker', name: 'b', task: 'x', cwd });
  assert.equal(b.model, 'model-yeni');
  assert.equal(hub.agents.get('a')!.model, 'model-eski', 'running agents keep theirs');
  assert.ok(hub.cfg.profiles.some((p) => p.id === 'yeni'), 'new profile visible');
  await sleep(20);
  fs.writeFileSync(process.env.COBAN_CONFIG!, '{ broken');
  assert.equal(hub.spawn({ profile: 'fake', role: 'worker', name: 'c', task: 'x', cwd }).model, 'model-yeni');
  assert.ok(hub.log.some((m) => m.to === 'user' && m.text.startsWith('config yeniden okunamadı')));

  // a hub given a config object (no watchConfig) never reads the file
  const fixed = new Hub({ orchestrator: 'fake', profiles: [{ ...fakeProfile(), model: 'sabit' }] });
  hubs.push(fixed);
  write('dosyadan');
  assert.equal(fixed.spawn({ profile: 'fake', role: 'worker', name: 'f', task: 'x', cwd }).model, 'sabit');
});

test('plan: a node can set its own cwd (absolute, relative to the plan, ~); a missing dir fails that node only', async () => {
  const env = { profiles: ['fake'], agents: [], killed: ['gone'] };
  assert.deepEqual(validatePlan({ title: 't', nodes: [{ id: 'a', profile: 'fake', task: 'x', cwd: 5 }] }, env).errors, ['düğüm 1 (a): cwd dizin yolu olmalı']);
  assert.deepEqual(validatePlan({ title: 't', nodes: [{ id: 'a', profile: 'fake', task: 'x', after: ['gone'] }] }, env).errors, [], 'a killed agent can be waited on');
  assert.equal(validatePlan({ title: 't', nodes: [{ id: 'gone', profile: 'fake', task: 'x' }] }, env).errors.length, 0, 'and respawned by a plan');

  const base = tmp(), sub = path.join(base, 'repo');
  fs.mkdirSync(sub);
  const hub = new Hub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  hubs.push(hub);
  hub.setPlan({ title: 'P', cwd: base, nodes: [
    { id: 'p1', profile: 'fake', task: 'x', cwd: 'repo' },
    { id: 'p2', profile: 'fake', task: 'x', cwd: sub },
    { id: 'p3', profile: 'fake', task: 'x' },
    { id: 'p4', profile: 'fake', task: 'x', cwd: 'yok' },
  ] });
  const r = hub.approvePlan();
  assert.deepEqual(r.started, ['p1', 'p2', 'p3']);
  assert.match(r.failed.join(), /p4: cwd yok: .*\/yok/);
  assert.equal(hub.agents.get('p1')!.cwd, sub);
  assert.equal(hub.agents.get('p2')!.cwd, sub);
  assert.equal(hub.agents.get('p3')!.cwd, base);
});

test('send: a slash command from the orchestrator waits for a busy worker, then is typed alone and unwrapped', async () => {
  const hub = new Hub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  hubs.push(hub);
  const cwd = tmp();
  const orch = hub.spawn({ profile: 'fake', role: 'orchestrator' });
  const w = hub.spawn({ profile: 'fake', role: 'worker', name: 'w', task: 'uzun iş', cwd });
  const w2 = hub.spawn({ profile: 'fake', role: 'worker', name: 'w2', task: 'iş', cwd });
  await until(() => w.status === 'working', 5000);
  await hub.handle(orch.id, 'send', { to: 'w', text: '/model claude-opus-5-5' });
  await hub.handle(orch.id, 'send', { to: 'w', text: 'normal mesaj' });
  const [raw, plain] = w.inbox;
  assert.ok(raw.raw && !raw.delivered, 'queued while busy');
  assert.ok(!plain.raw);
  assert.deepEqual((await hub.handle('w', 'inbox', {}) as any).messages.map((m: any) => m.text), ['normal mesaj'], 'inbox does not swallow the command');
  plain.delivered = false; // put it back for the flush below
  await until(() => raw.delivered, 8000);
  await until(() => /done: "\/model claude-opus-5-5"/.test(w.screenText(30)), 5000);
  assert.ok(!/coban mesajı[^\n]*\/model/.test(w.screenText(60)), 'not wrapped in the coban header');
  await until(() => plain.delivered, 8000);
  // a worker can't drive another agent's CLI
  await hub.handle('w2', 'send', { to: 'w', text: '/clear' });
  assert.ok(!w.inbox[w.inbox.length - 1].raw);
  void w2;
});
