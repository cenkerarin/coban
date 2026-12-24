// Phone bridge core (src/telegram.ts) against a fake hub and a fake Telegram API; secret redaction (src/redact.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Bridge, phoneAllowed, type BridgeHub } from '../src/telegram.ts';
import { redact } from '../src/redact.ts';
import type { TgApi, TgButton, TgUpdate } from '../src/telegram-api.ts';

const CHAT = 777;
const h8 = (k: string) => createHash('sha1').update(k).digest('hex').slice(0, 8);
const GHP = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

class FakeHub extends EventEmitter implements BridgeHub {
  calls: [string, string, any][] = [];
  appr: any[] = [];
  gateList: { seq: number; from: string; title: string; detail: string; at: number }[] = [];
  plan: any = undefined;
  orchestratorId = 'orch';
  agentList: any[] = [];
  recorded: any[] = [];
  gates = { list: () => this.gateList };
  approvals() { return this.appr; }
  list() { return this.agentList; }
  record(e: any) { this.recorded.push(e); }
  async handle(caller: string, method: string, p: any): Promise<unknown> {
    this.calls.push([caller, method, p]);
    if (method === 'agents') return { agents: [{ id: 'w1', profile: 'h2', status: 'working', task: 'iş' }], queued: [] };
    if (method === 'gate_decide') { this.gateList = this.gateList.filter((g) => g.seq !== p.seq); return { ok: true }; }
    if (method === 'approve') return { picked: 'y' };
    if (method === 'approve_option') return { picked: 'option' };
    if (method === 'read') return { id: p.id, status: 'working', screen: `ekran ${GHP}` };
    return { ok: true };
  }
}

class FakeApi {
  sent: { chatId: number; text: string; buttons?: TgButton[][]; id: number }[] = [];
  edits: { chatId: number; messageId: number; text: string; clearButtons?: boolean }[] = [];
  answers: { id: string; text?: string }[] = [];
  private n = 100;
  async send(chatId: number, text: string, buttons?: TgButton[][]) { const id = ++this.n; this.sent.push({ chatId, text, buttons, id }); return id; }
  async edit(chatId: number, messageId: number, text: string, clearButtons?: boolean) { this.edits.push({ chatId, messageId, text, clearButtons }); }
  async answer(id: string, text?: string) { this.answers.push({ id, text }); }
  async getUpdates(): Promise<TgUpdate[]> { return []; }
}

function setup(notifyDelay = 0) {
  const hub = new FakeHub();
  const api = new FakeApi();
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const b = new Bridge(hub, { users: [{ ad: 'sahip', chatId: CHAT }], notifyDelay }, api as unknown as TgApi, clock.now);
  b.attach();
  return { hub, api, b, clock };
}

const prompt = (key: string, body = 'rm -rf build') => ({ title: 'Bash command', body: [body], question: 'Do you want to proceed?', options: [], kind: 'yn', key, text: '', complete: true });
const cb = (data: string, messageId: number, chatId = CHAT): TgUpdate => ({ id: 1, chatId, chatType: 'private', fromId: chatId, callback: { id: 'cb' + messageId, data, messageId } });
const txt = (id: number, text: string, chatId = CHAT): TgUpdate => ({ id, chatId, chatType: 'private', fromId: chatId, text });

test('redact masks JWT, PEM, provider prefixes and long base64; keeps ordinary text', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----';
  const s = redact(`a ${JWT} b ${pem} c sk-ant-api03-abcdefghijklmnop d ${GHP} e xoxb-1234567890-abcdef f ${'Ab1'.repeat(15)} g`);
  for (const bad of [JWT, 'MIGTAgEAMBMG', 'sk-ant', GHP, 'xoxb-', 'Ab1Ab1Ab1']) assert.ok(!s.includes(bad), `${bad} in ${s}`);
  assert.match(s, /‹gizli›/);
  const plain = 'git commit 2821d8b0c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6 /Users/x/coban-tg/node_modules/typescript ok';
  assert.equal(redact(plain), plain);
});

test('gate opened → one message with two buttons', async () => {
  const { hub, api, b } = setup();
  hub.gateList = [{ seq: 7, from: 'w1', title: 'App Store’a gönder', detail: 'sürüm 1.2', at: 0 }];
  hub.emit('gate', { kind: 'open', seq: 7 });
  hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 1);
  assert.match(api.sent[0].text, /gate #7/);
  assert.match(api.sent[0].text, /App Store/);
  assert.deepEqual(api.sent[0].buttons![0].map((x) => x.data), ['g:7:yes', 'g:7:no']);
  assert.equal(api.sent[0].chatId, CHAT);
});

test('same prompt sent once', async () => {
  const { hub, api, b } = setup();
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K1') }];
  for (let i = 0; i < 10; i++) hub.emit('change');
  await b.flush();
  for (let i = 0; i < 10; i++) hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 1);
  assert.deepEqual(api.sent[0].buttons![0].map((x) => x.data), [`a:w1:${h8('K1')}:yes`, `a:w1:${h8('K1')}:no`]);
  // a new question from the same agent is a new event
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K2') }];
  hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 2);
});

test('blocked under notifyDelay not sent', async () => {
  const { hub, api, b, clock } = setup(20);
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K1') }];
  hub.emit('change');
  await b.flush();
  clock.advance(19_000);
  hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 0);
  clock.advance(2_000);
  hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 1);
  // answered quickly (gone before the delay) → never sent
  hub.appr = [{ id: 'w2', profile: 'h2', title: 'Claude 2', prompt: prompt('K9') }];
  hub.emit('change'); await b.flush();
  hub.appr = [];
  hub.emit('change'); await b.flush();
  clock.advance(60_000);
  hub.emit('change'); await b.flush();
  assert.equal(api.sent.length, 1);
  b.detach();
});

test('stale approval button rejected', async () => {
  const { hub, api, b } = setup();
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K1') }];
  hub.emit('change'); await b.flush();
  const msg = api.sent[0];
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K2', 'git push --force') }];
  await b.onUpdate(cb(`a:w1:${h8('K1')}:yes`, msg.id));
  assert.ok(!hub.calls.some((c) => c[1] === 'approve'), 'old button must not answer the new question');
  assert.match(api.answers[0].text!, /geçerli değil/);
  // already answered (no question any more) → stale too
  hub.appr = [];
  await b.onUpdate(cb(`a:w1:${h8('K2')}:yes`, msg.id));
  assert.ok(!hub.calls.some((c) => c[1] === 'approve'));
  assert.match(api.answers[1].text!, /geçerli değil/);
  // a decided gate's button
  await b.onUpdate(cb('g:99:yes', msg.id));
  assert.ok(!hub.calls.some((c) => c[1] === 'gate_decide'));
  assert.match(api.answers[2].text!, /geçerli değil/);
  // a replaced plan's button
  hub.plan = { seq: 5, title: 'yeni', nodes: [], warnings: [] };
  await b.onUpdate(cb('p:4:ok', msg.id));
  assert.ok(!hub.calls.some((c) => c[1] === 'plan_approve'));
  assert.match(api.answers[3].text!, /geçerli değil/);
});

test('current approval button answers with the prompt key', async () => {
  const { hub, api, b } = setup();
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K1') }];
  hub.emit('change'); await b.flush();
  await b.onUpdate(cb(`a:w1:${h8('K1')}:no`, api.sent[0].id));
  const c = hub.calls.find((x) => x[1] === 'approve')!;
  assert.deepEqual(c, ['user', 'approve', { id: 'w1', choice: 'no', key: 'K1', by: 'telegram:sahip' }]);
});

test('approve always never sent from phone', async () => {
  const { hub, api, b } = setup();
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K1') }];
  hub.emit('change'); await b.flush();
  assert.ok(!api.sent[0].buttons!.flat().some((x) => /always/.test(x.data)), 'no "always" button');
  await b.onUpdate(cb(`a:w1:${h8('K1')}:always`, api.sent[0].id));
  assert.ok(!hub.calls.some((c) => c[1] === 'approve'));
  assert.equal(api.answers.length, 1);
  assert.equal(phoneAllowed('approve', { id: 'w1', choice: 'always' }), false);
  assert.equal(phoneAllowed('approve', { id: 'w1' }), false, 'missing choice is not yes/no');
  assert.equal(phoneAllowed('approve', { id: 'w1', choice: 'yes' }), true);
});

test('foreign chat ignored', async () => {
  const { hub, api, b } = setup();
  hub.gateList = [{ seq: 7, from: 'w1', title: 'gönder', detail: '', at: 0 }];
  const rejected: any[] = [];
  b.on('rejected', (x) => rejected.push(x));
  await b.onUpdate(txt(1, '/dur w1', 666));
  await b.onUpdate(cb('g:7:yes', 5, 666));
  await b.onUpdate(txt(2, 'merhaba orkestra', 666));
  assert.equal(hub.calls.length, 0);
  assert.equal(api.sent.filter((s) => s.chatId !== CHAT).length + api.edits.length + api.answers.length, 0, 'nothing said to the stranger');
  assert.equal(api.sent.length, 1, 'the user is told once');
  assert.match(api.sent[0].text, /tanımadığım biri bota yazdı \(sohbet 666\)/);
  assert.equal(rejected.length, 3);
  assert.ok(hub.recorded.length >= 1 && hub.recorded.every((e) => /telegram_rejected/.test(e.text + e.id)));
});

test('disallowed method blocked', async () => {
  const { hub, b } = setup();
  for (const m of ['rule_add', 'rule_rm', 'agent_token', 'spawn', 'key', 'merge', 'plan_set', 'history']) {
    assert.equal(phoneAllowed(m, {}), false, m);
    await assert.rejects(b.call(m, { match: '.*' }), /izin|telefondan/);
  }
  assert.equal(hub.calls.length, 0);
  for (const m of ['gate_decide', 'plan_approve', 'plan_reject', 'post', 'read', 'agents', 'cost', 'kill', 'gates', 'approvals', 'plan_show']) assert.equal(phoneAllowed(m, {}), true, m);
});

test('screen text redacted before send', async () => {
  const { hub, api, b } = setup();
  hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude 2', prompt: prompt('K1', `curl -H "Authorization: Bearer ${JWT}" -d token=${GHP}`) }];
  hub.emit('change'); await b.flush();
  await b.onUpdate(txt(3, '/oku w1'));
  hub.emit('notify', { id: 9, from: 'orch', to: 'user', text: `anahtar: ${GHP}`, ts: 0 });
  await b.flush();
  assert.equal(api.sent.length, 3);
  for (const s of api.sent) {
    assert.ok(!s.text.includes(GHP) && !s.text.includes('ghp_'), s.text);
    assert.ok(!s.text.includes(JWT) && !s.text.includes('eyJhbGci'), s.text);
  }
  assert.ok(hub.calls.some((c) => c[1] === 'read' && c[2].lines === 30));
  // long text is cut at 1500 characters
  hub.emit('notify', { id: 10, from: 'orch', to: 'user', text: 'x '.repeat(2000), ts: 0 });
  await b.flush();
  assert.ok(api.sent.at(-1)!.text.length <= 1500);
});

test('free text goes to orchestrator', async () => {
  const { hub, api, b } = setup();
  await b.onUpdate(txt(4, 'login sayfasına şifremi unuttum ekle'));
  assert.deepEqual(hub.calls[0], ['user', 'post', { to: 'orch', text: '[sahip] login sayfasına şifremi unuttum ekle' }]);
  assert.match(api.sent[0].text, /orkestratöre iletildi/);
  // commands
  await b.onUpdate(txt(5, '/durum'));
  assert.equal(hub.calls[1][1], 'agents');
  assert.match(api.sent[1].text, /w1/);
  await b.onUpdate(txt(6, '/dur w1'));
  assert.deepEqual(hub.calls[2], ['user', 'kill', { id: 'w1', by: 'telegram:sahip' }]);
  await b.onUpdate(txt(7, '/maliyet'));
  assert.equal(hub.calls[3][1], 'cost');
  // no orchestrator → told so, nothing posted
  hub.orchestratorId = '';
  await b.onUpdate(txt(8, 'merhaba'));
  assert.equal(hub.calls.length, 4);
  assert.match(api.sent.at(-1)!.text, /orkestratör açık değil; mesaj iletilmedi/);
  assert.doesNotMatch(api.sent.at(-1)!.text, /Mac/, 'makineye bağlı metin yok');
});

test('decision edits message', async () => {
  const { hub, api, b, clock } = setup();
  hub.gateList = [{ seq: 7, from: 'w1', title: 'gönder', detail: '', at: 0 }];
  hub.emit('change'); await b.flush();
  const msg = api.sent[0];
  await b.onUpdate(cb('g:7:yes', msg.id));
  assert.deepEqual(hub.calls[0], ['user', 'gate_decide', { seq: 7, decision: 'yes', by: 'telegram:sahip' }]);
  const hhmm = new Date(clock.now()).toTimeString().slice(0, 5);
  assert.equal(api.edits[0].messageId, msg.id);
  assert.equal(api.edits[0].text, `${msg.text}\n— ✅ onaylandı (telefon) ${hhmm}`);
  assert.equal(api.answers.length, 1);
  // plan rejected from the phone
  hub.plan = { seq: 3, title: 'login', nodes: [{ id: 'a', profile: 'h2', task: 't' }], warnings: [] };
  hub.emit('plan', { kind: 'set' }); await b.flush();
  const pm = api.sent.at(-1)!;
  assert.deepEqual(pm.buttons![0].map((x) => x.data), ['p:3:ok', 'p:3:no']);
  await b.onUpdate(cb('p:3:no', pm.id));
  assert.deepEqual(hub.calls.at(-1), ['user', 'plan_reject', { seq: 3, by: 'telegram:sahip' }]);
  assert.equal(api.edits.at(-1)!.text, `${pm.text}\n— ❌ reddedildi (telefon) ${hhmm}`);
});

test('gate decided on Mac edits phone message and removes buttons', async () => {
  const { hub, api, b, clock } = setup();
  hub.gateList = [{ seq: 21, from: 'w1', title: 'deploy', detail: '', at: 0 }]; hub.emit('change'); await b.flush();
  const msg = api.sent[0]; hub.gateList = []; hub.emit('gate', { kind: 'yes', seq: 21 }); await b.flush();
  assert.match(api.edits[0].text, /— ✅ onaylandı \(Mac\)/);
  assert.equal(api.edits[0].clearButtons, true);
});

test('plan approved on Mac closes phone message', async () => {
  const { hub, api, b } = setup(); hub.plan = { seq: 3, title: 'plan', nodes: [], warnings: [] };
  hub.emit('plan', { kind: 'set' }); await b.flush(); hub.plan = undefined;
  hub.emit('plan', { kind: 'approved' }); await b.flush();
  assert.match(api.edits[0].text, /— ✅ onaylandı \(Mac\)/); assert.equal(api.edits[0].clearButtons, true);
});

test('permission answered on Mac closes phone message', async () => {
  const { hub, api, b } = setup(); hub.appr = [{ id: 'w1', profile: 'h2', title: 'Claude', prompt: prompt('K1') }];
  hub.emit('change'); await b.flush(); hub.appr = []; hub.emit('change'); await b.flush();
  assert.match(api.edits[0].text, /— ⏹ artık geçerli değil/); assert.equal(api.edits[0].clearButtons, true);
});

test('gate timeout marks message expired', async () => {
  const { hub, api, b } = setup(); hub.gateList = [{ seq: 22, from: 'w1', title: 'wait', detail: '', at: 0 }];
  hub.emit('change'); await b.flush(); hub.emit('gate', { kind: 'timeout', seq: 22 });
  assert.match(api.edits[0].text, /— ⌛ zaman aşımı/); assert.equal(api.edits[0].clearButtons, true);
});

test('phone decision edits once, not again on hub event', async () => {
  const { hub, api, b } = setup(); hub.gateList = [{ seq: 23, from: 'w1', title: 'once', detail: '', at: 0 }];
  hub.emit('change'); await b.flush(); const msg = api.sent[0]; await b.onUpdate(cb('g:23:yes', msg.id));
  hub.emit('gate', { kind: 'yes', seq: 23 }); assert.equal(api.edits.length, 1);
  assert.match(api.edits[0].text, /\(telefon\)/);
});

test('non yes/no prompt sends its own options as buttons', async () => {
  const { hub, api, b } = setup(); hub.appr = [{ id: 'w1', profile: 'Codex', title: 'Codex', prompt: { ...prompt('K2'), kind: 'menu', options: [{ label: 'Inspect details', selected: true }, { label: 'Open settings', selected: false }] } }];
  hub.emit('change'); await b.flush(); assert.deepEqual(api.sent[0].buttons![0].map((x) => x.data), [`a:w1:${h8('K2')}:0`, `a:w1:${h8('K2')}:1`]);
  await b.onUpdate(cb(`a:w1:${h8('K2')}:1`, api.sent[0].id));
  assert.deepEqual(hub.calls.at(-1), ['user', 'approve_option', { id: 'w1', index: 1, key: 'K2', by: 'telegram:sahip' }]);
});

test('always option never offered on phone', async () => {
  const { hub, api, b } = setup(); hub.appr = [{ id: 'w1', profile: 'h2', title: 'Codex', prompt: { ...prompt('K3'), kind: 'menu', options: [{ label: 'Yes', selected: true }, { label: 'Yes, and always allow', selected: false }] } }];
  hub.emit('change'); await b.flush(); assert.ok(!api.sent[0].buttons!.flat().some((x) => /always/i.test(x.text)));
});

// ── C4: single listener (409) and telegram.enabled ──
import { pollLoop, TgApi as RealTgApi, TgConflict, CONFLICT_WAITS } from '../src/telegram-api.ts';
import { startTelegram } from '../src/telegram.ts';

const TOK = '999:SECRETtokenVALUE';
const conflictFetch = () => {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }), { status: 409 });
  }) as unknown as typeof fetch;
  return { f, urls };
};
class StartHubFake extends FakeHub {
  posts: [string, string, string][] = [];
  notes: string[] = [];
  bridge: any = null;
  notifier = (_t: string, x: string) => { this.notes.push(x); };
  post(from: string, to: string, text: string) { this.posts.push([from, to, text]); }
}

test('getUpdates 409 → TgConflict, token scrubbed', async () => {
  const { f } = conflictFetch();
  const err = await new RealTgApi(TOK, f).getUpdates(0, 0).then(() => null, (e) => e);
  assert.ok(err instanceof TgConflict);
  assert.match(err.message, /409/);
  assert.ok(!err.message.includes('SECRET'));
});

test('pollLoop: a 409 that outlasts the waits ends it; onError once, after the last wait', async () => {
  let n = 0;
  const errs: number[] = [], slept: number[] = [];
  const api = { getUpdates: async () => { n++; throw new TgConflict('telegram getUpdates: 409 Conflict'); } };
  await pollLoop(api, () => {}, new AbortController().signal, async (ms) => { slept.push(ms); assert.equal(errs.length, 0, 'silent while retrying'); }, (_e, k) => { errs.push(k); });
  assert.deepEqual(slept, [...CONFLICT_WAITS]);
  assert.equal(n, CONFLICT_WAITS.length + 1);
  assert.deepEqual(errs, [1]);
  const total = CONFLICT_WAITS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 120_000 && total <= 180_000, `window ${total} ms`);
});

test('pollLoop: a single 409 is retried silently; a success resets the count', async () => {
  const ac = new AbortController();
  const seq = ['409', 'ok', '409', '409', 'ok', '409', '409', '409', 'ok'];
  let i = 0;
  const errs: Error[] = [], slept: number[] = [];
  const api = { getUpdates: async () => {
    const r = seq[i++];
    if (r === undefined) { ac.abort(); return []; }
    if (r === '409') throw new TgConflict('telegram getUpdates: 409 Conflict');
    return [];
  } };
  await pollLoop(api, () => {}, ac.signal, async (ms) => { slept.push(ms); }, (e) => { errs.push(e); }, { conflictWaits: [5, 15, 45] });
  assert.equal(errs.length, 0, 'never told');
  assert.deepEqual(slept, [5, 5, 15, 5, 15, 45], 'count restarts after each success');
});

test('telegram: tek seferlik 409 → köprü açık kalır, kimseye bir şey söylenmez', async () => {
  const hub = new StartHubFake();
  const urls: string[] = [];
  let polls = 0;
  const f = (async (url: string) => {
    urls.push(String(url));
    if (String(url).endsWith('/getUpdates') && polls++ === 0) return new Response(JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }), { status: 409 });
    if (String(url).endsWith('/getUpdates')) { await new Promise((r) => setTimeout(r, 20)); return new Response(JSON.stringify({ ok: true, result: [] })); }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  }) as unknown as typeof fetch;
  const env = { COBAN_SECRETS: 'env', COBAN_SECRET_COBAN_TELEGRAM_BOT: TOK };
  const ac = new AbortController();
  const b = await startTelegram(hub as any, { orchestrator: 'o', profiles: [], telegram: { users: [{ ad: 'a', chatId: CHAT }] } } as any, { env, fetchImpl: f, signal: ac.signal, conflictWaits: [5, 15, 45] });
  assert.ok(b);
  await new Promise((r) => setTimeout(r, 120));
  const n = urls.filter((u) => u.endsWith('/getUpdates')).length;
  assert.equal(hub.bridge, b, 'still the hub\'s bridge');
  assert.ok(hub.listenerCount('change') > 0, 'still attached');
  ac.abort();
  assert.ok(n >= 3, `polling went on (${n} getUpdates)`);
  assert.equal(hub.posts.filter((p) => /409|telegram/.test(p[2])).length, 0, 'no line in the feed');
  assert.equal(hub.notes.length, 0, 'no notice');
});

test('telegram: süren 409 → pencere sonunda köprü kapanır, mesaj bir kez', async () => {
  const hub = new StartHubFake();
  const { f, urls } = conflictFetch();
  const env = { COBAN_SECRETS: 'env', COBAN_SECRET_COBAN_TELEGRAM_BOT: TOK };
  const ac = new AbortController();
  const b = await startTelegram(hub as any, { orchestrator: 'o', profiles: [], telegram: { users: [{ ad: 'a', chatId: CHAT }] } } as any, { env, fetchImpl: f, signal: ac.signal, conflictWaits: [5, 15, 45] });
  assert.ok(b);
  assert.equal(hub.bridge, b, 'open while retrying');
  for (let t = 0; hub.bridge !== null && t < 300; t++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(hub.bridge, null, 'closed after the window');
  await new Promise((r) => setTimeout(r, 60));
  ac.abort();
  assert.equal(urls.filter((u) => u.endsWith('/getUpdates')).length, 4, 'first try + one per wait, then no more');
  const lines = hub.posts.filter((p) => /409/.test(p[2]));
  assert.equal(lines.length, 1);
  assert.match(lines[0][2], /köprü kapatıldı/);
  assert.equal(hub.notes.length, 1, 'notifier once');
  assert.equal(hub.listenerCount('change'), 0, 'detached from the hub');
  assert.ok(!JSON.stringify([hub.posts, hub.notes]).includes('SECRET'));
});

test('enabled:false ise sır okunmaz', async () => {
  const hub = new StartHubFake();
  const { f, urls } = conflictFetch();
  const exec = async () => { throw new Error('secret read'); };
  const env = { COBAN_SECRETS: 'keychain' };
  const r = await startTelegram(hub as any, { orchestrator: 'o', profiles: [], telegram: { enabled: false, users: [{ ad: 'a', chatId: CHAT }] } } as any, { exec, env, fetchImpl: f });
  assert.equal(r, null);
  assert.equal(urls.length, 0);
  assert.equal(hub.posts.length, 1);
  assert.match(hub.posts[0][2], /bu makinede kapalı \(config telegram\.enabled=false\)/);
});

test('photo/document from a listed user: saved 600 under <dir>/<ad>/, posted to the orchestrator with its path', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgdosya-'));
  const hub = new FakeHub();
  const api = new FakeApi() as FakeApi & { fetchFile?: any };
  const fetched: string[] = [];
  api.fetchFile = async (id: string) => { fetched.push(id); return { path: id === 'P' ? 'photos/file_7.jpg' : 'documents/x', data: Buffer.from('veri') }; };
  const b = new Bridge(hub, { users: [{ ad: 'sahip', chatId: CHAT }], notifyDelay: 0, fileDir: dir }, api as unknown as TgApi, () => Date.UTC(2026, 11, 24, 15, 30, 12));
  const base = { chatId: CHAT, chatType: 'private', fromId: CHAT };
  await b.onUpdate({ id: 41, ...base, caption: ' şuna bak ', file: { kind: 'photo', fileId: 'P', size: 10 } });
  const want = path.join(dir, 'sahip', '20261224-153012-41.jpg');
  assert.equal(fs.readFileSync(want, 'utf8'), 'veri');
  assert.equal(fs.statSync(want).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'sahip')).mode & 0o777, 0o700);
  const post = hub.calls.find((c) => c[1] === 'post')!;
  assert.deepEqual(post[2], { to: 'orch', text: `[sahip] şuna bak (görsel: ${want})` });
  assert.match(api.sent.at(-1)!.text, /görsel orkestratöre iletildi/);

  await b.onUpdate({ id: 42, ...base, file: { kind: 'document', fileId: 'D', name: 'rapor.PDF', mime: 'application/pdf', size: 10 } });
  assert.equal(hub.calls.filter((c) => c[1] === 'post')[1][2].text, `[sahip] (dosya: ${path.join(dir, 'sahip', '20261224-153012-42.pdf')})`);

  // refused before any download: wrong type, too big, a stranger
  const n = hub.calls.length;
  await b.onUpdate({ id: 43, ...base, file: { kind: 'document', fileId: 'X', name: 'a.exe', mime: 'application/x-msdownload' } });
  assert.match(api.sent.at(-1)!.text, /dosya türü alınmıyor/);
  await b.onUpdate({ id: 44, ...base, file: { kind: 'document', fileId: 'Y', name: 'a.txt', mime: 'text/plain', size: 21 * 1024 * 1024 } });
  assert.match(api.sent.at(-1)!.text, /çok büyük/);
  await b.onUpdate({ id: 45, chatId: 999, chatType: 'private', fromId: 999, file: { kind: 'photo', fileId: 'Z' } });
  assert.equal(hub.calls.length, n);
  assert.deepEqual(fetched, ['P', 'D']);
  assert.ok(hub.recorded.some((e) => e.id === 'telegram_rejected'));

  // a failed download is told to the sender, nothing posted
  api.fetchFile = async () => { throw new Error('telegram dosya indirme: 404'); };
  await b.onUpdate({ id: 46, ...base, file: { kind: 'photo', fileId: 'Q' } });
  assert.match(api.sent.at(-1)!.text, /dosya alınamadı: telegram dosya indirme: 404/);
  assert.equal(hub.calls.length, n);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pruneFiles removes files older than 30 days and empty user dirs', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pruneFiles } = await import('../src/telegram.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgdosya-'));
  fs.mkdirSync(path.join(dir, 'a')); fs.mkdirSync(path.join(dir, 'b'));
  const now = Date.now();
  const old = new Date(now - 31 * 86_400_000);
  for (const p of ['a/eski.jpg', 'b/eski.pdf']) { fs.writeFileSync(path.join(dir, p), 'x'); fs.utimesSync(path.join(dir, p), old, old); }
  fs.writeFileSync(path.join(dir, 'a/yeni.jpg'), 'x');
  assert.equal(pruneFiles(dir, now), 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'a')), ['yeni.jpg']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── /temizle: one '/clear' typed into the orchestrator's CLI, after a press ──
const clearPosts = (hub: FakeHub) => hub.calls.filter(([, m, p]) => m === 'post' && p.text === '/clear');
const clearBtn = (api: FakeApi) => { const s = api.sent.findLast((x) => x.buttons)!; return { id: s.id, ok: s.buttons![0][0].data, no: s.buttons![0][1].data }; };

test('/temizle: idle orchestrator → asks, a press sends /clear to it, logs who, answers', async () => {
  const { hub, api, b } = setup();
  hub.agentList = [{ id: 'orch', role: 'orchestrator', status: 'idle' }, { id: 'w1', role: 'worker', status: 'idle' }];
  await b.onUpdate(txt(1, '/temizle'));
  assert.match(api.sent.at(-1)!.text, /hafızası \(bu konuşma\) sıfırlanacak; Trello, memory ve raporlar kalır\. Emin misin\?/);
  assert.equal(clearPosts(hub).length, 0, 'nothing before the press');
  const q = clearBtn(api);
  await b.onUpdate(cb(q.ok, q.id));
  const posts = clearPosts(hub);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], ['user', 'post', { to: 'orch', text: '/clear' }]);
  assert.match(api.sent.at(-1)!.text, /✓ orkestratör temizlendi/);
  const ev = hub.recorded.find((e) => e.id === 'telegram_temizle');
  assert.ok(ev && ev.by === 'telegram:sahip' && /sahip/.test(ev.text));
  await b.onUpdate(cb(q.ok, q.id));   // a second press on the same question: stale, nothing more sent
  assert.equal(clearPosts(hub).length, 1);
});

test('/clear alias; blocked orchestrator may be cleared', async () => {
  const { hub, api, b } = setup();
  hub.agentList = [{ id: 'orch', role: 'orchestrator', status: 'blocked' }];
  await b.onUpdate(txt(1, '/clear'));
  const q = clearBtn(api);
  await b.onUpdate(cb(q.ok, q.id));
  assert.equal(clearPosts(hub).length, 1);
});

test('/temizle: working orchestrator → warned, never sent (at ask or at press)', async () => {
  const { hub, api, b } = setup();
  hub.agentList = [{ id: 'orch', role: 'orchestrator', status: 'working' }];
  await b.onUpdate(txt(1, '/temizle'));
  assert.match(api.sent.at(-1)!.text, /şu an çalışıyor, bitince dene/);
  assert.ok(!api.sent.at(-1)!.buttons);
  // idle when asked, working by the press
  hub.agentList = [{ id: 'orch', role: 'orchestrator', status: 'idle' }];
  await b.onUpdate(txt(2, '/temizle'));
  const q = clearBtn(api);
  hub.agentList = [{ id: 'orch', role: 'orchestrator', status: 'working' }];
  await b.onUpdate(cb(q.ok, q.id));
  assert.equal(clearPosts(hub).length, 0);
  // other states: no
  for (const status of ['starting', 'limited', 'error', 'exited']) {
    hub.agentList = [{ id: 'orch', role: 'orchestrator', status }];
    await b.onUpdate(txt(3, '/temizle'));
    assert.match(api.sent.at(-1)!.text, /temizlenemez/);
  }
  assert.equal(clearPosts(hub).length, 0);
});

test('/temizle: no confirmation → not sent (Vazgeç, no press, expired, another user, no orchestrator)', async () => {
  const hub = new FakeHub(); const api = new FakeApi(); let t = 1_000_000;
  const b = new Bridge(hub, { users: [{ ad: 'sahip', chatId: CHAT }, { ad: 'diger', chatId: 888 }], notifyDelay: 0 }, api as unknown as TgApi, () => t);
  b.attach();
  hub.agentList = [{ id: 'orch', role: 'orchestrator', status: 'idle' }];
  await b.onUpdate(txt(1, '/temizle'));
  let q = clearBtn(api);
  await b.onUpdate(cb(q.no, q.id));
  await b.onUpdate(cb(q.ok, q.id));   // after Vazgeç the question is gone
  await b.onUpdate(txt(2, '/temizle'));   // asked, never pressed
  await b.onUpdate(txt(3, '/temizle'));
  q = clearBtn(api);
  await b.onUpdate(cb(q.ok, q.id, 888));   // another user's press on my question
  t += 6 * 60_000;
  await b.onUpdate(cb(q.ok, q.id));   // expired
  assert.equal(clearPosts(hub).length, 0);
  hub.orchestratorId = '';
  await b.onUpdate(txt(4, '/temizle'));
  assert.match(api.sent.at(-1)!.text, /orkestratör açık değil/);
  assert.equal(clearPosts(hub).length, 0);
});

test('HELP lists /temizle', async () => {
  const { api, b } = setup();
  await b.onUpdate(txt(1, '/yardim'));
  assert.match(api.sent.at(-1)!.text, /\/temizle/);
});

test('a CLI choice dialog (not a permission question) goes out with its own options, not Evet/Hayır', async () => {
  const fs = await import('node:fs');
  const { parsePrompt } = await import('../src/prompt.ts');
  const p = parsePrompt(fs.readFileSync(new URL('./fixtures/prompts/claude-choice-input.txt', import.meta.url), 'utf8'))!;
  const { hub, api, b } = setup(); hub.appr = [{ id: 'orch', profile: 'h1', title: 'Claude', prompt: p }];
  hub.emit('change'); await b.flush();
  assert.match(api.sent[0].text, /orch \(Claude\) seçim bekliyor/);
  assert.match(api.sent[0].text, /Teach auto mode about your environment\?/);
  assert.doesNotMatch(api.sent[0].text, /open a pull request/, 'the input box text is not part of the question');
  const h = h8(p.key);
  assert.deepEqual(api.sent[0].buttons!.flat().map((x) => [x.text, x.data]), [['Yes', `a:orch:${h}:0`], ['Not now', `a:orch:${h}:1`], ["Don't show again", `a:orch:${h}:2`]]);
  await b.onUpdate(cb(`a:orch:${h}:1`, api.sent[0].id));
  assert.deepEqual(hub.calls.at(-1), ['user', 'approve_option', { id: 'orch', index: 1, key: p.key, by: 'telegram:sahip' }]);
});
