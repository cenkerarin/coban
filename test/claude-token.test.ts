// Long-lived Claude tokens (`claude setup-token`) kept as secret claude-token-<profile>: written without argv, read into
// the child's CLAUDE_CODE_OAUTH_TOKEN only (never the runAs wrapper's argv), listed without the value, and the usage
// poller falls back to the local estimate for such a profile without counting failures. Every token here is fake.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeTokenName, hasSecret, isClaudeCmd, keychainMdat, readSecret, readSecretSync, secretWrittenAt, writeSecret, deleteSecret } from '../src/secrets.ts';
import { claudeAuthEnv, Hub } from '../src/hub.ts';
import { UsagePoller, WHY_LONG_TOKEN } from '../src/usage-fetch.ts';
import { runDoctor } from '../src/doctor.ts';
import { tokenCmd } from '../src/token-cmd.ts';
import type { Config, Profile } from '../src/config.ts';

const VAL = 'sk-ant-oat01-SAHTE-test-token_0000';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-ctok-'));
const noVal = (x: unknown) => assert.ok(!JSON.stringify(x).includes(VAL), 'token sızdı');

test('claudeTokenName / isClaudeCmd', () => {
  assert.equal(claudeTokenName('h1'), 'claude-token-h1');
  assert.equal(claudeTokenName('H1'), null, 'büyük harf sır adı olamaz');
  assert.equal(claudeTokenName('../x'), null);
  assert.ok(isClaudeCmd({ cmd: 'claude --dangerously-skip-permissions' }));
  assert.ok(isClaudeCmd({ cmd: '/opt/bin/claude' }));
  assert.ok(!isClaudeCmd({ cmd: 'codex' }));
  assert.ok(!isClaudeCmd({ cmd: 'claude-wrapper' }));
});

test('file: writeSecret 0600 yazar, okunur, yaşı ve varlığı bilinir, silinir', async () => {
  const d = tmp();
  const o = { backend: 'file' as const, dir: path.join(d, 'sec') };
  const r = await writeSecret('claude-token-h1', VAL + '\n', o);
  assert.deepEqual(r, { ok: true });
  const f = path.join(d, 'sec', 'claude-token-h1');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  assert.deepEqual(await readSecret('claude-token-h1', o), { value: VAL });
  assert.deepEqual(readSecretSync('claude-token-h1', o), { value: VAL });
  assert.equal(await hasSecret('claude-token-h1', o), true);
  const at = await secretWrittenAt('claude-token-h1', o);
  assert.ok(at !== null && Math.abs(Date.now() - at) < 60_000);
  // Rewrite (update) keeps 0600 and leaves no temp file behind.
  assert.deepEqual(await writeSecret('claude-token-h1', VAL.replace('0000', '1111'), o), { ok: true });
  assert.deepEqual(fs.readdirSync(path.join(d, 'sec')), ['claude-token-h1']);
  assert.equal(await deleteSecret('claude-token-h1', o), true);
  assert.equal(await hasSecret('claude-token-h1', o), false);
  assert.deepEqual(readSecretSync('claude-token-h1', o), { value: null, why: 'missing' });
});

test('file: readSecretSync izni geniş dosyayı reddeder', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'claude-token-h1'), VAL, { mode: 0o644 });
  fs.chmodSync(path.join(d, 'claude-token-h1'), 0o644);
  assert.deepEqual(readSecretSync('claude-token-h1', { backend: 'file', dir: d }), { value: null, why: 'perms' });
});

test('writeSecret: geçersiz değer / env arka ucu / geçersiz ad', async () => {
  const d = tmp();
  for (const bad of ['', 'kisa', 'iki kelime-uzun-token', 'a"b-uzun-token-x', 'satır\nsonu-uzun-token']) {
    assert.deepEqual(await writeSecret('claude-token-h1', bad, { backend: 'file', dir: d }), { ok: false, why: 'invalid-value' });
  }
  assert.deepEqual(await writeSecret('claude-token-h1', VAL, { backend: 'env' }), { ok: false, why: 'env-backend' });
  assert.deepEqual(await writeSecret('../x', VAL, { backend: 'file', dir: d }), { ok: false, why: 'invalid-name' });
  assert.deepEqual(fs.readdirSync(d), []);
});

test('keychain: değer argv’de değil, stdin’den security -i ile gider', async () => {
  const calls: { cmd: string; args: string[]; input: string }[] = [];
  const r = await writeSecret('claude-token-h1', VAL, { backend: 'keychain', execIn: async (cmd, args, input) => { calls.push({ cmd, args, input }); return ''; } });
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'security');
  assert.deepEqual(calls[0].args, ['-i']);
  noVal(calls[0].args);
  assert.equal(calls[0].input, `add-generic-password -U -s "claude-token-h1" -a coban -w "${VAL}"\n`);
  const failed = await writeSecret('claude-token-h1', VAL, { backend: 'keychain', execIn: async () => { throw new Error('x'); } });
  assert.deepEqual(failed, { ok: false, why: 'failed' });
});

test('keychain: yaş ve varlık yalnız öznitelikten (-w yok)', async () => {
  const seen: string[][] = [];
  const attrs = 'keychain: "/x"\nattributes:\n    "mdat"<timedate>=0x32303236313231393130333030305A00  "20261219103000Z\\000"\n';
  const exec = async (_c: string, args: string[]) => { seen.push(args); return attrs; };
  assert.equal(await secretWrittenAt('claude-token-h1', { backend: 'keychain', exec }), Date.UTC(2026, 11, 19, 10, 30, 0));
  assert.equal(await hasSecret('claude-token-h1', { backend: 'keychain', exec }), true);
  assert.ok(seen.every((a) => !a.includes('-w')));
  assert.equal(keychainMdat('yok'), null);
  assert.equal(await hasSecret('claude-token-h1', { backend: 'keychain', exec: async () => { throw new Error('44'); } }), false);
});

test('claudeAuthEnv: claude profiline token, profilin kendi tokenına dokunmaz, devralınanı ayrı hesapta düşürür', () => {
  const read = () => VAL;
  const claude: Profile = { id: 'h1', title: 'h1', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: '/a' } };
  let env: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: 'devralinan' };
  assert.equal(claudeAuthEnv(claude, env, read), true);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, VAL);

  env = { CLAUDE_CODE_OAUTH_TOKEN: 'devralinan' };
  assert.equal(claudeAuthEnv(claude, env, () => null), false);
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in env, false, 'başka hesabın tokenı bu hesaba geçmez');

  env = { CLAUDE_CODE_OAUTH_TOKEN: 'devralinan' };
  claudeAuthEnv({ id: 'd', title: 'd', cmd: 'claude' }, env, () => null);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'devralinan', 'varsayılan hesap: kullanıcının kendi ortamı kalır');

  env = {};
  assert.equal(claudeAuthEnv({ id: 'h2', title: 'h2', cmd: 'claude', env: { CLAUDE_CODE_OAUTH_TOKEN: 'profil' } }, env, read), false);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'profil env’i sonra uygulanır; burada eklenmez');

  env = {};
  assert.equal(claudeAuthEnv({ id: 'c', title: 'c', cmd: 'codex' }, env, read), false);
  assert.deepEqual(env, {});
});

// ── Hub.spawn: a stand-in `claude` that only says whether it got the token, and its length ──
const T = tmp();
const BIN = path.join(T, 'bin'); fs.mkdirSync(BIN);
const FAKE = path.join(BIN, 'claude');
fs.writeFileSync(FAKE, '#!/bin/sh\necho "TOK=[${CLAUDE_CODE_OAUTH_TOKEN:+var}] LEN=[${#CLAUDE_CODE_OAUTH_TOKEN}] SEC=[${COBAN_SECRET_X:+var}]"\nsleep 30\n', { mode: 0o755 });
const WRAP = path.join(T, 'isci');
const ARGS = path.join(T, 'args.json');
fs.writeFileSync(WRAP, `#!${process.execPath}
const fs = require('fs'), { spawnSync } = require('child_process');
const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(ARGS)}, JSON.stringify(a));
const end = a.indexOf('--');
const env = { PATH: process.env.PATH };
for (const kv of a.slice(2, end)) { const i = kv.indexOf('='); env[kv.slice(0, i)] = kv.slice(i + 1); }
const r = spawnSync('/bin/sh', ['-c', a.slice(end + 1).join(' ')], { cwd: a[0], env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`, { mode: 0o755 });
const cfg = (): Config => ({
  orchestrator: 'o',
  telegram: { users: [{ ad: 'b', chatId: 1, runAs: WRAP }] },
  workerSocket: { path: path.join(T, 'w', 'isci.sock') },
  profiles: [
    { id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' },
    { id: 'h1', title: 'h1', cmd: FAKE, promptArg: '', env: { CLAUDE_CONFIG_DIR: path.join(T, 'acc') } },
  ],
} as Config);
const hubs: Hub[] = [];
after(() => { for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} try { h.closeWorker(); } catch {} } });
const until = async (f: () => boolean, ms = 6000) => {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); }
};
const line = async (h: Hub, id: string) => {
  let l = '';
  await until(() => { l = h.get(id).screenText(20).split('\n').find((x) => x.startsWith('TOK=[')) ?? ''; return !!l; });
  return l.trim();
};

test('spawn: token yalnız ortamda; komut satırında yok; COBAN_SECRET_* işçiye geçmez', async () => {
  const h = new Hub(cfg()); hubs.push(h);
  const asked: string[] = [];
  h.claudeToken = (p) => { asked.push(p.id); return VAL; };
  process.env.COBAN_SECRET_X = 'gizli-deger';
  try {
    const a = h.spawn({ profile: 'h1', role: 'worker', task: '', cwd: T, name: 'k1' });
    assert.equal(await line(h, 'k1'), `TOK=[var] LEN=[${VAL.length}] SEC=[]`);
    assert.deepEqual(asked, ['h1']);
    noVal((a as any).cmd ?? '');
  } finally { delete process.env.COBAN_SECRET_X; }
});

test('spawn: tokensız profil /login ile açılır (değişken yok)', async () => {
  const h = new Hub(cfg()); hubs.push(h);
  h.claudeToken = () => null;
  h.spawn({ profile: 'h1', role: 'worker', task: '', cwd: T, name: 'k2' });
  assert.equal(await line(h, 'k2'), 'TOK=[] LEN=[0] SEC=[]');
});

test('spawn runAs: token sarmalayıcının argv’sine konmaz (o yolda kapalı)', async () => {
  const h = new Hub(cfg()); hubs.push(h);
  let asked = 0;
  h.claudeToken = () => { asked++; return VAL; };
  h.spawn({ profile: 'h1', role: 'worker', task: '', cwd: T, name: 'k3', for: 'b' });
  assert.equal(await line(h, 'k3'), 'TOK=[] LEN=[0] SEC=[]');
  assert.equal(asked, 0, 'runAs yolunda token hiç okunmaz');
  noVal(fs.readFileSync(ARGS, 'utf8'));
});

// ── usage poller ──
test('usage: kalıcı tokenlı profilde giriş dolmuşsa tahmine düşer, hata sayılmaz, sık denenmez', async () => {
  const p: Profile = { id: 'u1', title: 'u1', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: path.join(T, 'u1acc') } };
  let fetched = 0;
  const poller = new UsagePoller({
    profiles: () => [p],
    readToken: async () => ({ token: null, why: 'expired' }),
    longToken: async () => true,
    fetch: (async () => { fetched++; throw new Error('çağrılmamalı'); }) as any,
    intervalMs: 300_000,
  });
  await poller.tick(1_000);
  const s = poller.state(p)!;
  assert.equal(fetched, 0);
  assert.equal(s.fails, 0);
  assert.equal(s.err, WHY_LONG_TOKEN);
  assert.equal(s.nextAt, 1_000 + 300_000);
  await poller.tick(2_000);   // not again before the interval
  assert.equal(poller.state(p)!.nextAt, 301_000);
});

test('usage: kalıcı token olsa da geçerli /login varsa sunucudan okunur', async () => {
  const p: Profile = { id: 'u2', title: 'u2', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: path.join(T, 'u2acc') } };
  let auth = '';
  const poller = new UsagePoller({
    profiles: () => [p],
    readToken: async () => ({ token: 'giris-erisim' }),
    longToken: async () => true,
    fetch: (async (_u: string, init: any) => { auth = init.headers.Authorization; return new Response(JSON.stringify({ five_hour: { utilization: 10, resets_at: null } }), { status: 200 }); }) as any,
  });
  await poller.tick(1_000);
  assert.equal(auth, 'Bearer giris-erisim');
  assert.equal(poller.state(p)!.err, undefined);
});

// ── doctor ──
const doctorCfg = (d: string) => {
  const f = path.join(d, 'c.json');
  fs.writeFileSync(f, JSON.stringify({ orchestrator: 'h1', profiles: [{ id: 'h1', title: 'H1', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: path.join(d, 'acc') } }] }));
  return f;
};
const tokCheck = (cs: any[]) => cs.find((c) => c.name === 'profil h1 token');
const loginCheck = (cs: any[]) => cs.find((c) => c.name === 'profil h1 giriş');

test('doctor: kalıcı token varken boş CLAUDE_CONFIG_DIR "giriş yapılmamış" uyarısı vermez; token yoksa verir', async () => {
  const d = tmp();
  const env = { ...process.env, COBAN_SECRETS: 'file', COBAN_SECRETS_DIR: path.join(d, 'sec') };
  const base = { configPath: doctorCfg(d), sock: path.join(d, 's.sock'), env, readCreds: async () => ({ token: 'gecerli' }) };
  let cs = await runDoctor(base);
  assert.equal(loginCheck(cs)?.status, 'warn');
  assert.match(loginCheck(cs).msg, /giriş yapılmamış olabilir/);

  assert.deepEqual(await writeSecret('claude-token-h1', VAL, { env }), { ok: true });
  cs = await runDoctor(base);
  assert.equal(loginCheck(cs)?.status, 'ok');
  assert.equal(loginCheck(cs).msg, 'kalıcı token kullanılıyor (/login gerekmez)');
  assert.equal(cs.filter((c) => c.name === 'profil h1 giriş').length, 1);
  noVal(cs);
});

test('doctor: token yok + giriş dolmuş → setup-token ipucu; token var → ok, değer yok', async () => {
  const d = tmp();
  const env = { ...process.env, COBAN_SECRETS: 'file', COBAN_SECRETS_DIR: path.join(d, 'sec') };
  const base = { configPath: doctorCfg(d), sock: path.join(d, 's.sock'), env };
  let cs = await runDoctor({ ...base, readCreds: async () => ({ token: null, why: 'expired' }) });
  assert.equal(tokCheck(cs)?.status, 'warn');
  assert.match(tokCheck(cs).hint, /claude setup-token.*coban token set h1/);

  cs = await runDoctor({ ...base, readCreds: async () => ({ token: 'gecerli' }) });
  assert.equal(tokCheck(cs), undefined, 'geçerli girişte ipucu yok');

  assert.deepEqual(await writeSecret('claude-token-h1', VAL, { env }), { ok: true });
  cs = await runDoctor({ ...base, readCreds: async () => { throw new Error('okunmamalı'); } });
  assert.equal(tokCheck(cs)?.status, 'ok');
  assert.match(tokCheck(cs).msg, /kalıcı token var \(0 gün/);
  noVal(cs);

  cs = await runDoctor({ ...base, now: Date.now() + 340 * 86_400_000 });
  assert.equal(tokCheck(cs)?.status, 'warn', 'bir yıla yaklaşınca yenile uyarısı');
});

// ── coban token ──
test('coban token set/ls/rm: değer ekrana çıkmaz; ajan içinden ve Claude olmayan profile reddedilir', async () => {
  const d = tmp();
  const env = { ...process.env, COBAN_SECRETS: 'file', COBAN_SECRETS_DIR: path.join(d, 'sec') };
  const profiles: Profile[] = [
    { id: 'h1', title: 'h1', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: '/x' } },
    { id: 'h2', title: 'h2', cmd: 'claude' },
    { id: 'cx', title: 'cx', cmd: 'codex' },
  ];
  const lines: string[] = [];
  const io = (o: object = {}) => ({ inAgent: false, profiles, env, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), readValue: async () => VAL + '\n', ...o });

  assert.equal(await tokenCmd(['set', 'h1'], io({ inAgent: true })), 1);
  assert.equal(await tokenCmd(['set', 'cx'], io()), 1);
  assert.equal(await tokenCmd(['set', 'yok'], io()), 1);
  assert.equal(await tokenCmd(['set'], io()), 2);
  assert.equal(await tokenCmd(['set', 'h1'], io({ readValue: async () => '  \n' })), 1);
  assert.equal(await tokenCmd(['set', 'h1'], io({ env: { ...env, COBAN_SECRETS: 'env' } })), 1);
  assert.equal(await hasSecret('claude-token-h1', { env }), false);

  assert.equal(await tokenCmd(['set', 'h1'], io()), 0);
  assert.deepEqual(await readSecret('claude-token-h1', { env }), { value: VAL });

  lines.length = 0;
  assert.equal(await tokenCmd(['ls'], io()), 0);
  assert.deepEqual(lines, ['h1  var · 0 gün önce kuruldu', 'h2  yok']);

  assert.equal(await tokenCmd(['rm', 'h1'], io()), 0);
  assert.equal(await tokenCmd(['rm', 'h1'], io()), 1);
  noVal(lines);
});
