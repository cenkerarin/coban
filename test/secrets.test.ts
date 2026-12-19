// Secret backends: keychain (macOS default), file (permission-checked, default elsewhere), env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretBackend, secretsDir, readSecret, setupHint, SECRET_NAME_RE } from '../src/secrets.ts';

const VAL = 'sk-sahte-DEGER-123';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-secrets-'));
function put(dir: string, name: string, body: string, mode: number) {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, mode);
  return p;
}
const noVal = (x: unknown) => assert.ok(!JSON.stringify(x).includes(VAL), `value leaked: ${JSON.stringify(x)}`);

test('darwin varsayılanı keychain, linux varsayılanı file, COBAN_SECRETS ezer', () => {
  assert.equal(secretBackend({}, 'darwin'), 'keychain');
  assert.equal(secretBackend({}, 'linux'), 'file');
  assert.equal(secretBackend({ COBAN_SECRETS: 'file' }, 'darwin'), 'file');
  assert.equal(secretBackend({ COBAN_SECRETS: 'env' }, 'linux'), 'env');
  assert.equal(secretBackend({ COBAN_SECRETS: 'keychain' }, 'linux'), 'keychain');
  assert.equal(secretBackend({ COBAN_SECRETS: 'bogus' }, 'linux'), 'file', 'unknown value → platform default');
  assert.equal(secretsDir({ COBAN_SECRETS_DIR: '/x/y' }), '/x/y');
  assert.equal(secretsDir({}), path.join(os.homedir(), '.config', 'coban', 'secrets'));
});

test('file: 0400 ve 0600 okunur, sondaki satır sonu atılır', async () => {
  const d = tmp();
  put(d, 'coban/telegram-bot', VAL + '\n', 0o400);
  assert.deepEqual(await readSecret('coban/telegram-bot', { backend: 'file', dir: d }), { value: VAL });
  put(d, 'b', VAL + '\r\n', 0o600);
  assert.deepEqual(await readSecret('b', { backend: 'file', dir: d }), { value: VAL });
});

test('file: 0440 / 0644 / 0604 → perms', async () => {
  for (const m of [0o440, 0o644, 0o604]) {
    const d = tmp();
    put(d, 'k', VAL, m);
    const r = await readSecret('k', { backend: 'file', dir: d });
    assert.deepEqual(r, { value: null, why: 'perms' }, m.toString(8));
    noVal(r);
  }
});

test('file: sembolik bağ → perms (hedef 0400 olsa da)', async () => {
  const d = tmp();
  const target = put(d, 'real', VAL, 0o400);
  fs.symlinkSync(target, path.join(d, 'link'));
  const r = await readSecret('link', { backend: 'file', dir: d });
  assert.deepEqual(r, { value: null, why: 'perms' });
  noVal(r);
});

test('file: başka sahip → perms', async () => {
  const d = tmp();
  put(d, 'k', VAL, 0o400);
  const r = await readSecret('k', { backend: 'file', dir: d, uid: process.getuid!() + 1 });
  assert.deepEqual(r, { value: null, why: 'perms' });
  noVal(r);
});

test('file: yok → missing; boş → missing', async () => {
  const d = tmp();
  assert.deepEqual(await readSecret('nope', { backend: 'file', dir: d }), { value: null, why: 'missing' });
  assert.deepEqual(await readSecret('nope', { backend: 'file', dir: path.join(d, 'no-dir') }), { value: null, why: 'missing' });
  put(d, 'empty', ' \n', 0o400);
  assert.deepEqual(await readSecret('empty', { backend: 'file', dir: d }), { value: null, why: 'missing' });
});

test('geçersiz ad → invalid-name', async () => {
  const d = tmp();
  put(d, 'x', VAL, 0o400);
  for (const n of ['../x', 'a/../b', '/abs', 'A', '', 'a//b', 'a/', './x', 'a/./x']) {
    for (const backend of ['file', 'env', 'keychain'] as const) {
      const r = await readSecret(n, { backend, dir: path.join(d, 'sub'), env: {}, exec: async () => VAL });
      assert.deepEqual(r, { value: null, why: 'invalid-name' }, `${backend} ${JSON.stringify(n)}`);
    }
  }
  assert.ok(SECRET_NAME_RE.test('coban/telegram-bot'));
  assert.ok(!SECRET_NAME_RE.test('/abs'));
});

test('env: COBAN_SECRET_COBAN_TELEGRAM_BOT okunur', async () => {
  const env = { COBAN_SECRET_COBAN_TELEGRAM_BOT: VAL + '\n', COBAN_SECRET_A_B_C: '  ' };
  assert.deepEqual(await readSecret('coban/telegram-bot', { backend: 'env', env }), { value: VAL });
  assert.deepEqual(await readSecret('a.b-c', { backend: 'env', env }), { value: null, why: 'missing' });
  assert.deepEqual(await readSecret('zz', { backend: 'env', env }), { value: null, why: 'missing' });
  // backend chosen from the same env when not given
  assert.deepEqual(await readSecret('coban/telegram-bot', { env: { ...env, COBAN_SECRETS: 'env' } }), { value: VAL });
});

test('keychain: security çağrısı aynı argümanlarla', async () => {
  const calls: string[][] = [];
  const exec = async (cmd: string, a: string[]) => { calls.push([cmd, ...a]); return VAL + '\n'; };
  assert.deepEqual(await readSecret('coban/telegram-bot', { backend: 'keychain', exec }), { value: VAL });
  assert.deepEqual(calls, [['security', 'find-generic-password', '-s', 'coban/telegram-bot', '-w']]);
  const r = await readSecret('coban/telegram-bot', { backend: 'keychain', exec: async () => { throw new Error(`security: ${VAL}`); } });
  assert.deepEqual(r, { value: null, why: 'missing' });
  noVal(r);
  assert.deepEqual(await readSecret('x', { backend: 'keychain', exec: async () => '\n' }), { value: null, why: 'missing' });
});

test("hiçbir dönüşte ya da setupHint'te değer geçmez", async () => {
  const d = tmp();
  put(d, 'k', VAL, 0o644);
  for (const r of [
    await readSecret('k', { backend: 'file', dir: d }),
    await readSecret('missing', { backend: 'file', dir: d }),
    await readSecret('k', { backend: 'env', env: {} }),
    await readSecret('../k', { backend: 'file', dir: d }),
  ]) { assert.equal(r.value, null); noVal(r); }
  assert.equal(setupHint('coban/telegram-bot', 'keychain'), 'security add-generic-password -s coban/telegram-bot -a coban -w');
  const f = setupHint('coban/telegram-bot', 'file', '/s');
  assert.match(f, /install -d -m 0700 \/s\/coban/);
  assert.match(f, /install -m 0400 \/dev\/stdin \/s\/coban\/telegram-bot/);
  assert.match(setupHint('coban/telegram-bot', 'env'), /^export COBAN_SECRET_COBAN_TELEGRAM_BOT=/);
  for (const b of ['keychain', 'file', 'env'] as const) noVal(setupHint('k', b, d));
});
