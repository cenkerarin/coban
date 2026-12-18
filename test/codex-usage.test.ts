import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexHome, latestCodexLimits } from '../src/codex-usage.ts';
import { allUsage, pctLabel, profileUsage } from '../src/usage.ts';

const root = path.resolve('test/fixtures/codex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-codex-'));

// rollout-b is taken from a real ~/.codex/sessions/.../rollout-*.jsonl line supplied by the owner;
// conversation content was removed (payload.info=null), leaving timestamp/type/rate_limits only.

test('newest session day wins', () => {
  const got = latestCodexLimits(root)!;
  assert.equal(got.usedPct, 38);
  assert.equal(got.windowMin, 43200);
  assert.equal(got.credits, 2500);
  assert.equal(got.plan, 'free');
});

test('last rate_limits record in a session file wins', () => {
  const home = tmp(); const dir = path.join(home, 'sessions/2026/12/18'); fs.mkdirSync(dir, { recursive: true });
  const previous = fs.readFileSync(path.join(root, 'sessions/2026/12/18/rollout-b.jsonl'), 'utf8').trim();
  const last = JSON.stringify({ timestamp: '2026-12-18T16:00:00Z', payload: { rate_limits: { primary: { used_percent: 44, window_minutes: 300, resets_in_seconds: 30 }, credits: { balance: '3' } } } });
  fs.writeFileSync(path.join(dir, 'rollout.jsonl'), `${previous}\n${last}\n`);
  assert.equal(latestCodexLimits(home)?.usedPct, 44);
  assert.equal(latestCodexLimits(home)?.credits, 3);
});

test('resets_in_seconds becomes an absolute timestamp', () => {
  const home = tmp();
  const dir = path.join(home, 'sessions/2026/12/18'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rollout.jsonl'), JSON.stringify({ timestamp: '2026-12-18T00:00:00Z', payload: { rate_limits: { primary: { used_percent: 9, resets_in_seconds: 60 } } } }) + '\n');
  const got = latestCodexLimits(home)!;
  assert.equal(got.resetsAt, Date.parse('2026-12-18T00:00:00Z') + 60_000);
});

test('missing optional credit and plan fields are null', () => {
  const home = tmp(); const dir = path.join(home, 'sessions/2026/12/18'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'x.jsonl'), JSON.stringify({ timestamp: '2026-12-18T00:00:00Z', payload: { rate_limits: { primary: {} } } }));
  assert.deepEqual(latestCodexLimits(home), { at: Date.parse('2026-12-18T00:00:00Z'), usedPct: null, windowMin: null, resetsAt: null, credits: null, plan: null });
});

test('sessions without limits are skipped and previous file is used; bad lines skipped', () => {
  const home = tmp(); const older = path.join(home, 'sessions/2026/12/17'); const newer = path.join(home, 'sessions/2026/12/18');
  fs.mkdirSync(older, { recursive: true }); fs.mkdirSync(newer, { recursive: true });
  fs.writeFileSync(path.join(older, 'a.jsonl'), fs.readFileSync(path.join(root, 'sessions/2026/12/18/rollout-b.jsonl')));
  fs.writeFileSync(path.join(newer, 'b.jsonl'), '{broken\n{"type":"event_msg"}\n');
  assert.equal(latestCodexLimits(home)?.usedPct, 38);
  assert.equal(latestCodexLimits(tmp()), null);
});

test('large files are read from the tail only', () => {
  const home = tmp(); const dir = path.join(home, 'sessions/2026/12/18'); fs.mkdirSync(dir, { recursive: true });
  const line = fs.readFileSync(path.join(root, 'sessions/2026/12/18/rollout-b.jsonl'), 'utf8');
  const file = path.join(dir, 'large.jsonl'); fs.writeFileSync(file, 'x'.repeat(5 * 1024 * 1024) + '\n' + line);
  const original = fs.readSync; let read = 0;
  (fs as any).readSync = (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    const n = original(fd, buffer, offset, length, position); read += n; return n;
  };
  try { assert.equal(latestCodexLimits(home, { tailBytes: 4096 })?.usedPct, 38); assert.ok(read <= 4096, `read ${read} bytes`); }
  finally { (fs as any).readSync = original; }
});

test('Codex usage row contains percent, reset, credits and age; stale percent is marked', () => {
  const p = { id: 'codex', title: 'Codex', cmd: 'codex', env: { CODEX_HOME: root } };
  const rows = allUsage({ orchestrator: 'codex', profiles: [p] });
  assert.equal(rows[0].pct5h, 0.38);
  assert.equal(rows[0].resetAt, 1798799148_000);
  assert.equal(rows[0].codex?.credits, 2500);
  const at = latestCodexLimits(root)!.at;
  assert.match(pctLabel(profileUsage(p, undefined, at), at), /^38%/);
  const staleAt = at + 2 * 3600_000;
  const stale = profileUsage(p, undefined, staleAt);
  assert.match(pctLabel(stale, staleAt), /^~38%\? 2sa$/);
});

test('Codex profile home honors profile env, process env, then default', () => {
  assert.equal(codexHome({ id: 'c', title: 'C', cmd: 'codex', env: { CODEX_HOME: '/profile' } }, { CODEX_HOME: '/process' }), '/profile');
  assert.equal(codexHome({ id: 'c', title: 'C', cmd: 'codex' }, { CODEX_HOME: '/process' }), '/process');
});
