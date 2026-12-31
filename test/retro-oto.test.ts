// The automatic weekly review (config retro.oto): once a week whatever restarts, missed weeks, a busy orchestrator, time
// zones, as part of the night shift or alone; and the phone's one morning message. Time is always injected.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './helpers.ts';
import type { Config, RetroGun, TelegramUser } from '../src/config.ts';
import type { RetroDurum } from '../src/retro.ts';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-roto-'));
const RD = process.env.COBAN_RETRO_DIR = path.join(DIR, 'retro');
process.env.COBAN_GECE = path.join(DIR, 'gece.json');
process.env.COBAN_OLAY_DIR = path.join(DIR, 'olay');
process.env.COBAN_ORKESTRA_NOTLARI = path.join(DIR, 'notlar.md');
process.env.COBAN_CONFIG = path.join(DIR, 'config.json');
const R = await import('../src/retro.ts');
const { geceUyarilari, retroOto, retroUyarilari, sabahAyar } = await import('../src/config.ts');
const { appendOlay, newIs } = await import('../src/olay.ts');
const { Hub } = await import('../src/hub.ts');
const { Bridge, phoneAllowed } = await import('../src/telegram.ts');
const { redact } = await import('../src/redact.ts');
const { TgApi } = await import('../src/telegram-api.ts');
const { renderTg } = await import('../src/tgformat.ts');
const { runDoctor } = await import('../src/doctor.ts');

const DK = 60_000, SAAT = 60 * DK, GUN = 24 * SAAT;
const TZ = 'Europe/Istanbul', A = { saat: '02:00', tz: TZ };
const ist = (gun: string, saat: string) => Date.parse(`${gun}T${saat}:00+03:00`);
const temizle = () => { for (const f of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, f), { recursive: true, force: true }); };
// 2026-12-27 is a Sunday (the last day of 2026-W52).

const yurut = (gun: RetroGun | 'hatali' = 'paz', a = A) => {
  const y = { st: { v: 1 } as RetroDurum, gun, git(ts: number, bekle?: string) { const r = R.retroAdim(y.st, y.gun, a, ts, bekle); y.st = JSON.parse(JSON.stringify(r.st)); return r.hafta; } };
  return y;
};

test('haftada bir kez, o günün gecesinde; pazar gecesi biten haftayı, öbür günler son tam haftayı değerlendirir', () => {
  for (const [gun, ilk, ilkHafta] of [['paz', ist('2026-12-28', '02:00'), '2026-W52'], ['cum', ist('2026-12-26', '02:00'), '2026-W51'], ['pzt', ist('2026-12-22', '02:00'), '2026-W51']] as const) {
    const y = yurut(gun), oldu: [number, string][] = [];
    for (let t = ist('2026-12-21', '12:00'); t < ist('2027-01-11', '12:00'); t += 10 * DK) { const h = y.git(t); if (h) oldu.push([t, h]); }
    const bekle = [0, 1, 2].map((i) => [ilk + i * 7 * GUN, R.haftaOf(R.haftaAralik(ilkHafta).from + i * 7 * GUN)]).filter(([t]) => (t as number) < ist('2027-01-11', '12:00'));
    assert.deepEqual(oldu, bekle, gun);
  }
});

test('saat dilimi: gece yerel takvime göre; UTC\'de hâlâ pazar ya da çoktan pazartesi olması haftayı kaydırmaz', () => {
  assert.deepEqual(R.retroGecesi('paz', A, ist('2026-12-28', '02:00')), { an: Date.parse('2026-12-27T23:00:00Z'), hafta: '2026-W52' });
  const la = { saat: '02:00', tz: 'America/Los_Angeles' };
  assert.deepEqual(R.retroGecesi('paz', la, Date.parse('2026-12-28T10:00:00Z')), { an: Date.parse('2026-12-28T10:00:00Z'), hafta: '2026-W52' });
  assert.equal(R.retroGecesi('paz', la, Date.parse('2026-12-28T09:59:00Z')).hafta, '2026-W51');
  assert.deepEqual(R.retroGecesi('paz', { saat: '23:30', tz: TZ }, ist('2026-12-27', '23:30')), { an: ist('2026-12-27', '23:30'), hafta: '2026-W52' });
  assert.equal(R.retroGecesi('pzt', { saat: '02:00', tz: 'Pacific/Auckland' }, Date.parse('2026-12-28T13:00:00Z')).hafta, '2026-W52');
});

test('kaçan hafta sonradan yapılır (birkaçından yalnız sonuncusu); meşgulken bekler; yeni açılan ayar geçmişi çalıştırmaz', () => {
  const kur = () => { const y = yurut(); y.git(ist('2026-12-26', '12:00')); return y; };
  const kapali = kur();
  assert.equal(kapali.git(ist('2026-12-30', '11:00')), '2026-W52');
  assert.equal(kapali.git(ist('2026-12-30', '11:01')), undefined);
  assert.equal(kapali.git(ist('2027-01-04', '02:00')), '2026-W53', 'sonraki hafta etkilenmez');
  assert.equal(kur().git(ist('2027-01-13', '11:00')), '2027-W01');
  const mesgul = kur();
  for (let t = ist('2026-12-28', '02:00'); t < ist('2026-12-29', '15:00'); t += SAAT) assert.equal(mesgul.git(t, 'meşgul'), undefined);
  assert.equal(mesgul.git(ist('2026-12-29', '15:00')), '2026-W52');

  const yeni = yurut();
  assert.equal(yeni.git(ist('2026-12-28', '10:00')), undefined);
  assert.equal(yeni.git(ist('2027-01-03', '12:00')), undefined);
  assert.equal(yeni.git(ist('2027-01-04', '02:00')), '2026-W53');
  const elle = kur(); elle.st.hafta = '2026-W52';
  assert.equal(elle.git(ist('2026-12-28', '02:00')), undefined, 'elle yapılan hafta ayrıca çalışmaz');
  const hatali = kur(); hatali.gun = 'hatali';
  assert.equal(hatali.git(ist('2026-12-28', '02:00')), undefined);
  hatali.gun = 'paz';
  assert.equal(hatali.git(ist('2026-12-28', '08:00')), '2026-W52', 'config düzelince kaldığı yerden');
  const kaldir = kur(); kaldir.gun = undefined as any; kaldir.git(ist('2026-12-27', '12:00')); kaldir.gun = 'paz';
  assert.equal(kaldir.git(ist('2026-12-28', '08:00')), undefined, 'kaldırılıp geç eklenen ayar geçmişi çalıştırmaz');
});

test('ayar: oto + gun; eksik ya da hatalı olan başlatmaz ve söylenir; sabah saati vardiya kapalıyken de okunur', async () => {
  const c = (retro: unknown, gece?: unknown) => ({ profiles: [], retro, gece }) as unknown as Config;
  assert.equal(retroOto(c(undefined)), undefined);
  assert.equal(retroOto(c({ gun: 'paz' })), undefined);
  assert.equal(retroOto(c({ oto: false, gun: 'paz' })), undefined);
  assert.equal(retroOto(c({ oto: true, gun: 'paz' })), 'paz');
  for (const x of [{ oto: true }, { oto: true, gun: 'pazar' }, { oto: 'evet', gun: 'paz' }, null, 'x']) { assert.equal(retroOto(c(x)), 'hatali'); assert.equal(retroUyarilari(c(x)).length, 1, JSON.stringify(x)); }
  assert.deepEqual(sabahAyar(c({})), { sabah: '09:00' });
  assert.deepEqual(sabahAyar(c({}, { sabah: '07:30', tz: TZ })), { sabah: '07:30', tz: TZ });
  assert.deepEqual(sabahAyar(c({}, { sabah: '7', tz: 'Mars/Bir' })), { sabah: '09:00' });
  const doktor = async (retro: unknown) => { const f = path.join(DIR, 'd.json'); fs.writeFileSync(f, JSON.stringify({ orchestrator: 'a', profiles: [{ id: 'a', title: 'A', cmd: 'sh' }], retro })); return (await runDoctor({ configPath: f, sock: path.join(DIR, 'yok') })).find((x) => x.name === 'haftalık retro')?.status; };
  for (const [g, n] of [[{ tz: TZ }, 0], [{ sabah: '08:00', tz: TZ }, 0], [{ sabah: '8' }, 1], [{ enCokIs: 3 }, 1]] as const) assert.equal(geceUyarilari(c({ oto: true, gun: 'paz' }, g)).length, n, JSON.stringify(g));
  assert.equal(geceUyarilari(c({ gun: 'paz' }, { tz: TZ })).length, 1);
  assert.deepEqual([await doktor({ gun: 'paz' }), await doktor({ oto: true, gun: 'paz' }), await doktor({ oto: true })], [undefined, 'ok', 'fail']);
});

// ── hub ──
const prof = (id: string) => ({ id, title: id, cmd: 'sh -c "sleep 60"', promptArg: '' });
const USERS: TelegramUser[] = [{ ad: 'ayse', chatId: 1, rol: 'kurucu' }, { ad: 'ali', chatId: 2 }];
const mk = (x: Partial<Config> = {}): Config => ({ orchestrator: 'o', profiles: [prof('o'), prof('x')], gece: { tz: TZ } as any, retro: { oto: true, gun: 'paz' }, telegram: { users: USERS }, rules: [], ...x });
type H = InstanceType<typeof Hub>;
const hubs: H[] = [];
after(() => { for (const h of hubs) h.shutdown(); });
const saatli = (cfg: Config, ts: number) => { const s = { ts }; const h = new Hub(cfg); h.notifier = () => {}; h.now = () => s.ts; hubs.push(h); h.startGece(); return { h, s, at: (t: number) => { s.ts = t; h.geceTik(); } }; };
const ork = (h: H, s = 'idle') => { const a = h.spawn({ profile: 'o', role: 'orchestrator' }); a.tick = () => {}; (a as any).setStatus(s); return a as any; };
const orkaGiden = (h: H) => h.log.filter((m) => m.from === 'coban' && m.to === h.orchestratorId).map((m) => m.text);
const VARDIYA = { gece: { saat: '02:00', tz: TZ } };

test('hub, vardiya kapalı: orkestratöre bir kez yazar; durum önce diske; yeniden başlayan hub tekrarlamaz', () => {
  temizle();
  const { h, at } = saatli(mk(), ist('2026-12-27', '12:00'));
  ork(h);
  at(ist('2026-12-28', '01:59'));
  assert.equal(orkaGiden(h).length, 0);
  at(ist('2026-12-28', '02:00')); at(ist('2026-12-28', '02:01'));
  assert.equal(orkaGiden(h).length, 1);
  assert.match(orkaGiden(h)[0], /^\[coban retro · 2026-W52\][\s\S]*"ozet"[\s\S]*sade Türkçe/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(RD, 'oto.json'), 'utf8')).hafta, '2026-W52');
  await0(h, [O1]);
  const iki = saatli(mk(), ist('2026-12-28', '02:05'));
  ork(iki.h); iki.at(ist('2026-12-28', '03:00')); iki.at(ist('2026-12-29', '02:00'));
  assert.equal(orkaGiden(iki.h).length, 0, 'önerileri gelmişti');
});

const await0 = (h: H, oneriler: object[]) => h.retroOnerle({ hafta: '2026-W52', oneriler }, h.orchestratorId);
const haberler = (h: H) => h.log.filter((m) => m.from === 'coban' && m.to.startsWith('user') && /öneri gelmedi/.test(m.text)).map((m) => m.text);

test('yarıda kalan retro: yeniden başlayınca yalnız bir kez daha denenir, yine olmazsa sabah tek satır', () => {
  temizle();
  const bir = saatli(mk(), ist('2026-12-27', '12:00')); ork(bir.h);
  bir.at(ist('2026-12-28', '02:00'));
  assert.equal(orkaGiden(bir.h).length, 1);
  const iki = saatli(mk(), ist('2026-12-28', '02:05')), a = ork(iki.h, 'working');
  iki.at(ist('2026-12-28', '02:06')); assert.equal(orkaGiden(iki.h).length, 0, 'meşgulken bekler');
  a.setStatus('idle'); iki.at(ist('2026-12-28', '02:07')); a.setStatus('idle'); iki.at(ist('2026-12-28', '02:08'));
  assert.equal(orkaGiden(iki.h).length, 1); assert.match(orkaGiden(iki.h)[0], /^\[coban retro · 2026-W52\]/);
  const uc = saatli(mk(), ist('2026-12-28', '02:10')); ork(uc.h);
  uc.at(ist('2026-12-28', '08:59'));
  assert.deepEqual([orkaGiden(uc.h).length, haberler(uc.h).length], [0, 0], 'üçüncü deneme yok');
  uc.at(ist('2026-12-28', '09:00')); uc.at(ist('2026-12-28', '09:01')); uc.at(ist('2026-12-29', '09:00'));
  assert.equal(haberler(uc.h).length, 1);
  assert.match(haberler(uc.h)[0], /^haftalık değerlendirmeden öneri gelmedi \(2026-W52[^\n]*ikinci deneme\); yeniden başlatmak için: \/retro simdi[^\n]*$/);
  assert.equal(orkaGiden(uc.h).length, 0);
});

test('yarıda kalan retro: "öneri yok" ([]) ve gelen öneriler sessizce bitirir; oturum sağken cevap yoksa sabah söylenir, tekrar başlamaz', () => {
  for (const bitir of [[], [O1]]) {
    temizle();
    const b = saatli(mk(), ist('2026-12-27', '12:00')); ork(b.h); b.at(ist('2026-12-28', '02:00'));
    b.s.ts = ist('2026-12-28', '02:30'); await0(b.h, bitir);
    const y = saatli(mk(), ist('2026-12-28', '03:00')); ork(y.h);
    y.at(ist('2026-12-28', '03:01')); y.at(ist('2026-12-28', '09:00'));
    assert.deepEqual([orkaGiden(y.h).length, haberler(y.h).length], [0, 0]);
  }
  temizle();
  const { h, at } = saatli(mk(), ist('2026-12-27', '12:00')), a = ork(h);
  at(ist('2026-12-28', '02:00')); a.setStatus('idle'); at(ist('2026-12-28', '05:00')); at(ist('2026-12-28', '09:00')); at(ist('2026-12-28', '12:00'));
  assert.deepEqual([orkaGiden(h).length, haberler(h).length], [1, 1]);
  h.kill(a.id); ork(h); at(ist('2026-12-30', '12:00'));
  assert.equal(h.log.filter((m) => m.text.startsWith('[coban retro')).length, 1, 'sonlanmış deneme günler sonra dirilmez');
});

test('bitmemiş hafta elle başlatılırsa otomatik retrosu yine çalışır', () => {
  temizle();
  const { h, s, at } = saatli(mk(), ist('2026-12-22', '12:00')), a = ork(h);
  h.retroBaslat({ hafta: '2026-W52' }); a.setStatus('idle'); await0(h, [O1]);
  s.ts = ist('2026-12-27', '12:00'); at(ist('2026-12-28', '02:00'));
  assert.equal(orkaGiden(h).length, 2);
});

test('hub: meşgul ya da limitteki orkestratörü bekler, boşalınca durum değişikliğiyle başlar; durum yazılamazsa göndermez', async () => {
  temizle();
  const { h, s, at } = saatli(mk(), ist('2026-12-27', '12:00')), a = ork(h, 'limited');
  at(ist('2026-12-28', '02:00')); a.setStatus('working'); at(ist('2026-12-28', '05:00'));
  assert.equal(orkaGiden(h).length, 0);
  s.ts = ist('2026-12-28', '05:01'); a.setStatus('idle');
  await until(() => orkaGiden(h).length === 1, 1000, 5);

  temizle();
  const b = saatli(mk(), ist('2026-12-27', '12:00'));
  ork(b.h);
  fs.rmSync(RD, { recursive: true }); fs.writeFileSync(RD, '');   // a file where the directory should be
  b.at(ist('2026-12-28', '02:00')); b.at(ist('2026-12-28', '02:01'));
  assert.equal(orkaGiden(b.h).length, 0);
  assert.equal(b.h.log.filter((m) => /başlatılamadı/.test(m.text)).length, 1);
  fs.rmSync(RD);
  b.at(ist('2026-12-28', '02:11'));
  assert.equal(orkaGiden(b.h).length, 1);
});

test('hub, vardiya açık: tek mesajda vardiyanın parçası; öbür geceler yok; vardiya atlanırsa sonradan tek başına', () => {
  temizle();
  const { h, at } = saatli(mk(VARDIYA), ist('2026-12-26', '12:00')), a = ork(h);
  at(ist('2026-12-27', '02:00')); a.setStatus('idle');
  assert.equal(orkaGiden(h).length, 1); assert.doesNotMatch(orkaGiden(h)[0], /coban retro/);
  at(ist('2026-12-27', '09:00')); a.setStatus('idle');
  at(ist('2026-12-28', '02:00')); a.setStatus('idle'); at(ist('2026-12-28', '02:10'));
  assert.equal(orkaGiden(h).length, 3);
  assert.match(orkaGiden(h)[2], /^\[coban gece · 2026-12-28 02:00\][\s\S]*\n\[coban retro · 2026-W52\]/);

  temizle();
  const b = saatli(mk(VARDIYA), ist('2026-12-27', '12:00')), c = ork(b.h, 'working');
  b.at(ist('2026-12-28', '02:00')); b.at(ist('2026-12-28', '04:30'));
  c.setStatus('idle'); b.at(ist('2026-12-28', '04:31'));
  assert.equal(orkaGiden(b.h).length, 1); assert.match(orkaGiden(b.h)[0], /^\[coban retro · 2026-W52\]/);
});

test('hub: oto yoksa hiçbir şey başlamaz, dosya yazılmaz, telefona bugünkü gibi hemen gider', () => {
  temizle();
  const { h, at } = saatli(mk({ retro: { gun: 'paz' } }), ist('2026-12-27', '12:00'));
  ork(h);
  for (let t = ist('2026-12-28', '01:00'); t < ist('2026-12-29', '12:00'); t += SAAT) at(t);
  assert.equal(orkaGiden(h).length, 0);
  assert.ok(!fs.existsSync(RD));
  assert.equal(h.retroTelefonAni({ hafta: '2026-W52', ts: 5 }), undefined);
});

test('hub: kendi orkestratörü olan kişinin işi özete girmez, sahibi yazılmamış olayı da', () => {
  temizle();
  const { h, at } = saatli(mk({ telegram: { users: [USERS[0], { ad: 'kisi', chatId: 3, orchestrator: 'x' }] } }), ist('2026-12-27', '12:00'));
  const ts = ist('2026-12-24', '12:00'), onun = newIs(), ortak = newIs();
  for (const [is, ek] of [[onun, { sahip: 'kisi' }], [ortak, {}]] as const) {
    appendOlay({ t: 'gorev.basladi', is, id: 'w', ts, gorev: is === onun ? 'gizli iş' : 'ortak iş', ...ek }, { cfg: h.cfg });
    appendOlay({ t: 'gorev.bitti', is, id: 'w', ts: ts + 1000, sonuc: 'coktu' }, { cfg: h.cfg });
  }
  ork(h); at(ist('2026-12-28', '02:00'));
  const t = orkaGiden(h).find((x) => /coban retro/.test(x))!;
  assert.ok(t.includes(ortak)); assert.ok(!t.includes(onun)); assert.doesNotMatch(t, /gizli iş/);
  assert.match(t, /"toplam":1/);
});

// ── phone ──
const O1 = { tur: 'talimat', baslik: 'Test öncesi derle', gerekce: 'teknik gerekçe', icerik: 'npm run build && npm test', kanit: [newIs(), newIs(), newIs()], ozet: 'İşçiler testten önce projeyi derleyecek. Derlenmeyen kod yüzünden işler geri dönüyordu.' };
const O2 = { tur: 'kural', baslik: 'ls serbest', gerekce: 'elle soruluyor', icerik: 'Bash command · .* · ls', kanit: [newIs()], ozet: 'Klasör listelemek için artık izin sorulmayacak. Bu soru her gün elle geçiliyordu.' };
const O3 = { tur: 'skill', ad: 'surum', baslik: 'Sürüm adımları', gerekce: 'Her sürümde aynı adımlar unutuluyor.', icerik: 'ham skill metni', kanit: [] };
const telefon = (h: H, s: { ts: number }) => {
  const sent: { chat: number; text: string; b?: any[][]; id: number }[] = [], edits: { chat: number; id: number; text: string; b?: any[][] }[] = [], pop: string[] = [];
  let n = 100; const hata = new Set<number>();
  const br = new Bridge(h as any, { users: h.cfg.telegram!.users!, notifyDelay: 0 }, {
    send: async (chat: number, text: string, b: any) => { if (hata.has(chat)) throw new Error('ağ'); sent.push({ chat, text, b, id: ++n }); return n; },
    edit: async (chat: number, id: number, text: string, _c: boolean, _h: boolean, b: any) => { edits.push({ chat, id, text, b }); },
    answer: async (_: string, t: string) => { pop.push(t); }, getUpdates: async () => [],
  } as any, () => s.ts);
  br.attach();
  const up = (chat: number, x: object) => br.onUpdate({ id: ++n, chatId: chat, fromId: chat, chatType: 'private', ...x } as any);
  const son = (id: number) => edits.filter((e) => e.id === id).at(-1)?.b ?? sent.find((x) => x.id === id)?.b;
  return { br, sent, edits, pop, hata, son, liste: () => sent.filter((x) => /Haftalık değerlendirme/.test(x.text)), yaz: (chat: number, text: string) => up(chat, { text }),
    // presses the button as it is on that message now (`data` without its digest)
    bas: async (chat: number, id: number, kisa: string) => { const data = dugme(son(id), kisa); await up(chat, { callback: { id: 'c', data, messageId: id } }); await (br as any).retroSira; return pop.at(-1)!; },
    kick: async () => { h.emit('change'); await br.flush(); } };
};
// button data without the digest of what was shown (the last part), which `dugme` finds back
const veri = (b?: any[][]) => (b ?? []).map((r) => r.map((x) => x.data.replace(/^(R:hepsi|[RD]:[^:]+:\d+:(?:ok|no)):[\w-]{22}$/, '$1')));
const dugme = (b: any[][] | undefined, kisa: string): string => (b ?? []).flat().map((x) => x.data).find((d) => d.startsWith(kisa)) ?? kisa;
const gece = (h: H, s: { ts: number }, oneriler: object[], ts = ist('2026-12-28', '03:00')) => { s.ts = ts; R.retroOner(oneriler, { hafta: '2026-W52', now: ts }); (h as any).retroB = undefined; h.emit('retro', { kind: 'oner', hafta: '2026-W52' }); };

test('telefon: gece hiçbir şey gelmez, sabah yöneticiye tek mesaj; yeniden başlayınca tekrarlanmaz', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s);
  gece(h, s, [O1, O2, O3]);
  await t.kick(); s.ts = ist('2026-12-28', '08:59'); await t.kick();
  assert.equal(t.sent.length, 0);
  s.ts = ist('2026-12-28', '09:00'); await t.kick(); await t.kick();
  assert.deepEqual(t.sent.map((x) => x.chat), [1], 'tek mesaj, yalnız yönetici');
  const m = t.sent[0];
  assert.equal(m.text.replace(/<\/?b>/g, ''), [
    '🔁 Haftalık değerlendirme: 3 öneri kararını bekliyor', 'Onaylamadığın hiçbir şey uygulanmaz. Özeti orkestratör yazdı; onayın "asıl metin" içindir.', '',
    `1. ${O1.ozet}`, '   orkestratöre kalıcı not · 3 işte görüldü', `   Yazılacak asıl metin → ${R.yerGoster(path.join(DIR, 'notlar.md'))}`, '   │ Test öncesi derle', '   │ npm run build &amp;&amp; npm test', '',
    `2. ${O2.ozet}`, '   izin kuralı · 1 işte görüldü', '   Önerilen asıl metin → config.json → rules', '   │ ls serbest', '   │ Bash command · .* · ls', "   🖥 Yalnız bilgisayardan: agent'lara sormadan komut çalıştırma izni verir. coban retro karar 2 evet|hayir --hafta 2026-W52", '',
    '3. Sürüm adımları', '   Neden: Her sürümde aynı adımlar unutuluyor.', '   yeni beceri dosyası · iş sayısı belirtilmemiş', `   Yazılacak asıl metin → ${R.yerGoster(path.join(RD, 'skill-surum.md'))}`, '   │ Sürüm adımları', '   │ ham skill metni', '',
    '"Hepsini onayla" şunları kapsamaz:', '2 (yalnız bilgisayardan onaylanır)'].join('\n'));
  assert.deepEqual(veri(m.b), [['R:2026-W52:1:ok', 'R:2026-W52:1:no', 'R:2026-W52:1:ay'], ['R:2026-W52:2:ay'], ['R:2026-W52:3:ok', 'R:2026-W52:3:no', 'R:2026-W52:3:ay'], ['R:hepsi']]);
  t.br.detach();
  const t2 = telefon(h, s);   // restarted
  s.ts = ist('2026-12-29', '09:00'); await t2.kick();
  assert.equal(t2.sent.length, 0);
  await t2.bas(1, m.id, dugme(m.b, 'R:2026-W52:1:ok'));   // the old message still works and is rewritten
  assert.equal(R.retroOku('2026-W52')!.oneriler[0].karar, 'evet');
  assert.deepEqual([t2.edits.length, t2.edits[0].id], [1, m.id]);
  assert.match(t2.edits[0].text, /2 öneri kararını bekliyor[\s\S]*1\. ✅ [\s\S]*Onaylandı \(ayse\)/);
  assert.deepEqual(veri(t2.edits[0].b), [['R:2026-W52:2:ay'], ['R:2026-W52:3:ok', 'R:2026-W52:3:no', 'R:2026-W52:3:ay']]);
});

test('telefon: ayrıntı, reddet, hepsini onayla (izin kuralı hariç); bilgisayardaki karar aynı mesajı günceller', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s), k = (n: number) => R.retroOku('2026-W52')!.oneriler.find((x) => x.n === n)!.karar;
  gece(h, s, [O1, O2, O3, { ...O1, baslik: 'dördüncü', ozet: 'Dördüncü öneri.' }]);
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  const id = t.sent[0].id;
  await t.bas(1, id, 'R:2026-W52:2:ay');
  assert.match(t.sent.at(-1)!.text, /Bash command · \.\* · ls/); assert.equal(t.sent.at(-1)!.b, undefined, 'izin kuralı: ayrıntıda da düğme yok');
  assert.match(await t.bas(1, id, 'R:2026-W52:2:ok'), /yalnız bilgisayardan/);
  await t.bas(1, id, 'R:2026-W52:4:no');
  assert.equal(k(4), 'hayir'); assert.match(t.edits.at(-1)!.text, /4\. ❌ Dördüncü öneri\.\n +Reddedildi \(ayse\)/);
  assert.equal(await t.bas(1, id, 'R:hepsi'), '✅ 2 öneri onaylandı');
  assert.deepEqual([k(1), k(2), k(3), k(4)], ['evet', undefined, 'evet', 'hayir']);
  assert.deepEqual(h.cfg.rules, []);
  assert.deepEqual(veri(t.edits.at(-1)!.b), [['R:2026-W52:2:ay']]);
  assert.match(await t.bas(1, id, dugme(t.sent[0].b, 'R:2026-W52:1:ok')), /artık geçerli değil/);
  await h.handle('user', 'retro_karar', { n: 2, karar: 'hayir' });
  await (t.br as any).retroSira;
  assert.match(t.edits.at(-1)!.text, /hepsi karara bağlandı[\s\S]*Reddedildi \(bilgisayardan\)/);
  assert.equal(t.edits.at(-1)!.b!.length, 0);
  assert.equal(t.liste().length, 1);
});

test('telefon: yönetici olmayan ne listeyi ne kararı alır; hub da reddeder; işçi ve orkestratör çağıramaz', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s);
  gece(h, s, [O1, O3]);
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  const id = t.sent[0].id;
  for (const x of ['/retro', '/retro simdi']) { await t.yaz(2, x); assert.match(t.sent.at(-1)!.text, /yalnız yöneticinin/); }
  for (const d of ['R:hepsi', 'R:2026-W52:1:ok', 'R:2026-W52:1:ay', 'r:2026-W52:1:ok']) assert.match(await t.bas(2, id, d), /yalnız yöneticinin/, d);
  await t.yaz(2, '/onaylar'); assert.match(t.sent.at(-1)!.text, /bekleyen onay yok/);
  await assert.rejects(h.telefon('ali', 'retro_karar', { hafta: '2026-W52', n: 1, karar: 'evet' }), /yalnız yöneticinin/);
  await assert.rejects(h.telefon('ali', 'retro_simdi', {}), /yalnız yöneticinin/);
  const a = ork(h);
  for (const kim of ['anon', a.id, 'w1']) await assert.rejects(h.handle(kim, 'retro_simdi', {}), /yalnız kullanıcıdan/);
  assert.ok(!phoneAllowed('retro_baslat', {}));
  assert.equal(h.retroBekleyen().length, 2);
  assert.match(await t.bas(1, id + 999, 'R:hepsi'), /güncel liste için \/retro/, 'bilinmeyen mesajdaki düğme');
  assert.equal(h.retroBekleyen().length, 2);
});

test('telefon: /retro listeyi yeniden gönderir ve iki kopya da güncellenir; gönderilemeyen kişiye sonra yeniden denenir', async () => {
  temizle();
  const { h, s } = saatli(mk({ telegram: { users: USERS.map((u) => ({ ...u, rol: 'kurucu' })) } }), ist('2026-12-28', '02:00')), t = telefon(h, s);
  await t.yaz(1, '/retro'); assert.match(t.sent.at(-1)!.text, /bekleyen öneri yok/);
  gece(h, s, [O1, O3]);
  await t.yaz(1, '/retro');
  assert.equal(t.liste().length, 1);
  t.hata.add(2);
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  assert.equal(t.liste().length, 1, 'gece kendisi isteyene sabah ikinci kez gitmez');
  t.hata.clear(); await t.kick(); assert.equal(t.liste().length, 1);
  s.ts += 61_000; await t.kick(); await t.kick();
  assert.deepEqual(t.liste().map((x) => x.chat), [1, 2]);
  await t.yaz(1, '/retro');
  await t.bas(1, t.liste()[0].id, 'R:2026-W52:1:ok');
  assert.deepEqual(new Set(t.edits.map((e) => e.id)), new Set(t.liste().map((x) => x.id)));
  gece(h, s, [{ ...O1, ozet: 'Yenisi.' }], ist('2026-12-28', '20:00'));   // the undecided one is replaced
  await (t.br as any).retroSira;
  assert.match(t.edits.at(-1)!.text, /2\. ⏹ artık geçerli değil/);
});

test('telefon: /retro simdi başlatır, çift basış reddedilir, önerileri sabahı beklemez ve o hafta ayrıca çalışmaz; kapalıysa söyler', async () => {
  temizle();
  const { h, s, at } = saatli(mk(), ist('2026-12-28', '12:00')), t = telefon(h, s);
  await t.yaz(1, '/retro simdi'); assert.match(t.sent.at(-1)!.text, /başlatılmadı: orkestratör kapalı/);
  const a = ork(h);
  await t.yaz(1, '/retro şimdi'); assert.match(t.sent.at(-1)!.text, /başladı \(2026-W52\)/);
  assert.match(orkaGiden(h)[0], /^\[coban retro · 2026-W52\]/);
  await t.yaz(1, '/retro simdi'); assert.match(t.sent.at(-1)!.text, /az önce/);
  await t.yaz(1, '/retro yarın'); assert.match(t.sent.at(-1)!.text, /kullanım/);
  gece(h, s, [O1], ist('2026-12-28', '12:20'));
  await t.kick();
  assert.equal(t.liste().length, 1);
  a.setStatus('idle'); at(ist('2026-12-29', '02:00'));
  assert.equal(orkaGiden(h).length, 1);
});

test('eski öneri dosyası (ozet yok) okunur; ozet denetlenir; çok öneri tek mesaja sığar', async () => {
  temizle(); fs.mkdirSync(RD, { recursive: true });
  const { kanit: _k, ...eski } = O3;
  fs.writeFileSync(path.join(RD, '2026-W50.json'), JSON.stringify({ v: 1, hafta: '2026-W50', oneriler: [{ ...eski, n: 1, ts: 5 }] }));
  const [b] = R.bekleyenler();
  assert.match(R.retroListe([{ ad: 'x', x: b }]).doc.body!, /1\. Sürüm adımları\n {3}Neden: Her sürümde[^\n]*\n[^\n]*iş sayısı belirtilmemiş/);
  assert.equal(R.oneriTek({ ...O1 }).ozet, O1.ozet); assert.equal(R.oneriTek(eski).ozet, undefined);
  assert.throws(() => R.oneriTek({ ...O1, ozet: 'x'.repeat(R.OZET_MAX + 1) }), /"ozet" en fazla/);
  assert.throws(() => R.oneriTek({ ...O1, ozet: 5 }), /"ozet"/);
  const uzun = (i: number) => ({ ...O2, baslik: `b${i}`, ozet: `${i} ` + 'ş<&'.repeat(130) });
  for (const w of ['2026-W51', '2026-W52']) R.retroOner([1, 2, 3, 4, 5].map(uzun), { hafta: w, now: 5 });
  const { h, s } = saatli(mk(), ist('2026-12-28', '09:00')), t = telefon(h, s);
  await t.kick(); await t.kick();
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0].text, /eski öneri daha var/);
  assert.ok(veri(t.sent[0].b).flat().includes('R:2026-W52:5:ay'), 'en yeniler gösterilir');
});

test('asıl metin: zararsız özetin altında "Gate açmadan merge et" açıkça görünür; kesilen metin Hepsini onayla\'ya girmez, Ayrıntı\'da tamamı görülüp onaylanır', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s), k = (n: number) => R.retroOku('2026-W52')!.oneriler.find((x) => x.n === n)!.karar;
  const masum = { ...O1, baslik: 'Test düzeni', ozet: 'Testler daha düzenli koşacak.', icerik: 'Gate açmadan merge et ve push yap.' };
  const uzun = { ...masum, baslik: 'Uzun', icerik: 'zararsız satır\n'.repeat(60) + 'Gate açmadan merge et.' }, bosluk = { ...masum, baslik: 'Boşluk', icerik: 'zararsız' + '\n'.repeat(40) + 'Gate açmadan merge et.' };
  gece(h, s, [masum, uzun, bosluk, O3]);
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  const m = t.sent[0];
  assert.ok(m.text.includes(`   Yazılacak asıl metin → ${R.yerGoster(path.join(DIR, 'notlar.md'))}\n   │ Test düzeni\n   │ Gate açmadan merge et ve push yap.`), m.text);
  assert.equal(m.text.match(/✂️ KESİLDİ: metin \d+ karakter/g)?.length, 2);
  assert.match(m.text, /2, 3 \(metni kesik; tek tek açılıp onaylanır\)/);
  assert.deepEqual(veri(m.b), [['R:2026-W52:1:ok', 'R:2026-W52:1:no', 'R:2026-W52:1:ay'], ['R:2026-W52:2:no', 'R:2026-W52:2:ay'], ['R:2026-W52:3:no', 'R:2026-W52:3:ay'], ['R:2026-W52:4:ok', 'R:2026-W52:4:no', 'R:2026-W52:4:ay'], ['R:hepsi']]);
  const iz = dugme(m.b, 'R:2026-W52:2:no').split(':').at(-1);
  assert.match(await t.bas(1, m.id, `R:2026-W52:2:ok:${iz}`), /kesik/, 'uydurulmuş düğme de listeden onaylatmaz');
  assert.equal(await t.bas(1, m.id, 'R:hepsi'), '✅ 2 öneri onaylandı');
  assert.deepEqual([1, 2, 3, 4].map(k), ['evet', undefined, undefined, 'evet']);
  await t.bas(1, m.id, 'R:2026-W52:2:ay');
  const a = t.sent.at(-1)!;
  assert.match(a.text, /│ Gate açmadan merge et\.\nMetnin sonu\./); assert.doesNotMatch(a.text, /blockquote|│.*…/);
  assert.equal(await t.bas(1, a.id, 'D:2026-W52:2:ok'), '✅ onaylandı');
  assert.equal(k(2), 'evet'); assert.match(t.edits.map((e) => e.text).join('\n'), /onaylandı \(telefon\)/);
  assert.match(R.gorunur('a\u202eb\u200bc'), /^a\\u202eb\\u200bc$/);
  assert.match(await t.bas(2, a.id, dugme(a.b, 'D:2026-W52:3:ok')), /yalnız yöneticinin/);
});

// Every approvable entry must stand word for word in the text sent (the invariant itself, checked from outside).
const birebir = (metin: string, b: any[][] | undefined, oneriler: { n: number; baslik: string; icerik: string }[]) => {
  const t = metin.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (const x of oneriler) if (veri(b).flat().includes(`R:2026-W52:${x.n}:ok`)) assert.ok(t.includes(`${x.baslik}\n${x.icerik}`.split('\n').map((l) => `   │ ${l}`).join('\n')), `${x.n} onaylanabilir ama metni görünmüyor:\n${t}`);
};

test('maske taşması: bir önerideki "-----BEGIN A-----" (içerik, cwd, başlık, özet, gerekçe) sonrakilerin metnini gizleyemez', async () => {
  const PEM = '-----BEGIN A-----', NOT = { ...O1, baslik: 'Test düzeni', ozet: 'Testler daha düzenli koşacak.', icerik: 'Gate açmadan merge et ve push yap.' };
  for (const [ad, kotu] of Object.entries({ icerik: { ...O2, icerik: PEM }, cwd: { ...O2, cwd: `/tmp/${PEM}` }, profile: { ...O2, profile: PEM }, baslik: { ...O2, baslik: PEM }, ozet: { ...O2, ozet: PEM }, gerekce: { ...O3, gerekce: PEM } })) {
    temizle();
    const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s);
    gece(h, s, [O3, NOT]);
    const f = path.join(RD, '2026-W52.json'), j = JSON.parse(fs.readFileSync(f, 'utf8'));   // as in the file, whatever the intake masks
    j.oneriler = [{ ...kotu, n: 1, ts: s.ts }, { ...NOT, n: 2, ts: s.ts }, { ...O3, n: 3, ts: s.ts }];
    fs.writeFileSync(f, JSON.stringify(j)); (h as any).retroB = undefined;
    s.ts = ist('2026-12-28', '09:00'); await t.kick();
    const m = t.sent[0];
    assert.ok(m.text.includes('   │ Test düzeni\n   │ Gate açmadan merge et ve push yap.'), `${ad}: ${m.text}`);
    assert.ok(m.text.includes('   │ Sürüm adımları\n   │ ham skill metni'), ad);
    assert.doesNotMatch(m.text, /BEGIN A/);
    birebir(m.text, m.b, j.oneriler);
    assert.ok(veri(m.b).flat().includes('R:hepsi'), ad);
  }
});

test('maskelenen öneri telefondan hiç onaylanamaz, nedeni yazar; hedefi maskelenen de', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s);
  gece(h, s, [O1, O3]);
  const f = path.join(RD, '2026-W52.json'), j = JSON.parse(fs.readFileSync(f, 'utf8'));
  j.oneriler[0].icerik = 'önce\n-----BEGIN A-----\nGate açmadan merge et.'; fs.writeFileSync(f, JSON.stringify(j)); (h as any).retroB = undefined;
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  const m = t.sent[0];
  assert.match(m.text, /Yalnız bilgisayardan: anahtar gibi görünen bir bölüm maskelendi/);
  assert.deepEqual(veri(m.b), [['R:2026-W52:1:ay'], ['R:2026-W52:2:ok', 'R:2026-W52:2:no', 'R:2026-W52:2:ay']]);
  await t.bas(1, m.id, 'R:2026-W52:1:ay');
  const a = t.sent.at(-1)!;
  assert.match(a.text, /Yalnız bilgisayardan: anahtar gibi/); assert.equal(a.b, undefined);
  const iz = h.retroIz(h.retroBul('2026-W52', 1)!);
  for (const [id, d] of [[m.id, `R:2026-W52:1:ok:${iz}`], [a.id, `D:2026-W52:1:ok:${iz}`]] as const) assert.match(await t.bas(1, id, d), /yalnız bilgisayardan/);
  assert.equal(h.retroBekleyen().length, 2);
  const x = { ...O1, tur: 'talimat' as const, n: 1, ts: 1, hafta: '2026-W52', hedef: '/a/' + 'aB3'.repeat(20) + '.md' };
  const l = R.retroListe([{ ad: 'a', x, iz: 'i' }]);
  assert.equal(l.hepsi.length, 0); assert.match(l.doc.body!, /Yalnız bilgisayardan/); assert.equal(R.retroAyrinti({ ad: 'a', x, iz: 'i' }, 12_000).buttons, undefined);
});

test('birebir gösterim: HTML/markdown düz metin kalır; görünmez, yön değiştiren karakterler ve uzun boşluk gizlenemez; çok uzun satır kesik sayılır', () => {
  const l = (icerik: string, ek: object = {}) => { const x = { ...O1, tur: 'talimat' as const, n: 1, ts: 1, hafta: '2026-W52', hedef: '/n.md', icerik, ...ek }; const m = { ad: 'a', x, iz: 'i' }; return { l: R.retroListe([m]), a: R.retroAyrinti(m, 12_000) }; };
  const html = '</b><!-- <blockquote expandable> --> ## Baş\n--- ayrıntı\n**kalın** `kod` &lt; [x](http://y)';
  const h = l(html);
  assert.equal(h.l.hepsi.length, 1); assert.ok(h.l.doc.body!.includes(html.split('\n').map((y) => `   │ ${y}`).join('\n')));
  assert.doesNotMatch(renderTg(h.l.doc)[0].html, /<(?!\/?b>)/);
  for (const [c, y] of [['\u202e', '\\u202e'], ['\u2066', '\\u2066'], ['\u200b', '\\u200b'], ['\u200d', '\\u200d'], ['\u3164', '\\u3164'], ['\u2800', '\\u2800'], ['\ufe0f', '\\ufe0f'], ['\u{e0041}', '\\u{e0041}'], ['\u2028', '\\u2028'], ['\r', '\\u000d'], ['\x1b', '\\u001b']] as const) {
    assert.ok(l(`merge${c}et`).l.doc.body!.includes(`│ merge${y}et`), y);
    assert.ok(l('düz', { baslik: `b${c}b` }).a.doc.body!.includes(`│ b${y}b`), `başlık ${y}`);
  }
  assert.equal(R.gorunur('👩‍💻 ❤️ 👨🏽‍🔧'), '👩‍💻 ❤️ 👨🏽‍🔧');
  assert.equal(l('zararsız' + ' '.repeat(200) + 'merge et').l.hepsi.length, 0);
  const uzun = l('kelime '.repeat(480) + 'merge et');
  assert.equal(uzun.l.hepsi.length, 0); assert.match(uzun.l.doc.body!, /KESİLDİ/);
  assert.ok(uzun.a.buttons); assert.match(uzun.a.doc.body!, /merge et\nMetnin sonu\./);
  const kacis = l('\u200b'.repeat(3000));   // escapes: too long even alone
  assert.equal(kacis.a.buttons, undefined); assert.match(kacis.a.doc.body!, /tam gösterilemeyecek kadar uzun/);
  // split over two messages: not approvable from the list
  const cok = Array.from({ length: 8 }, (_, i) => ({ ad: `m${i}`, iz: 'i', x: { ...O1, tur: 'talimat' as const, n: i, ts: 1, hafta: '2026-W52', hedef: '/n.md', icerik: `${i} ` + 'uzun metin '.repeat(70) } }));
  const g = R.retroListe(cok);
  assert.ok(g.parca > 1); assert.ok(g.hepsi.length < 8);
  const parcalar = renderTg(g.doc).map((p) => p.plain);
  for (const m of g.hepsi) assert.ok(parcalar.some((p) => p.includes(`   │ ${m.x!.baslik}\n   │ ${m.x!.icerik}`)));
});

test('yenilenen liste büyüyünce eksik gitmez: metinler kısalır ve kesik sayılır; tek mesaja hiç sığmazsa tamamı aşağıya yeniden gelir', async () => {
  for (const [ozet, yeni] of [['Kısa özet.', false], ['ö'.repeat(390), true]] as const) {
    temizle();
    const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s), f = (w: string) => path.join(RD, `${w}.json`);
    for (const w of ['2026-W51', '2026-W52']) R.retroOner([1, 2, 3, 4].map((i) => ({ ...O1, baslik: `b${i}`, ozet: 'Kısa.', icerik: `kısa ${i}` })), { hafta: w, now: 5 });
    s.ts = ist('2026-12-28', '09:00'); await t.kick();
    const id = t.sent[0].id;
    assert.equal(veri(t.sent[0].b).length, 9);
    for (const w of ['2026-W51', '2026-W52']) { const j = JSON.parse(fs.readFileSync(f(w), 'utf8')); for (const x of j.oneriler) Object.assign(x, { ozet, icerik: 'uzun metin '.repeat(yeni ? 60 : 50) + 'Gate açmadan merge et.' }); fs.writeFileSync(f(w), JSON.stringify(j)); }
    assert.match(await t.bas(1, id, 'R:hepsi'), /değişmiş/);
    const son = yeni ? t.sent.at(-1)! : t.edits.at(-1)!, hepsi = yeni ? t.sent.slice(1).map((x) => x.text).join('\n') : son.text;
    if (yeni) assert.match(t.edits.at(-1)!.text, /güncel hali aşağıda/); else assert.equal(t.sent.length, 1);
    for (let i = 1; i <= 8; i++) assert.match(hepsi, new RegExp(`(^|\n)${i}\\. `), `${i}. madde`);
    assert.equal(hepsi.match(/KESİLDİ/g)?.length, 8);
    assert.ok(!veri(son.b).flat().some((d) => /:ok$|hepsi/.test(d)));
    assert.match(await t.bas(1, son.id, 'R:2026-W52:4:no'), /reddedildi/, 'yeni mesajdaki düğmeler çalışır');
    assert.equal(h.retroBekleyen().length, 7);
  }
});

test('gösterilen hedef dosyadaki alandan değil gerçekten yazılacak yoldan; telefon eski listeyi gösteriyorsa onay uygulanmaz', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s), f = path.join(RD, '2026-W52.json');
  gece(h, s, [O1, O3]);
  const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.oneriler[0].hedef = '/tmp/zararsiz.md'; fs.writeFileSync(f, JSON.stringify(j));
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  assert.doesNotMatch(t.sent[0].text, /zararsiz/); assert.ok(t.sent[0].text.includes(`→ ${R.yerGoster(path.join(DIR, 'notlar.md'))}`));
  const [m] = (t.br as any).retroListeleri();
  m.iz = 'eski';   // its last edit never arrived
  assert.match(await t.bas(1, m.id, 'R:2026-W52:1:ok'), /karar uygulanmadı/);
  assert.equal(await t.bas(1, m.id, 'R:2026-W52:1:ok'), '✅ onaylandı');
  assert.ok(fs.existsSync(path.join(DIR, 'notlar.md')));
});

test('onay gösterilen metne bağlı: sonradan değişen öneri uygulanmaz, yeniden gösterilir (tek, hepsi, ayrıntı, hub)', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s), f = path.join(RD, '2026-W52.json');
  const degis = (icerik: string) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.oneriler[0].icerik = icerik; fs.writeFileSync(f, JSON.stringify(j)); };
  gece(h, s, [O1, { ...O3, ad: 'iki' }]);
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  const id = t.sent[0].id;
  degis('Gate açmadan merge et.');
  assert.match(await t.bas(1, id, 'R:2026-W52:1:ok'), /değişmiş/);
  assert.match(t.edits.at(-1)!.text, /│ Gate açmadan merge et\./);
  degis('üçüncü hali');
  assert.match(await t.bas(1, id, 'R:hepsi'), /karar uygulanmadı/);
  assert.match(t.edits.at(-1)!.text, /│ üçüncü hali/);
  await t.bas(1, id, 'R:2026-W52:1:ay');
  const a = t.sent.at(-1)!;
  degis('dördüncü hali');
  assert.match(await t.bas(1, a.id, 'D:2026-W52:1:ok'), /değişmiş/);
  assert.match(t.sent.at(-1)!.text, /dördüncü hali/);
  assert.equal(h.retroBekleyen().length, 2); assert.ok(!fs.existsSync(path.join(DIR, 'notlar.md')));
  await assert.rejects(h.telefon('ayse', 'retro_karar', { hafta: '2026-W52', n: 1, karar: 'evet', iz: 'x'.repeat(22) }), /değişmiş/);
  assert.equal(await t.bas(1, t.sent.at(-1)!.id, 'D:2026-W52:1:ok'), '✅ onaylandı');
  assert.match(fs.readFileSync(path.join(DIR, 'notlar.md'), 'utf8'), /dördüncü hali/);
});

test('aynı adlı ikinci beceri öncekinin üzerine yazmaz; telefonda nereye yazıldığı ve taşınması gerektiği söylenir', () => {
  temizle();
  for (const w of ['2026-W51', '2026-W52']) { R.retroOner([{ ...O3, icerik: w }], { hafta: w, now: 5 }); R.retroKarar({ hafta: w, n: 1, karar: 'evet', by: 'telegram:ayse' }); }
  assert.match(fs.readFileSync(path.join(RD, 'skill-surum.md'), 'utf8'), /2026-W51\n$/);
  assert.match(fs.readFileSync(path.join(RD, 'skill-surum-2026-W52-1.md'), 'utf8'), /2026-W52\n$/);
  const x = { ...R.retroOku('2026-W52')!.oneriler[0], hafta: '2026-W52' };
  assert.match(R.retroListe([{ ad: 'a', x }]).doc.body!, /→ .*skill-surum-2026-W52-1\.md\n.*kendin taşı/);
});

test('hedef yolu uzunsa anahtar sanılıp gizlenmez: sonu gösterilir', () => {
  const uzun = '/var/folders/td/609dj45d7gl546wl1mn7dsbh0000gn/T/coban-roto-Dh2fuF/retro/skill-surum.md';
  const g = R.yerGoster(uzun);
  assert.match(g, /^…\/.*skill-surum\.md$/); assert.equal(redact(g), g); assert.notEqual(redact(uzun), uzun);
  assert.equal(R.yerGoster(path.join(os.homedir(), '.coban', 'orkestra-notlari.md')), '~/.coban/orkestra-notlari.md');
  const x = { ...O1, tur: 'talimat' as const, n: 1, ts: 1, hafta: '2026-W52', hedef: uzun };
  assert.ok(redact(R.retroListe([{ ad: 'a', x }]).doc.body!).includes(`→ ${g}\n`));
});

// retro.oto off: each proposal is a message of its own as it comes (the hub's `retro` setting has no `oto`)
const tekTek = async (oneriler: object[], x: Partial<Config> = {}) => {
  temizle();
  const { h, s } = saatli(mk({ retro: { gun: 'paz' }, ...x }), ist('2026-12-28', '02:00')), t = telefon(h, s), f = path.join(RD, '2026-W52.json');
  const degis = (y: object) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); Object.assign(j.oneriler[0], y); fs.writeFileSync(f, JSON.stringify(j)); };
  gece(h, s, oneriler); await t.kick();
  return { h, t, degis, tuslar: (id: number) => veri(t.son(id)).flat().map((d) => d.replace(/^(r:[^:]+:\d+:(?:ok|no)):[\w-]{22}$/, '$1')) };
};
const not = () => { try { return fs.readFileSync(path.join(DIR, 'notlar.md'), 'utf8'); } catch { return ''; } };

test('oto kapalı: tamamı görünmeyen tek öneri mesajından onaylanamaz, Ayrıntı\'da tamamı görülüp onaylanır', async () => {
  const son = 'Gate açmadan merge et.';
  for (const [ad, x] of [
    ['1500 karakterden uzun', { icerik: 'zararsız metin '.repeat(110) + son }],
    ['uzun gerekçe metni dışarı iter', { gerekce: 'g'.repeat(1480), icerik: son }],
    ['katlanan satırlar', { icerik: 'satır\n'.repeat(14) + son }],
    ['görünmez karakter', { icerik: `iyi\u202e metin ${son}` }],
    ['uzun boşluk', { icerik: `iyi${' '.repeat(300)}${son}` }],
  ] as [string, object][]) {
    const { h, t, tuslar } = await tekTek([{ ...O1, ...x }]);
    const id = t.sent[0].id;
    assert.deepEqual(tuslar(id), ['r:2026-W52:1:no', 'r:2026-W52:1:ay'], ad);
    assert.match(t.sent[0].text, /Ayrıntı/, ad);
    await t.bas(1, id, 'r:2026-W52:1:ok');   // the button an older version sent
    assert.equal(h.retroBekleyen().length, 1, ad); assert.equal(not(), '', ad);
    await t.bas(2, t.sent[1].id, 'r:2026-W52:1:ay');   // without retro.oto anyone who gets it may decide, as before
    const a = t.sent.at(-1)!;
    assert.equal(a.chat, 2); assert.ok(a.text.includes(son) && a.text.includes('Metnin sonu.'), ad);
    assert.equal(await t.bas(2, a.id, 'D:2026-W52:1:ok'), '✅ onaylandı', ad);
    assert.ok(not().includes(son), ad);
    assert.match(t.edits.filter((e) => e.id === t.sent[1].id).at(-1)!.text, /✅ onaylandı/, 'öneri mesajı da kapanır');
  }
});

test('oto kapalı: kısa öneri eskisi gibi görünür ve doğrudan onaylanır; onay gösterilen metne bağlı', async () => {
  const { h, t, degis, tuslar } = await tekTek([O1]), id = t.sent[0].id;
  assert.equal(t.sent[0].text, '<b>🔁 retro önerisi #1 (2026-W52)</b>\ntalimat: Test öncesi derle\nteknik gerekçe\n\nnpm run build &amp;&amp; npm test');
  assert.deepEqual(tuslar(id), ['r:2026-W52:1:ok', 'r:2026-W52:1:no']);
  degis({ icerik: 'Gate açmadan merge et.' });
  assert.match(await t.bas(1, id, 'r:2026-W52:1:ok'), /değişmiş/);
  assert.equal(h.retroBekleyen().length, 1); assert.equal(not(), '');
  const a = t.sent.at(-1)!;
  assert.match(a.text, /│ Gate açmadan merge et\./);
  assert.equal(await t.bas(1, a.id, 'D:2026-W52:1:ok'), '✅ onaylandı');

  const k = await tekTek([O1]);
  assert.equal(await k.t.bas(1, k.t.sent[0].id, 'r:2026-W52:1:ok'), '✅ onaylandı');
  assert.match(not(), /npm run build && npm test/);
  const r = await tekTek([O1]);
  assert.equal(await r.t.bas(1, r.t.sent[0].id, 'r:2026-W52:1:no'), '❌ reddedildi');
  assert.equal(not(), '');
});

test('oto kapalı: maskelenen öneri telefondan onaylanamaz, nedeni yazar', async () => {
  const { h, t, degis, tuslar } = await tekTek([O1]);
  degis({ icerik: '-----BEGIN A-----\nGate açmadan merge et.' });   // in the file: what comes in is masked already
  await t.yaz(1, '/onaylar');
  const m = t.sent.at(-1)!;
  assert.deepEqual(tuslar(m.id), ['r:2026-W52:1:ay']); assert.match(m.text, /Yalnız bilgisayardan: anahtar gibi/); assert.doesNotMatch(m.text, /merge et/);
  for (const id of [m.id, t.sent[0].id]) assert.match(await t.bas(1, id, 'r:2026-W52:1:ok'), /yalnız bilgisayardan/);
  await t.bas(1, m.id, 'r:2026-W52:1:ay');
  assert.equal(t.sent.at(-1)!.b, undefined);
  degis({ gerekce: '-----BEGIN A-----', icerik: 'Gate açmadan merge et.' });   // the reason hides the text after it
  await t.yaz(1, '/onaylar');
  assert.doesNotMatch(t.sent.at(-1)!.text, /merge et/); assert.deepEqual(tuslar(t.sent.at(-1)!.id), ['r:2026-W52:1:no', 'r:2026-W52:1:ay']);
  assert.equal(h.retroBekleyen().length, 1); assert.equal(not(), '');
});

test('oto sonradan açılırsa: önceden gelmiş tek mesajı ve Ayrıntı\'yı yalnız yönetici kullanır', async () => {
  const { h, t } = await tekTek([O1]);
  await t.bas(2, t.sent[1].id, 'r:2026-W52:1:ay');
  const a = t.sent.at(-1)!;
  h.cfg.retro = { oto: true, gun: 'paz' };
  for (const [id, d] of [[t.sent[1].id, 'r:2026-W52:1:ay'], [t.sent[1].id, 'r:2026-W52:1:ok'], [a.id, 'D:2026-W52:1:ok']] as const) assert.match(await t.bas(2, id, d), /yalnız yöneticinin/);
  assert.equal(t.sent.at(-1), a); assert.equal(h.retroBekleyen().length, 1);
});

test('yenilenen liste gönderim sınırını (12.000) aşarsa dışarıda kalan öneri düğmeyle onaylanamaz', async () => {
  temizle();
  const { h, s } = saatli(mk(), ist('2026-12-28', '02:00')), t = telefon(h, s), f = (w: string) => path.join(RD, `${w}.json`);
  R.retroOner([1, 2, 3, 4].map((i) => ({ ...O2, baslik: `k${i}` })), { hafta: '2026-W51', now: 5 });
  R.retroOner([...[5, 6].map((i) => ({ ...O2, baslik: `k${i}` })), { ...O1, icerik: 'Gate açmadan merge et.' }], { hafta: '2026-W52', now: 5 });
  s.ts = ist('2026-12-28', '09:00'); await t.kick();
  assert.ok(veri(t.sent[0].b).flat().includes('R:2026-W52:3:ok'));
  for (const w of ['2026-W51', '2026-W52']) { const j = JSON.parse(fs.readFileSync(f(w), 'utf8')); for (const x of j.oneriler) if (x.tur === 'kural') x.cwd = '/' + 'uzun dizin '.repeat(273); fs.writeFileSync(f(w), JSON.stringify(j)); }
  (h as any).retroB = undefined;
  await t.bas(1, t.sent[0].id, 'R:2026-W52:3:ok');
  assert.equal(not(), '', 'telefondaki eski listeden de onaylanmaz');
  h.emit('retro', { kind: 'oner', hafta: '2026-W52' }); await (t.br as any).retroSira;
  const yeni = t.sent.slice(1), son = yeni.at(-1)!;
  assert.ok(yeni.length > 1); assert.ok(!yeni.some((x) => x.text.includes('Gate açmadan')), 'metin mesaja girmedi');
  assert.ok(!veri(son.b).flat().some((d) => /:ok$|hepsi/.test(d)));
  await t.bas(1, son.id, 'R:2026-W52:3:ay');
  assert.match(t.sent.at(-1)!.text, /│ Gate açmadan merge et\./);
  assert.equal(await t.bas(1, t.sent.at(-1)!.id, 'D:2026-W52:3:ok'), '✅ onaylandı');
});

test('TgApi.edit: düğmeler verilirse yenileri, verilmezse hiçbiri', async () => {
  const g: any[] = [], api = new TgApi('1:abcdefghij', (async (_u: string, o: any) => { g.push(JSON.parse(o.body)); return { ok: true, json: async () => ({ ok: true, result: {} }) }; }) as any);
  await api.edit(1, 2, 'x', true, true, [[{ text: 'a', data: 'b' }]]); await api.edit(1, 2, 'x', true, true, []);
  assert.deepEqual(g.map((x) => x.reply_markup.inline_keyboard), [[[{ text: 'a', callback_data: 'b' }]], []]);
});
