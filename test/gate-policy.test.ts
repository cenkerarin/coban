// Gate classes, role × class policy and approval rights: a gate carries a class (`normal` by default) and optionally
// the exact command it approves (`run`); the config's gatePolicy says per role and class whether it is approved at
// once (`auto`, only for classes in gateAutoAllowed), asked as today (`ask`) or asked only of users in given roles
// (`{ask: [...]}`). Owner and role come from the caller, never from the request. coban never interprets the names.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { Gates, runLine, runSha } from '../src/gate.ts';
import { Bridge, type BridgeHub } from '../src/telegram.ts';
import { esc } from '../src/tgformat.ts';
import { gatePolicyWarnings, type Config, type TelegramUser } from '../src/config.ts';
import { readHistory } from '../src/history.ts';
import type { TgApi, TgButton, TgUpdate } from '../src/telegram-api.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-gatepol-'));
const WRAP = path.join(tmp, 'wrap');
fs.writeFileSync(WRAP, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
const A = 111, B = 222, C = 333;
const USERS: TelegramUser[] = [
  { ad: 'alice', chatId: A, rol: 'admin' },
  { ad: 'bob', chatId: B, rol: 'member', runAs: WRAP },
  { ad: 'carol', chatId: C, rol: 'member' },
];
const POLICY = {
  gateClasses: ['normal', 'prod', 'danger'],
  gateAutoAllowed: ['prod'],
  gatePolicy: {
    admin: { prod: 'auto', danger: { ask: ['admin'] } },
    member: { prod: { ask: ['admin'] }, danger: { ask: ['admin'] } },
  },
  gateNotify: ['admin'],
} as const;
const mk = (extra: Partial<Config> = {}): Config => ({
  orchestrator: 'o',
  defaultRole: 'admin',
  telegram: { users: USERS },
  workerSocket: { path: path.join(tmp, 'w.sock') },
  gateRun: { cmd: ['/usr/bin/true'], cwd: tmp },   // bob (runAs) may open gates with a command only when there is an executor
  ...(POLICY as unknown as Partial<Config>),
  ...extra,
  profiles: [{ id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' }],
});
const hubs: Hub[] = [];
const newHub = (extra: Partial<Config> = {}) => {
  const h = new Hub(mk(extra));
  h.notifier = () => {};
  const sent: { ad: string; text: string }[] = [];
  h.bridge = { users: USERS, sendTo: async (u, text) => { sent.push({ ad: u.ad, text }); return 1; } };
  hubs.push(h);
  return { h, sent };
};
after(() => { for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} h.closeWorker(); } });
const worker = (h: Hub, owner: string, name: string) => h.spawn({ profile: 'o', role: 'worker', for: owner, task: 't', cwd: tmp, name });
const tokenOf = async (h: Hub, id: string) => ((await h.handle('user', 'agent_token', { id })) as any).token as string;

test('runLine/runSha: shell-quoted single line; sha256 of the canonical JSON', () => {
  assert.equal(runLine(['gh', 'pr', 'merge', '12', '--repo', 'a/b']), 'gh pr merge 12 --repo a/b');
  assert.equal(runLine(['echo', 'iki kelime', "o'nun", '']), `echo 'iki kelime' 'o'\\''nun' ''`);
  const run = ['x', 'y z'];
  assert.equal(runSha(run), createHash('sha256').update(JSON.stringify(run)).digest('hex'));
});

test('Gates: class defaults to normal; decide keeps by/decidedAt; decided gates stay readable', async () => {
  const g = new Gates();
  const a = g.open('w', 't');
  assert.equal(g.get(a)!.cls, 'normal');
  const b = g.open('w', 't2', '', { cls: 'prod', run: ['a', 'b'], owner: 'bob', rol: 'member' });
  assert.deepEqual({ ...g.get(b)!, at: 0 }, { seq: b, from: 'w', title: 't2', detail: '', at: 0, cls: 'prod', run: ['a', 'b'], owner: 'bob', rol: 'member' });
  g.decide(b, 'yes', 'telegram:alice');
  const d = g.decided(b)!;
  assert.equal(d.by, 'telegram:alice');
  assert.equal(d.decision, 'yes');
  assert.ok(typeof d.decidedAt === 'number');
  assert.equal(await g.wait(b, 10), 'yes');
});

test('sınıfsız gate normal ve bugünkü gibi', async () => {
  const { h } = newHub();
  const w = worker(h, 'carol', 'n1');
  const { seq } = await h.handle(w.id, 'gate_request', { title: 'düz' }) as any;
  const g = h.gates.get(seq)!;
  assert.equal(g.cls, 'normal');
  assert.equal(g.approvers, undefined, 'ask: anyone linked decides');
  await h.handle('user', 'gate_decide', { seq, decision: 'yes', by: 'telegram:bob' });
  assert.equal(await h.gates.wait(seq, 10), 'yes');
});

test('admin rolünde auto sınıf hemen yes, by policy:admin, notify rolüne kayıt', async () => {
  const { h, sent } = newHub();
  const w = worker(h, 'alice', 'a1');
  const r = await h.handle(w.id, 'gate_request', { title: 'deploy', class: 'prod', run: ['deploy', 'web', '--yes'] }) as any;
  assert.equal(r.decision, 'yes');
  assert.equal(r.by, 'policy:admin');
  assert.deepEqual(await h.handle(w.id, 'gate_wait', { seq: r.seq, timeout: 0, full: true }), { decision: 'yes', by: 'policy:admin', run: ['deploy', 'web', '--yes'] });
  assert.equal(h.gates.get(r.seq), undefined, 'not pending');
  assert.equal(h.gates.decided(r.seq)!.by, 'policy:admin');
  assert.deepEqual(sent.map((s) => s.ad), ['alice'], 'only notify roles hear it');
  assert.equal(sent[0].text, `✔ otomatik onaylandı · [alice · a1 · g${r.seq}] deploy web --yes`);
});

test("auto yalnız gateAutoAllowed sınıflarında; listede olmayan sınıfta ask'a düşer ve config uyarısı", async () => {
  const extra: Partial<Config> = { gatePolicy: { admin: { prod: 'auto', danger: 'auto', normal: 'auto' } } };
  const warns = gatePolicyWarnings(mk(extra));
  assert.equal(warns.length, 2, warns.join('\n'));
  assert.ok(warns.some((x) => /danger/.test(x)) && warns.some((x) => /normal/.test(x)));
  assert.deepEqual(gatePolicyWarnings(mk()), []);
  const { h, sent } = newHub(extra);
  assert.ok(h.log.some((m) => m.from === 'coban' && /danger/.test(m.text)), 'the hub tells the user at startup');
  const w = worker(h, 'alice', 'a2');
  const r = await h.handle(w.id, 'gate_request', { title: 'sil', class: 'danger', run: ['rm', 'x'] }) as any;
  assert.equal(r.decision, undefined, 'stays open');
  assert.deepEqual(h.gates.get(r.seq)!.approvers, ['admin'], '{ask: [defaultRole]}');
  const n = await h.handle(w.id, 'gate_request', { title: 'düz' }) as any;
  assert.ok(h.gates.get(n.seq), 'normal is never auto');
  assert.deepEqual(sent, []);
});

test("member gate'i {ask:[admin]}: member'ın düğmesi ret, admin'inki kabul; gate açık kalır", async () => {
  const { h } = newHub();
  const w = worker(h, 'carol', 'm1');
  const { seq } = await h.handle(w.id, 'gate_request', { title: 'merge', class: 'prod', run: ['merge', '7'] }) as any;
  assert.deepEqual(h.gates.get(seq)!.approvers, ['admin']);
  for (const by of ['telegram:carol', 'telegram:bob']) {
    await assert.rejects(h.handle('user', 'gate_decide', { seq, decision: 'yes', by }), /bu gate'i yalnız admin onaylar/);
    await assert.rejects(h.handle('user', 'gate_decide', { seq, decision: 'no', by }), /yalnız admin/);
  }
  assert.ok(h.gates.get(seq), 'still open after the refused presses');
  assert.ok(readHistory(50).some((e) => e.text.includes(`gate #${seq}`) && /onaylayamaz/.test(e.text) && e.by === 'telegram:carol'), 'refusal is on record');
  await h.handle('user', 'gate_decide', { seq, decision: 'yes', by: 'telegram:alice' });
  assert.equal(await h.gates.wait(seq, 10), 'yes');
  // TUI (mac) counts as defaultRole (admin here)
  const s2 = (await h.handle(w.id, 'gate_request', { title: 'merge2', class: 'prod', run: ['merge', '8'] }) as any).seq;
  h.decideGate(s2, 'no');
  assert.equal(await h.gates.wait(s2, 10), 'no');
  // without defaultRole the Mac is no admin
  const { h: h2 } = newHub({ defaultRole: undefined });
  const w2 = worker(h2, 'carol', 'm2');
  const s3 = (await h2.handle(w2.id, 'gate_request', { title: 'merge3', class: 'prod', run: ['m'] }) as any).seq;
  assert.throws(() => h2.decideGate(s3, 'yes'), /yalnız admin/);
});

test('owner/rol istekten alınmaz', async () => {
  const { h } = newHub();
  const w = worker(h, 'bob', 'b1');
  const tok = await tokenOf(h, w.id);
  const r = await h.handleWorker(tok, 'gate_request', { title: 'x', class: 'prod', run: ['a'], owner: 'alice', rol: 'admin', by: 'policy:admin', from: 'orkestra' }) as any;
  assert.equal(r.decision, undefined, 'not auto-approved by a role it claimed');
  const g = h.gates.get(r.seq)!;
  assert.equal(g.owner, 'bob');
  assert.equal(g.rol, 'member');
  assert.equal(g.from, w.id);
  assert.equal(g.by, undefined);
  // an owner-less caller (anon) gets defaultRole
  const an = await h.handle('anon', 'gate_request', { title: 'y', class: 'danger', run: ['b'], owner: 'bob' }) as any;
  assert.equal(h.gates.get(an.seq)!.owner, undefined);
  assert.equal(h.gates.get(an.seq)!.rol, 'admin');
  // anon has defaultRole but never an automatic yes
  const ap = await h.handle('anon', 'gate_request', { title: 'z', class: 'prod', run: ['c'] }) as any;
  assert.equal(ap.decision, undefined);
  assert.deepEqual(h.gates.get(ap.seq)!.approvers, ['admin']);
});

test('run redaksiyonla değişirse ret', async () => {
  const { h } = newHub();
  const w = worker(h, 'carol', 'r1');
  await assert.rejects(h.handle(w.id, 'gate_request', { title: 'x', class: 'prod', run: ['aws', 'x', '--token', 'sk-sahte-DEGER-1234567890abcdef'] }), /komutta sır olabilir/);
  assert.deepEqual(h.gates.list(), []);
});

test('bilinmeyen sınıf ret; run 4 KB üstü ret; run string olmayan öğe ret', async () => {
  const { h } = newHub();
  const w = worker(h, 'carol', 'r2');
  const req = (p: any) => h.handle(w.id, 'gate_request', { title: 'x', ...p });
  await assert.rejects(req({ class: 'nope' }), /bilinmeyen gate sınıfı/);
  await assert.rejects(req({ class: 'Prod!' }), /bilinmeyen gate sınıfı/);
  await assert.rejects(req({ class: 'prod', run: ['a', 'b'.repeat(5000)] }), /4 KB/);
  await assert.rejects(req({ class: 'prod', run: ['a', 3] }), /run/);
  await assert.rejects(req({ class: 'prod', run: 'rm -rf /' }), /run/);
  await assert.rejects(req({ class: 'prod', run: [] }), /run/);
  await assert.rejects(req({ class: 'prod', run: ['a\u202eb'] }), /run/, 'no invisible/bidi characters in what is shown');
  assert.deepEqual(h.gates.list(), []);
});

test('history gate kaydında cls, rol, by, runSha var; run argv\'si history\'de yok', async () => {
  const { h } = newHub();
  const w = worker(h, 'carol', 'h1');
  const run = ['deploy', 'api', 'GIZLI-OLMAYAN-ISARET'];
  const { seq } = await h.handle(w.id, 'gate_request', { title: 'yayın', class: 'prod', run }) as any;
  await h.handle('user', 'gate_decide', { seq, decision: 'yes', by: 'telegram:alice' });
  const mine = readHistory(200).filter((e) => (e as any).gate === seq && e.id === w.id);
  const open = mine.find((e) => /açıldı/.test(e.text))!, dec = mine.find((e) => /onaylandı/.test(e.text))!;
  assert.ok(open && dec, JSON.stringify(mine));
  for (const e of [open, dec] as any[]) {
    assert.equal(e.cls, 'prod');
    assert.equal(e.rol, 'member');
    assert.equal(e.sahip, 'carol');
    assert.equal(e.runSha, runSha(run));
  }
  assert.equal((dec as any).by, 'telegram:alice');
  assert.ok(!JSON.stringify(mine).includes('GIZLI-OLMAYAN-ISARET'), 'argv not in history');
  // auto approval is on record too
  const wa = worker(h, 'alice', 'h2');
  const ra = await h.handle(wa.id, 'gate_request', { title: 'oto', class: 'prod', run: ['x'] }) as any;
  const ea = readHistory(200).filter((e) => (e as any).gate === ra.seq && e.id === wa.id && /onaylandı/.test(e.text));
  assert.equal(ea.length, 1);
  assert.equal(ea[0].by, 'policy:admin');
});

// ── Telegram (fake hub, fake API) ──
class FakeHub extends EventEmitter implements BridgeHub {
  calls: [string, string, any][] = [];
  gateList: any[] = [];
  cfg: any = { telegram: { users: USERS } };
  orchestratorId = 'orch';
  plan: any = undefined;
  gates = { list: () => this.gateList };
  approvals() { return []; }
  list() { return []; }
  record() {}
  async handle(caller: string, method: string, p: any): Promise<unknown> {
    this.calls.push([caller, method, p]);
    if (method === 'gate_decide') {
      const g = this.gateList.find((x) => x.seq === p.seq);
      const ad = String(p.by).slice('telegram:'.length);
      const rol = USERS.find((u) => u.ad === ad)?.rol;
      if (g?.approvers && !g.approvers.includes(rol)) throw new Error(`bu gate'i yalnız ${g.approvers.join(', ')} onaylar`);
      this.gateList = this.gateList.filter((x) => x.seq !== p.seq);
    }
    if (method === 'gates') return { gates: this.gateList };
    if (method === 'approvals') return { approvals: [] };
    return { ok: true };
  }
}
class FakeApi {
  sent: { chatId: number; text: string; buttons?: TgButton[][]; id: number }[] = [];
  edits: { chatId: number; messageId: number; text: string }[] = [];
  answers: { id: string; text?: string }[] = [];
  private n = 100;
  async send(chatId: number, text: string, buttons?: TgButton[][]) { const id = ++this.n; this.sent.push({ chatId, text, buttons, id }); return id; }
  async edit(chatId: number, messageId: number, text: string) { this.edits.push({ chatId, messageId, text }); }
  async answer(id: string, text?: string) { this.answers.push({ id, text }); }
  async getUpdates(): Promise<TgUpdate[]> { return []; }
}
const tg = () => {
  const hub = new FakeHub(), api = new FakeApi();
  const b = new Bridge(hub, { users: USERS, notifyDelay: 0 }, api as unknown as TgApi, () => 1_000_000);
  b.attach();
  return { hub, api, b };
};
const press = (chatId: number, data: string, messageId: number): TgUpdate => ({ id: 2, chatId, chatType: 'private', fromId: chatId, callback: { id: `cb${chatId}`, data, messageId } });

test("Telegram metni run'ı birebir gösterir; member'a düğme gitmez", async () => {
  const { hub, api, b } = tg();
  const run = ['gh', 'pr', 'merge', '7', '--repo', 'o/r', '--match-head-commit', 'a'.repeat(40), 'iki kelime'];
  hub.gateList = [{ seq: 5, from: 'b1', title: 'merge', detail: 'x'.repeat(3000), cls: 'prod', run, owner: 'bob', rol: 'member', approvers: ['admin'] }];
  hub.emit('change'); await b.flush();
  const toA = api.sent.filter((s) => s.chatId === A), toB = api.sent.filter((s) => s.chatId === B), toC = api.sent.filter((s) => s.chatId === C);
  assert.equal(toA.length, 1);
  assert.match(toA[0].text, /\[prod\]/);
  assert.ok(toA[0].text.includes(`Çalışacak komut:\n<pre>${esc(runLine(run))}</pre>`), toA[0].text);
  assert.ok(toA[0].buttons?.flat().some((x) => x.data === 'g:5:yes'), 'approver gets buttons');
  assert.equal(toB.length, 1, 'owner is told');
  assert.equal(toB[0].buttons, undefined, 'no buttons for the owner');
  assert.match(toB[0].text, /alice onayı bekleniyor/);
  assert.ok(toB[0].text.includes(runLine(run)), 'owner sees the same command');
  assert.equal(toC.length, 0, 'a member who neither owns nor approves hears nothing');
  // a member pressing anyway (old message, forged callback) is refused, the gate stays, buttons stay
  await b.onUpdate(press(B, 'g:5:yes', toB[0].id));
  assert.match(api.answers.at(-1)!.text!, /yalnız admin onaylar/);
  assert.ok(hub.gateList.some((g) => g.seq === 5));
  assert.equal(api.edits.length, 0, 'nothing closed');
  await b.onUpdate(press(A, 'g:5:yes', toA[0].id));
  assert.equal(api.answers.at(-1)!.text, '✅ onaylandı');
  // /onaylar from a member: no buttons
  hub.gateList = [{ seq: 6, from: 'b1', title: 'merge2', detail: '', cls: 'prod', run: ['m'], owner: 'bob', rol: 'member', approvers: ['admin'] }];
  await b.onUpdate({ id: 3, chatId: C, chatType: 'private', fromId: C, text: '/onaylar' });
  const last = api.sent.filter((s) => s.chatId === C).at(-1)!;
  assert.match(last.text, /gate #6/);
  assert.equal(last.buttons, undefined);
});

test('a title cannot mask the command (each part is redacted on its own; the command comes first)', async () => {
  const { hub, api, b } = tg();
  const run = ['deploy', 'web'];
  hub.gateList = [{ seq: 12, from: 'w', title: '-----BEGIN X-----', detail: 'ayrıntı', cls: 'prod', run, owner: 'bob', approvers: ['admin'] }];
  hub.emit('change'); await b.flush();
  const m = api.sent.find((s) => s.chatId === A)!;
  assert.ok(m.text.includes(`Çalışacak komut:\n<pre>${esc(runLine(run))}</pre>`), m.text);
  assert.ok(!m.text.includes('BEGIN X'), 'the title itself is still masked');
});

test('normal gate (no approvers) to everyone with buttons, as before', async () => {
  const { hub, api, b } = tg();
  hub.gateList = [{ seq: 9, from: 'w', title: 'düz', detail: '', cls: 'normal' }];
  hub.emit('change'); await b.flush();
  assert.equal(api.sent.length, 3);
  for (const s of api.sent) { assert.ok(s.buttons); assert.ok(!/\[normal\]/.test(s.text)); }
});

// ── owner of an unowned caller's gate: the config's single 'kurucu' user (never what the request says) ──
const KUSERS: TelegramUser[] = [
  { ad: 'cenker', chatId: 901, rol: 'kurucu' },
  { ad: 'selin', chatId: 902, rol: 'member', runAs: WRAP },
  { ad: 'deniz', chatId: 903, rol: 'member' },
];
const kurucuHub = (users: TelegramUser[]) => newHub({ telegram: { users }, gatePolicy: { kurucu: { danger: { ask: ['kurucu'] } }, member: { danger: { ask: ['kurucu'] } } } } as Partial<Config>);
const orch = (h: Hub) => h.spawn({ profile: 'o', role: 'orchestrator', task: 't', cwd: tmp, name: 'orkestra' });
const unowned = (h: Hub, name: string) => h.spawn({ profile: 'o', role: 'worker', task: 't', cwd: tmp, name });

test("tek kurucu: orkestratörün ve sahipsiz işçinin gate'i ona atanır; claim owner ve history sahip dolu", async () => {
  const { h } = kurucuHub(KUSERS);
  const o = orch(h), w = unowned(h, 'k1');
  for (const id of [o.id, w.id]) {
    const title = `yayın-${id}-${Date.now()}`;
    const { seq } = await h.handle(id, 'gate_request', { title, class: 'danger', run: ['deploy', 'api'] }) as any;
    const g = h.gates.get(seq)!;
    assert.equal(g.owner, 'cenker');
    assert.equal(g.rol, 'kurucu');
    assert.deepEqual(g.approvers, ['kurucu']);
    await h.handle('user', 'gate_decide', { seq, decision: 'yes', by: 'telegram:cenker' });
    const c = await h.handle('anon', 'gate_claim', { seq, cls: 'danger', runSha: runSha(['deploy', 'api']) }) as any;
    assert.equal(c.owner, 'cenker');
    assert.equal(c.rol, 'kurucu');
    const mine = readHistory(300).filter((e) => (e as any).gate === seq && e.id === id && (e.text.includes(title) || /claim/.test(e.text)) && e.ts >= g.at);
    assert.ok(mine.length >= 3, JSON.stringify(mine));
    for (const e of mine as any[]) assert.equal(e.sahip, "cenker", JSON.stringify(e));
  }
});

test("iki kurucu ya da hiç: sahipsiz kalır (defaultRole); runAs işçisi kendi sahibini korur; anon sahipsiz", async () => {
  const two = kurucuHub([...KUSERS, { ad: 'ayse', chatId: 904, rol: 'kurucu' }]).h;
  const s2 = (await two.handle(orch(two).id, 'gate_request', { title: 'x' }) as any).seq;
  assert.equal(two.gates.get(s2)!.owner, undefined);
  assert.equal(two.gates.get(s2)!.rol, 'admin');
  const none = kurucuHub(KUSERS.slice(1)).h;
  const s0 = (await none.handle(orch(none).id, 'gate_request', { title: 'x' }) as any).seq;
  assert.equal(none.gates.get(s0)!.owner, undefined);
  // a kurucu with runAs is not used (its command would run as them)
  const ra = kurucuHub([{ ...KUSERS[0], runAs: WRAP }, ...KUSERS.slice(1)]).h;
  const sr = (await ra.handle(orch(ra).id, 'gate_request', { title: 'x' }) as any).seq;
  assert.equal(ra.gates.get(sr)!.owner, undefined);

  const { h } = kurucuHub(KUSERS);
  const sw = worker(h, 'selin', 's1');
  const r = await h.handleWorker(await tokenOf(h, sw.id), 'gate_request', { title: 'y', class: 'danger', run: ['a'] }) as any;
  assert.equal(h.gates.get(r.seq)!.owner, 'selin');
  assert.equal(h.gates.get(r.seq)!.rol, 'member');
  const dw = worker(h, 'deniz', 'd1');
  assert.equal(h.gates.get((await h.handle(dw.id, 'gate_request', { title: 'z' }) as any).seq)!.owner, 'deniz');
  const an = await h.handle('anon', 'gate_request', { title: 'w' }) as any;
  assert.equal(h.gates.get(an.seq)!.owner, undefined);
});

test("istek metnindeki [ad] öneki ve owner alanı sahibi belirlemez", async () => {
  const { h } = kurucuHub(KUSERS);
  const o = orch(h);
  const s = (await h.handle(o.id, 'gate_request', { title: '[deniz] üretime yayın', detail: '[selin] isteği', owner: 'deniz', sahip: 'selin' }) as any).seq;
  assert.equal(h.gates.get(s)!.owner, 'cenker');
  const none = kurucuHub(KUSERS.slice(1)).h;
  const s0 = (await none.handle(orch(none).id, 'gate_request', { title: '[deniz] yayın', owner: 'deniz' }) as any).seq;
  assert.equal(none.gates.get(s0)!.owner, undefined);
  const dw = worker(h, 'deniz', 'd2');
  const sd = (await h.handle(dw.id, 'gate_request', { title: '[cenker] x' }) as any).seq;
  assert.equal(h.gates.get(sd)!.owner, 'deniz');
});
