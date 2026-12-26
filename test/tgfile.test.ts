// Files to the user's Telegram (`coban post user[:ad] --file`): multipart uploads (src/telegram-api.ts), which paths
// may go out (src/tgfile.ts: roots, realpath, deny list, size/kind), who may send (src/hub.ts) and to whom (src/telegram.ts).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TgApi, type TgUpload } from '../src/telegram-api.ts';
import { checkSendFile, defaultRoots, deniedPath, inRoots, readSendFile, resolveRoots, PHOTO_MAX, type SendFile } from '../src/tgfile.ts';
import { Bridge, type BridgeHub } from '../src/telegram.ts';
import { Hub } from '../src/hub.ts';
import type { Config, TelegramUser } from '../src/config.ts';

const TOKEN = '123456:SECRET-token-ABCdef';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-tgfile-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const root = path.join(tmp, 'kok'), out = path.join(tmp, 'dis');
fs.mkdirSync(root); fs.mkdirSync(out);
const put = (p: string, data: string | Buffer) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
const roots = resolveRoots([root]);

// ── TgApi: multipart bodies ──
type Call = { url: string; init: any; form: FormData; raw: string };
function fakeFetch(result: any = { message_id: 7 }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: any) => {
    assert.ok(init.body instanceof FormData, 'multipart body');
    assert.equal(init.headers, undefined, 'fetch sets the multipart content-type with its boundary');
    const r = new Response(init.body);
    calls.push({ url: String(url), init, form: init.body, raw: `${r.headers.get('content-type')}\n${await r.text()}` });
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const up = (name: string, data: Buffer = PNG, mime = 'image/png'): TgUpload => ({ name, data, mime });

test('sendPhoto: multipart/form-data with chat_id, caption and the file part', async () => {
  const { f, calls } = fakeFetch();
  const id = await new TgApi(TOKEN, f).sendPhoto(5, up('ekran.png'), 'açıklama');
  assert.equal(id, 7);
  assert.match(calls[0].url, /\/sendPhoto$/);
  assert.equal(calls[0].form.get('chat_id'), '5');
  assert.equal(calls[0].form.get('caption'), 'açıklama');
  const file = calls[0].form.get('photo') as File;
  assert.equal(file.name, 'ekran.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
  assert.match(calls[0].raw, /^multipart\/form-data; boundary=/);
  assert.match(calls[0].raw, /name="photo"; filename="ekran.png"/);
  assert.match(calls[0].raw, /name="chat_id"\r\n\r\n5\r\n/);
});

test('sendDocument: the document part; caption cut to 1024', async () => {
  const { f, calls } = fakeFetch();
  await new TgApi(TOKEN, f).sendDocument(9, up('rapor.pdf', Buffer.from('%PDF-1.4 x'), 'application/pdf'), 'x'.repeat(2000));
  assert.match(calls[0].url, /\/sendDocument$/);
  assert.equal((calls[0].form.get('document') as File).name, 'rapor.pdf');
  assert.match(calls[0].raw, /name="document"; filename="rapor.pdf"\r\nContent-Type: application\/pdf/);
  assert.equal(String(calls[0].form.get('caption')).length, 1024);
  assert.equal(calls[0].form.get('photo'), null);
});

test('sendMediaGroup: media JSON with attach:// refs, caption on the first; 2–10 files', async () => {
  const { f, calls } = fakeFetch([{ message_id: 11 }, { message_id: 12 }]);
  const api = new TgApi(TOKEN, f);
  assert.equal(await api.sendMediaGroup(5, 'photo', [up('a.png'), up('b.png')], 'iki'), 11);
  const media = JSON.parse(String(calls[0].form.get('media')));
  assert.deepEqual(media, [{ type: 'photo', media: 'attach://f0', caption: 'iki' }, { type: 'photo', media: 'attach://f1' }]);
  assert.equal((calls[0].form.get('f1') as File).name, 'b.png');
  await assert.rejects(api.sendMediaGroup(5, 'photo', [up('a.png')]), /2–10/);
  await assert.rejects(api.sendMediaGroup(5, 'photo', Array.from({ length: 11 }, (_, i) => up(`${i}.png`))), /2–10/);
  assert.equal(calls.length, 1);
});

test('size limits are checked before sending; errors carry no token', async () => {
  const { f, calls } = fakeFetch();
  const api = new TgApi(TOKEN, f);
  await assert.rejects(api.sendPhoto(5, up('b.png', Buffer.alloc(PHOTO_MAX + 1))), /çok büyük/);
  await assert.rejects(api.sendDocument(5, up('b.bin', Buffer.alloc(50 * 1024 * 1024 + 1))), /çok büyük/);
  await assert.rejects(api.sendDocument(5, up('e.bin', Buffer.alloc(0))), /boş/);
  assert.equal(calls.length, 0);
  const bad = (async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: `bad ${TOKEN}` }), { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(new TgApi(TOKEN, bad).sendPhoto(5, up('a.png')), (e: Error) => !e.message.includes('SECRET') && /sendPhoto: 400/.test(e.message));
});

// ── deny list ──
test('deny list: ssh, claude dirs, keys, .env, keychains, credentials are refused anywhere', () => {
  const h = '/home/u';
  for (const p of [`${h}/.ssh/id_ed25519`, `${h}/.ssh/ekran.png`, `${h}/.claude/x.png`, `${h}/.claude-hesap4/a.png`, `${h}/.claude.json`,
    '/srv/hub/repos/x/.claude/settings.json', '/srv/hub/repos/x/server.key', '/r/AuthKey_ABC.p8', '/r/.env', '/r/.env.local', '/r/prod.env',
    `${h}/Library/Keychains/login.keychain-db`, '/r/credentials.json', `${h}/.aws/credentials`, '/r/id_rsa.pub', `${h}/.netrc`, '/r/cert.pem', `${h}/.gnupg/a.png`]) {
    assert.ok(deniedPath(p), `refused: ${p}`);
  }
  assert.ok(deniedPath('/x/secrets/a.png', ['/x/secrets']), 'coban secrets dir');
  for (const p of ['/tmp/claude-1001/s/ekran.png', '/srv/hub/repos/x/docs/rapor.pdf', `${h}/foto.jpg`, '/r/environment.txt']) assert.equal(deniedPath(p), null, `allowed: ${p}`);
});

test('deny list: any dot-named directory or file is hidden (~/.config/x/key, ~/.npmrc, ~/.netrc, .git/config)', () => {
  const h = '/home/u';
  assert.equal(deniedPath(`${h}/.config/x/key`), 'gizli dizin');
  assert.equal(deniedPath(`${h}/.config/gh/hosts.yml`), 'gizli dizin');
  assert.equal(deniedPath('/srv/hub/repos/x/.git/config'), 'gizli dizin');
  assert.equal(deniedPath(`${h}/.local/share/a.png`), 'gizli dizin');
  assert.equal(deniedPath(`${h}/.bash_history`), 'gizli dosya');
  assert.equal(deniedPath('/r/.gitconfig'), 'gizli dosya');
  assert.ok(deniedPath(`${h}/.npmrc`));
  assert.ok(deniedPath(`${h}/.netrc`));
  assert.equal(deniedPath(`${h}/Library/Keychains/x.db`), 'gizli dizin', 'non-dot DENY_DIRS still apply');
  assert.equal(deniedPath(`${h}/docs/a.b.c.pdf`), null, 'a dot inside a name is fine');
});

test('defaultRoots: never the home folder, nor an orchestrator cwd that is (or holds) home', () => {
  const ev = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'ev-')));
  const proj = path.join(ev, 'proje'); fs.mkdirSync(proj);
  assert.deepEqual(defaultRoots(undefined, ev), ['/srv/hub/repos', '/tmp/claude-*']);
  assert.deepEqual(defaultRoots(ev, ev), ['/srv/hub/repos', '/tmp/claude-*'], 'orchestrator in ~ → no cwd root');
  assert.deepEqual(defaultRoots(ev + '/', ev), ['/srv/hub/repos', '/tmp/claude-*']);
  assert.deepEqual(defaultRoots('/', ev), ['/srv/hub/repos', '/tmp/claude-*'], '/ holds home');
  assert.deepEqual(defaultRoots(proj, ev), [proj, '/srv/hub/repos', '/tmp/claude-*'], 'a project dir under ~ is fine');
  const f = put(path.join(ev, 'belge.pdf'), '%PDF');
  const r = resolveRoots(defaultRoots(ev, ev), ev);
  assert.throws(() => checkSendFile(f, r), /dışında/, 'a file in ~ is outside the default roots');
});

test('fileRoots with ~: a normal file in home is allowed, a dot segment still refused', () => {
  const ev = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'ev-')));
  const r = resolveRoots(['~'], ev);
  const ok = put(path.join(ev, 'Belgeler', 'rapor.pdf'), '%PDF');
  assert.equal(checkSendFile(ok, r).path, ok);
  const key = put(path.join(ev, '.config', 'x', 'key'), 'secret');
  assert.throws(() => checkSendFile(key, r), /^Error: dosya key: gizli dosya, gönderilmez$/);
  for (const n of ['.npmrc', '.netrc', '.zsh_history']) assert.throws(() => checkSendFile(put(path.join(ev, n), 'x'), r), /gizli/, n);
  fs.symlinkSync(key, path.join(ev, 'masum.txt'));
  assert.throws(() => checkSendFile(path.join(ev, 'masum.txt'), r), /gizli/, 'through a symlink too');
});

test('checkSendFile: a denied file inside a root is still refused (also through a symlink)', () => {
  const key = put(path.join(root, 'k', 'server.key'), 'x');
  assert.throws(() => checkSendFile(key, roots), /^Error: dosya server\.key: gizli dosya, gönderilmez$/);
  const env = put(path.join(root, '.env'), 'A=1');
  assert.throws(() => checkSendFile(env, roots), /gizli/);
  put(path.join(root, '.ssh', 'id_rsa'), 'x');
  fs.symlinkSync(path.join(root, '.ssh', 'id_rsa'), path.join(root, 'masum.png'));
  assert.throws(() => checkSendFile(path.join(root, 'masum.png'), roots), /gizli/);
});

// ── roots, realpath ──
test('checkSendFile: outside the roots, relative, missing, not a file, empty → one-line errors without the path', () => {
  const o = put(path.join(out, 'disarda.png'), PNG);
  for (const [p, re] of [[o, /izinli dizinlerin dışında/], ['rel/a.png', /mutlak yol/], [path.join(root, 'yok.png'), /bulunamadı/], [root, /düzenli dosya değil/], [put(path.join(root, 'bos.txt'), ''), /boş/]] as const) {
    assert.throws(() => checkSendFile(p, roots), (e: Error) => re.test(e.message) && !e.message.includes(tmp) && !e.message.includes('\n'));
  }
  // ../ out of a root
  assert.throws(() => checkSendFile(path.join(root, '..', 'dis', 'disarda.png'), roots), /dışında/);
});

test('checkSendFile: a symlink escaping the root is refused; one staying inside resolves to its real path', () => {
  const o = put(path.join(out, 'gizli.png'), PNG);
  fs.symlinkSync(o, path.join(root, 'kacis.png'));
  assert.throws(() => checkSendFile(path.join(root, 'kacis.png'), roots), /dışında/);
  fs.symlinkSync(out, path.join(root, 'dizin'));
  assert.throws(() => checkSendFile(path.join(root, 'dizin', 'gizli.png'), roots), /dışında/);
  const inside = put(path.join(root, 'ic.png'), PNG);
  fs.symlinkSync(inside, path.join(root, 'link.png'));
  assert.equal(checkSendFile(path.join(root, 'link.png'), roots).path, inside);
});

test('checkSendFile: kind from extension + magic bytes, sizes', () => {
  const ok = checkSendFile(put(path.join(root, 'a.png'), PNG), roots);
  assert.deepEqual(ok, { path: path.join(root, 'a.png'), name: 'a.png', kind: 'photo', size: PNG.length });
  assert.equal(checkSendFile(put(path.join(root, 'sahte.png'), 'not a png'), roots).kind, 'document', 'bytes disagree → document');
  assert.equal(checkSendFile(put(path.join(root, 'r.pdf'), '%PDF'), roots).kind, 'document');
  const big = path.join(root, 'buyuk.bin');
  fs.writeFileSync(big, ''); fs.truncateSync(big, 50 * 1024 * 1024 + 1);
  assert.throws(() => checkSendFile(big, roots), /çok büyük/);
  const bigPng = path.join(root, 'buyuk.png');
  fs.writeFileSync(bigPng, PNG); fs.truncateSync(bigPng, PHOTO_MAX + 1);
  assert.equal(checkSendFile(bigPng, roots).kind, 'document', 'a photo over 10 MB goes as a document');
});

test('roots: ~ and a "<dir>/<prefix>*" pattern (/tmp/claude-*)', () => {
  const home = put(path.join(tmp, 'ev', 'f.png'), PNG);
  const r = resolveRoots(['~', path.join(tmp, 'claude-*')], path.join(tmp, 'ev'));
  assert.ok(inRoots(home, r));
  const scratch = put(path.join(tmp, 'claude-1001', 'x', 'a.png'), PNG);
  assert.ok(inRoots(scratch, r));
  assert.ok(!inRoots(put(path.join(tmp, 'baska', 'a.png'), PNG), r));
  assert.ok(!inRoots(path.join(tmp, 'claude-'), r));
});

test('readSendFile: refuses a path swapped for a symlink after the check', () => {
  const p = put(path.join(root, 'degisen.png'), PNG);
  const f = checkSendFile(p, roots);
  assert.deepEqual(readSendFile(f), PNG);
  fs.rmSync(p);
  fs.symlinkSync(put(path.join(out, 'baska.png'), PNG), p);
  assert.throws(() => readSendFile(f), /yol değişmiş/);
});

// ── hub: who may send, to whom ──
const sh = 'sh -c "sleep 30"';
const USERS: TelegramUser[] = [{ ad: 'cenker', chatId: 111 }, { ad: 'selin', chatId: 222 }];
const cfg: Config = { orchestrator: 'o', telegram: { users: USERS, fileRoots: [root] }, profiles: ['o', 'w'].map((id) => ({ id, title: id, cmd: sh, promptArg: '' })) };
const hub = new Hub(cfg);
after(() => { for (const id of [...hub.order]) hub.kill(id); });

test('hub: only the orchestrator, only to user / user:<ad>; the Mac sees the path, the log only the name', async () => {
  const orch = hub.spawn({ profile: 'o', role: 'orchestrator', cwd: tmp });
  const w = hub.spawn({ profile: 'w', role: 'worker', task: 't', cwd: tmp });
  const p = put(path.join(root, 'grafik.png'), PNG);
  const notes: any[] = [];
  hub.on('notify', (m) => notes.push(m));
  await hub.handle(orch.id, 'post', { to: 'user:selin', text: 'işte', files: [p] });
  const m = notes.at(-1);
  assert.equal(m.to, 'user:selin');
  assert.equal(m.caption, 'işte');
  assert.deepEqual(m.files.map((f: SendFile) => [f.path, f.kind]), [[p, 'photo']]);
  assert.match(m.text, new RegExp(`📎 ${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'the Mac UI shows the path as text');
  await assert.rejects(hub.handle(w.id, 'post', { to: 'user', text: 'x', files: [p] }), /yalnız orkestratörden/);
  await assert.rejects(hub.handle('anon', 'post', { to: 'user', text: 'x', files: [p] }), /yalnız orkestratörden/);
  await assert.rejects(hub.handle('user', 'post', { to: 'user', text: 'x', files: [p] }), /yalnız orkestratörden/);
  await assert.rejects(hub.handle(orch.id, 'post', { to: w.id, text: 'x', files: [p] }), /yalnız user/);
  await assert.rejects(hub.handle(orch.id, 'post', { to: 'all', text: 'x', files: [p] }), /yalnız user/);
  await assert.rejects(hub.handle(orch.id, 'post', { to: 'user', text: 'x', files: Array(11).fill(p) }), /en çok 10/);
  await assert.rejects(hub.handle(orch.id, 'post', { to: 'user', text: 'x', files: [put(path.join(out, 'd.png'), PNG)] }), /dışında/);
  await assert.rejects(hub.handle(orch.id, 'post', { to: 'user', text: 'x'.repeat(1025), files: [p] }), /1024/);
  assert.equal(notes.length, 1, 'nothing else went out');
  assert.ok(!hub.log.some((x) => x.to === w.id && x.files), 'no file to an agent');
});

// ── bridge: routing ──
class FakeHub extends EventEmitter implements BridgeHub {
  orchestratorId = 'orch';
  gates = { list: () => [] };
  approvals() { return []; }
  list() { return []; }
  record() {}
  async handle(): Promise<unknown> { return { ok: true }; }
}
class FakeApi {
  sent: { chatId: number; text: string }[] = [];
  ups: { m: string; chatId: number; names: string[]; caption?: string }[] = [];
  private n = 100;
  async send(chatId: number, text: string) { this.sent.push({ chatId, text }); return ++this.n; }
  async edit() {}
  async answer() {}
  async getUpdates() { return []; }
  async sendPhoto(chatId: number, f: TgUpload, caption?: string) { this.ups.push({ m: 'photo', chatId, names: [f.name], caption }); return ++this.n; }
  async sendDocument(chatId: number, f: TgUpload, caption?: string) { this.ups.push({ m: 'document', chatId, names: [f.name], caption }); return ++this.n; }
  async sendMediaGroup(chatId: number, kind: string, fs_: TgUpload[], caption?: string) { this.ups.push({ m: `group:${kind}`, chatId, names: fs_.map((f) => f.name), caption }); return ++this.n; }
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('bridge: user:<ad> → only that chat; photos as an album, documents apart; caption once', async () => {
  const fh = new FakeHub(), api = new FakeApi();
  const b = new Bridge(fh, { users: USERS, notifyDelay: 0 }, api as any);
  b.attach();
  const a = checkSendFile(put(path.join(root, 'b1.png'), PNG), roots), c = checkSendFile(put(path.join(root, 'b2.png'), PNG), roots);
  const d = checkSendFile(put(path.join(root, 'n.txt'), 'not'), roots);
  fh.emit('notify', { id: 1, from: 'orch', to: 'user:selin', text: 'x', caption: 'bak', files: [a, c, d] });
  await tick();
  assert.deepEqual(api.ups, [
    { m: 'group:photo', chatId: 222, names: ['b1.png', 'b2.png'], caption: '💬 orch\nbak' },
    { m: 'document', chatId: 222, names: ['n.txt'], caption: undefined },
  ]);
  assert.equal(api.sent.length, 0, 'no text message besides');
  api.ups.length = 0;
  fh.emit('notify', { id: 2, from: 'orch', to: 'user', text: 'x', caption: '', files: [a] });
  await tick();
  assert.deepEqual(api.ups.map((u) => [u.m, u.chatId]), [['photo', 111], ['photo', 222]]);
  api.ups.length = 0;
  fh.emit('notify', { id: 3, from: 'orch', to: 'user:kimse', text: 'x', files: [a] });
  await tick();
  assert.equal(api.ups.length, 0, 'unknown person: nobody');
  // the file vanished before sending: that person gets one line, without the path
  fs.rmSync(d.path);
  fh.emit('notify', { id: 4, from: 'orch', to: 'user:cenker', text: 'x', files: [d] });
  await tick();
  assert.equal(api.sent.length, 1);
  assert.equal(api.sent[0].chatId, 111);
  assert.match(api.sent[0].text, /dosya gönderilemedi/);
  assert.ok(!api.sent[0].text.includes(tmp));
  b.detach();
});
