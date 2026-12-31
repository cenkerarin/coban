// Event log stage 4 (docs/specs/2026-12-24-olay-kaydi-design.md §8, §14.4): ISO weeks, the pure weekly summary, proposal
// checks, storage and decisions (talimat → orkestra-notlari.md, skill → a file only (K7), kural Mac only, config never
// applied), the hub's retro methods and the phone's view of the proposals.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fakeProfile } from './helpers.ts';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-retro-'));
process.env.COBAN_OLAY_DIR = path.join(DIR, 'olay');
process.env.COBAN_RETRO_DIR = path.join(DIR, 'retro');
process.env.COBAN_ORKESTRA_NOTLARI = path.join(DIR, 'orkestra-notlari.md');
process.env.COBAN_CONFIG = path.join(DIR, 'config.json');
fs.writeFileSync(process.env.COBAN_CONFIG, '{"profiles":[]}\n');
const R = await import('../src/retro.ts');
const O = await import('../src/olay.ts');
const { Hub } = await import('../src/hub.ts');
const { Bridge } = await import('../src/telegram.ts');
type OlayV1 = import('../src/olay.ts').OlayV1;
type Config = import('../src/config.ts').Config;

const hubs: InstanceType<typeof Hub>[] = [];
const newHub = (cfg: Config) => { const h = new Hub(cfg); h.notifier = () => {}; hubs.push(h); return h; };
after(() => { for (const h of hubs) for (const id of [...h.order]) try { h.kill(id); } catch {} });
const temizle = () => { for (const f of fs.readdirSync(DIR)) if (f !== 'config.json') fs.rmSync(path.join(DIR, f), { recursive: true, force: true }); };
const olaylar = () => O.readOlay({ uyar: () => {} });

test('ISO weeks: Thursday decides the year, ranges round-trip, bad weeks refused', () => {
  assert.equal(R.haftaOf(Date.UTC(2026, 11, 24, 12)), '2026-W52');
  assert.equal(R.haftaOf(Date.UTC(2027, 0, 1)), '2026-W53');   // 2026 starts on a Thursday: 53 weeks
  assert.equal(R.haftaOf(Date.UTC(2027, 0, 4)), '2027-W01');
  assert.equal(R.haftaOf(Date.UTC(2025, 11, 29)), '2026-W01');
  const ar = R.haftaAralik('2026-W52');
  assert.equal(new Date(ar.from).toISOString(), '2026-12-21T00:00:00.000Z');
  assert.equal(ar.to - ar.from, 7 * 86_400_000 - 1);
  assert.equal(R.haftaOf(ar.to), '2026-W52');
  assert.equal(R.oncekiHafta('2027-W01'), '2026-W53');
  assert.throws(() => R.haftaAralik('2027-W53'), /böyle bir hafta yok/);
  assert.throws(() => R.haftaAralik('2026-52'), /hafta biçimi/);
});

test('retroOzet: outcomes, verify, takeovers, gate waits by class, manual approvals, cost, PRs, problem tasks', () => {
  const ar = R.haftaAralik('2026-W52');
  const t = (d: number) => ar.from + d * 1000;
  const a = O.newIs(), b = O.newIs(), c = O.newIs();
  const ev = (ts: number, e: Record<string, unknown>) => ({ v: 1, ts, ...e }) as OlayV1;
  const uzun = 'GİZLİ OLMAYAN ama uzun bir görev metni '.repeat(10);
  const z = R.retroOzet([
    ev(t(1), { t: 'gorev.basladi', is: a, id: 'w1', profil: 'h1', verify: 'npm test', gorev: 'birinci iş', gorevSha: 'f'.repeat(64) }),
    ev(t(2), { t: 'verify', is: a, id: 'w1', sonuc: 'kaldi' }),
    ev(t(3), { t: 'verify', is: a, id: 'w1', sonuc: 'gecti' }),
    ev(t(4), { t: 'gate.acildi', is: a, id: 'w1', gate: 1, cls: 'yayin' }),
    ev(t(5), { t: 'gate.karar', is: a, id: 'w1', gate: 1, karar: 'evet', beklemeMs: 60_000 }),
    ev(t(5), { t: 'onay', is: a, id: 'w1', soru: 'aaaa', by: 'mac' }),
    ev(t(6), { t: 'onay', is: a, id: 'w1', soru: 'aaaa', by: 'telegram:ali' }),
    ev(t(6), { t: 'onay', is: a, id: 'w1', soru: 'bbbb', by: 'kural:1' }),
    ev(t(7), { t: 'maliyet', is: a, id: 'w1', profile: 'h1', model: 'm1', in: 100, out: 10, cacheWrite: 0, cacheRead: 0, ms: 1, usd: 0.5 }),
    ev(t(8), { t: 'gorev.bitti', is: a, id: 'w1', sonuc: 'bitti', ms: 7000 }),
    ev(t(9), { t: 'birlesti', is: a, sha: 'c'.repeat(40) }),
    ev(t(10), { t: 'gorev.basladi', is: b, id: 'w2', profil: 'h2', verify: 'npm test', gorev: uzun, gorevSha: 'e'.repeat(64) }),
    ev(t(11), { t: 'verify', is: b, id: 'w2', sonuc: 'kaldi' }),
    ev(t(12), { t: 'limit', is: b, id: 'w2' }),
    ev(t(12), { t: 'devir', is: b, id: 'w2', neden: 'limit', sonuc: 'devredildi' }),
    ev(t(13), { t: 'gate.acildi', id: 'orch', gate: 2 }),
    ev(t(14), { t: 'gate.karar', id: 'orch', gate: 2, karar: 'hayir', beklemeMs: 20_000 }),
    ev(t(15), { t: 'maliyet', is: b, id: 'w2', profile: 'h2', model: 'm1', in: 50, out: 0, cacheWrite: 0, cacheRead: 0, ms: 1 }),
    ev(t(16), { t: 'gorev.bitti', is: b, id: 'w2-devir', sonuc: 'oldurildu', ms: 3000 }),
    ev(t(17), { t: 'gorev.basladi', is: c, id: 'w3', profil: 'h1' }),   // still running
    ev(ar.to + 5000, { t: 'gorev.basladi', is: O.newIs(), id: 'sonra' }),   // next week: out
    ev(ar.from - 5000, { t: 'gorev.basladi', is: O.newIs(), id: 'once' }),
  ], { ...ar, hafta: '2026-W52' }, { reddedilen: [{ tur: 'kural', baslik: 'rm -rf serbest' }] });
  assert.equal(z.hafta, '2026-W52');
  assert.deepEqual(z.gorev, { toplam: 3, biten: 2, sonuc: { bitti: 1, oldurildu: 1, acik: 1 }, ortMs: 5000, enUzunMs: 7000 });
  assert.deepEqual(z.verify, { gorev: 2, deneme: { 2: 1, 1: 1 }, kalanKomutlar: [{ komut: 'npm test', kez: 2 }] });
  assert.deepEqual(z.devir, { toplam: 1, neden: { limit: 1 }, sonuc: { devredildi: 1 } });
  assert.equal(z.gate.toplam, 2);
  assert.deepEqual(z.gate.karar, { evet: 1, hayir: 1 });
  assert.deepEqual([z.gate.medyanMs, z.gate.enUzunMs], [40_000, 60_000]);
  assert.deepEqual(z.gate.sinif, { yayin: { n: 1, medyanMs: 60_000, enUzunMs: 60_000 }, normal: { n: 1, medyanMs: 20_000, enUzunMs: 20_000 } });
  assert.deepEqual(z.onay, { elle: 2, kural: 1, adaylar: [{ soru: 'aaaa', kez: 2 }] });
  assert.equal(z.maliyet.token, 160);
  assert.equal(z.maliyet.usd, 0.5);
  assert.deepEqual(z.maliyet.profil.h1, { n: 1, token: 110, usd: 0.5 });
  assert.deepEqual(z.maliyet.model.m1, { n: 2, token: 160, usd: 0.5 });
  assert.deepEqual(z.pr, { acik: 0, birlesti: 1, geriAlindi: 0 });
  assert.equal(z.sorunlu.length, 1);
  assert.equal(z.sorunlu[0].is, b);
  assert.equal(z.sorunlu[0].sonuc, 'oldurildu');
  assert.ok([...z.sorunlu[0].gorev!].length <= 80, 'only the first 80 characters of a problem task');
  assert.ok(!JSON.stringify(z).includes('birinci iş'), 'task texts never enter the summary');
  assert.deepEqual(z.gecenHaftaReddedilen, [{ tur: 'kural', baslik: 'rm -rf serbest' }]);
  const talimat = R.retroTalimat(z, { hafta: '2026-W52', notlarBayt: 9000 });
  assert.match(talimat, /coban retro oner <dosya\.json> --hafta 2026-W52/);
  assert.match(talimat, /reddedilen/);
  assert.match(talimat, /sadeleştiren/);
  assert.match(R.ozetMetin(z), /görev: 3/);
});

const iyi = { tur: 'talimat', baslik: 'Verify komutunu ver', gerekce: 'npm test iki kez kaldı', icerik: 'Her işçiye --verify "npm test" ekle.', kanit: [] };

test('oneriDogrula: shape, count, size, regex, kanit, skill name, config key', () => {
  assert.equal(R.oneriDogrula([iyi]).oneriler[0].tur, 'talimat');
  assert.equal(R.oneriDogrula({ hafta: '2026-W52', oneriler: [iyi] }).hafta, '2026-W52');
  assert.throws(() => R.oneriDogrula({ x: 1 }), /JSON dizisi/);
  assert.throws(() => R.oneriDogrula([]), /öneri yok/);
  assert.throws(() => R.oneriDogrula(Array(6).fill(iyi)), /en fazla 5/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, tur: 'kod' }]), /tur/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, baslik: '' }]), /baslik/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, icerik: 'x'.repeat(4100) }]), /KB/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, tur: 'kural', icerik: 'npm (test' }]), /derlenmiyor/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, kanit: ['w1'] }]), /kanit/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, tur: 'config', anahtar: 'rules' }]), /anahtar/);
  assert.throws(() => R.oneriDogrula([{ ...iyi, tur: 'skill', ad: 'Kötü Ad' }]), /ad/);
  const [k, s, c] = R.oneriDogrula([{ ...iyi, tur: 'kural', icerik: 'Bash command · .* · npm test', cwd: '/r' }, { ...iyi, tur: 'skill', baslik: 'Sürüm çıkışı öncesi' }, { ...iyi, tur: 'config', anahtar: 'verifyTries', icerik: '4' }]).oneriler;
  assert.deepEqual([k.cwd, s.ad, c.anahtar], ['/r', 'surum-cikisi-oncesi', 'verifyTries']);
  const gizli = R.oneriDogrula([{ ...iyi, icerik: 'token sk-ant-api03-abcdefghijklmnopqrstu kullan' }]).oneriler[0];
  assert.ok(!gizli.icerik.includes('sk-ant'), 'secrets redacted in kept text');
});

test('oner → karar: talimat to the notes file, skill a file only (K7), kural injected, config only shown, phone refused for kural', () => {
  temizle();
  const is = O.newIs();
  const r = R.retroOner([
    { ...iyi, kanit: [is] },
    { ...iyi, tur: 'skill', baslik: 'Sürüm çıkışı', icerik: '# Sürüm\nAdımlar…' },
    { ...iyi, tur: 'kural', icerik: 'Bash command · .* · npm test' },
    { ...iyi, tur: 'config', anahtar: 'verifyTries', icerik: '4' },
    { ...iyi, baslik: 'Reddedilecek' },
  ], { hafta: '2026-W52', by: 'orch', olay: (e) => O.appendOlay(e) });
  assert.deepEqual(r, { hafta: '2026-W52', eklenen: [1, 2, 3, 4, 5], silinen: 0 });
  assert.equal(R.bekleyenler().length, 5);
  assert.equal((fs.statSync(path.join(DIR, 'retro', '2026-W52.json')).mode & 0o777), 0o600);

  const t1 = R.retroKarar({ n: 1, karar: 'evet', by: 'telegram:ali', icerik: 'Düzenlenmiş not.' }, { olay: (e) => O.appendOlay(e) });
  assert.equal(t1.oneri.duzenlendi, true);
  const notlar = fs.readFileSync(path.join(DIR, 'orkestra-notlari.md'), 'utf8');
  assert.match(notlar, /retro:2026-W52#1 — Verify komutunu ver/);
  assert.match(notlar, /Düzenlenmiş not\./);
  assert.match(R.orkestraNotlari(), /Düzenlenmiş not\./);

  const t2 = R.retroKarar({ n: 2, karar: 'evet', by: 'mac' }, { cfg: {} as Config });
  assert.equal(t2.uygulama!.hedef, path.join(DIR, 'retro', 'skill-surum-cikisi.md'));
  assert.match(fs.readFileSync(t2.uygulama!.hedef, 'utf8'), /# Sürüm/);

  assert.throws(() => R.retroKarar({ n: 3, karar: 'evet', by: 'telegram:ali' }), /yalnız Mac/);
  assert.throws(() => R.retroKarar({ n: 3, karar: 'hayir', by: 'telegram:ali' }), /yalnız Mac/);
  const eklenen: any[] = [];
  const t3 = R.retroKarar({ n: 3, karar: 'evet', by: 'mac' }, { kuralEkle: (x) => { eklenen.push(x); return 7; } });
  assert.deepEqual(eklenen, [{ match: 'Bash command · .* · npm test' }]);
  assert.match(t3.oneri.hedef!, /^rules#7 \(retro:2026-W52#3\)$/);

  const cfgOnce = fs.readFileSync(process.env.COBAN_CONFIG!, 'utf8');
  const t4 = R.retroKarar({ n: 4, karar: 'evet', by: 'mac' });
  assert.match(t4.uygulama!.komut!, /"verifyTries": 4/);
  assert.equal(fs.readFileSync(process.env.COBAN_CONFIG!, 'utf8'), cfgOnce, 'config is never changed by a config proposal');

  R.retroKarar({ n: 5, karar: 'hayir', by: 'mac' });
  assert.throws(() => R.retroKarar({ n: 5, karar: 'evet', by: 'mac' }), /bekleyen öneri yok/);
  assert.throws(() => R.retroKarar({ hafta: '2026-W52', n: 5, karar: 'evet', by: 'mac' }), /zaten karara/);
  assert.equal(R.bekleyenler().length, 0);
  assert.deepEqual(R.reddedilenler('2026-W52'), [{ tur: 'talimat', baslik: 'Reddedilecek' }]);

  // a second send replaces only undecided ones; numbers keep counting
  const r2 = R.retroOner([iyi], { hafta: '2026-W52' });
  assert.deepEqual(r2.eklenen, [6]);

  const ev = olaylar();
  const oneri = ev.find((e) => e.t === 'retro.oneri')!;
  assert.deepEqual([oneri.hafta, oneri.oneri, oneri.id], ['2026-W52', [1, 2, 3, 4, 5], 'orch']);
  const karar = ev.find((e) => e.t === 'retro.karar')!;
  assert.deepEqual([karar.oneri, karar.karar, karar.by, karar.hedef], [1, 'evet', 'telegram:ali', 'orkestra-notlari.md']);
  assert.ok(!JSON.stringify(ev).includes(DIR), 'no absolute path in the event log');
});

test('skill with retro.skillDizini set: written there, an existing SKILL.md never overwritten', () => {
  temizle();
  const sd = path.join(DIR, 'skills');
  R.retroOner([{ ...iyi, tur: 'skill', ad: 'yayin', icerik: 'yeni' }, { ...iyi, tur: 'skill', ad: 'var', icerik: 'yeni' }], { hafta: '2026-W51' });
  const cfg = { retro: { skillDizini: sd } } as unknown as Config;
  assert.equal(R.retroKarar({ n: 1, karar: 'evet', by: 'mac' }, { cfg }).uygulama!.hedef, path.join(sd, 'yayin', 'SKILL.md'));
  fs.mkdirSync(path.join(sd, 'var'), { recursive: true });
  fs.writeFileSync(path.join(sd, 'var', 'SKILL.md'), 'eski');
  assert.throws(() => R.retroKarar({ n: 2, karar: 'evet', by: 'mac' }, { cfg }), /üzerine yazılmaz/);
  assert.equal(fs.readFileSync(path.join(sd, 'var', 'SKILL.md'), 'utf8'), 'eski');
  assert.equal(R.bekleyenler().length, 1, 'a failed apply leaves the proposal pending');
});

test('orkestraNotlari: missing → empty; over 8 KB → the newest end', () => {
  const f = path.join(DIR, 'notlar-buyuk.md');
  assert.equal(R.orkestraNotlari(f), '');
  fs.writeFileSync(f, 'ESKİ\n' + 'x'.repeat(100) + '\n'.repeat(1) + ('satır\n'.repeat(2000)) + 'EN YENİ\n');
  const t = R.orkestraNotlari(f);
  assert.ok(Buffer.byteLength(t) <= R.NOTLAR_MAX + 4);
  assert.match(t, /EN YENİ$/);
  assert.ok(!t.includes('ESKİ'));
});

test('hub: retro_oner from user, refused for a worker; retro_karar kural refused from the phone, applied from the Mac; events', async () => {
  temizle();
  const h = newHub({ profiles: [fakeProfile()], rules: [] } as unknown as Config);
  const seen: any[] = [];
  h.on('retro', (e) => seen.push(e));
  await assert.rejects(h.handle('w1', 'retro_oner', { oneriler: [iyi] }), /yalnız kullanıcıdan veya orkestratörden/);
  await assert.rejects(h.handle('w1', 'retro_karar', { n: 1, karar: 'evet' }), /yalnız kullanıcıdan/);
  const r: any = await h.handle('user', 'retro_oner', { hafta: '2026-W52', oneriler: [{ ...iyi, tur: 'kural', icerik: 'Bash command · .* · ls' }, iyi] });
  assert.deepEqual(r.eklenen, [1, 2]);
  assert.equal(h.retroBekleyen().length, 2);
  await assert.rejects(h.handle('user', 'retro_karar', { n: 1, karar: 'evet', by: 'telegram:ali' }), /yalnız Mac/);
  await h.handle('user', 'retro_karar', { n: 1, karar: 'evet' });
  assert.deepEqual(h.cfg.rules, [{ match: 'Bash command · .* · ls' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.COBAN_CONFIG!, 'utf8')).rules, [{ match: 'Bash command · .* · ls' }]);
  await h.handle('user', 'retro_karar', { n: 2, karar: 'hayir', by: 'telegram:ali' });
  assert.equal(h.retroBekleyen().length, 0);
  assert.deepEqual(seen.map((e) => [e.kind, e.karar ?? null]), [['oner', null], ['karar', 'evet'], ['karar', 'hayir']]);
  const liste: any = await h.handle('user', 'retro_liste', { hafta: '2026-W52' });
  assert.deepEqual(liste.oneriler.map((x: any) => x.karar), ['evet', 'hayir']);
  const b: any = await h.handle('user', 'retro_baslat', { hafta: '2026-W52' });
  assert.equal(b.gonderildi, false, 'no orchestrator: nothing sent');
  assert.equal(b.ozet.hafta, '2026-W52');
  const k = olaylar().filter((e) => e.t === 'retro.karar');
  assert.deepEqual(k.map((e) => [e.karar, e.by]), [['evet', 'mac'], ['hayir', 'telegram:ali']]);
  fs.writeFileSync(process.env.COBAN_CONFIG!, '{"profiles":[]}\n');
});

test('hub: retro_karar from outside (anon) shows the pending proposal in full, bound to it; a change while open is not applied', async () => {
  temizle();
  const h = newHub({ profiles: [fakeProfile()], rules: [] } as unknown as Config);
  h.confirmUI = true;
  const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(f()); };
  const evet = async () => { const c = h.confirms[0]; h.resolveConfirm(c.id, true); (h as any).confirmFreeAt = 0; };
  try {
    R.retroOner([{ ...iyi, tur: 'kural', baslik: 'ls serbest', icerik: 'Bash command · .* · ls', cwd: '/tmp/x', profile: 'fake' }, { ...iyi, icerik: 'satır bir\nsatır iki' }], { hafta: '2026-W52' });
    // not pending → refused before any box
    await assert.rejects(h.handle('anon', 'retro_karar', { n: 9, karar: 'evet' }), /bekleyen öneri yok: #9/);
    await assert.rejects(h.handle('anon', 'retro_karar', { hafta: '2026-W51', n: 1, karar: 'evet' }), /bekleyen öneri yok: 2026-W51 #1/);
    // an edited content from outside is refused, no box
    await assert.rejects(h.handle('anon', 'retro_karar', { n: 1, karar: 'evet', icerik: 'Bash command · .*' }), /içerik öneriyle aynı değil/);
    assert.equal(h.confirms.length, 0);

    // the box shows tur, başlık, cwd, profil and the whole content; the yes applies exactly that
    let d = h.handle('anon', 'retro_karar', { n: 1, karar: 'evet', icerik: 'Bash command · .* · ls' });
    await until(() => h.confirms.length === 1);
    const lines = h.confirms[0].lines.join('\n');
    for (const s of ['öneri: "2026-W52" #1', 'tur: "kural"', 'başlık: "ls serbest"', 'cwd: "/tmp/x"', 'profil: "fake"', '  "Bash command · .* · ls"']) assert.ok(lines.includes(s), lines);
    await evet();
    await d;
    assert.deepEqual(h.cfg.rules, [{ match: 'Bash command · .* · ls', cwd: '/tmp/x', profile: 'fake' }]);

    // multi-line content shown line by line, in full
    d = h.handle('anon', 'retro_karar', { n: 2, karar: 'evet' });
    await until(() => h.confirms.length === 1);
    assert.ok(h.confirms[0].lines.includes('  "satır bir"') && h.confirms[0].lines.includes('  "satır iki"'), h.confirms[0].lines.join('\n'));
    // the proposal's content changes while the box is open → the yes is not applied
    const f = path.join(process.env.COBAN_RETRO_DIR!, '2026-W52.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.oneriler[1].icerik = 'başka bir şey';
    fs.writeFileSync(f, JSON.stringify(j));
    await evet();
    await assert.rejects(d, /onay beklerken değişti/);
    assert.equal(R.retroOku('2026-W52')!.oneriler[1].karar, undefined);
    assert.ok(!fs.existsSync(process.env.COBAN_ORKESTRA_NOTLARI!) || !fs.readFileSync(process.env.COBAN_ORKESTRA_NOTLARI!, 'utf8').includes('başka'));

    // decided (by someone else) while the box is open → not applied twice
    d = h.handle('anon', 'retro_karar', { n: 2, karar: 'evet' });
    await until(() => h.confirms.length === 1);
    await h.handle('user', 'retro_karar', { n: 2, karar: 'hayir' });
    await evet();
    await assert.rejects(d, /artık bekleyen öneri değil/);
    assert.equal(R.retroOku('2026-W52')!.oneriler[1].karar, 'hayir');
  } finally { h.confirmUI = false; fs.writeFileSync(process.env.COBAN_CONFIG!, '{"profiles":[]}\n'); }
});

class FakeHub extends EventEmitter {
  calls: [string, string, any][] = [];
  plan = undefined;
  orchestratorId = 'orch';
  gates = { list: () => [] };
  bekleyen: any[] = [];
  approvals() { return []; }
  retroBekleyen() { return this.bekleyen; }
  retroIz(x: any) { return `iz${x.n}`; }
  async handle(caller: string, method: string, p: any) { this.calls.push([caller, method, p]); this.bekleyen = this.bekleyen.filter((x) => x.n !== p.n); return { ok: true }; }
}
class FakeApi {
  sent: { chatId: number; text: string; buttons?: any[][]; id: number }[] = [];
  edits: any[] = []; answers: any[] = [];
  private n = 100;
  async send(chatId: number, text: string, buttons?: any[][]) { const id = ++this.n; this.sent.push({ chatId, text, buttons, id }); return id; }
  async edit(chatId: number, messageId: number, text: string) { this.edits.push({ chatId, messageId, text }); }
  async answer(id: string, text?: string) { this.answers.push({ id, text }); }
  async getUpdates() { return []; }
}

test('phone: talimat/skill proposals with buttons, kural/config shown only; a button decides through retro_karar', async () => {
  const hub = new FakeHub(), api = new FakeApi();
  hub.bekleyen = [
    { hafta: '2026-W52', n: 1, tur: 'talimat', baslik: 'Not ekle', gerekce: 'neden', icerik: 'içerik' },
    { hafta: '2026-W52', n: 2, tur: 'kural', baslik: 'ls serbest', gerekce: 'neden', icerik: 'Bash command · .* · ls' },
  ];
  const b = new Bridge(hub as any, { users: [{ ad: 'ali', chatId: 5 }], notifyDelay: 0 }, api as any);
  b.attach();
  hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 2);
  const [t, k] = api.sent;
  assert.match(t.text, /retro önerisi #1/);
  assert.deepEqual(t.buttons![0].map((x: any) => x.data), ['r:2026-W52:1:ok:iz1', 'r:2026-W52:1:no:iz1']);
  assert.equal(k.buttons, undefined);
  assert.match(k.text, /yalnız Mac/);
  await (b as any).onUpdate({ id: 1, chatId: 5, chatType: 'private', fromId: 5, callback: { id: 'c1', data: 'r:2026-W52:1:ok:iz1', messageId: t.id } });
  assert.deepEqual(hub.calls, [['user', 'retro_karar', { hafta: '2026-W52', n: 1, karar: 'evet', iz: 'iz1', by: 'telegram:ali' }]]);
  await (b as any).onUpdate({ id: 2, chatId: 5, chatType: 'private', fromId: 5, callback: { id: 'c2', data: 'r:2026-W52:2:ok', messageId: k.id } });
  assert.equal(hub.calls.length, 1, 'a kural proposal is never decided from the phone');
  hub.emit('change');
  await b.flush();
  assert.equal(api.sent.length, 2, 'each proposal sent once');
  b.detach();
});
