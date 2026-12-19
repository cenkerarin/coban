// Limit resilience (docs/plans/2026-12-17-devir.md §3): a takeover worker that hits a limit too moves on to an account
// not yet tried in this chain (never one twice); with none left the job waits and is resumed once, at the earliest known
// reset, on an eligible account (unknown reset: only a notice); `coban kill` cancels the wait; an owner's account rule
// holds at every step. Each scenario has its own hub; account usage comes from the banner (limitedAt) plus injected
// reset times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { allUsage } from '../src/usage.ts';
import type { Config, Profile } from '../src/config.ts';
import { until, sleep } from './helpers.ts';

const BANNER = 'echo You have hit your usage limit · resets 3pm';
const limits = (kind: string) => `${kind} sh -c 'sleep 1; ${BANNER}; sleep 60'`;
const idle = (kind: string) => `${kind} sh -c 'sleep 60'`;
const cwd = os.tmpdir();

function setup(profiles: Profile[], extra: Partial<Config> = {}) {
  const cfg: Config = { orchestrator: 'o', ...extra, profiles: [{ id: 'o', title: 'orch', cmd: 'sleep 60', promptArg: '' }, ...profiles] };
  const hub = new Hub(cfg);
  hub.handoffVerifyMs = 300;
  hub.resumeSlackMs = 0;
  const resets: Record<string, number> = {};
  hub.usage = () => allUsage(hub.cfg, hub.limitedAt).map((u) => (resets[u.profileId] ? { ...u, limitResetAt: resets[u.profileId] } : u));
  const events: any[] = [];
  hub.on('handoff', (h) => events.push(h));
  hub.spawn({ profile: 'o', role: 'orchestrator' });
  const said = (...parts: string[]) => hub.log.some((m) => m.to === 'orkestra' && parts.every((p) => m.text.includes(p)));
  const done = () => { for (const id of [...hub.order]) { try { hub.kill(id); } catch {} } };
  return { hub, resets, events, said, done };
}

test('a takeover worker that hits a limit moves to an untried account, never back to one tried in the chain', async () => {
  const { hub, events, done } = setup([
    { id: 'L1', title: 'L1', cmd: limits('env'), promptArg: '' },
    { id: 'L2', title: 'L2', cmd: limits('env'), promptArg: '' },
    { id: 'L3', title: 'L3', cmd: idle('env'), promptArg: '' },
  ]);
  try {
    hub.spawn({ profile: 'L1', role: 'worker', name: 'w', task: 'HEDEF: zincir', cwd });
    await until(() => events.some((e) => e.from === 'w'), 8000);
    assert.deepEqual(events.find((e) => e.from === 'w'), { from: 'w', to: 'w-devir', fromProfile: 'L1', toProfile: 'L2' });
    hub.limitedAt.delete('L1');   // L1 looks free again: still tried in this chain
    await until(() => events.some((e) => e.from === 'w-devir'), 8000);
    assert.deepEqual(events.find((e) => e.from === 'w-devir'), { from: 'w-devir', to: 'w-devir-2', fromProfile: 'L2', toProfile: 'L3' });
    assert.match(hub.get('w-devir-2').task, /ORİJİNAL GÖREV:\nHEDEF: zincir$/);
    assert.ok(!hub.agents.has('w-devir'));
  } finally { done(); }
});

test('no untried account left: waits, resumes once at the earliest known reset; a second limit is only reported', async () => {
  const { hub, resets, events, said, done } = setup([
    { id: 'E1', title: 'E1', cmd: limits('nice'), promptArg: '' },
    { id: 'E2', title: 'E2', cmd: limits('nice'), promptArg: '' },
  ]);
  try {
    resets.E1 = Date.now() + 5000; resets.E2 = Date.now() + 9000;
    hub.spawn({ profile: 'E1', role: 'worker', name: 'v', task: 'HEDEF: bekle', cwd });
    await until(() => events.some((e) => e.from === 'v-devir'), 8000);
    assert.equal(events.find((e) => e.from === 'v-devir').to, null);
    assert.ok(said('v-devir', 'bekliyor', 'E1', 'coban kill v-devir'), 'orchestrator told: waiting, when, how to cancel');
    assert.ok(Date.now() < resets.E1, 'still before the reset');
    assert.ok(!hub.agents.has('v-devir-2'), 'nothing resumed before the reset');
    await until(() => hub.agents.has('v-devir-2'), 8000);
    assert.equal(hub.get('v-devir-2').profile.id, 'E1', 'resumed on the account that reset first');
    assert.ok(Date.now() >= resets.E1);
    await until(() => said('v-devir', 'sürdürüldü'), 3000);
    // the resumed worker hits the limit again: no second wait
    await until(() => events.some((e) => e.from === 'v-devir-2'), 8000);
    assert.equal(events.find((e) => e.from === 'v-devir-2').to, null);
    assert.ok(said('v-devir-2', 'bir kez'), 'told it is not resumed again');
    await sleep(4500);   // past E2's reset too
    assert.ok(!hub.agents.has('v-devir-3'), 'resumed only once');
  } finally { done(); }
});

test('coban kill cancels a waiting job', async () => {
  const { hub, resets, events, said, done } = setup([
    { id: 'K1', title: 'K1', cmd: limits('env'), promptArg: '' },
    { id: 'K2', title: 'K2', cmd: limits('env'), promptArg: '' },
  ]);
  try {
    resets.K1 = Date.now() + 4000;
    hub.spawn({ profile: 'K1', role: 'worker', name: 'k', task: 'HEDEF: iptal', cwd });
    await until(() => events.some((e) => e.from === 'k-devir'), 8000);
    assert.ok(said('k-devir', 'bekliyor'));
    await hub.handle('user', 'kill', { id: 'k-devir' });   // the CLI path
    assert.ok(!hub.agents.has('k-devir'));
    await sleep(Math.max(0, resets.K1 - Date.now()) + 1500);
    assert.ok(![...hub.agents.keys()].some((id) => id.startsWith('k-devir')), 'nothing resumed after the kill');
    assert.ok(!said('k-devir', 'sürdürüldü'));
  } finally { done(); }
});

test('reset time unknown: only a notice, nothing scheduled', async () => {
  const { hub, events, said, done } = setup([
    { id: 'U1', title: 'U1', cmd: limits('/usr/bin/env'), promptArg: '' },
    { id: 'U2', title: 'U2', cmd: limits('/usr/bin/env'), promptArg: '' },
  ]);
  try {
    hub.spawn({ profile: 'U1', role: 'worker', name: 'u', task: 'HEDEF: bilinmez', cwd });
    await until(() => events.some((e) => e.from === 'u-devir'), 8000);
    assert.ok(said('u-devir', 'uygun hesap yok', 'sıfırlanma zamanı bilinmiyor'));
    hub.limitedAt.clear();   // even once the accounts look free, nothing was scheduled
    await sleep(1500);
    assert.ok(!hub.agents.has('u-devir-2'));
    assert.ok(hub.agents.has('u-devir'), 'the limited worker is left in place');
  } finally { done(); }
});

test('an owner\'s account rule holds at every step: chain and resume stay on that user\'s accounts', async () => {
  const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-chain-')), 'once');
  const { hub, resets, events, said, done } = setup([
    { id: 'X', title: 'shared', cmd: idle('nice'), promptArg: '' },   // free and first, but not selin's
    { id: 'S1', title: 'S1', cmd: `nice sh -c 'if [ -e ${flag} ]; then sleep 60; else touch ${flag}; sleep 1; ${BANNER}; sleep 60; fi'`, promptArg: '' },
    { id: 'S2', title: 'S2', cmd: limits('nice'), promptArg: '' },
  ], { telegram: { users: [{ ad: 'selin', chatId: 2, profiller: ['S1', 'S2'] }] } } as any);
  try {
    resets.S1 = Date.now() + 5000;
    hub.spawn({ profile: 'S1', role: 'worker', name: 's', task: 'HEDEF: selin', cwd, for: 'selin' });
    await until(() => events.some((e) => e.from === 's'), 8000);
    assert.equal(events.find((e) => e.from === 's').toProfile, 'S2', 'never the shared account');
    await until(() => events.some((e) => e.from === 's-devir'), 8000);
    assert.equal(events.find((e) => e.from === 's-devir').to, null, 'no untried account of selin\'s: wait');
    await until(() => hub.agents.has('s-devir-2'), 9000);
    const r = hub.get('s-devir-2');
    assert.equal(r.profile.id, 'S1', 'resumed on selin\'s account, not the free shared one');
    assert.equal(r.owner, 'selin');
    await until(() => said('s-devir', 'sürdürüldü'), 3000);
    assert.ok(!events.some((e) => e.toProfile === 'X'));
  } finally { done(); }
});

// Node may fire a timer a millisecond or two before Date.now() reaches its due time (it schedules from the loop's
// cached clock). The resume compares resets with Date.now(): an early fire must not see the reset as still ahead and
// give up with "no eligible account" (this made the owner test above fail on Linux CI). Timers are forced early here.
test('a resume timer that fires early still resumes at the reset, not before and not never', async () => {
  const { hub, resets, events, said, done } = setup([
    { id: 'R1', title: 'R1', cmd: limits('nice'), promptArg: '' },
  ]);
  const real = globalThis.setTimeout;
  (globalThis as any).setTimeout = (f: (...a: any[]) => void, ms?: number, ...rest: any[]) => real(f, ms && ms >= 500 ? ms - 50 : ms, ...rest);
  try {
    resets.R1 = Date.now() + 3000;
    hub.spawn({ profile: 'R1', role: 'worker', name: 'r', task: 'HEDEF: erken', cwd });
    await until(() => events.some((e) => e.from === 'r'), 8000);
    assert.equal(events.find((e) => e.from === 'r').to, null, 'no other account: wait for the reset');
    await until(() => hub.agents.has('r-devir'), 8000);
    assert.ok(Date.now() >= resets.R1, 'not resumed before the reset');
    assert.equal(hub.get('r-devir').profile.id, 'R1');
    await until(() => said('r', 'sürdürüldü'), 3000);
    assert.ok(!said('r', 'sürdürülemedi'));
  } finally { (globalThis as any).setTimeout = real; done(); }
});
