// A person's own orchestrator (telegram.users[].orchestrator): opening, crash, limit, routing, and above all what it may
// NOT do, each refusal checked over the real worker socket with its own token.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fakeProfile, rpc, startCoban, until } from './helpers.ts';
import { Hub } from '../src/hub.ts';
import { Bridge, FILE_MAX } from '../src/telegram.ts';
import { runDoctor } from '../src/doctor.ts';
import { writeSession } from '../src/session.ts';
import type { Config, TelegramUser } from '../src/config.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-kork-'));
const WSOCK = path.join(tmp, 'w.sock');
const DOSYA = path.join(tmp, 'dosya');
process.env.COBAN_TG_DOSYA = DOSYA;
const WRAP = path.join(tmp, 'sar');   // `<cwd> env K=V… -- cmd…`: runs the command in cwd with those variables
fs.writeFileSync(WRAP, '#!/bin/sh\ncd "$1" || exit 64\nshift 2\nwhile [ "$1" != "--" ]; do export "$1"; shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
// `claude` on PATH: writes its argv to $CLAUDE_CONFIG_DIR/argv.json and stays up
const BIN = path.join(tmp, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'claude'), `#!${process.execPath}\nconst fs = require('fs');\nfs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/argv.json', JSON.stringify(process.argv.slice(2)));\nsetTimeout(() => {}, 60000);\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;

const prof = (id: string, cmd = 'sh -c "sleep 60"') => ({ id, title: id, cmd, promptArg: '' });
const B: TelegramUser = { ad: 'b', chatId: 2, rol: 'ortak', profiller: ['s1', 's2', 'ana2'], sonCare: ['s3'], runAs: WRAP, orchestrator: 's1', cwd: tmp };
const mk = (b: Partial<TelegramUser> = {}, extra: Partial<Config> = {}): Config => ({
  orchestrator: 'o', autoOrchestrator: true, workerSocket: { path: WSOCK },
  telegram: { users: [{ ad: 'a', chatId: 1 }, { ...B, ...b }, { ad: 'c', chatId: 3 }] },
  profiles: [prof('o'), prof('s1'), prof('s2'), prof('s3'), prof('x'), prof('ana2'), prof('cok', 'sh -c "exit 7"')], ...extra,
});
const hubs: Hub[] = [];
const newHub = (c: Config = mk()) => { const h = new Hub(c); h.kisiBekleMs = [30, 30]; h.kisiYavasMs = 60_000; hubs.push(h); return h; };
after(() => { for (const h of hubs) h.shutdown(); });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const tokenOf = async (h: Hub, id: string) => ((await h.handle('user', 'agent_token', { id })) as any).token as string;
const texts = (h: Hub, to: string) => h.log.filter((m) => m.to === to).map((m) => m.text);
const setStatus = (h: Hub, id: string, s: string) => (h.get(id) as any).setStatus(s);

const open = async (c = mk()) => {
  const h = newHub(c);
  h.autoStartOrchestrator();
  await tick();
  return h;
};
// main + b's orchestrator, workers b1 (b), c1 (c), m1 (no owner), on a listening worker socket
const setup = async (c = mk()) => {
  const h = await open(c);
  await h.listenWorker();
  for (const [name, f, profile] of [['b1', 'b', 's1'], ['c1', 'c', 'x'], ['m1', undefined, 'x']] as const) h.spawn({ profile, role: 'worker', name, for: f, cwd: tmp });
  const t = await tokenOf(h, 'orkestra-b');
  return {
    h, call: (method: string, params: object = {}) => rpc(WSOCK, t, method, params),
    as: async (id: string, method: string, params: object = {}) => rpc(WSOCK, await tokenOf(h, id), method, params),
  };
};

test('alan yoksa: yalnız ana orkestratör, yönlendirme bugünkü gibi', async () => {
  const h = await open(mk({ orchestrator: undefined }));
  assert.deepEqual(h.order, ['orkestra']);
  assert.deepEqual(h.orchestratorOf('b'), { id: 'orkestra', kapali: false });
});

test('açılış: orkestra-b sahibi, profili ve cwd ile açılır; ana orkestratör ana kalır', async () => {
  const h = await open();
  const k = h.get('orkestra-b');
  assert.equal(k.role, 'orchestrator'); assert.equal(k.owner, 'b'); assert.equal(k.profile.id, 's1'); assert.equal(k.cwd, tmp);
  assert.equal(h.orchestratorId, 'orkestra');
  h.order.reverse();   // whatever the order
  assert.equal(h.orchestratorId, 'orkestra');
  assert.equal(h.orchestratorOf('b').id, 'orkestra-b');
  assert.equal(h.orchestratorOf('c').id, 'orkestra');
  const row = h.list().find((a) => a.id === 'orkestra-b') as any;
  assert.equal(row.for, 'b'); assert.equal(row.role, 'orchestrator'); assert.equal(row.rol, 'ortak');
});

test('açılış: kapalı profil, eksik/göreli cwd, eksik workerSocket → açılmaz, bir kez uyarı; düzelince açılır', async () => {
  for (const [bad, re] of [[{ orchestrator: 'x' }, /profil x, b için kapalı/], [{ cwd: undefined }, /cwd yok/], [{ cwd: 'goreli' }, /mutlak yol/]] as const) {
    const h = await open(mk(bad));
    h.kisiDenetle(); h.kisiDenetle();
    assert.ok(!h.agents.has('orkestra-b'));
    const w = texts(h, 'user').filter((t) => /orkestratör açılamadı/.test(t));
    assert.equal(w.length, 1); assert.match(w[0], re);
    Object.assign(h.cfg.telegram!.users![1], B);
    h.emit('config'); await tick();
    assert.ok(h.agents.has('orkestra-b'), 'config düzelince');
  }
  const h = await open(mk({}, { workerSocket: undefined }));
  assert.match(texts(h, 'user').join('\n'), /workerSocket yok/);
});

test('config: alan sonradan gelince açılır, kaldırılınca kapanır ve okunmamış mesajı ana orkestratöre geçer', async () => {
  const h = await open(mk({ orchestrator: undefined }));
  h.cfg.telegram!.users![1].orchestrator = 's1';
  h.emit('config'); await tick();
  assert.ok(h.agents.has('orkestra-b'));
  h.post('user', 'orkestra-b', '[b] merhaba');
  delete h.cfg.telegram!.users![1].orchestrator;
  h.emit('config'); await tick();
  assert.ok(!h.agents.has('orkestra-b'));
  assert.ok(h.get('orkestra').inbox.some((m) => m.text === '[b] merhaba'));
});

test('çökme: birkaç kez hemen, sonra seyrek yeniden denenir; bilerek kapatılan (kill, temiz çıkış) kapalı kalır', async () => {
  const h = newHub(mk({ orchestrator: 'cok', profiller: ['cok'] }));
  h.kisiYavasMs = 60;
  h.autoStartOrchestrator();
  await until(() => texts(h, 'user:b').some((t) => /bundan sonra .* bir denenecek/.test(t)), 8000, 20);
  assert.equal(texts(h, 'user:b').filter((t) => /yeniden açılacak/.test(t)).length, 2);
  const once = h.get('orkestra-b');
  await until(() => h.agents.has('orkestra-b') && h.get('orkestra-b') !== once, 5000, 10);   // still tried, without another word
  await tick(200);
  assert.equal(texts(h, 'user:b').filter((t) => /denenecek/.test(t)).length, 1);
  h.shutdown();
  for (const kapat of ['kill', 'cikis']) {
    const h2 = await open(kapat === 'kill' ? mk() : mk({ orchestrator: 'temiz', profiller: ['temiz'] }, { profiles: [prof('o'), prof('temiz', 'sh -c "exit 0"')] }));
    if (kapat === 'kill') h2.kill('orkestra-b'); else await until(() => h2.get('orkestra-b').exitCode === 0, 5000, 20);
    await tick(100); h2.kisiDenetle(); await tick();
    assert.equal(h2.kisiOrk('b'), undefined, kapat);
    assert.ok(texts(h2, 'user:b').some((t) => /kapatıldı.*mesaj yazınca yeniden açılır/.test(t)), kapat);
  }
});

test('limit: izinli sıradaki hesaba geçer; ana orkestratörün hesabına (başka adla da) asla', async () => {
  const c = mk();
  for (const p of c.profiles) if (/^(o|ana2|s\d)$/.test(p.id)) {
    const dir = path.join(tmp, `acc-${p.id === 'ana2' ? 'o' : p.id}`);   // ana2 = the main orchestrator's login
    fs.mkdirSync(dir, { recursive: true });
    Object.assign(p, { cmd: 'claude --mcp-config yok.json', promptArg: undefined, env: { CLAUDE_CONFIG_DIR: dir } });
  }
  const h = await open(c);
  h.post('user', 'orkestra-b', '[b] bekleyen');
  setStatus(h, 'orkestra-b', 'limited'); await tick();
  assert.equal(h.get('orkestra-b').profile.id, 's2');
  assert.ok(h.get('orkestra-b').inbox.some((m) => m.text === '[b] bekleyen'), 'mesajı kaybolmaz');
  assert.match(h.get('orkestra-b').task, /^DEVİR:/);
  // the cmd ends in a many-valued option: the task still comes after `--`
  const argv = path.join(tmp, 'acc-s2', 'argv.json');
  await until(() => fs.existsSync(argv) && fs.statSync(argv).size > 2, 8000, 20);
  const a = JSON.parse(fs.readFileSync(argv, 'utf8'));
  assert.deepEqual(a.slice(0, 2), ['--mcp-config', 'yok.json']);
  assert.equal(a.at(-2), '--'); assert.match(a.at(-1), /^DEVİR:/);
  setStatus(h, 'orkestra-b', 'limited'); await tick();
  assert.equal(h.get('orkestra-b').profile.id, 's3', "sonCare; ana2 boşken bile ana2'ye değil");
  setStatus(h, 'orkestra-b', 'limited'); await tick();
  assert.equal(h.get('orkestra-b').profile.id, 's3', 'başka hesap yok: yerinde kalır');
  assert.ok(texts(h, 'user:b').some((t) => /izinli başka uygun hesabın yok/.test(t)));
  assert.equal(h.get('orkestra').profile.id, 'o');
});

test("claude cmd'si --mcp-config ile bitince: orkestratörde seçenek ayrı kalır, işçide görevden önce -- gelir", async () => {
  const dir = path.join(tmp, 'acc-mcp');
  fs.mkdirSync(dir);
  const c = mk();
  Object.assign(c.profiles.find((p) => p.id === 's1')!, { cmd: 'claude --mcp-config yok.json', promptArg: '{prompt}', env: { CLAUDE_CONFIG_DIR: dir } });
  const argv = async () => {
    const f = path.join(dir, 'argv.json');
    await until(() => fs.existsSync(f) && fs.statSync(f).size > 2, 8000, 20);
    const a = JSON.parse(fs.readFileSync(f, 'utf8')); fs.unlinkSync(f); return a as string[];
  };
  const h = await open(c);
  const o = await argv();
  assert.deepEqual(o.slice(0, 3), ['--mcp-config', 'yok.json', '--append-system-prompt'], "talimat --mcp-config'e değer olmaz");
  assert.match(o[3], /KİŞİYE ÖZEL ORKESTRATÖR/);
  assert.equal(o.length, 4);
  h.spawn({ profile: 's1', role: 'worker', name: 'w', for: 'b', cwd: tmp, task: 'görev metni' });
  const w = await argv();
  assert.deepEqual(w.slice(0, 3), ['--mcp-config', 'yok.json', '--']);
  assert.match(w[3], /görev metni$/);
});

test("yönlendirme: b'nin işinin bildirimi orkestra-b'ye; kapalıyken ana orkestratöre düşmez, saklanır, b yazınca açılır ve hepsi teslim edilir", async () => {
  const { h, as } = await setup();
  const bitti = (id: string, orch: string) => texts(h, orch).some((t) => t.startsWith(`${id} bitmeden kapatıldı ama`));
  h.kill('b1', { done: true }); h.kill('c1', { done: true });
  assert.ok(bitti('b1', 'orkestra-b') && !bitti('b1', 'orkestra'));
  assert.ok(bitti('c1', 'orkestra') && !bitti('c1', 'orkestra-b'));
  h.post('user', 'orkestra-b', '[b] okunmamış');
  h.kill('orkestra-b'); await tick();
  const ana = () => JSON.stringify([texts(h, 'orkestra'), h.get('orkestra').inbox]);
  h.spawn({ profile: 's1', role: 'worker', name: 'b2', for: 'b', cwd: tmp });
  h.kill('b2', { done: true });
  h.spawn({ profile: 's1', role: 'worker', name: 'b3', for: 'b', cwd: tmp });
  await as('b3', 'post', { to: 'orkestra-b', text: 'isciden-1' });
  await as('b3', 'post', { to: 'orkestra', text: 'isciden-2' });   // "the orchestrator" of a b worker is orkestra-b
  assert.equal((await h.handle('orkestra', 'post', { to: 'orkestra-b', text: 'anadan' }) as any).bekliyor, true);
  assert.throws(() => h.post('user', 'orkestra-b', '/clear'), /açık değil/, 'komut saklanmaz');
  assert.doesNotMatch(ana(), /b2 bitmeden|isciden|okunmamış/);
  assert.equal(h.kisiOrk('b'), undefined, 'bildirim, işçi ve ana orkestratör açmaz');
  h.post('user', 'orkestra-b', '[b] orada mısın');
  assert.deepEqual(h.get('orkestra-b').inbox.map((m) => m.text).filter((t) => !/^b2 .*başladı/.test(t)),
    ['b1 bitmeden kapatıldı ama bitti sayıldı.', '[b] okunmamış', 'b2 bitmeden kapatıldı ama bitti sayıldı.', 'isciden-1', 'isciden-2', 'anadan', '[b] orada mısın']);
  assert.doesNotMatch(ana(), /b2 bitmeden|isciden|okunmamış|orada mısın/);
  h.closeWorker();
});

test('açılamıyorsa kişiye söylenir, mesaj saklanır; düzelince teslim edilir', async () => {
  const h = await open(mk({ cwd: undefined }));
  h.post('user', 'orkestra-b', '[b] bekle');
  assert.ok(texts(h, 'user:b').some((t) => /açılamadı.*cwd yok.*saklanıyor/.test(t)));
  assert.match(h.orchestratorOf('b').hata!, /cwd yok/);
  assert.ok(!h.get('orkestra').inbox.some((m) => /bekle/.test(m.text)));
  h.cfg.telegram!.users![1].cwd = tmp; h.emit('config'); await tick();
  assert.ok(h.get('orkestra-b').inbox.some((m) => m.text === '[b] bekle'));
});

test("ana orkestratörün wait'i kişinin orkestratörüne ve işçilerine uyanmaz", async () => {
  const { h } = await setup();
  setStatus(h, 'b1', 'idle'); setStatus(h, 'orkestra-b', 'idle');
  const r: any = await h.handle('orkestra', 'wait', { timeout: 0.05 });
  assert.ok(!(r.settled ?? []).some((x: any) => /b1|orkestra-b/.test(x.id)), JSON.stringify(r.settled));
  h.closeWorker();
});

test('oturum: yarım kalan işler sahibine göre bölünür', async () => {
  const file = path.join(tmp, 'session.json');
  writeSession([{ id: 'eski-b', task: 't', cwd: tmp, for: 'b' }, { id: 'eski-m', task: 't', cwd: tmp }], [], file);
  const h = newHub();
  h.claimSession(file); h.autoStartOrchestrator(); await tick();
  const [ana, kisi] = ['orkestra', 'orkestra-b'].map((o) => texts(h, o).join('\n'));
  assert.ok(ana.includes('eski-m') && !ana.includes('eski-b'));
  assert.ok(kisi.includes('eski-b') && !kisi.includes('eski-m'));
});

// ── what it may do, over the worker socket ──
test('soket: kendi işçisini açar, yazar, okur, kapatır; sahip her zaman kendisi', async () => {
  const { h, call } = await setup();
  const r = await call('spawn', { profile: 's2', task: 'iş', name: 'yeni', cwd: tmp });
  assert.equal(h.get(r.id).owner, 'b');
  const r2 = await call('spawn', { task: 'iş', cwd: tmp, for: 'b' });
  assert.equal(h.get(r2.id).owner, 'b');
  await call('send', { to: 'yeni', text: 'selam' });
  assert.equal((await call('read', { id: 'b1' })).id, 'b1');
  await call('key', { id: 'b1', keys: ['enter'] });
  await assert.rejects(call('approve', { id: 'b1' }), /soru beklemiyor/, 'yetki geçti, soru yok');
  assert.ok(await call('wait', { ids: ['b1'], timeout: 0.05 }));
  assert.equal((await call('spawn', { profile: 's2', task: 't', name: 'sonra', after: ['b1'], cwd: tmp })).queued, true);
  await call('kill', { id: 'yeni' });
  assert.ok(!h.agents.has('yeni'));
  await call('post', { to: 'user', text: 'herkese?' });
  assert.equal(h.log.find((m) => m.text === 'herkese?')!.to, 'user:b');
  h.closeWorker();
});

test('soket RET: başkasının işçisine, ana orkestratöre ve kendine read/approve/key/kill/wait; başkasına send/post', async () => {
  const { h, call } = await setup();
  for (const id of ['c1', 'm1', 'orkestra', 'orkestra-b', 'yok']) {
    for (const [m, p] of [['read', {}], ['approve', { choice: 'yes' }], ['key', { keys: ['enter'] }], ['kill', { force: true }]] as const)
      await assert.rejects(call(m, { id, ...p }), /senin işçin değil/, `${m} ${id}`);
    await assert.rejects(call('wait', { ids: [id], timeout: 0 }), /senin işçin değil/);
  }
  for (const to of ['c1', 'm1', 'user:yok', 'user:', 'yok', '']) for (const m of ['send', 'post']) await assert.rejects(call(m, { to, text: 'sizinti' }), /değil|böyle bir kişi yok/, to);
  assert.ok(!h.log.some((m) => m.text === 'sizinti'));
  for (const id of ['c1', 'm1', 'orkestra']) assert.ok(h.agents.has(id));
  h.closeWorker();
});

test('soket RET: for=başkası, kapalı profil, başkasının işine --after, worktree/verify/merge, post --file', async () => {
  const { h, call } = await setup();
  const n = h.agents.size, base = { profile: 's2', task: 't', cwd: tmp };
  for (const f of ['a', 'c', '', null]) await assert.rejects(call('spawn', { ...base, for: f }), /yalnız b olabilir/);
  await assert.rejects(call('spawn', { ...base, profile: 'x' }), /kapalı/);
  await assert.rejects(call('spawn', { ...base, profile: 's3' }), /doluyken açık/, 'sonCare kuralı');
  await assert.rejects(call('spawn', { ...base, after: ['c1'] }), /senin işçin değil/);
  await assert.rejects(call('spawn', { ...base, worktree: true }), /runAs/);
  await assert.rejects(call('spawn', { ...base, verify: 'true' }), /runAs/);
  await assert.rejects(call('merge', { id: 'b1' }), /runAs/);
  const file = path.join(tmp, 'gizli.txt'); fs.writeFileSync(file, 'x');
  for (const to of ['user:b', 'user', 'user:c']) await assert.rejects(call('post', { to, text: '', files: [file] }), /--file kapalı/);
  assert.equal(h.agents.size, n); assert.equal(h.queue.length, 0);
  h.closeWorker();
});

test('soket RET: gate kararı, kural, config/retro, token ve ana sokete özel her şey', async () => {
  const { h, call } = await setup();
  const g = h.openGate('b1', 'kendi kapısı', '');
  for (const [m, p] of [['gate_decide', { seq: g, decision: 'yes' }], ['rule_add', { match: '.*' }], ['rule_rm', { n: 1 }], ['agent_token', { id: 'orkestra' }], ['plan_approve', {}], ['plan_reject', {}],
    ['approve_option', { id: 'b1', index: 0, key: '' }], ['retro_oner', {}], ['retro_karar', { n: 1, karar: 'evet' }], ['retro_baslat', {}], ['retro_liste', {}], ['rules', {}], ['cost', {}], ['gate_claim', { seq: g }],
    ['gate_report', { seq: g, ok: true }], ['olay_ekle', {}], ['olay_ice_aktar', {}], ['quiesce', {}], ['resume', {}], ['idle', {}], ['uydurma', {}], ['constructor', {}]] as const)
    await assert.rejects(call(m, p), /izinli değil/, m);
  assert.ok(h.gates.get(g), 'kapı hâlâ açık');
  h.closeWorker();
});

test('soket: başkasının işçisi, mesajı, kutu notu, gate detayı, planı, geçmişi görünmez', async () => {
  const { h, call } = await setup();
  await h.handle('c1', 'post', { to: 'orkestra', text: 'c-gizli' });
  await h.handle('c1', 'post', { to: 'all', text: 'c-gizli-not' });
  h.post('user', 'orkestra', '[c] c-gizli-istek');
  h.post('coban', 'all', 'c1 devredildi c-gizli', undefined, { sahip: 'c' });
  h.openGate('c1', 'c-gizli-kapi', 'c-gizli-detay');
  const gc = h.openGate('m1', 'm', 'c-gizli');
  const g = h.openGate('b1', 'b-kapisi', 'detay');
  h.setPlan({ title: 'c-gizli-plan', nodes: [{ id: 'n1', profile: 'x', task: 't' }] }, 'orkestra');
  for (const m of ['agents', 'log', 'history', 'inbox', 'board', 'approvals', 'gates', 'plan_show', 'usage', 'olay']) {
    const s = JSON.stringify(await call(m, { limit: 500 }));
    assert.ok(!/c-gizli|"c1"|"m1"/.test(s), `${m}: ${s.slice(0, 300)}`);
  }
  assert.deepEqual((await call('gates')).gates.map((x: any) => x.seq), [g]);
  assert.deepEqual((await call('agents')).agents.map((x: any) => x.id).sort(), ['b1', 'orkestra', 'orkestra-b']);
  assert.ok(!(await call('usage')).usage.some((u: any) => u.profileId === 'o'));
  for (const m of ['gate_wait', 'gate_cancel']) await assert.rejects(call(m, { seq: gc, timeout: 0 }), /senin işlerinin değil/);
  h.closeWorker();
});

test("soket: plan b'nin olur; for=başkası ve başkasının işine after RET; iki tarafın planı birbirini silmez, karar gönderene döner", async () => {
  const { h, call } = await setup();
  const plan = (x: object = {}) => ({ title: 'p', cwd: tmp, nodes: [{ id: 'n1', profile: 's2', task: 't', ...x }] });
  await assert.rejects(call('plan_set', plan({ for: 'c' })), /yalnız b olabilir/);
  await assert.rejects(call('plan_set', plan({ after: ['c1'] })), /senin işçin değil/);
  await assert.rejects(call('plan_set', plan({ verify: 'true' })), /runAs/);
  await assert.rejects(call('plan_set', plan({ profile: 'x' })), /kapalı/);
  h.setPlan({ title: 'ana plan', nodes: [{ id: 'z', profile: 'x', task: 't' }] }, 'orkestra');
  await call('plan_set', plan());
  assert.deepEqual([...h.planlar.values()].map((p) => p.title), ['ana plan', 'p']);
  assert.equal((await call('plan_show')).plan.title, 'p');
  assert.equal((await h.handle('orkestra', 'plan_show', {}) as any).plan.title, 'ana plan');
  const pl = h.planlar.get('b')!;
  assert.equal(pl.nodes[0].for, 'b');
  h.approvePlan(pl.seq);
  assert.equal(h.get('n1').owner, 'b');
  assert.ok(texts(h, 'orkestra-b').some((t) => /plan onaylandı/.test(t)) && !texts(h, 'orkestra').some((t) => /plan onaylandı/.test(t)));
  assert.equal(h.plan!.title, 'ana plan');
  h.rejectPlan();
  assert.ok(texts(h, 'orkestra').some((t) => /plan reddedildi: ana plan/.test(t)));
  h.closeWorker();
});

test('soket RET: başkasının yarım bırakılmış işinin adını almak (bağımlılarını başlatırdı)', async () => {
  const { h, call } = await setup();
  h.enqueue({ profile: 'x', task: 't', name: 'bagli', after: ['c1'], for: 'c', cwd: tmp });
  h.kill('c1');
  await assert.rejects(call('spawn', { profile: 's2', task: 't', name: 'c1', cwd: tmp }), /bu ad kullanılamaz/);
  await assert.rejects(call('kill', { id: 'c1', done: true }), /senin işçin değil/);
  assert.ok(h.killed.has('c1') && h.queue.some((j) => j.id === 'bagli'));
  h.closeWorker();
});

test("sıradan runAs işçisinin yetkisi artmaz: spawn/kill/approve/key/plan RET, orkestratörünün ekranını okuyamaz", async () => {
  const { h, as } = await setup();
  for (const [m, p] of [['spawn', { profile: 's2', task: 't' }], ['kill', { id: 'b1' }], ['approve', { id: 'b1' }], ['key', { id: 'b1', keys: ['enter'] }], ['plan_set', {}], ['plan_show', {}]] as const)
    await assert.rejects(as('b1', m, p), /izinli değil/, m);
  await assert.rejects(as('b1', 'read', { id: 'orkestra-b' }), /başka sahibin/);
  await as('b1', 'post', { to: 'orkestra-b', text: 'bitti' });
  assert.ok(texts(h, 'orkestra-b').includes('bitti'));
  h.kill('orkestra-b');
  await as('b1', 'post', { to: 'orkestra-b', text: 'bitti2' });
  assert.ok(texts(h, 'orkestra-b').includes('bitti2') && !texts(h, 'orkestra').includes('bitti2'), 'kapalıyken saklanır');
  h.closeWorker();
});

test("dosya: yalnız kendi sahibinin dosyası, yalnız adıyla; ../, symlink, başkasınınki, dizin, büyük dosya, sahipsiz çağıran RET", async () => {
  for (const d of ['b', 'c']) fs.mkdirSync(path.join(DOSYA, d), { recursive: true });
  const put = (rel: string, data = rel) => fs.writeFileSync(path.join(DOSYA, rel), data);
  put('b/foto.png'); put('c/c.png'); put('kok.txt');
  fs.symlinkSync(path.join(DOSYA, 'c', 'c.png'), path.join(DOSYA, 'b', 'link.png'));
  fs.mkdirSync(path.join(DOSYA, 'b', 'dizin'));
  put('b/buyuk.pdf', ''); fs.truncateSync(path.join(DOSYA, 'b', 'buyuk.pdf'), FILE_MAX + 1);
  const { h, call, as } = await setup();
  const metin = (r: any) => Buffer.from(r.data, 'base64').toString();
  assert.equal(metin(await call('dosya', { ad: 'foto.png' })), 'b/foto.png');
  assert.equal(metin(await as('b1', 'dosya', { ad: 'foto.png' })), 'b/foto.png', 'sahibin runAs işçisi');
  for (const ad of ['../c/c.png', '../kok.txt', '..', '.', '', '/etc/hosts', 'c/c.png', 'b/foto.png', 'c.png', 'link.png', 'dizin', 'buyuk.pdf', 'yok.png', 'foto.png\0', null, ['foto.png'], 7])
    for (const f of [call('dosya', { ad, sahip: 'c', for: 'c' }), as('b1', 'dosya', { ad })]) await assert.rejects(f, /^Error: dosya/, String(ad));
  for (const c of ['user', 'anon', 'orkestra', 'm1', 'c1']) await assert.rejects(h.handle(c, 'dosya', { ad: 'c.png' }), /yalnız bir kişinin/, c);
  await assert.rejects(rpc(WSOCK, await tokenOf(h, 'm1'), 'dosya', { ad: 'foto.png' }), /geçersiz token/);
  await assert.rejects(rpc(WSOCK, undefined, 'dosya', { ad: 'foto.png' }), /geçersiz token/);
  fs.rmSync(path.join(DOSYA, 'b'), { recursive: true });
  fs.symlinkSync(path.join(DOSYA, 'c'), path.join(DOSYA, 'b'));
  await assert.rejects(call('dosya', { ad: 'c.png' }), /bulunamadı/, 'klasörün kendisi symlink');
  fs.unlinkSync(path.join(DOSYA, 'b'));
  h.closeWorker();
});

test("runAs'sız kişide de sınırlar ana sokette aynı", async () => {
  const h = await open(mk({ runAs: undefined }));
  h.spawn({ profile: 'x', role: 'worker', name: 'c1', for: 'c', cwd: tmp });
  for (const [m, p] of [['kill', { id: 'c1' }], ['read', { id: 'c1' }], ['send', { to: 'c1', text: 'x' }], ['spawn', { profile: 's2', for: 'c', task: 't' }], ['post', { to: 'user:yok', text: 'x' }],
    ['post', { to: 'user:b', files: ['/etc/hosts'] }], ['gate_decide', { seq: 1, decision: 'yes' }], ['merge', { id: 'c1' }], ['cost', {}]] as const)
    await assert.rejects(h.handle('orkestra-b', m, p), /b'in orkestratörü/, m);
  await assert.rejects(h.handle('c1', 'post', { to: 'orkestra-b', text: 'x' }), /başka sahibin/);
});

test('gate: kişinin orkestratörünün açtığı gate o kişinin ve rolünün; politika aynı (yalnız kurucu onaylar)', async () => {
  const { h, call } = await setup(mk({}, { gateClasses: ['uretim'], gatePolicy: { ortak: { uretim: { ask: ['kurucu'] } } } }));
  const { seq } = await call('gate_request', { title: 'yayınla', class: 'uretim' });
  const g = h.gates.get(seq)!;
  assert.equal(g.owner, 'b'); assert.equal(g.rol, 'ortak'); assert.deepEqual(g.approvers, ['kurucu']);
  assert.throws(() => h.decideGate(seq, 'yes', 'telegram:b'), /yalnız kurucu/);
  h.closeWorker();
});

test('telegram: mesaj, dosya ve /temizle kişinin orkestratörüne; kapalıyken de ona yazılır ve söylenir, /temizle yapılmaz', async () => {
  const posts: any[] = [], sent: string[] = [];
  let kapali = false, btn = '';
  const hub: any = Object.assign(new EventEmitter(), {
    orchestratorId: 'orkestra', gates: { list: () => [] }, approvals: () => [],
    orchestratorOf: (ad: string) => (ad === 'b' ? (kapali ? { id: 'orkestra-b', kapali, kendi: true, hata: 'cwd yok' } : { id: 'orkestra-b', kapali, kendi: true }) : { id: 'orkestra', kapali: false }),
    list: () => ['orkestra', 'orkestra-b'].map((id) => ({ id, role: 'orchestrator', status: 'idle' })),
    handle: async (_c: string, m: string, p: any) => { if (m === 'post') posts.push(p); return {}; },
  });
  let n = 0;
  const api: any = {
    send: async (_c: number, t: string, b: any) => { sent.push(t); if (b) btn = b[0][0].data; return ++n; }, edit: async () => {}, answer: async (_i: string, t: string) => { sent.push(t); },
    getUpdates: async () => [], fetchFile: async () => ({ path: 'p/a.png', data: Buffer.from('x') }),
  };
  const br = new Bridge(hub, { users: mk().telegram!.users!, notifyDelay: 0, fileDir: path.join(tmp, 'gelen') }, api);
  const from = (chat: number, x: object) => br.onUpdate({ id: ++n, chatId: chat, fromId: chat, chatType: 'private', ...x } as any);
  await from(2, { text: 'selam' }); await from(1, { text: 'selam' });
  assert.deepEqual(posts.map((p) => [p.to, p.text]), [['orkestra-b', '[b] selam'], ['orkestra', '[a] selam']]);
  await from(2, { file: { kind: 'photo', fileId: 'f' } });
  assert.equal(posts.at(-1).to, 'orkestra-b'); assert.match(posts.at(-1).text, /almak için: coban dosya [\w-]+\.png\)$/);
  await from(1, { file: { kind: 'photo', fileId: 'f' } });
  assert.equal(posts.at(-1).to, 'orkestra'); assert.doesNotMatch(posts.at(-1).text, /coban dosya/);
  await from(2, { text: '/temizle' });
  await from(2, { callback: { id: 'cb', data: btn, messageId: 1 } });
  assert.deepEqual(posts.at(-1), { to: 'orkestra-b', text: '/clear' });
  kapali = true;
  await from(2, { text: 'orada mısın' });
  assert.equal(posts.at(-1).to, 'orkestra-b');
  assert.match(sent.at(-1)!, /saklandı: orkestratörün açılamadı \(cwd yok\); açılınca iletilecek/);
  const k = posts.length;
  await from(2, { text: '/temizle' });
  assert.equal(posts.length, k); assert.match(sent.at(-1)!, /kendi orkestratörün açık değil/);
});

test('doctor: kişinin orkestratörü denetlenir', async () => {
  const f = path.join(tmp, 'c.json');
  const st = async (b: Partial<TelegramUser>) => { fs.writeFileSync(f, JSON.stringify(mk(b))); return (await runDoctor({ configPath: f, sock: path.join(tmp, 'yok') })).find((c) => c.name === 'orkestratör b'); };
  assert.equal((await st({}))!.status, 'ok');
  for (const b of [{ orchestrator: 'x' }, { orchestrator: 'yok' }, { cwd: undefined }]) assert.equal((await st(b))!.status, 'fail');
  assert.equal(await st({ orchestrator: undefined }), undefined);
});

test('e2e: gerçek coban ikisini de açar; agents ve ekran ikisini gösterir; coban dosya kopyalar', async () => {
  fs.mkdirSync(path.join(DOSYA, 'b'), { recursive: true });
  fs.writeFileSync(path.join(DOSYA, 'b', 'not.txt'), 'merhaba ç');
  const c = await startCoban(200, 46, [fakeProfile(), fakeProfile('s1')], { autoOrchestrator: true, telegram: { enabled: false, users: [{ ad: 'b', chatId: 2, profiller: ['s1'], orchestrator: 's1' }] } });
  try {
    await until(async () => /orkestra-b/.test(await c.cli('', 'agents')), 8000);
    const out = await c.cli('', 'agents');
    assert.match(out, /^orkestra {2}fake.*★/m); assert.match(out, /^orkestra-b {2}s1.*★.*@b/m);
    await until(() => /★ orkestra-b/.test(c.screen()), 5000);
    assert.match(await c.cli('orkestra-b', 'spawn', 's1', 'iş', '--name', 'w1'), /açıldı: w1/);
    assert.match(await c.cli('orkestra-b', 'kill', 'orkestra'), /^ERR .*senin işçin değil/);
    assert.match(await c.cli('', 'agents'), /^w1 .*@b/m);
    const file = await c.cli('orkestra-b', 'dosya', 'not.txt');
    assert.equal(fs.readFileSync(file, 'utf8'), 'merhaba ç');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(await c.cli('orkestra-b', 'post', 'user:b', '--dosya', 'not.txt', '--caption', 'bak'), 'gönderildi → user:b (not.txt)');
    assert.match(await c.cli('orkestra-b', 'post', 'user:b', '--dosya', '../b/not.txt'), /^ERR .*yalnız dosya adı/);
    assert.match(await c.cli('orkestra', 'read', 'w1'), /^ERR .*b'in işi/); assert.match(await c.cli('orkestra', 'agents'), /^w1 {2}\w+ {2}@b {2}\S+$/m);
    assert.match(await c.cli('orkestra', 'dosya', 'not.txt'), /^ERR .*yalnız bir kişinin/);
  } finally { await c.stop(); }
});

// ── independent audit (kisi-denet) ──
test('çökme: sinyalle ölen (OOM, SIGSEGV) orkestratör temiz çıkış sayılmaz, yeniden açılır', async () => {
  const h = await open();
  h.kisiBekleMs = [30, 30];
  const eski = h.get('orkestra-b');
  h.post('user', 'orkestra-b', '[b] bekleyen');
  process.kill(eski.proc.pid, 'SIGKILL');   // node-pty: { exitCode: 0, signal: 9 }
  await until(() => h.agents.get('orkestra-b') !== eski && h.agents.get('orkestra-b')?.exitCode === null, 5000, 20);
  assert.ok(h.get('orkestra-b').inbox.some((m) => m.text === '[b] bekleyen'), 'mesajı yeni oturuma geçer');
  assert.match(texts(h, 'user:b').join('\n'), /yeniden açılacak/);
});

test('isim taklidi: kişinin orkestratörü orkestra… adıyla işçi ya da plan düğümü açamaz (henüz orkestratörü olmayan kişinin adı dahil)', async () => {
  const { h, call } = await setup();
  for (const name of ['orkestra', 'orkestra-a', 'Orkestra-a', 'orkestra-c', 'orkestra-2']) {
    await assert.rejects(call('spawn', { profile: 's1', task: 't', name }), /bu ad kullanılamaz/, name);
    await assert.rejects(call('plan_set', { title: 'p', nodes: [{ id: name, profile: 's1', task: 't' }] }), /bu ad kullanılamaz/, name);
  }
  assert.deepEqual(h.order.filter((id) => /^orkestra/i.test(id)).sort(), ['orkestra', 'orkestra-b']);
});

test('isim taklidi: sayı eki de ayrılmış orkestra-<ad> adına denk gelmez', async () => {
  const c = mk();
  c.telegram!.users!.push({ ...B, ad: '2', chatId: 4, orchestrator: 'x', profiller: ['s1'] });   // orkestra-2: not opened (closed profile)
  const h = await open(c);
  assert.ok(!h.agents.has('orkestra-2'));
  assert.equal(h.spawn({ profile: 'x', role: 'worker', name: 'orkestra', cwd: tmp }).id, 'orkestra-3');
});

test('limit: CLAUDE_CONFIG_DIR yazmayan ana hesap ile ~/.claude yazan profil aynı hesaptır', async () => {
  const c = mk({ sonCare: [], profiller: ['s1', 's2'] });
  const env = { s1: path.join(tmp, 'acc-s1'), s2: path.join(os.homedir(), '.claude') } as Record<string, string>;
  for (const p of c.profiles) if (/^(o|s1|s2)$/.test(p.id)) Object.assign(p, { cmd: 'claude', promptArg: undefined, env: env[p.id] ? { CLAUDE_CONFIG_DIR: env[p.id] } : {} });
  c.profiles.find((p) => p.id === 'o')!.cmd = 'claude --version';
  const h = await open(c);
  setStatus(h, 'orkestra-b', 'limited'); await tick();
  assert.equal(h.get('orkestra-b').profile.id, 's1');
  assert.match(texts(h, 'user:b').join('\n'), /başka uygun hesabın yok/);
});
