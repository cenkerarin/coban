// Usage honesty: the status bar / `coban usage` show a precise % only when it comes from the server and is fresh;
// Coban fetches it itself (Claude Code's own read-only usage endpoint), never leaks the OAuth token, backs off on
// errors, and calibrates the token estimate per profile from fresh server samples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = (p = 'coban-usefix-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.COBAN_USAGE_CALIB = path.join(tmp(), 'usage-calib.json');   // never the user's ~/.coban file

const { accountKey, profileUsage, pctLabel, sortUsage, SERVER_MAX_AGE, DEFAULT_LIMIT_5H } = await import('../src/usage.ts');
const { UsagePoller, credentialService, readToken, USAGE_URL } = await import('../src/usage-fetch.ts');

const iso = (t: number) => new Date(t).toISOString();
const TOKEN = 'sk-ant-oat01-' + 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVbNm-SECRETTOKEN_abc123';

// A Claude profile with its own config dir and `tokens` spent `ago` ms before `now`.
function profile(now: number, tokens: number, ago = 60_000, id = 'h1') {
  const d = tmp();
  const proj = path.join(d, 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 's.jsonl'), JSON.stringify({ type: 'assistant', timestamp: iso(now - ago), message: { id: 'm1', usage: { output_tokens: tokens } } }));
  return { id, title: id.toUpperCase(), cmd: 'claude', env: { CLAUDE_CONFIG_DIR: d } };
}
const body = (now: number, five: number, week = 10) => ({
  five_hour: { utilization: five, resets_at: iso(now + 3 * 3600_000) },
  seven_day: { utilization: week, resets_at: iso(now + 3 * 86400_000) },
  seven_day_opus: null,
});
const okFetch = (b: () => object, calls: any[] = []) => async (url: string, init: any) => {
  calls.push({ url, init });
  return new Response(JSON.stringify(b()), { status: 200, headers: { 'content-type': 'application/json' } });
};

test('stale server cache shown as unknown, not as precise pct', () => {
  const now = Date.now();
  const p = profile(now, 850_000);   // 17% of the 5M default: the number the bug showed as if it were real
  fs.writeFileSync(path.join(p.env.CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({
    cachedUsageUtilization: { fetchedAtMs: now - 2 * 86400_000, utilization: body(now - 2 * 86400_000, 12) },
  }));
  const u = profileUsage(p, undefined, now);
  assert.equal(u.src, 'tahmin');
  assert.equal(u.limitSrc, 'varsayılan');
  const label = pctLabel(u, now);
  assert.ok(!/^\d+%/.test(label), `no precise % for a guess: ${label}`);
  assert.ok(!label.includes('17%'), `the 5M-token estimate is not shown as a percentage: ${label}`);
  assert.match(label, /^\? 2g$/, 'unknown, with the age of the last server data');
  // never-fetched account: just '?'
  assert.equal(pctLabel(profileUsage(profile(now, 1000), undefined, now), now), '?');
  // the unknown account is not "least spent" (0%) when ordering accounts for work
  const known = { ...u, profileId: 'k', src: 'sunucu' as const, pct5h: 0.3, srvAt: now };
  assert.deepEqual(sortUsage([u, known]).map((x) => x.profileId), ['k', 'h1']);
});

test('fresh fetched usage overrides estimate', async () => {
  const now = Date.now();
  const p = profile(now, 850_000);
  const calls: any[] = [];
  const poller = new UsagePoller({ profiles: () => [p], fetch: okFetch(() => body(now, 40, 55), calls), readToken: async () => TOKEN });
  await poller.tick(now);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, USAGE_URL);
  assert.equal(new URL(calls[0].url).hostname, 'api.anthropic.com', 'the credential only goes to api.anthropic.com');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  const u = profileUsage(p, undefined, now);
  assert.equal(u.src, 'sunucu');
  assert.equal(u.pct5h, 0.4);
  assert.equal(u.pct7d, 0.55);
  assert.equal(pctLabel(u, now), '40%');
  // not again before the interval
  await poller.tick(now + 30_000);
  assert.equal(calls.length, 1);
  // keychain service name follows Claude Code's: default dir has no suffix, others sha256(dir)[:8]
  assert.equal(credentialService(undefined), 'Claude Code-credentials');
  assert.match(credentialService('/Users/x/.claude-hesap1'), /^Claude Code-credentials-[0-9a-f]{8}$/);
});

test('credential never appears in logs or errors', async () => {
  const now = Date.now();
  const p = profile(now, 1000);
  const seen: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, write: process.stderr.write.bind(process.stderr) };
  console.log = console.error = console.warn = (...a: any[]) => { seen.push(a.map(String).join(' ')); };
  (process.stderr as any).write = (s: any) => { seen.push(String(s)); return true; };
  try {
    const leaky = async (url: string, init: any) => { throw new Error(`connect failed ${url} ${init.headers.Authorization}`); };
    const poller = new UsagePoller({ profiles: () => [p], fetch: leaky, readToken: async () => TOKEN });
    await poller.tick(now);
    const st = poller.state(p);
    assert.ok(st?.err, 'the failure is recorded');
    const p2 = profile(now, 1000, 60_000, 'h2');
    const echo = async () => new Response(`bad token ${TOKEN}`, { status: 401 });
    const poller2 = new UsagePoller({ profiles: () => [p2], fetch: echo, readToken: async () => TOKEN });
    await poller2.tick(now);
    const all = [JSON.stringify(st), JSON.stringify(poller2.state(p2)), JSON.stringify(profileUsage(p, undefined, now)),
      JSON.stringify(profileUsage(p2, undefined, now)), ...seen].join('\n');
    assert.ok(!all.includes(TOKEN), 'token leaked');
    assert.ok(!all.includes('SECRETTOKEN'), 'part of the token leaked');
    assert.match(profileUsage(p2, undefined, now).srvErr ?? '', /401/);
  } finally {
    console.log = orig.log; console.error = orig.error; console.warn = orig.warn; (process.stderr as any).write = orig.write;
  }
  // keychain: only a read (`security find-generic-password`), an expired login counts as unknown and is never refreshed
  const cmds: string[][] = [];
  const exec = (expiresAt: number) => async (file: string, args: string[]) => { cmds.push([file, ...args]); return JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r-' + TOKEN, expiresAt } }); };
  assert.deepEqual(await readToken(p, now, exec(now + 3600_000)), { token: TOKEN });
  assert.deepEqual(await readToken(p, now, exec(now - 1000)), { token: null, why: 'expired' }, 'expired → unknown, but told apart');
  assert.ok(cmds.every((c) => c[0] === 'security' && c[1] === 'find-generic-password'), 'read only');
  const thrown = await readToken(p, now, async () => { throw new Error(`security: ${TOKEN}`); });
  assert.deepEqual(thrown, { token: null, why: 'missing' });
  assert.ok(!JSON.stringify(thrown).includes('SECRETTOKEN'));
  assert.deepEqual(await readToken(p, now, async () => JSON.stringify({ claudeAiOauth: {} })), { token: null, why: 'missing' });
  assert.deepEqual(await readToken(p, now, async () => 'not json'), { token: null, why: 'missing' });
});

test('fetch failure backs off and keeps last known with age', async () => {
  const t0 = Date.now();
  const p = profile(t0, 1000);
  let mode: 'ok' | '429' | '500' = 'ok';
  const calls: number[] = [];
  const f = async () => {
    calls.push(1);
    if (mode === '429') return new Response('slow down', { status: 429, headers: { 'retry-after': '600' } });
    if (mode === '500') return new Response('oops', { status: 500 });
    return new Response(JSON.stringify(body(t0, 40)), { status: 200 });
  };
  const poller = new UsagePoller({ profiles: () => [p], fetch: f, readToken: async () => TOKEN, intervalMs: 180_000 });
  await poller.tick(t0);
  mode = '429';
  let t = t0 + 180_000;
  await poller.tick(t);
  assert.equal(calls.length, 2);
  assert.ok(poller.state(p)!.nextAt >= t + 600_000, 'retry-after honoured');
  await poller.tick(t + 300_000);
  assert.equal(calls.length, 2, 'no call while backing off');
  mode = '500';
  t = poller.state(p)!.nextAt;
  await poller.tick(t);
  const gap1 = poller.state(p)!.nextAt - t;
  t = poller.state(p)!.nextAt;
  await poller.tick(t);
  const gap2 = poller.state(p)!.nextAt - t;
  assert.ok(gap2 > gap1, `backoff grows (${gap1} → ${gap2})`);
  // the last good value is kept, with its age
  const u = profileUsage(p, undefined, t);
  assert.equal(u.srvAt, t0);
  assert.match(u.srvErr ?? '', /500/);
  assert.ok(t - t0 > SERVER_MAX_AGE);
  assert.equal(u.src, 'tahmin', 'too old to be shown as the real %');
  assert.match(pctLabel(u, t), /^\? \d+dk$/);
  // still fresh enough: the real % with its age
  const v = profileUsage(p, undefined, t0 + 12 * 60_000);
  assert.equal(v.src, 'sunucu');
  assert.equal(pctLabel(v, t0 + 12 * 60_000), '40% 12dk');
});

test('calibrated limit used when no fresh server data', async () => {
  const now = Date.now();
  const p = profile(now, 1_000_000, 30 * 60_000);
  const poller = new UsagePoller({ profiles: () => [p], fetch: okFetch(() => body(now, 25)), readToken: async () => TOKEN });
  await poller.tick(now);
  const fresh = profileUsage(p, undefined, now);   // fresh sample: 1M tokens = 25% → limit 4M, saved under ~/.coban
  assert.equal(fresh.src, 'sunucu');
  const saved = JSON.parse(fs.readFileSync(process.env.COBAN_USAGE_CALIB!, 'utf8'));
  assert.equal(saved[accountKey(p)].limit5h, 4_000_000);
  // later, the server data is stale: the estimate uses the calibrated limit, not DEFAULT_LIMIT_5H, and says it is a guess
  const later = now + SERVER_MAX_AGE + 60_000;
  const u = profileUsage(p, undefined, later);
  assert.equal(u.src, 'tahmin');
  assert.equal(u.limitSrc, 'kalibre');
  assert.equal(u.limit5h, 4_000_000);
  assert.notEqual(u.limit5h, DEFAULT_LIMIT_5H);
  assert.equal(u.pct5h, 0.25);
  assert.match(pctLabel(u, later), /^~25%\? 16dk$/);
  // an explicit config limit still wins
  assert.equal(profileUsage({ ...p, limit5h: 2_000_000 }, undefined, later).limitSrc, 'config');
});

test('missing/expired token: no backoff, rechecked within 60s, fetched as soon as it is renewed', async () => {
  const t0 = Date.now();
  const p = profile(t0, 1000, 60_000, 'tk');
  let tok: any = { token: null, why: 'expired' };
  let mode: 'ok' | '500' = 'ok';
  const calls: number[] = [];
  const f = async () => { calls.push(1); return mode === '500' ? new Response('x', { status: 500 }) : new Response(JSON.stringify(body(t0, 40)), { status: 200 }); };
  const reads: number[] = [];
  const poller = new UsagePoller({ profiles: () => [p], fetch: f, readToken: async (_q, n) => { reads.push(n); return tok; }, intervalMs: 180_000 });
  let t = t0;
  for (let i = 0; i < 6; i++) {
    await poller.tick(t);
    const s = poller.state(p)!;
    assert.ok(s.nextAt - t <= 60_000, `token recheck within 60s, not backed off (try ${i}: ${s.nextAt - t}ms)`);
    t = s.nextAt;
  }
  assert.equal(calls.length, 0, 'no HTTP call without a token');
  assert.equal(reads.length, 6);
  assert.equal(profileUsage(p, undefined, t).srvErr, 'token süresi dolmuş; hesapta Claude Code çalışınca yenilenir');
  tok = { token: null, why: 'missing' };
  await poller.tick(t);
  assert.match(profileUsage(p, undefined, t).srvErr ?? '', /giriş yok/);
  t = poller.state(p)!.nextAt;
  // renewed by Claude Code: fetched on the next check
  tok = { token: TOKEN };
  await poller.tick(t);
  assert.equal(calls.length, 1);
  assert.equal(poller.state(p)!.okAt, t);
  assert.equal(poller.state(p)!.fails, 0);
  // HTTP errors still back off and grow
  mode = '500';
  t = poller.state(p)!.nextAt;
  await poller.tick(t);
  const g1 = poller.state(p)!.nextAt - t;
  t = poller.state(p)!.nextAt;
  await poller.tick(t);
  const g2 = poller.state(p)!.nextAt - t;
  assert.ok(g1 > 60_000 && g2 > g1, `HTTP backoff unchanged (${g1} → ${g2})`);
  // a plain string / null from an injected reader still works
  const p2 = profile(t0, 1000, 60_000, 'tk2');
  const q = new UsagePoller({ profiles: () => [p2], fetch: f, readToken: async () => null });
  await q.tick(t0);
  assert.ok(q.state(p2)!.nextAt - t0 <= 60_000);
});

test('unknown weekly % on a Claude account is not counted as 0', () => {
  const now = Date.now();
  const base = { ...profileUsage(profile(now, 1000), undefined, now), src: 'sunucu' as const, pct5h: 0.1, srvAt: now };
  const noWeek = { ...base, profileId: 'nw', pct7d: null };
  const week30 = { ...base, profileId: 'w30', pct7d: 0.3 };
  assert.deepEqual(sortUsage([noWeek, week30]).map((x) => x.profileId), ['w30', 'nw']);
  const week70 = { ...base, profileId: 'w70', pct7d: 0.7 };
  assert.deepEqual(sortUsage([week70, noWeek]).map((x) => x.profileId), ['nw', 'w70']);
});
