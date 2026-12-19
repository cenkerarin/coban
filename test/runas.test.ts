// runAs (hub plan stage 2, C6): an owner with `runAs` gets their worker started through that wrapper
// (`<runAs> <cwd> env K=V… -- <cmd…>`, COBAN_TOKEN in its environment, not argv) with only the allow-listed environment, talks to coban over a separate worker
// socket that takes nothing but a runAs worker's own token and refuses USER_ONLY/PRIVILEGED methods, and coban never
// runs git/verify as itself in that worker's directory.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Hub } from '../src/hub.ts';
import { runDoctor } from '../src/doctor.ts';
import type { Config, TelegramUser } from '../src/config.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-runas-'));
const ARGS = path.join(tmp, 'args.json');
const WRAP = path.join(tmp, 'isci');
// A stand-in for the real wrapper (sudo -u … hub-isci): logs its argv and its own env keys, then runs the command with
// exactly the K=V it was handed (plus PATH, so `sh` is found) and COBAN_TOKEN from its own environment (env_keep).
fs.writeFileSync(WRAP, `#!${process.execPath}
const fs = require('fs'), { spawnSync } = require('child_process');
const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(ARGS)}, JSON.stringify({ argv: a, envKeys: Object.keys(process.env), token: process.env.COBAN_TOKEN }));
const cwd = a[0], end = a.indexOf('--');
if (a[1] !== 'env' || end < 0) process.exit(64);
const env = { PATH: process.env.PATH, COBAN_TOKEN: process.env.COBAN_TOKEN };
for (const kv of a.slice(2, end)) { const i = kv.indexOf('='); env[kv.slice(0, i)] = kv.slice(i + 1); }
const r = spawnSync(a[end + 1], a.slice(end + 2), { cwd, env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`, { mode: 0o755 });

const WSOCK = path.join(tmp, 'w', 'isci.sock');
const SHOW = `echo "T=[\${#COBAN_TOKEN}] A=[$COBAN_AGENT] K=[\${COBAN_SOCK##*/}] S=[$COBAN_SAHIP] R=[$COBAN_ROL] P=[$PROFIL_ENV] G=[$GIZLI]"; sleep 30`;
const USERS: TelegramUser[] = [
  { ad: 'b', chatId: 222, rol: 'ortak', runAs: `${WRAP}` },
  { ad: 'c', chatId: 333 },
];
const mk = (workerSocket = true): Config => ({
  orchestrator: 'o',
  telegram: { users: USERS },
  ...(workerSocket ? { workerSocket: { path: WSOCK } } : {}),
  profiles: [
    { id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' },
    { id: 'env', title: 'env', cmd: `sh -c '${SHOW}'`, promptArg: '', env: { PROFIL_ENV: 'p1' } },
  ],
});
const hubs: Hub[] = [];
const newHub = (ws = true) => { const h = new Hub(mk(ws)); hubs.push(h); return h; };
after(() => {
  for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} for (const j of [...h.queue]) try { h.kill(j.id); } catch {} h.closeWorker(); }
});
const until = async (f: () => boolean, ms = 6000) => {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); }
};
const shown = async (h: Hub, id: string) => {
  let line = '';
  await until(() => { line = h.get(id).screenText(20).split('\n').find((l) => l.startsWith('T=[')) ?? ''; return !!line; });
  return line.trim();
};
const tokenOf = async (h: Hub, id: string) => ((await h.handle('user', 'agent_token', { id })) as any).token as string;
const rpc = (sock: string, req: object): Promise<any> => new Promise((resolve, reject) => {
  const s = net.connect(sock);
  let buf = '';
  s.on('connect', () => s.write(JSON.stringify(req) + '\n'));
  s.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { s.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
  s.on('error', reject);
});
const gitRepo = () => {
  const d = fs.mkdtempSync(path.join(tmp, 'repo-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'ilk');
  return fs.realpathSync(d);
};

test("runAs'lı sahibin işçisi sarmalayıcıyla başlar, argümanlar sırayla", async () => {
  const h = newHub();
  const cwd = fs.mkdtempSync(path.join(tmp, 'cwd-'));
  const w = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd, name: 'r1' });
  assert.match(await shown(h, w.id), /^T=\[[1-9]\d*\] A=\[r1\] K=\[isci\.sock\] S=\[b\] R=\[ortak\] P=\[p1\] G=\[\]$/);
  const { argv, token } = JSON.parse(fs.readFileSync(ARGS, 'utf8'));
  assert.equal(token, await tokenOf(h, w.id), 'COBAN_TOKEN sarmalayıcıya ortamdan gelir');
  assert.ok(!JSON.stringify(argv).includes(token), "token argv'de yok");
  assert.equal(argv[0], cwd);
  assert.equal(argv[1], 'env');
  const end = argv.indexOf('--');
  assert.ok(end > 2);
  assert.deepEqual(argv.slice(end + 1, end + 3), ['sh', '-c']);
  assert.equal(argv[end + 3], SHOW);
  const keys = argv.slice(2, end).map((kv: string) => kv.slice(0, kv.indexOf('=')));
  assert.deepEqual([...keys].sort(), ['COBAN_AGENT', 'COBAN_ROL', 'COBAN_SAHIP', 'COBAN_SOCK', 'PROFIL_ENV']);
  assert.ok(argv.includes(`COBAN_SOCK=${WSOCK}`));
  assert.equal((h.list().find((x) => x.id === w.id) as any).cwd, cwd);
});

test('işçiye yalnız izin listesindeki ortam gider', async () => {
  process.env.GIZLI = 'x-gizli-deger';
  try {
    const h = newHub();
    const w = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'r2' });
    assert.match(await shown(h, w.id), /G=\[\]$/);
    const { argv, envKeys } = JSON.parse(fs.readFileSync(ARGS, 'utf8'));
    assert.ok(!JSON.stringify(argv).includes('x-gizli-deger'));
    assert.ok(!envKeys.includes('GIZLI'), "Çoban'ın ortamı sarmalayıcıya da gitmez");
    assert.ok(envKeys.includes('COBAN_TOKEN'), "sarmalayıcının ortamında yalnız COBAN_TOKEN (sır) var");
  } finally { delete process.env.GIZLI; }
});

test("runAs: pty ortamında COBAN_TOKEN var, komut satırında yok; sır gibi profil anahtarları argv'ye konmaz, bir kez uyarılır", async () => {
  const c = mk();
  c.profiles.push({ id: 'sirli', title: 'sirli', cmd: `sh -c '${SHOW}'`, promptArg: '',
    env: { PROFIL_ENV: 'p2', API_KEY: 'k-gizli', CLAUDE_CODE_OAUTH_TOKEN: 'o-gizli', DB_PASSWORD: 'p-gizli' } });
  const h = new Hub(c); hubs.push(h);
  const w = h.spawn({ profile: 'sirli', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'r9' });
  await shown(h, w.id);
  const token = await tokenOf(h, w.id);
  // The wrapper's argv is the runAs command line; its environment is the pty's procEnv (plus what sh itself sets).
  const { argv, envKeys, token: wrapTok } = JSON.parse(fs.readFileSync(ARGS, 'utf8'));
  assert.equal(wrapTok, token, 'procEnv → sarmalayıcının ortamında');
  assert.ok(!argv.some((x: string) => x.startsWith('COBAN_TOKEN=')), "token runAs komut satırında yok");
  const shOwn = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']);
  assert.deepEqual(envKeys.filter((k: string) => !shOwn.has(k)).sort(),
    ['COBAN_TOKEN', 'PATH', 'TERM', ...(process.env.LANG ? ['LANG'] : [])].sort(), 'procEnv: yalnız COBAN_TOKEN eklendi');
  for (const v of ['k-gizli', 'o-gizli', 'p-gizli', token]) assert.ok(!JSON.stringify(argv).includes(v), v);
  assert.ok(argv.includes('PROFIL_ENV=p2'));
  const warns = () => h.log.filter((m) => m.from === 'coban' && /runAs uyarısı/.test(m.text)).length;
  assert.equal(warns(), 3);
  const w2 = h.spawn({ profile: 'sirli', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'r10' });
  await shown(h, w2.id);
  assert.equal(warns(), 3, 'aynı anahtar için ikinci kez uyarılmaz');
});

test('işçi soketi: işçinin token\'ıyla post çalışır; dosya izni 0660', async () => {
  const h = newHub();
  await h.listenWorker();
  assert.equal(fs.statSync(WSOCK).mode & 0o777, 0o660);
  const w = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'r3' });
  const r = await rpc(WSOCK, { token: await tokenOf(h, w.id), method: 'post', params: { to: 'user', text: 'merhaba' } });
  assert.equal(r.ok, true, r.error);
  assert.ok(h.log.some((m) => m.from === 'r3' && m.text === 'merhaba'));
  h.closeWorker();
});

test("işçi soketi: token'sız, yanlış token, ana soket işçisinin token'ı → ret", async () => {
  const h = newHub();
  await h.listenWorker();
  const plain = h.spawn({ profile: 'env', role: 'worker', for: 'c', task: '', cwd: tmp, name: 'r4' });
  for (const token of [undefined, '', 'yanlis', await tokenOf(h, plain.id)]) {
    const r = await rpc(WSOCK, { token, method: 'post', params: { to: 'user', text: 'x' } });
    assert.equal(r.ok, false);
    assert.match(r.error, /işçi soketi/);
  }
  assert.ok(!h.log.some((m) => m.text === 'x'), 'anon değil: hiç çalışmadı');
  h.closeWorker();
});

test('işçi soketi: gate_decide, rule_add, agent_token, spawn, kill → ret', async () => {
  const h = newHub();
  await h.listenWorker();
  const w = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'r5' });
  const token = await tokenOf(h, w.id);
  const g = h.openGate('r5', 'kapı', '');
  for (const [method, params] of [['gate_decide', { seq: g, decision: 'yes' }], ['rule_add', { match: '.*' }], ['agent_token', { id: 'r5' }],
    ['spawn', { profile: 'env', task: 't' }], ['kill', { id: 'r5' }], ['plan_approve', {}], ['approve', { id: 'r5' }]] as const) {
    const r = await rpc(WSOCK, { token, method, params });
    assert.equal(r.ok, false, method);
  }
  assert.ok(h.gates.get(g), 'kapı hâlâ açık (karar verilmedi)');
  assert.ok(h.agents.has('r5'));
  h.closeWorker();
});

test('runAs işinde --worktree ve --verify reddedilir; devir notu git çalıştırmaz', async () => {
  const h = newHub();
  const repo = gitRepo();
  const RED = /kendi kimliğiyle komut çalıştırmaz \(runAs\)/;
  assert.throws(() => h.spawn({ profile: 'env', role: 'worker', for: 'b', task: 't', cwd: repo, worktree: true }), RED);
  assert.throws(() => h.spawn({ profile: 'env', role: 'worker', for: 'b', task: 't', cwd: repo, verify: 'true' }), RED);
  assert.throws(() => h.enqueue({ profile: 'env', task: 't', cwd: repo, verify: 'true', after: [], for: 'b' }), RED);
  const w = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd: repo, name: 'r6' });
  assert.ok(!fs.existsSync(path.join(repo, '.coban')), 'Çoban işçinin dizinine yazmaz');
  const note: string = await (h as any).handoffNote(w);
  assert.doesNotMatch(note, /dal:|commit|git status/);
  // the same note for an ordinary owner's job does read git
  const p = h.spawn({ profile: 'env', role: 'worker', for: 'c', task: '', cwd: repo, name: 'r6b' });
  assert.match(await (h as any).handoffNote(p), /dal:/);
});

test("workerSocket yoksa runAs'lı kullanıcının işi açık hatayla reddedilir", () => {
  const h = newHub(false);
  assert.throws(() => h.spawn({ profile: 'env', role: 'worker', for: 'b', task: 't', cwd: tmp }), /workerSocket/);
  assert.throws(() => h.enqueue({ profile: 'env', task: 't', cwd: tmp, after: [], for: 'b' }), /workerSocket/);
});

test("runAs'sız kullanıcılar ve sahipsiz işler bugünkü gibi", async () => {
  process.env.GIZLI = 'g';
  try {
    const h = newHub();
    const w = h.spawn({ profile: 'env', role: 'worker', for: 'c', task: '', cwd: tmp, name: 'r7' });
    const line = await shown(h, w.id);
    assert.match(line, /S=\[c\] .*G=\[g\]$/);
    assert.doesNotMatch(line, /isci\.sock/);
    const u = h.spawn({ profile: 'env', role: 'worker', task: '', cwd: tmp, name: 'r8' });
    assert.match(await shown(h, u.id), /S=\[\] .*G=\[g\]$/);
  } finally { delete process.env.GIZLI; }
});

test('doctor: runAs kullanıcısı için workerSocket ve sarmalayıcı denetimi', async () => {
  const cfgPath = path.join(tmp, 'doctor.json');
  const base = { orchestrator: 'o', profiles: [{ id: 'o', title: 'o', cmd: 'sleep' }] };
  const st = (cs: any[], name: string) => cs.filter((c) => c.name.startsWith(name)).map((c) => c.status);
  fs.writeFileSync(cfgPath, JSON.stringify({ ...base, telegram: { users: [{ ad: 'b', chatId: 1, runAs: WRAP }] } }));
  let cs = await runDoctor({ configPath: cfgPath, sock: path.join(tmp, 'none') });
  assert.ok(st(cs, 'runAs b').includes('fail'), 'workerSocket eksik');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...base, workerSocket: { path: WSOCK }, telegram: { users: [{ ad: 'b', chatId: 1, runAs: WRAP }] } }));
  cs = await runDoctor({ configPath: cfgPath, sock: path.join(tmp, 'none') });
  assert.deepEqual(st(cs, 'runAs b'), ['ok']);
  fs.writeFileSync(cfgPath, JSON.stringify({ ...base, workerSocket: { path: WSOCK }, telegram: { users: [{ ad: 'b', chatId: 1, runAs: `sudo -n -u b -- ${tmp}/yok` }] } }));
  cs = await runDoctor({ configPath: cfgPath, sock: path.join(tmp, 'none') });
  assert.ok(st(cs, 'runAs b').includes('fail'), 'sarmalayıcı çalıştırılamaz');
});

// ── owner isolation on the worker socket: a runAs worker sees and reaches only its own owner's jobs ──
const tok = async (h: Hub, id: string) => tokenOf(h, id);
const call = async (h: Hub, id: string, method: string, params: object = {}) => rpc(WSOCK, { token: await tok(h, id), method, params });
const setup = async () => {
  const h = newHub();
  await h.listenWorker();
  h.spawn({ profile: 'o', role: 'orchestrator' });
  const b1 = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'b1' });
  const b2 = h.spawn({ profile: 'env', role: 'worker', for: 'b', task: '', cwd: tmp, name: 'b2' });
  const c1 = h.spawn({ profile: 'env', role: 'worker', for: 'c', task: '', cwd: tmp, name: 'c1' });
  const m1 = h.spawn({ profile: 'env', role: 'worker', task: '', cwd: tmp, name: 'm1' });
  return { h, b1, b2, c1, m1 };
};

test('sahip yalıtımı: runAs işçisi başka sahibin işçisini read edemez, agents listesinde görmez', async () => {
  const { h } = await setup();
  for (const id of ['c1', 'm1']) {
    const r = await call(h, 'b1', 'read', { id });
    assert.equal(r.ok, false, id);
  }
  assert.equal((await call(h, 'b1', 'read', { id: 'b2' })).ok, true);
  const ag = await call(h, 'b1', 'agents');
  assert.equal(ag.ok, true, ag.error);
  const ids = ag.result.agents.map((a: any) => a.id).sort();
  assert.deepEqual(ids, ['b1', 'b2', 'orkestra']);
  assert.ok(!JSON.stringify(ag.result).includes('c1'));
  const ap = await call(h, 'b1', 'approvals');
  assert.ok(ap.result.approvals.every((a: any) => a.id.startsWith('b')));
  h.closeWorker();
});

test('sahip yalıtımı: send/post başka sahibe ret; orkestra, kendi sahibi ve user:<sahip> olur', async () => {
  const { h } = await setup();
  for (const to of ['c1', 'm1', 'user:c']) assert.equal((await call(h, 'b1', 'post', { to, text: 'sizinti' })).ok, false, to);
  assert.equal((await call(h, 'b1', 'send', { to: 'c1', text: 'sizinti' })).ok, false);
  assert.ok(!h.log.some((m) => m.text === 'sizinti'));
  for (const to of ['b2', 'orkestra', 'user:b']) assert.equal((await call(h, 'b1', 'post', { to, text: `ok-${to}` })).ok, true, to);
  const r = await call(h, 'b1', 'post', { to: 'user', text: 'herkese' });
  assert.equal(r.ok, true);
  assert.equal(h.log.find((m) => m.text === 'herkese')!.to, 'user:b', "'user' runAs işçisinde kendi sahibine daralır");
  // the other direction, on the main socket: another owner's worker can't message a runAs worker either
  await assert.rejects(h.handle('c1', 'post', { to: 'b1', text: 'ters' }));
  await assert.rejects(h.handle('c1', 'read', { id: 'b1' }));
  assert.ok(await h.handle('orkestra', 'post', { to: 'b1', text: 'orkestradan' }));
  h.closeWorker();
});

test('sahip yalıtımı: ortak kutu sahibe göre süzülür', async () => {
  const { h } = await setup();
  await h.handle('c1', 'post', { to: 'all', text: 'c-notu' });
  await h.handle('m1', 'post', { to: 'all', text: 'm-notu' });
  await h.handle('orkestra', 'post', { to: 'all', text: 'orkestra-notu' });
  assert.equal((await call(h, 'b1', 'post', { to: 'all', text: 'b-notu' })).ok, true);
  const texts = (r: any) => [...(r.result.board ?? [])].map((m: any) => m.text);
  const b2 = texts(await call(h, 'b2', 'inbox'));
  assert.deepEqual(b2.sort(), ['b-notu', 'orkestra-notu']);
  assert.deepEqual(texts(await call(h, 'b1', 'board')).sort(), ['b-notu', 'orkestra-notu']);
  const c1 = texts({ result: await h.handle('c1', 'inbox', {}) });
  assert.ok(!c1.includes('b-notu') && c1.includes('m-notu'), 'runAs notu başka sahibe gitmez');
  assert.ok(((await h.handle('user', 'board', { limit: 50 })) as any).board.some((m: any) => m.text === 'b-notu'), 'kullanıcı hepsini görür');
  h.closeWorker();
});

test('sahip yalıtımı: log, history, wait, gates yalnız kendi sahibi; diğer okuma yöntemleri kapalı', async () => {
  const { h } = await setup();
  await h.handle('c1', 'post', { to: 'orkestra', text: 'c-gizli' });
  await call(h, 'b1', 'post', { to: 'orkestra', text: 'b-acik' });
  const log = await call(h, 'b2', 'log', { limit: 500 });
  assert.ok(log.result.messages.some((m: any) => m.text === 'b-acik'));
  assert.ok(!log.result.messages.some((m: any) => m.text === 'c-gizli'));
  const hist = await call(h, 'b2', 'history', { limit: 500 });
  assert.equal(hist.ok, true, hist.error);
  assert.ok(hist.result.history.some((e: any) => e.text === 'b-acik'));
  assert.ok(hist.result.history.every((e: any) => e.sahip === 'b'));
  assert.equal((await call(h, 'b1', 'wait', { ids: ['c1'], timeout: 1 })).ok, false);
  const w = await call(h, 'b1', 'wait', { timeout: 1 });
  assert.ok(!JSON.stringify(w.result).match(/c1|m1/), JSON.stringify(w.result));
  const gc = h.openGate('c1', 'c-kapisi', '');
  const gb = await call(h, 'b1', 'gate_request', { title: 'b-kapisi' });
  assert.equal(gb.ok, true);
  const gl = await call(h, 'b2', 'gates');
  assert.deepEqual(gl.result.gates.map((g: any) => g.title), ['b-kapisi']);
  assert.equal((await call(h, 'b1', 'gate_wait', { seq: gc, timeout: 0 })).ok, false);
  for (const m of ['cost', 'rules', 'plan_show', 'bilinmeyen']) assert.equal((await call(h, 'b1', m)).ok, false, m);
  h.closeWorker();
});
