// Role layer (hub plan stage 2, C5): a user's `rol` (and the config's defaultRole for jobs without an owner) reaches
// the worker as COBAN_ROL, its owner as COBAN_SAHIP; a handoff and the queue carry them; history and list() show rol.
// coban never interprets a role name, it only carries it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { Hub } from '../src/hub.ts';
import { readHistory } from '../src/history.ts';
import { roleOf, type Config, type TelegramUser } from '../src/config.ts';

const USERS: TelegramUser[] = [
  { ad: 'a', chatId: 111, rol: 'kurucu' },
  { ad: 'b', chatId: 222, rol: 'ortak' },
  { ad: 'c', chatId: 333 },
  { ad: 'd', chatId: 444, rol: 'Kötü Rol!' },
];
const SHOW = `echo "S=[$COBAN_SAHIP] R=[$COBAN_ROL]"; sleep 30`;
const BANNER = 'echo You have hit your usage limit · resets 3pm';
const mk = (defaultRole?: string): Config => ({
  orchestrator: 'o',
  ...(defaultRole !== undefined ? { defaultRole } : {}),
  telegram: { users: USERS },
  profiles: [
    { id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' },
    { id: 'env', title: 'env', cmd: `sh -c '${SHOW}'`, promptArg: '' },
    { id: 'lim', title: 'lim', cmd: `sh -c '${BANNER}; sleep 30'`, promptArg: '' },
  ],
});
const hubs: Hub[] = [];
const newHub = (d?: string) => { const h = new Hub(mk(d)); h.handoffVerifyMs = 300; hubs.push(h); return h; };
after(() => { for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} for (const j of [...h.queue]) try { h.kill(j.id); } catch {} } });
const cwd = os.tmpdir();
const until = async (f: () => boolean, ms = 6000) => {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); }
};
const shown = async (h: Hub, id: string) => {
  let line = '';
  await until(() => { line = h.get(id).screenText(20).split('\n').find((l) => l.startsWith('S=[')) ?? ''; return !!line; });
  return line.trim();
};

test('roleOf: owner → their rol; no owner → defaultRole; invalid ignored', () => {
  assert.equal(roleOf(mk('kurucu'), 'b'), 'ortak');
  assert.equal(roleOf(mk('kurucu'), 'c'), undefined, 'an owner without a rol never gets defaultRole');
  assert.equal(roleOf(mk('kurucu'), 'yok'), undefined);
  assert.equal(roleOf(mk('kurucu'), 'd'), undefined, 'invalid rol in config is ignored');
  assert.equal(roleOf(mk('kurucu')), 'kurucu');
  assert.equal(roleOf(mk()), undefined);
  assert.equal(roleOf(mk('KURUCU')), undefined, 'invalid defaultRole is ignored');
});

test('sahipli işin işçisi COBAN_SAHIP ve COBAN_ROL alır', async () => {
  const h = newHub('kurucu');
  const w = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: 't', cwd, name: 'sb' });
  assert.equal(await shown(h, w.id), 'S=[b] R=[ortak]');
  assert.equal((h.list().find((x) => x.id === w.id) as any).rol, 'ortak');
  const wc = h.spawn({ profile: 'env', role: 'worker', for: 'c', task: 't', cwd, name: 'sc' });
  assert.equal(await shown(h, wc.id), 'S=[c] R=[]');
  assert.equal((h.list().find((x) => x.id === wc.id) as any).rol, undefined);
});

test('sahipsiz iş defaultRole alır; defaultRole yoksa COBAN_ROL yok', async () => {
  const prev = { s: process.env.COBAN_SAHIP, r: process.env.COBAN_ROL };
  process.env.COBAN_SAHIP = 'miras'; process.env.COBAN_ROL = 'miras';   // a coban started inside a worker must not pass them on
  try {
    const h = newHub('kurucu');
    const w = h.spawn({ profile: 'env', role: 'worker', task: 't', cwd, name: 'd1' });
    assert.equal(await shown(h, w.id), 'S=[] R=[kurucu]');
    const h2 = newHub();
    const w2 = h2.spawn({ profile: 'env', role: 'worker', task: 't', cwd, name: 'd2' });
    assert.equal(await shown(h2, w2.id), 'S=[] R=[]');
    assert.equal((h2.list().find((x) => x.id === w2.id) as any).rol, undefined);
  } finally {
    if (prev.s === undefined) delete process.env.COBAN_SAHIP; else process.env.COBAN_SAHIP = prev.s;
    if (prev.r === undefined) delete process.env.COBAN_ROL; else process.env.COBAN_ROL = prev.r;
  }
});

test('devirde rol korunur', async () => {
  const h = newHub('kurucu');
  h.spawn({ profile: 'o', role: 'orchestrator' });
  const events: any[] = [];
  h.on('handoff', (e) => events.push(e));
  const w = h.spawn({ profile: 'lim', role: 'worker', for: 'b', task: 'HEDEF: x', cwd, name: 'dv' });
  await until(() => events.some((e) => e.from === w.id && e.to), 10000);
  const to = events.find((e) => e.from === w.id).to;
  assert.equal(h.get(to).owner, 'b');
  assert.equal(await shown(h, to), 'S=[b] R=[ortak]');
});

test('kuyruktaki iş başlarken rolü taşır', async () => {
  const h = newHub('kurucu');
  const first = h.spawn({ profile: 'env', role: 'worker', task: 't', cwd, name: 'k0' });
  const id = h.enqueue({ profile: 'env', task: 't', cwd, name: 'k1', after: [first.id], for: 'b' });
  h.kill(first.id, { done: true });
  await until(() => h.agents.has(id));
  assert.equal(await shown(h, id), 'S=[b] R=[ortak]');
});

test('history kaydında rol', async () => {
  const h = newHub('kurucu');
  const w = h.spawn({ profile: 'env', role: 'worker', for: 'a', task: 't', cwd, name: 'hi' });
  const mine = readHistory(500).filter((e) => e.id === w.id);
  assert.ok(mine.length, 'spawn is recorded');
  assert.equal(mine.at(-1)!.rol, 'kurucu');
  // any later event about this agent carries its rol too (decisions, TUI feed lines)
  h.record({ ts: Date.now(), kind: 'event', id: w.id, text: 'karar', by: 'mac' });
  assert.equal(readHistory(1)[0].rol, 'kurucu');
});
