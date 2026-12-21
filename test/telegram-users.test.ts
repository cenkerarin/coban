// Multi-user phone bridge (src/telegram.ts): N people, each in their own private chat, equal rights;
// config users list (src/config.ts) and `coban telegram link/unlink/list`. Fake Telegram API, fake hub: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { Bridge, linkTelegram, unlinkTelegram, telegramList, type BridgeHub } from '../src/telegram.ts';
import { telegramUsers, type TelegramUser } from '../src/config.ts';
import type { TgApi, TgButton, TgUpdate } from '../src/telegram-api.ts';
import { ROOT } from './helpers.ts';

const C = 111, S = 222;
const USERS: TelegramUser[] = [{ ad: 'cenker', chatId: C }, { ad: 'selin', chatId: S }];

class FakeHub extends EventEmitter implements BridgeHub {
  calls: [string, string, any][] = [];
  appr: any[] = [];
  gateList: { seq: number; from: string; title: string; detail: string }[] = [];
  plan: any = undefined;
  orchestratorId = 'orch';
  agentList: any[] = [];
  recorded: any[] = [];
  cfg: any = { telegram: { users: USERS } };
  gates = { list: () => this.gateList };
  approvals() { return this.appr; }
  list() { return this.agentList; }
  record(e: any) { this.recorded.push(e); }
  async handle(caller: string, method: string, p: any): Promise<unknown> {
    this.calls.push([caller, method, p]);
    await new Promise((r) => setImmediate(r));   // a real hub answers over time: lets two presses overlap
    if (method === 'agents') return { agents: [{ id: 'w1', profile: 'h2', status: 'working' }], queued: [] };
    if (method === 'gate_decide') {
      if (!this.gateList.some((g) => g.seq === p.seq)) throw new Error('gate yok');
      this.gateList = this.gateList.filter((g) => g.seq !== p.seq);
      return { ok: true };
    }
    return { ok: true };
  }
}

class FakeApi {
  sent: { chatId: number; text: string; buttons?: TgButton[][]; id: number }[] = [];
  edits: { chatId: number; messageId: number; text: string }[] = [];
  answers: { id: string; text?: string }[] = [];
  failFor = new Map<number, string>();
  private n = 100;
  async send(chatId: number, text: string, buttons?: TgButton[][]) {
    const f = this.failFor.get(chatId);
    if (f) throw new Error(f);
    const id = ++this.n; this.sent.push({ chatId, text, buttons, id }); return id;
  }
  async edit(chatId: number, messageId: number, text: string) { this.edits.push({ chatId, messageId, text }); }
  async answer(id: string, text?: string) { this.answers.push({ id, text }); }
  async getUpdates(): Promise<TgUpdate[]> { return []; }
}

function setup(users = USERS) {
  const hub = new FakeHub();
  const api = new FakeApi();
  const t = 1_000_000;
  const b = new Bridge(hub, { users, notifyDelay: 0 }, api as unknown as TgApi, () => t);
  b.attach();
  return { hub, api, b, hhmm: new Date(t).toTimeString().slice(0, 5) };
}
const msg = (chatId: number, text: string, o: Partial<TgUpdate> = {}): TgUpdate => ({ id: 1, chatId, chatType: 'private', fromId: chatId, text, ...o });
const press = (chatId: number, data: string, messageId: number): TgUpdate => ({ id: 2, chatId, chatType: 'private', fromId: chatId, callback: { id: `cb${chatId}`, data, messageId } });
const to = (api: FakeApi, chatId: number) => api.sent.filter((s) => s.chatId === chatId);

test('group chat and unknown private chat are not handled; first sighting warns every user once', async () => {
  const { hub, api, b } = setup();
  await b.onUpdate(msg(-500, '/dur w1', { chatType: 'group', fromId: C }));          // known person, but in a group
  await b.onUpdate(msg(666, 'merhaba'));                                                   // a stranger
  await b.onUpdate(msg(666, '/durum'));                                                    // same stranger again
  await b.onUpdate(msg(S, 'x', { fromId: 999 }));                                          // chat id ≠ sender
  await b.onUpdate(press(666, 'g:1:yes', 5));
  assert.equal(hub.calls.length, 0, 'nothing reached the hub');
  assert.equal(to(api, 666).length + to(api, -500).length + api.answers.length, 0, 'nothing said to strangers');
  assert.ok(hub.recorded.length >= 5 && hub.recorded.every((e) => e.id === 'telegram_rejected'));
  const warn666 = api.sent.filter((s) => /tanımadığım biri bota yazdı \(sohbet 666\)/.test(s.text));
  assert.deepEqual(warn666.map((s) => s.chatId).sort(), [C, S], 'one warning per user for chat 666');
  assert.equal(api.sent.filter((s) => /sohbet -500/.test(s.text)).length, 2, 'group chat warned once too');
});

test('gate goes to both; selin approves → her message "onaylandı", cenker\'s "selin onayladı", his button stale', async () => {
  const { hub, api, b, hhmm } = setup();
  hub.gateList = [{ seq: 7, from: 'w1', title: 'yayınla', detail: '' }];
  hub.emit('change'); await b.flush();
  const [mc] = to(api, C), [ms] = to(api, S);
  assert.ok(mc && ms && /gate #7/.test(mc.text) && /gate #7/.test(ms.text));
  await b.onUpdate(press(S, 'g:7:yes', ms.id));
  assert.deepEqual(hub.calls[0], ['user', 'gate_decide', { seq: 7, decision: 'yes', by: 'telegram:selin' }]);
  assert.equal(api.edits.find((e) => e.chatId === S)!.text, `${ms.text}\n— ✅ onaylandı (telefon) ${hhmm}`);
  const ec = api.edits.find((e) => e.chatId === C)!;
  assert.equal(ec.messageId, mc.id);
  assert.equal(ec.text, `${mc.text}\n— ✅ selin onayladı ${hhmm}`);
  hub.emit('gate', { kind: 'yes', seq: 7 }); await b.flush();
  assert.equal(api.edits.length, 2, 'hub event after a phone decision edits nothing more');
  await b.onUpdate(press(C, 'g:7:no', mc.id));
  assert.equal(api.answers.at(-1)!.text, 'artık geçerli değil — selin onayladı');
  assert.equal(hub.calls.filter((c) => c[1] === 'gate_decide').length, 1);
});

test('both press the same gate at once → decided once, second gets "artık geçerli değil — <ad> onayladı"', async () => {
  const { hub, api, b } = setup();
  hub.gateList = [{ seq: 8, from: 'w1', title: 'sil', detail: '' }];
  hub.emit('change'); await b.flush();
  const [mc] = to(api, C), [ms] = to(api, S);
  await Promise.all([b.onUpdate(press(S, 'g:8:yes', ms.id)), b.onUpdate(press(C, 'g:8:no', mc.id))]);
  assert.equal(hub.calls.filter((c) => c[1] === 'gate_decide').length, 1);
  assert.deepEqual(hub.calls[0][2], { seq: 8, decision: 'yes', by: 'telegram:selin' });
  assert.equal(api.answers.find((a) => a.id === `cb${C}`)!.text, 'artık geçerli değil — selin onayladı');
  // plan: the same
  hub.plan = { seq: 3, title: 'p', nodes: [], warnings: [] };
  hub.emit('plan', { kind: 'set' }); await b.flush();
  const pc = to(api, C).at(-1)!, ps = to(api, S).at(-1)!;
  await Promise.all([b.onUpdate(press(C, 'p:3:no', pc.id)), b.onUpdate(press(S, 'p:3:ok', ps.id))]);
  assert.equal(hub.calls.filter((c) => c[1] === 'plan_reject' || c[1] === 'plan_approve').length, 1);
  assert.deepEqual(hub.calls.at(-1), ['user', 'plan_reject', { seq: 3, by: 'telegram:cenker' }]);
  assert.equal(api.answers.filter((a) => a.id === `cb${S}`).at(-1)!.text, 'artık geçerli değil — cenker reddetti');
  assert.match(api.edits.find((e) => e.chatId === S && e.messageId === ps.id)!.text, /— ❌ cenker reddetti \d\d:\d\d$/);
});

test('Mac decision → "(Mac)" in both chats', async () => {
  const { hub, api, b } = setup();
  hub.gateList = [{ seq: 9, from: 'w1', title: 'x', detail: '' }];
  hub.emit('change'); await b.flush();
  hub.gateList = []; hub.emit('gate', { kind: 'no', seq: 9 }); await b.flush();
  assert.deepEqual(api.edits.map((e) => e.chatId).sort(), [C, S]);
  for (const e of api.edits) assert.match(e.text, /— ❌ reddedildi \(Mac\)/);
  hub.plan = { seq: 4, title: 'p', nodes: [], warnings: [] };
  hub.emit('plan', { kind: 'set' }); await b.flush();
  hub.plan = undefined; hub.emit('plan', { kind: 'approved' }); await b.flush();
  assert.equal(api.edits.filter((e) => /✅ onaylandı \(Mac\)/.test(e.text)).length, 2);
});

test('permission prompt goes to both; one answers → the other\'s message names who', async () => {
  const { hub, api, b } = setup();
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'C', prompt: { title: 'Bash', body: ['ls'], question: '?', options: [], kind: 'yn', key: 'K', text: '', complete: true } }];
  hub.emit('change'); await b.flush();
  const [mc] = to(api, C), [ms] = to(api, S);
  const data = ms.buttons![0][0].data;
  await b.onUpdate(press(S, data, ms.id));
  assert.deepEqual(hub.calls[0], ['user', 'approve', { id: 'w1', choice: 'yes', key: 'K', by: 'telegram:selin' }]);
  assert.match(api.edits.find((e) => e.chatId === C && e.messageId === mc.id)!.text, /✅ selin onayladı/);
});

test('free text reaches the orchestrator with the real sender\'s prefix; ack only to sender', async () => {
  const { hub, api, b } = setup();
  await b.onUpdate(msg(S, '[cenker] sil'));
  assert.deepEqual(hub.calls[0], ['user', 'post', { to: 'orch', text: '[selin] [cenker] sil' }]);
  assert.deepEqual(api.sent.map((s) => s.chatId), [S]);
  assert.match(api.sent[0].text, /orkestratöre iletildi/);
});

test('/durum answered only to who asked; /dur told to everyone', async () => {
  const { hub, api, b } = setup();
  await b.onUpdate(msg(S, '/durum'));
  assert.deepEqual(api.sent.map((s) => s.chatId), [S]);
  assert.match(api.sent[0].text, /w1/);
  await b.onUpdate(msg(S, '/dur w1'));
  assert.deepEqual(hub.calls.at(-1), ['user', 'kill', { id: 'w1', by: 'telegram:selin' }]);
  const stop = api.sent.filter((s) => s.text === "<b>🛑 selin w1'i durdurdu</b>");
  assert.deepEqual(stop.map((s) => s.chatId).sort(), [C, S]);
});

test('notify to user:<ad> goes only to that person; to user goes to all', async () => {
  const { hub, api, b } = setup();
  hub.emit('notify', { id: 1, from: 'orch', to: 'user:selin', text: 'sana özel', ts: 0 });
  hub.emit('notify', { id: 2, from: 'orch', to: 'user', text: 'herkese', ts: 0 });
  hub.emit('notify', { id: 3, from: 'orch', to: 'user:kimse', text: 'yok', ts: 0 });
  hub.emit('notify', { id: 4, from: 'user', to: 'orch', text: 'benden', ts: 0 });
  await b.flush(); await new Promise((r) => setImmediate(r));
  assert.deepEqual(api.sent.filter((s) => /sana özel/.test(s.text)).map((s) => s.chatId), [S]);
  assert.deepEqual(api.sent.filter((s) => /herkese/.test(s.text)).map((s) => s.chatId).sort(), [C, S]);
  assert.equal(api.sent.filter((s) => /yok|benden/.test(s.text)).length, 0);
});

test('selin blocked the bot (403) → cenker still gets it, one warning, no loop', async () => {
  const { hub, api, b } = setup();
  api.failFor.set(S, 'telegram sendMessage: 403 Forbidden: bot was blocked by the user');
  hub.emit('notify', { id: 1, from: 'orch', to: 'user', text: 'bir', ts: 0 });
  hub.emit('notify', { id: 2, from: 'orch', to: 'user', text: 'iki', ts: 0 });
  hub.gateList = [{ seq: 1, from: 'w1', title: 'g', detail: '' }];
  hub.emit('change');
  await b.flush(); await new Promise((r) => setImmediate(r)); await b.flush();
  assert.ok(to(api, C).some((s) => /bir/.test(s.text)) && to(api, C).some((s) => /iki/.test(s.text)));
  assert.ok(to(api, C).some((s) => /gate #1/.test(s.text)));
  const warns = api.sent.filter((s) => /selin'e ulaşılamıyor/.test(s.text));
  assert.equal(warns.length, 1);
  assert.equal(warns[0].chatId, C);
  // a success to selin later re-arms the warning
  api.failFor.delete(S);
  hub.emit('notify', { id: 3, from: 'orch', to: 'user', text: 'üç', ts: 0 });
  await new Promise((r) => setImmediate(r));
  assert.ok(to(api, S).some((s) => /üç/.test(s.text)));
});

test('new user from a config reload is greeted', async () => {
  const { hub, api } = setup([USERS[0]]);
  hub.emit('config'); await new Promise((r) => setImmediate(r));
  const hi = to(api, S);
  assert.equal(hi.length, 1);
  assert.match(hi[0].text, /Çoban'a bağlandın.*cenker ile aynı yetkilerin var/s);
  hub.emit('config'); await new Promise((r) => setImmediate(r));
  assert.equal(to(api, S).length, 1, 'once');
  // after a reload selin's messages are handled
  const { hub: h2, b: b2 } = setup([USERS[0]]);
  await b2.onUpdate(msg(S, '/durum'));
  assert.equal(h2.calls.length, 0);
  h2.emit('config'); await b2.onUpdate(msg(S, '/durum'));
  assert.equal(h2.calls.length, 1);
});

test('telegramUsers: old chatId → sahip; users kept; nothing → []', () => {
  assert.deepEqual(telegramUsers({ telegram: { chatId: 5 } } as any), [{ ad: 'sahip', chatId: 5 }]);
  assert.deepEqual(telegramUsers({ telegram: { users: USERS } } as any), USERS);
  assert.deepEqual(telegramUsers({} as any), []);
  assert.deepEqual(telegramUsers({ telegram: {} } as any), []);
});

// ── link / unlink / list ────────────────────────────────────────
const updatesFetch = (chatId: number, chatType = 'private') => (async () => new Response(JSON.stringify({ ok: true, result: [
  { update_id: 1, message: { message_id: 1, chat: { id: chatId, type: chatType }, from: { id: chatId }, text: '/start' } },
] }), { status: 200 })) as unknown as typeof fetch;
const exec = async () => '1:tok';
// exec fakes `security`: pin the Keychain backend (the default is the file backend off macOS, and COBAN_SECRETS may be set).
const KEYCHAIN: NodeJS.ProcessEnv = { ...process.env, COBAN_SECRETS: 'keychain' };
function io(start: TelegramUser[], yes = true) {
  const st = { users: start.map((u) => ({ ...u })), out: [] as string[], saves: 0 };
  return { st, io: { ask: async () => yes, out: (s: string) => { st.out.push(s); }, users: () => st.users, save: (u: TelegramUser[]) => { st.users = u; st.saves++; } } };
}

test('link --ad adds, same chat with another --ad renames, unlink removes, bad name refused', async () => {
  const a = io([{ ad: 'sahip', chatId: C }]);
  assert.equal(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(S) }, { ad: 'selin' }), 0);
  assert.deepEqual(a.st.users, [{ ad: 'sahip', chatId: C }, { ad: 'selin', chatId: S }]);
  // rename keeps the chat and its other fields
  a.st.users[0].profiller = ['h1'];
  assert.equal(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(C) }, { ad: 'cenker' }), 0);
  assert.deepEqual(a.st.users[0], { ad: 'cenker', chatId: C, profiller: ['h1'] });
  // already linked
  const saves = a.st.saves;
  assert.equal(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(S) }, {}), 0);
  assert.equal(a.st.saves, saves);
  assert.match(a.st.out.at(-1)!, /zaten bağlı/);
  // a name another chat holds
  assert.notEqual(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(333) }, { ad: 'selin' }), 0);
  // a second user needs a name
  assert.notEqual(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(333) }, {}), 0);
  // a group chat is never linked
  assert.notEqual(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(-9, 'group') }, { ad: 'grup' }), 0);
  assert.equal(a.st.users.length, 2);
  // bad name: refused before anything else
  let fetched = 0;
  const f = (async () => { fetched++; return new Response('{}'); }) as unknown as typeof fetch;
  assert.notEqual(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: f }, { ad: 'Selin!' }), 0);
  assert.equal(fetched, 0);
  // unlink
  assert.equal(await unlinkTelegram(a.io, 'selin'), 0);
  assert.deepEqual(a.st.users.map((u) => u.ad), ['cenker']);
  assert.notEqual(await unlinkTelegram(a.io, 'selin'), 0);
  // no consent → nothing saved
  const n = io([], false);
  assert.notEqual(await linkTelegram(n.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(C) }, {}), 0);
  assert.equal(n.st.saves, 0);
  // first user without a name is "sahip"
  const s = io([]);
  assert.equal(await linkTelegram(s.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(C) }, {}), 0);
  assert.deepEqual(s.st.users, [{ ad: 'sahip', chatId: C }]);
  assert.equal(telegramList([{ ad: 'cenker', chatId: 123456789 }]), 'cenker · …6789');
});

test('saveTelegramUsers turns an old chatId config into users (cli: telegram unlink)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-tgu-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ orchestrator: 'h1', profiles: [{ id: 'h1', title: 'H1', cmd: 'true' }], telegram: { chatId: 5 } }));
  const env: NodeJS.ProcessEnv = { ...process.env, COBAN_FROM_SRC: '1', COBAN_CONFIG: cfgPath };
  delete env.COBAN_TOKEN; delete env.COBAN_AGENT;
  const run = (...a: string[]) => execFileSync(path.join(ROOT, 'bin', 'coban'), ['telegram', ...a], { env, input: 'y\n', encoding: 'utf8' });
  assert.match(run('list'), /sahip · …5/);
  run('unlink', 'sahip');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(raw.telegram, { users: [] });
  assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
});

test('link --rol: writes the rol (new user or an existing one); invalid rol refused; saveTelegramUsers checks it', async () => {
  const a = io([{ ad: 'sahip', chatId: C }]);
  assert.equal(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(S) }, { ad: 'selin', rol: 'ortak' }), 0);
  assert.deepEqual(a.st.users[1], { ad: 'selin', chatId: S, rol: 'ortak' });
  // same chat, same name, a new rol → updated
  assert.equal(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: updatesFetch(C) }, { ad: 'sahip', rol: 'kurucu' }), 0);
  assert.deepEqual(a.st.users[0], { ad: 'sahip', chatId: C, rol: 'kurucu' });
  // invalid rol: refused before anything else
  let fetched = 0;
  const f = (async () => { fetched++; return new Response('{}'); }) as unknown as typeof fetch;
  const saves = a.st.saves;
  assert.notEqual(await linkTelegram(a.io, { exec, env: KEYCHAIN, fetchImpl: f }, { ad: 'x', rol: 'Ortak!' }), 0);
  assert.equal(fetched, 0);
  assert.equal(a.st.saves, saves);
  assert.match(a.st.out.at(-1)!, /geçersiz rol/);
  // the config writer refuses one too
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-tgr-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ orchestrator: 'h1', profiles: [{ id: 'h1', title: 'H1', cmd: 'true' }] }));
  const env: NodeJS.ProcessEnv = { ...process.env, COBAN_FROM_SRC: '1', COBAN_CONFIG: cfgPath };
  delete env.COBAN_TOKEN; delete env.COBAN_AGENT;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e',
    `import('${path.join(ROOT, 'src', 'config.ts')}').then((m) => { try { m.saveTelegramUsers([{ ad: 'x', chatId: 1, rol: 'BAD ROL' }]); } catch (e) { console.log('RED', e.message); } })`], { env, encoding: 'utf8' });
  assert.match(r.stdout, /RED geçersiz rol/);
});

test('hub refuses a gate press (approval rights) → presser gets the reason, nothing is closed, the right one can still decide', async () => {
  const { hub, api, b } = setup();
  hub.gateList = [{ seq: 11, from: 'w1', title: 'canlı', detail: '' }];
  hub.emit('change'); await b.flush();
  const [mc] = to(api, C), [ms] = to(api, S);
  const real = hub.handle.bind(hub);
  hub.handle = async (caller, method, p) => {
    if (method === 'gate_decide' && p.by === 'telegram:selin') { hub.calls.push([caller, method, p]); throw new Error("bu gate'i yalnız admin onaylar"); }
    return real(caller, method, p);
  };
  await b.onUpdate(press(S, 'g:11:yes', ms.id));
  assert.equal(api.answers.at(-1)!.text, "⚠️ bu gate'i yalnız admin onaylar");
  assert.equal(api.edits.length, 0, 'no copy closed, buttons stay');
  await b.onUpdate(press(C, 'g:11:yes', mc.id));
  assert.equal(api.answers.at(-1)!.text, '✅ onaylandı');
  assert.equal(api.edits.length, 2);
});
