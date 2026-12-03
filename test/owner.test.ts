// Multi-user (spec 2026-12-03 §5.5, §5.6, §5.9): a job's owner (`for`), the per-user account rule (profilSec), the
// `user:<ad>` post target and who decided (`by` in history).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { Hub, profilSec } from '../src/hub.ts';
import { readHistory } from '../src/history.ts';
import type { Config, TelegramUser } from '../src/config.ts';
import type { AccountUsage } from '../src/usage.ts';
import { fakeProfile, startCoban, type Coban } from './helpers.ts';

const USERS: TelegramUser[] = [
  { ad: 'cenker', chatId: 111 },
  { ad: 'selin', chatId: 222, profiller: ['h1', 'h4'], sonCare: ['h2'] },
];
const u = (profileId: string, x: Partial<AccountUsage> = {}): AccountUsage => ({
  profileId, title: profileId, used5h: 0, used7d: 0, used30m: 0, limit5h: 1, pct5h: 0, resetAt: null, limited: false,
  src: 'sunucu', pct7d: 0.1, resetAt7d: null, limitKind: null, limitResetAt: null, ...x,
});
// least spent first, as hub.usage() gives it: h3 and codex are the emptiest (and must still never be picked for selin)
const usage = (x: Record<string, Partial<AccountUsage>> = {}) => ['h3', 'codex', 'h4', 'h1', 'h2'].map((id) => u(id, x[id]));
const sec = (o: Partial<Parameters<typeof profilSec>[0]>) => profilSec({ kind: 'spawn', users: USERS, usage: usage(), ...o });

test('profilSec: owner with a profile list', () => {
  assert.deepEqual(sec({ owner: 'selin', istenen: 'h3' }), { red: 'profil h3, selin için kapalı' });
  assert.deepEqual(sec({ owner: 'selin', istenen: 'codex' }), { red: 'profil codex, selin için kapalı' });
  assert.deepEqual(sec({ owner: 'selin', istenen: 'h1' }), { profileId: 'h1' });
  // no profile asked: the least spent of profiller (h3/codex are emptier but closed)
  assert.deepEqual(sec({ owner: 'selin' }), { profileId: 'h4' });
  // a limited one and one at ≥ 90% of its week are skipped
  assert.deepEqual(sec({ owner: 'selin', usage: usage({ h4: { limited: true } }) }), { profileId: 'h1' });
  assert.deepEqual(sec({ owner: 'selin', usage: usage({ h4: { pct7d: 0.9 } }) }), { profileId: 'h1' });
  // h1 + h4 full → sonCare
  const full = usage({ h1: { limited: true }, h4: { pct7d: 0.95 } });
  assert.deepEqual(sec({ owner: 'selin', usage: full }), { profileId: 'h2' });
  assert.deepEqual(sec({ owner: 'selin', usage: full, istenen: 'h2' }), { profileId: 'h2' });
  // sonCare only as a last resort: asked for while h1/h4 still have room → refused
  assert.match((sec({ owner: 'selin', istenen: 'h2' }) as { red: string }).red, /^profil h2, selin için/);
  // everything allowed is full → no account
  assert.deepEqual(sec({ owner: 'selin', usage: usage({ h1: { limited: true }, h4: { limited: true }, h2: { pct7d: 1 } }) }), { red: 'selin için uygun hesap yok' });
  // haric (the account a handoff leaves) is never picked
  assert.deepEqual(sec({ owner: 'selin', kind: 'devir', haric: ['h4'] }), { profileId: 'h1' });
  assert.deepEqual(sec({ owner: 'selin', kind: 'devir', haric: ['h4'], usage: usage({ h1: { limited: true }, h2: { limited: true } }) }), { red: 'selin için uygun hesap yok' });
});

test('profilSec: no owner, or an owner without a list: no limit', () => {
  assert.deepEqual(sec({ istenen: 'h3' }), { profileId: 'h3' });
  assert.deepEqual(sec({ owner: 'cenker', istenen: 'codex' }), { profileId: 'codex' });
  assert.deepEqual(sec({}), { profileId: 'h3' }, 'least spent');
  assert.deepEqual(sec({ haric: ['h3'], usage: usage({ codex: { limited: true } }) }), { profileId: 'h4' });
  assert.match((sec({ owner: 'kimse' }) as { red: string }).red, /bilinmeyen kullanıcı: kimse/);
});

// ── live hub ──
const sh = 'sh -c "sleep 30"';
const cfg: Config = {
  orchestrator: 'o',
  telegram: { users: USERS },
  profiles: ['o', 'h3', 'h1', 'h2', 'h4'].map((id) => ({ id, title: id, cmd: sh, promptArg: '' })),
};
const hub = new Hub(cfg);
const cwd = os.tmpdir();
after(() => { for (const id of [...hub.order]) hub.kill(id); for (const j of [...hub.queue]) hub.kill(j.id); });
const notes: any[] = [];
hub.on('notify', (m) => notes.push(m));

test('hub spawn: owner rule, owner kept on the agent', async () => {
  const orch = hub.spawn({ profile: 'o', role: 'orchestrator' });
  await assert.rejects(hub.handle('user', 'spawn', { profile: 'h3', for: 'selin', task: 't', cwd }), /profil h3, selin için kapalı/);
  await assert.rejects(hub.handle('user', 'spawn', { profile: 'h1', for: 'yok', task: 't', cwd }), /bilinmeyen kullanıcı: yok/);
  // no profile: the hub picks the least spent allowed account (usage order is config order here: h1 before h4)
  const r: any = await hub.handle(orch.id, 'spawn', { for: 'selin', task: 't', cwd, name: 's1' });
  assert.equal(hub.get(r.id).profile.id, 'h1');
  assert.equal(hub.get(r.id).owner, 'selin');
  hub.limitedAt.set('h1', Date.now()); hub.limitedAt.set('h4', Date.now());
  const r2: any = await hub.handle(orch.id, 'spawn', { for: 'selin', task: 't', cwd, name: 's2' });
  assert.equal(hub.get(r2.id).profile.id, 'h2', 'h1 + h4 limited → sonCare');
  hub.limitedAt.set('h2', Date.now());
  const n0 = hub.agents.size;
  await assert.rejects(hub.handle(orch.id, 'spawn', { for: 'selin', task: 't', cwd, name: 's3' }), /selin için uygun hesap yok/);
  assert.equal(hub.agents.size, n0, 'no job opened');
  assert.ok(notes.some((m) => m.to === 'user:selin' && /uygun hesap yok/.test(m.text)), 'the requester hears it');
  // no owner: no limit
  const r3: any = await hub.handle('user', 'spawn', { profile: 'h3', task: 't', cwd, name: 'c1' });
  assert.equal(hub.get(r3.id).profile.id, 'h3');
  assert.equal(hub.get(r3.id).owner, undefined);
  // a queued job is checked when it starts, and keeps its owner
  for (const p of ['h1', 'h2', 'h4']) hub.limitedAt.delete(p);
  const q: any = await hub.handle(orch.id, 'spawn', { profile: 'h4', for: 'selin', task: 't', cwd, name: 'sq', after: ['c1'] });
  assert.equal(q.queued, true);
  await assert.rejects(hub.handle(orch.id, 'spawn', { profile: 'h3', for: 'selin', task: 't', cwd, name: 'sq2', after: ['c1'] }), /profil h3, selin için kapalı/);
  hub.kill('c1');
  hub.killed.delete('c1'); hub.emit('change');   // as if it had finished: the queued job starts
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hub.get('sq').owner, 'selin');
  assert.equal(hub.get('sq').profile.id, 'h4');
});

test('hub: a job without `for` right after a [ad] message → one warning to the orchestrator', async () => {
  const orch = hub.orchestratorId;
  hub.post('user', orch, '[selin] instagram fikri hazırla');
  const warned = () => hub.log.filter((m) => m.from === 'coban' && m.to === orch && /--for selin/.test(m.text)).length;
  await hub.handle(orch, 'spawn', { profile: 'h4', task: 't', cwd, name: 'nf1' });
  await hub.handle(orch, 'spawn', { profile: 'h4', task: 't', cwd, name: 'nf2' });
  assert.equal(warned(), 1, 'warned once, not blocked');
  assert.ok(hub.agents.has('nf2'));
  await hub.handle(orch, 'spawn', { profile: 'h4', for: 'selin', task: 't', cwd, name: 'nf3' });
  assert.equal(warned(), 1);
});

test('hub post: user:<ad> target', () => {
  const m = hub.post(hub.orchestratorId, 'user:selin', 'fikirler hazır');
  assert.equal(m.to, 'user:selin');
  assert.ok(notes.some((x) => x.id === m.id && x.to === 'user:selin'), 'notify keeps the target');
  assert.throws(() => hub.post(hub.orchestratorId, 'user:Selin!', 'x'), /geçersiz kullanıcı/);
});

test('hub handle: `by` is recorded with a decision', async () => {
  const seq = hub.openGate('w', 'yayınla', '');
  const gates: any[] = [];
  hub.on('gate', (e) => gates.push(e));
  await hub.handle('user', 'gate_decide', { seq, decision: 'yes', by: 'telegram:selin' });
  const h = readHistory(20).filter((e) => e.by);
  assert.ok(h.some((e) => e.by === 'telegram:selin' && /gate #\d+/.test(e.text)), JSON.stringify(h));
  assert.equal(gates.find((e) => e.seq === seq)?.by, 'telegram:selin');
  const seq2 = hub.openGate('w', 'sil', '');
  await hub.handle('user', 'gate_decide', { seq: seq2, decision: 'no' });
  assert.ok(readHistory(20).some((e) => e.by === 'mac' && e.text.includes(`gate #${seq2}`)), 'default: mac');
  // a worker can't claim to be someone: by from a non-user caller is ignored (and the call is refused anyway)
  await assert.rejects(hub.handle('s1', 'gate_decide', { seq: seq2, decision: 'yes', by: 'telegram:cenker' }));
  assert.ok(fs.existsSync(process.env.COBAN_HISTORY ?? ''), 'history written to the test file');
});

test('e2e: coban spawn --for <ad> (no profile), the owner in `coban agents`, post user:<ad>', async () => {
  let c: Coban | undefined;
  try {
    c = await startCoban(160, 40, [fakeProfile(), fakeProfile('h3'), fakeProfile('h1')], { telegram: { users: USERS } });
    assert.match(await c.cli('', 'spawn', '--for', 'selin', 'selin', 'görevi', '--name', 'sx'), /^ERR .*profil selin, selin için kapalı/, "two positionals: the first is the profile");
    assert.equal(await c.cli('', 'spawn', '--for', 'selin', 'selin görevi', '--name', 'sx'), 'açıldı: sx');
    assert.match(await c.cli('', 'agents'), /sx\s+h1\S*\s+.*@selin/);
    assert.match(await c.cli('', 'spawn', 'h3', 'x', '--for', 'selin'), /^ERR .*profil h3, selin için kapalı/);
    assert.equal(await c.cli('', 'post', 'user:selin', 'merhaba'), 'gönderildi → user:selin');
  } finally { await c?.stop(); }
});
