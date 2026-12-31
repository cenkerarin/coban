// Event log core (src/olay.ts, spec docs/specs/2026-12-24-olay-kaydi-design.md §5, §7, §11): month files and 50 MB
// parts, 0600/0700, silent write failure, 8 KB line limit, field whitelist, readOlay tolerance, newIs order, task text
// privacy (redact, e-mail/phone, olay.maske, kirp/tam/yok, haric), retention, and the olay/retro config fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendOlay, eskiOlaylariSil, gorevMetni, IS_RE, MAX_SATIR, metinDir, newIs, OLAY_ALANLARI, OLAY_TURLERI, OLAY_V, olayDosyalari, olayDosyasi, readOlay, ORTAK_ALANLAR } from '../src/olay.ts';
import { olayAyar, olayUyarilari, retroAyar, type Config } from '../src/config.ts';
import { MASK } from '../src/redact.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'olay-'));
const cfg = (olay?: unknown, retro?: unknown) => ({ orchestrator: 'h1', profiles: [], olay, retro }) as unknown as Config;
const DEC = Date.UTC(2026, 11, 24, 12), NOV = Date.UTC(2026, 10, 30, 23, 59), JAN = Date.UTC(2027, 0, 1, 0, 0, 1);
const lines = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('appendOlay: UTC month file, v/ts filled, dir 0700 and file 0600', () => {
  const dir = path.join(tmp(), 'olay');
  assert.equal(appendOlay({ t: 'verify', ts: DEC, is: 'X', id: 'a1', deneme: 1, max: 3, sonuc: 'kaldi', kod: 1, ms: 40 }, { dir }), true);
  assert.equal(appendOlay({ t: 'verify', ts: NOV, id: 'a1', deneme: 2 }, { dir }), true);
  assert.equal(appendOlay({ t: 'verify', ts: JAN, id: 'a1', deneme: 3 }, { dir }), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-11.jsonl', '2026-12.jsonl', '2027-01.jsonl']);
  assert.deepEqual(lines(path.join(dir, '2026-12.jsonl')), [{ v: OLAY_V, ts: DEC, t: 'verify', is: 'X', id: 'a1', deneme: 1, max: 3, sonuc: 'kaldi', kod: 1, ms: 40 }]);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
  const t0 = Date.now();
  appendOlay({ t: 'limit', id: 'a2' }, { dir });
  const now = readOlay({ dir, from: t0 }).filter((e) => e.t === 'limit');
  assert.equal(now.length, 1);
  assert.ok(now[0].ts >= t0 && now[0].ts <= Date.now());
});

test('appendOlay: a full month file continues in YYYY-MM.N.jsonl, nothing is deleted', () => {
  const dir = tmp();
  for (let i = 0; i < 5; i++) appendOlay({ t: 'verify', ts: DEC + i, deneme: i }, { dir, maxBytes: 120 });
  const files = olayDosyalari(dir).map((d) => path.basename(d.file));
  assert.ok(files.length >= 2, files.join());
  assert.equal(files[0], '2026-12.jsonl');
  assert.equal(files[1], '2026-12.2.jsonl');
  assert.deepEqual(readOlay({ dir }).map((e) => e.deneme), [0, 1, 2, 3, 4]);
  assert.equal(path.basename(olayDosyasi(DEC, dir, 1e9)), '2026-12.jsonl');
});

test('appendOlay: only the type\'s known fields are written; unknown type, off switch and write failure are silent', () => {
  const dir = tmp();
  const yasak = { detail: 'gizli ayrıntı', run: 'rm -rf /', screen: 'ekran', text: 'mesaj gövdesi', title: 'gate başlığı', body: 'x', env: { A: '1' } };
  assert.equal(appendOlay({ t: 'gate.acildi', ts: DEC, id: 'a1', gate: 3, cls: 'normal', runSha: 'ab', oto: false, ...yasak }, { dir }), true);
  assert.deepEqual(readOlay({ dir })[0], { v: 1, ts: DEC, t: 'gate.acildi', id: 'a1', gate: 3, cls: 'normal', runSha: 'ab', oto: false });
  assert.equal(appendOlay({ t: 'bilinmeyen' as any, ts: DEC }, { dir }), false);
  assert.equal(appendOlay({ t: 'limit', ts: DEC }, { dir, cfg: cfg({ kapali: true }) }), false);
  assert.equal(readOlay({ dir }).length, 1);
  const file = path.join(tmp(), 'dosya');
  fs.writeFileSync(file, '');   // a file where the dir should be: mkdir fails
  assert.doesNotThrow(() => assert.equal(appendOlay({ t: 'limit', ts: DEC }, { dir: path.join(file, 'olay') }), false));
});

test('every event type: no forbidden field is allowed, and each listed field is unique', () => {
  const yasak = ['detail', 'run', 'title', 'text', 'screen', 'screenText', 'body', 'not', 'env', 'token', 'geriAl', 'prompt'];
  for (const t of OLAY_TURLERI) {
    const alanlar = OLAY_ALANLARI[t] as readonly string[];
    assert.equal(new Set(alanlar).size, alanlar.length, t);
    for (const k of yasak) assert.ok(!alanlar.includes(k), `${t}.${k}`);
    for (const k of ORTAK_ALANLAR) assert.ok(!alanlar.includes(k), `${t}: ${k} ortak alan`);
  }
  // writing a line with every forbidden key set: none survives, for any type
  const dir = tmp();
  for (const t of OLAY_TURLERI) appendOlay({ t, ts: DEC, ...Object.fromEntries(yasak.map((k) => [k, 'SIZINTI'])) }, { dir });
  const raw = olayDosyalari(dir).map((d) => fs.readFileSync(d.file, 'utf8')).join('');
  assert.ok(!raw.includes('SIZINTI'));
  assert.equal(readOlay({ dir }).length, OLAY_TURLERI.length);
});

test('appendOlay: an over-long line is shortened under 8 KB, numbers kept; one that cannot fit is not written', () => {
  const dir = tmp();
  const uzun = 'ç'.repeat(20_000);
  assert.equal(appendOlay({ t: 'gorev.basladi', ts: DEC, is: 'I', gorev: uzun, gorevSha: 'f'.repeat(64), gorevUzunluk: 20_000, profil: 'h1' }, { dir }), true);
  const raw = fs.readFileSync(path.join(dir, '2026-12.jsonl'));
  assert.ok(raw.length <= MAX_SATIR, String(raw.length));
  const e = readOlay({ dir })[0];
  assert.equal(e.gorevUzunluk, 20_000);
  assert.equal(e.gorevSha, 'f'.repeat(64));
  assert.ok((e.gorev as string).endsWith('…') && (e.gorev as string).length > 1000);
  // a huge array cannot be shortened: refused, nothing written
  assert.equal(appendOlay({ t: 'plan.karar', ts: DEC, baslayan: Array.from({ length: 3000 }, (_, i) => `a${i}`) }, { dir }), false);
  assert.equal(readOlay({ dir }).length, 1);
});

test('readOlay: skips torn/malformed lines, warns once about a newer v, filters by time range and owner', () => {
  const dir = tmp();
  appendOlay({ t: 'limit', ts: NOV, sahip: 'selin' }, { dir });
  appendOlay({ t: 'limit', ts: DEC, sahip: 'ali' }, { dir });
  appendOlay({ t: 'limit', ts: JAN }, { dir });
  fs.appendFileSync(path.join(dir, '2026-12.jsonl'),
    '{"v":1,"ts":1\n' + 'çöp\n' + '{"v":"1","ts":1,"t":"limit"}\n' + '{"v":1,"t":"limit"}\n' + 'null\n' +
    JSON.stringify({ v: 9, ts: DEC + 1, t: 'gelecek', yeni: true }) + '\n' + JSON.stringify({ v: 7, ts: DEC + 2, t: 'limit' }) + '\n' +
    JSON.stringify({ v: 0, ts: DEC + 3, t: 'maliyet' }) + '\n');
  fs.writeFileSync(path.join(dir, 'notlar.txt'), 'x');
  const uyarilar: string[] = [];
  const all = readOlay({ dir, uyar: (m) => uyarilar.push(m) });
  assert.deepEqual(all.map((e) => e.ts), [NOV, DEC, DEC + 1, DEC + 2, DEC + 3, JAN]);
  assert.equal(uyarilar.length, 1);
  assert.match(uyarilar[0], /v9/);
  assert.deepEqual(readOlay({ dir, from: '2026-12-01', to: DEC + 2, uyar: () => {} }).map((e) => e.ts), [DEC, DEC + 1, DEC + 2]);
  assert.deepEqual(readOlay({ dir, sahip: 'selin' }).map((e) => e.ts), [NOV]);
  assert.deepEqual(readOlay({ dir: path.join(dir, 'yok') }), []);
});

test('newIs: 26 Crockford chars, time-ordered, strictly increasing and unique within the same ms', () => {
  const ids = Array.from({ length: 2000 }, () => newIs(DEC));
  for (const id of ids) assert.match(id, IS_RE);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), ids);
  const a = newIs(DEC + 1000), b = newIs(DEC + 2000), c = newIs(DEC + 1500);   // clock going back stays increasing
  assert.ok(a > ids.at(-1)! && b > a && c > b);
  assert.ok(newIs(Date.UTC(2030, 0, 1)) > b);
  assert.equal(newIs(Date.UTC(2031, 0, 1)).slice(0, 10), newIs(Date.UTC(2031, 0, 1)).slice(0, 10));
});

const SIRLAR = 'anahtar sk-ant-abcdefghijklmnop1234 jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl\n-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----';

test('gorevMetni kirp (default): secrets, e-mail, phone, control chars masked; 500 chars + …; sha of the original', () => {
  const task = `${SIRLAR} yaz: ayse.k@example.com.tr ya da +90 532 123 45 67, \x1b[31mkırmızı\x1b[0m\x07 bitti`;
  const g = gorevMetni(task);
  assert.ok(!/sk-ant|eyJ|PRIVATE|MIIabc|example\.com|532 123|\x1b|\x07/.test(g.gorev!), String(g.gorev));
  assert.ok(g.gorev!.includes(MASK) && g.gorev!.includes('kırmızı') && g.gorev!.includes('bitti'));
  assert.match(g.gorevSha, /^[0-9a-f]{64}$/);
  assert.equal(g.gorevUzunluk, Array.from(task).length);
  assert.notEqual(gorevMetni(task + ' ').gorevSha, g.gorevSha);
  const uzun = gorevMetni('ğ'.repeat(800));
  assert.equal(uzun.gorev, 'ğ'.repeat(500) + '…');
  assert.equal(uzun.gorevUzunluk, 800);
  assert.equal(gorevMetni('kısa iş').gorev, 'kısa iş');
  assert.equal(gorevMetni('sürüm 1.2.3, commit be9653f, 2026-12-24 tarihli, port 8080').gorev, 'sürüm 1.2.3, commit be9653f, 2026-12-24 tarihli, port 8080');
});

test('gorevMetni: olay.maske patterns; a catastrophic or broken pattern masks the whole text', () => {
  const c = cfg({ maske: ['\\b\\d{11}\\b', 'Piyan-\\w+'] });
  assert.equal(gorevMetni('TCKN 12345678901 ve Piyan-musteri42 düzelt', c).gorev, `TCKN ${MASK} ve ${MASK} düzelt`);
  assert.equal(gorevMetni('a'.repeat(40) + '!', cfg({ maske: ['(a+)+$'] })).gorev, MASK);
  assert.equal(olayAyar(cfg({ maske: ['(', ''] })).maske.length, 0);   // invalid ones are dropped, never thrown
});

test('gorevMetni tam / yok / haric', () => {
  const dir = tmp();
  const task = 'x'.repeat(300) + ' sk-ant-abcdefghijklmnop1234';
  const t = gorevMetni(task, cfg({ gorevMetni: 'tam' }), { dir });
  assert.equal(t.gorev, 'x'.repeat(200) + '…');
  const f = path.join(metinDir(dir), `${t.gorevSha}.txt`);
  assert.equal(fs.readFileSync(f, 'utf8'), 'x'.repeat(300) + ' ' + MASK);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(gorevMetni(task, cfg({ gorevMetni: 'yok' })), { gorevSha: t.gorevSha, gorevUzunluk: 328 });
  const h = cfg({ gorevMetni: 'tam', haric: ['selin'] });
  assert.equal(gorevMetni(task, h, { sahip: 'selin', dir: tmp() }).gorev, undefined);
  assert.equal(gorevMetni(task, h, { sahip: 'ali', dir: tmp() }).gorev, 'x'.repeat(200) + '…');
});

test('eskiOlaylariSil: keeps the last saklamaAy months (default 12), 0 keeps everything', () => {
  const dir = tmp();
  for (const ay of ['2025-11', '2025-12', '2025-12.2', '2026-01', '2026-12']) fs.writeFileSync(path.join(dir, `${ay}.jsonl`), '');
  fs.writeFileSync(path.join(dir, 'baska.txt'), '');
  assert.equal(eskiOlaylariSil(0, DEC, dir), 0);
  assert.equal(eskiOlaylariSil(olayAyar(cfg()).saklamaAy, DEC, dir), 3);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-01.jsonl', '2026-12.jsonl', 'baska.txt']);
  assert.equal(eskiOlaylariSil(12, JAN, dir), 1);   // Jan 2027: 2026-01 goes, 2026-12 stays
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-12.jsonl', 'baska.txt']);
});

test('config: olay/retro defaults, normalisation and warnings', () => {
  assert.deepEqual(olayAyar(cfg()), { kapali: false, gorevMetni: 'kirp', maske: [], haric: [], haricRepo: [], saklamaAy: 12 });
  assert.deepEqual(olayAyar(undefined).saklamaAy, 12);
  assert.deepEqual(olayAyar(cfg({ kapali: true, gorevMetni: 'tam', maske: ['a+'], haric: ['selin', 'Kötü Ad'], haricRepo: ['piyasa', '../yol'], saklamaAy: 0 })),
    { kapali: true, gorevMetni: 'tam', maske: ['a+'], haric: ['selin'], haricRepo: ['piyasa'], saklamaAy: 0 });
  assert.deepEqual(olayAyar(cfg({ kapali: 'evet', gorevMetni: 'hepsi', saklamaAy: -1 })), { kapali: false, gorevMetni: 'kirp', maske: [], haric: [], haricRepo: [], saklamaAy: 12 });
  assert.deepEqual(olayUyarilari(cfg()), []);
  assert.deepEqual(olayUyarilari(cfg({ gorevMetni: 'kirp', maske: ['\\d+'], haric: ['selin'], saklamaAy: 24 }, { gun: 'pzt', skillDizini: '~/skills' })), []);
  const w = olayUyarilari(cfg({ kapali: 1, gorevMetni: 'hepsi', maske: ['(', 5], haric: ['A B'], saklamaAy: 1.5 }, { gun: 'pazartesi', skillDizini: 'göreli' }));
  for (const k of ['olay.kapali', 'olay.gorevMetni', 'olay.maske: "("', 'olay.maske: 5', 'olay.haric', 'olay.saklamaAy', 'retro.gun', 'retro.skillDizini']) assert.ok(w.some((l) => l.startsWith(k)), `${k}: ${w.join(' | ')}`);
  assert.deepEqual(olayUyarilari(cfg([], 'x')), ['olay: nesne olmalı; varsayılanlar kullanılıyor', 'retro: nesne olmalı']);
  assert.deepEqual(retroAyar(cfg(undefined, { gun: 'cum', skillDizini: '~/sk' })), { gun: 'cum', skillDizini: path.join(os.homedir(), 'sk') });
  assert.deepEqual(retroAyar(cfg(undefined, { gun: 'cuma', skillDizini: 'sk' })), {});
  assert.deepEqual(retroAyar(cfg()), {});
});
