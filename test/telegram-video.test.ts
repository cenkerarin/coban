// Videos sent to the phone bridge (src/telegram.ts + src/tgvideo.ts), with fake ffmpeg/ffprobe shell scripts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge, pruneFiles, type BridgeHub } from '../src/telegram.ts';
import { parseUpdate, type TgApi, type TgFile, type TgUpdate } from '../src/telegram-api.ts';
import { durationText, extractFrames, pickFrames, type VideoTools } from '../src/tgvideo.ts';

const CHAT = 777;
const PROBE = `echo '{"streams":[{"width":1180,"height":2556}],"format":{"duration":"42.4"}}'`;
// Writes n pictures, 2 s apart, and their metadata lines as ffmpeg's metadata=print does.
const FRAMES = (n: number) => `i=0; while [ $i -lt ${n} ]; do echo "frame:$i pts:$i pts_time:$((i*2)).25"; echo "lavfi.scene_score=0.01"; i=$((i+1)); echo x > "$(printf 'aday-%03d.jpg' $i)"; done`;

function setup(t: TestContext, ffmpeg: string | null, ffprobe: string | null = PROBE, timeoutMs = 20_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tgvideo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tool = (name: string, body: string | null) => {
    const p = path.join(root, name);
    if (body !== null) fs.writeFileSync(p, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${p}.args'\nenv > '${p}.env'\n${body}\n`, { mode: 0o755 });
    return p;
  };
  const video: VideoTools = { ffmpeg: tool('ffmpeg', ffmpeg), ffprobe: tool('ffprobe', ffprobe), timeoutMs };
  const posts: string[] = [], sent: string[] = [], fetched: string[] = [];
  const hub = Object.assign(new EventEmitter(), {
    orchestratorId: 'orch', gates: { list: () => [] }, approvals: () => [],
    async handle(_c: string, m: string, p: any) { if (m === 'post') posts.push(p.text); return { ok: true }; },
  }) as unknown as BridgeHub;
  const api = {
    async send(_c: number, text: string) { sent.push(text); return sent.length; },
    async edit() {}, async answer() {}, async getUpdates() { return []; },
    async fetchFile(id: string) { fetched.push(id); return { path: 'videos/file_1.mp4', data: Buffer.from('video') }; },
  };
  const dir = path.join(root, 'dosya');
  const b = new Bridge(hub, { users: [{ ad: 'sahip', chatId: CHAT }], notifyDelay: 0, fileDir: dir, video }, api as unknown as TgApi, () => Date.UTC(2026, 11, 24, 15, 30, 12));
  const upd = (id: number, file: TgFile, caption?: string): TgUpdate => ({ id, chatId: CHAT, chatType: 'private', fromId: CHAT, file, ...(caption ? { caption } : {}) });
  return { root, dir: path.join(dir, 'sahip'), b, posts, sent, fetched, api, video, upd };
}
const VIDEO: TgFile = { kind: 'video', fileId: 'V', mime: 'video/mp4', size: 1000 };

test('parseUpdate: video, video note, and an animation (its document)', () => {
  const up = (m: any) => parseUpdate({ update_id: 1, message: { chat: { id: 5, type: 'private' }, from: { id: 5 }, caption: 'bak', ...m } });
  const u = up({ video: { file_id: 'v', file_name: 'a.mov', mime_type: 'video/quicktime', file_size: 9, duration: 3 } });
  assert.deepEqual(u.file, { kind: 'video', fileId: 'v', size: 9, name: 'a.mov', mime: 'video/quicktime' });
  assert.equal(u.caption, 'bak');
  assert.deepEqual(up({ video_note: { file_id: 'n', file_size: 4 } }).file, { kind: 'video', fileId: 'n', size: 4 });
  assert.deepEqual(up({ animation: { file_id: 'x' }, document: { file_id: 'x', mime_type: 'video/mp4' } }).file, { kind: 'document', fileId: 'x', mime: 'video/mp4' });
});

test('video → saved 600, at most 12 timestamped frames, one message to the orchestrator', async (t) => {
  process.env.COBAN_TEST_GIZLI = 'sızmasın';
  t.after(() => { delete process.env.COBAN_TEST_GIZLI; });
  const s = setup(t, FRAMES(20));
  await s.b.onUpdate(s.upd(41, VIDEO, ' burada takılıyor '));
  await s.b.videos;
  const file = path.join(s.dir, '20261224-153012-41.mp4'), dir = path.join(s.dir, '20261224-153012-41-kareler');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const names = fs.readdirSync(dir).sort();
  assert.equal(names.length, 12);
  assert.equal(names[0], 'kare-0000.3s.jpg');
  assert.equal(names.at(-1), 'kare-0038.3s.jpg');
  for (const n of names) assert.equal(fs.statSync(path.join(dir, n)).mode & 0o777, 0o600);
  assert.deepEqual(s.posts, [`[sahip] burada takılıyor (video: 0:42, 12 kare: ${dir}, ${names.join(' ')})`]);
  assert.match(s.sent.at(-1)!, /video orkestratöre iletildi \(12 kare/);
  // untrusted input: the local mov demuxer only, and none of coban's environment
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const args = fs.readFileSync(path.join(s.root, `${tool}.args`), 'utf8').split('\n');
    const i = args.indexOf('-i');
    assert.equal(args[i + 1], `file:${file}`);
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file');
    assert.ok(args.indexOf('-protocol_whitelist') < i);
    assert.equal(args[args.indexOf('-f') + 1], 'mov');
    assert.ok(!fs.readFileSync(path.join(s.root, `${tool}.env`), 'utf8').includes('COBAN_'));
  }
});

test('mp4/mov documents are videos too; other video types are refused before download', async (t) => {
  const s = setup(t, FRAMES(3));
  await s.b.onUpdate(s.upd(1, { kind: 'document', fileId: 'A', name: 'Ekran.MOV', mime: 'video/quicktime' }));
  await s.b.onUpdate(s.upd(2, { kind: 'document', fileId: 'B', name: 'b.mp4' }));
  await s.b.videos;
  assert.equal(s.posts.length, 2);
  assert.match(s.posts[0], /^\[sahip\] \(video: 0:42, 3 kare: .*-1-kareler, kare-0000\.3s\.jpg kare-0002\.3s\.jpg kare-0004\.3s\.jpg\)$/);
  assert.ok(fs.existsSync(path.join(s.dir, '20261224-153012-1.mov')));
  await s.b.onUpdate(s.upd(3, { kind: 'document', fileId: 'C', name: 'c.webm', mime: 'video/webm' }));
  assert.match(s.sent.at(-1)!, /dosya türü alınmıyor/);
  assert.deepEqual(s.fetched, ['A', 'B']);
});

for (const [name, ffmpeg, ffprobe, timeoutMs, why] of [
  ['ffmpeg missing', null, PROBE, 20_000, /ffmpeg kurulu değil/],
  ['ffprobe missing', FRAMES(3), null, 20_000, /ffprobe kurulu değil/],
  ['ffmpeg too slow', 'echo x > aday-001.jpg; exec sleep 30', PROBE, 1500, /ffmpeg zaman aşımı/],
  ['ffmpeg fails', 'echo "gizli ayrıntı" >&2; exit 3', PROBE, 20_000, /ffmpeg videoyu işleyemedi \(kod 3\)/],
  ['no picture in it', FRAMES(3), `echo '{"streams":[],"format":{"duration":"3"}}'`, 20_000, /dosyada görüntü yok/],
  ['no frame came out', 'exit 0', PROBE, 20_000, /kare çıkmadı/],
  ['endless output', 'exec yes', PROBE, 20_000, /çıktısı çok uzun/],
] as const) {
  test(`${name}: the video is kept, both sides are told why, no frame dir is left`, async (t) => {
    const s = setup(t, ffmpeg, ffprobe, timeoutMs);
    await s.b.onUpdate(s.upd(7, VIDEO, 'bak'));
    await s.b.videos;
    const file = path.join(s.dir, '20261224-153012-7.mp4');
    assert.deepEqual(fs.readdirSync(s.dir), [path.basename(file)]);
    assert.equal(s.posts.length, 1);
    assert.ok(s.posts[0].startsWith(`[sahip] bak (video: ${file}, kare çıkarılamadı: `), s.posts[0]);
    assert.match(s.posts[0], why);
    assert.doesNotMatch(s.posts[0], /gizli ayrıntı/);
    assert.match(s.sent.at(-1)!, /video kaydedildi ama kare çıkarılamadı/);
    assert.match(s.sent.at(-1)!, why);
  });
}

test('the update loop does not wait for ffmpeg; stopping the bridge ends it silently', async (t) => {
  const s = setup(t, 'exec sleep 30');
  const ac = new AbortController();
  s.b.start(ac.signal);
  await s.b.onUpdate(s.upd(1, VIDEO));                      // returns with ffmpeg still to run
  assert.equal(s.posts.length, 0);
  await s.b.onUpdate({ id: 2, chatId: CHAT, chatType: 'private', fromId: CHAT, text: 'selam' });
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0], /selam/);
  ac.abort();
  await s.b.videos;
  assert.equal(s.posts.length, 1);
  assert.ok(!fs.existsSync(path.join(s.dir, '20261224-153012-1-kareler')));
});

test('over 20 MB: a hint to shorten it, whether Telegram declares the size or getFile refuses', async (t) => {
  const s = setup(t, FRAMES(3));
  await s.b.onUpdate(s.upd(1, { ...VIDEO, size: 21 * 1024 * 1024 }));
  assert.match(s.sent.at(-1)!, /video çok büyük \(en çok 20 MB\): videoyu kısalt/);
  assert.deepEqual(s.fetched, []);
  s.api.fetchFile = async () => { throw new Error('telegram getFile: 400 Bad Request: file is too big'); };
  await s.b.onUpdate(s.upd(2, { kind: 'video', fileId: 'V' }));
  assert.match(s.sent.at(-1)!, /videoyu kısalt/);
  assert.equal(s.posts.length, 0);
});

test('pruneFiles removes old frame directories, keeps new ones and any other directory', (t) => {
  const { root } = setup(t, null);
  const dir = path.join(root, 'p'), now = Date.now(), old = new Date(now - 31 * 86_400_000);
  for (const d of ['1-kareler', '2-kareler', 'baska']) {
    fs.mkdirSync(path.join(dir, 'a', d), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a', d, 'kare-0000.0s.jpg'), 'x');
  }
  for (const d of ['1-kareler', 'baska']) fs.utimesSync(path.join(dir, 'a', d), old, old);
  assert.equal(pruneFiles(dir, now), 1);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'a')).sort(), ['2-kareler', 'baska']);
});

test('extractFrames leaves an existing directory alone', async (t) => {
  const { root, video } = setup(t, FRAMES(3));
  const dir = path.join(root, 'var');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a'), 'x');
  await assert.rejects(extractFrames(path.join(root, 'v.mp4'), dir, video), /EEXIST/);
  assert.deepEqual(fs.readdirSync(dir), ['a']);
});

test('pickFrames keeps the ends and the strongest scene changes, then spreads out', () => {
  const c = Array.from({ length: 40 }, (_, i) => ({ t: i, score: 0 }));
  c[13].score = 0.9; c[14].score = 0.5;
  const p = pickFrames(c);
  assert.equal(p.length, 12);
  assert.deepEqual([p[0], p.at(-1)], [0, 39]);
  assert.ok(p.includes(13) && p.includes(14));
  assert.ok(p.every((x, i) => !i || (x > p[i - 1] && x - p[i - 1] <= 10)), String(p));
  assert.deepEqual(pickFrames(c.slice(0, 3)), [0, 1, 2]);
});

test('durationText', () => assert.deepEqual([7, 754, 3723].map(durationText), ['0:07', '12:34', '1:02:03']));
