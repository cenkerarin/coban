// Night shift: every night at gece.saat coban writes one fixed instruction (geceTalimat) to the main orchestrator (what
// on the work board can be closed, finished, started), and at gece.sabah one message asking for a single summary
// (sabahTalimat). Like the weekly review it only writes to the orchestrator: no right, gate or approval changes. The
// clock lives in the hub (Hub.geceTik); every decision is made here, by geceAdim, a pure function of the state on disk,
// the settings, the time and why the orchestrator can't be asked now. The hub stores the new state before it acts, so a
// shift runs at most once a night, whatever restarts in between.
import fs from 'node:fs';
import path from 'node:path';
import { geceUyarilari, STATE_DIR, type Config, type GeceAyar } from './config.ts';

const DK = 60_000, SAAT = 60 * DK, GUN = 24 * SAAT;
export const TELAFI_MS = 2 * SAAT;          // coban or the orchestrator away at that time: the shift still starts this late
export const OZET_TELAFI_MS = 12 * SAAT;    // the morning summary is still asked for this late (the user hears after TELAFI_MS)
const ELLE_MS = 6 * SAAT;                   // started by hand this shortly before the time: that night has had its shift
const ELLE_ARA_MS = 10 * DK;                // a second start by hand this soon is a double press
export const YONERGE_MAX = 8 * 1024;

// ── local time ──
// A night is named by the date of its evening: 23:30 and the 02:00 after it are the same night ('2026-12-29').
type Yerel = { gun: string; dk: number };   // 'YYYY-MM-DD', minutes since midnight
const bicimler = new Map<string, Intl.DateTimeFormat>();
export function yerel(ts: number, tz?: string): Yerel {
  let f = bicimler.get(tz ?? '');
  if (!f) bicimler.set(tz ?? '', f = new Intl.DateTimeFormat('en-CA', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  const p = Object.fromEntries(f.formatToParts(ts).map((x) => [x.type, x.value]));
  return { gun: `${p.year}-${p.month}-${p.day}`, dk: Number(p.hour) * 60 + Number(p.minute) };
}
export const gunEkle = (gun: string, n: number) => new Date(Date.parse(`${gun}T00:00:00Z`) + n * GUN).toISOString().slice(0, 10);
const dkOf = (saat: string) => Number(saat.slice(0, 2)) * 60 + Number(saat.slice(3));

// The instant a wall clock shows `saat` on `gun`. A time the clock skips (summer time) is that much later; one it shows
// twice is the first.
export function yerelAn(gun: string, saat: string, tz?: string): number {
  const duz = Date.parse(`${gun}T${saat}:00Z`);
  const fark = (ts: number) => { const y = yerel(ts, tz); return Date.parse(`${y.gun}T00:00:00Z`) + y.dk * DK - Math.floor(ts / DK) * DK; };
  const once = duz - fark(duz - GUN), sonra = duz - fark(duz + GUN);
  const tutar = (ts: number) => { const y = yerel(ts, tz); return y.gun === gun && y.dk === dkOf(saat); };
  return !tutar(once) && tutar(sonra) ? sonra : once;
}
export const geceAdi = (gun: string, saat: string) => (dkOf(saat) < 720 ? gunEkle(gun, -1) : gun);
// The last shift time not after `now`, and the first one after it.
function vardiyalar(a: GeceAyar, now: number): { son: { an: number; gece: string }; sonraki: { an: number; gece: string } } {
  const bugun = yerel(now, a.tz).gun;
  const hepsi = [-2, -1, 0, 1, 2].map((n) => { const g = gunEkle(bugun, n); return { an: yerelAn(g, a.saat, a.tz), gece: geceAdi(g, a.saat) }; });
  return { son: hepsi.filter((x) => x.an <= now).at(-1)!, sonraki: hepsi.find((x) => x.an > now)! };
}
// The first morning time after `ts`.
export function sabahAn(a: { sabah: string; tz?: string }, ts: number): number {
  const gun = yerel(ts, a.tz).gun;
  return [0, 1, 2].map((n) => yerelAn(gunEkle(gun, n), a.sabah, a.tz)).find((x) => x > ts)!;
}
export function yaz(ts: number, tz?: string): string {
  const y = yerel(ts, tz), iki = (n: number) => String(n).padStart(2, '0');
  return `${y.gun} ${iki(Math.floor(y.dk / 60))}:${iki(y.dk % 60)}`;
}

// ── state (STATE_DIR/gece.json, 0600) ──
// kurulu: since when these times are in force; a time before it never runs, so setting the shift up (or `coban gece ac`)
// just after its hour doesn't start one at once. son: the last scheduled night. ozet: a shift ran and the summary is
// still to be asked for (den: since when; sonra: at the first morning after this). hatali: the settings were unusable at
// the last look (nothing else changes meanwhile); the reason given for what was missed.
export type GeceSon = { gece: string; an: number; durum: 'bekliyor' | 'basladi' | 'atlandi'; at?: number; neden?: string; elle?: true; bildirildi?: true };
export type GeceDurum = { v: 1; dur?: true; dosyaHata?: string; hatali?: true; iz?: string; kurulu?: number; son?: GeceSon; elle?: number; ozet?: { den: number; sonra: number; soylendi?: true } };
export const gecePath = () => process.env.COBAN_GECE || path.join(STATE_DIR, 'gece.json');

// A time from the file: 1970 to 9998. The local-time arithmetic above throws on what no calendar date (YYYY-MM-DD) can hold.
const ZAMAN_MAX = Date.UTC(9999, 0, 1);
const zaman = (x: unknown): x is number => typeof x === 'number' && x >= 0 && x < ZAMAN_MAX;
// Missing file: a fresh state. One that is there but can't be read: stopped (the user may have stopped it), said in dosyaHata.
export function geceDurumOku(file = gecePath()): GeceDurum {
  let ham: string;
  try { ham = fs.readFileSync(file, 'utf8'); }
  catch (e: any) { return e?.code === 'ENOENT' ? { v: 1 } : { v: 1, dur: true, dosyaHata: `durum dosyası okunamadı (${e?.code ?? 'hata'})` }; }
  let x: any;
  try { x = JSON.parse(ham); } catch {}
  if (!x || typeof x !== 'object' || x.v !== 1) return { v: 1, dur: true, dosyaHata: 'durum dosyası bozuk' };
  const s = x.son, o = x.ozet;
  return { v: 1, ...(x.dur === true ? { dur: true as const } : {}), ...(x.hatali === true ? { hatali: true as const } : {}), ...(typeof x.iz === 'string' ? { iz: x.iz } : {}), ...(zaman(x.kurulu) ? { kurulu: x.kurulu } : {}), ...(zaman(x.elle) ? { elle: x.elle } : {}),
    ...(s && /^\d{4}-\d\d-\d\d$/.test(s.gece) && zaman(s.an) && (s.at === undefined || zaman(s.at)) && ['bekliyor', 'basladi', 'atlandi'].includes(s.durum) ? { son: s as GeceSon } : {}),
    ...(o && zaman(o.den) && zaman(o.sonra) ? { ozet: o } : {}) };
}
// Atomic and private, like session.json. Throws: the caller must not act on a state it could not store.
export function geceDurumYaz(st: GeceDurum, file = gecePath()): void {
  const { dosyaHata: _, ...veri } = st;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(veri) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}

// ── one step ──
// basla / sabah: write that message to the orchestrator (at most one of them a step). haber: tell the user. kayit: history.
export type GeceIs = { t: 'basla' } | { t: 'sabah'; den: number } | { t: 'haber'; metin: string } | { t: 'kayit'; metin: string };

// a: undefined = no "gece" in the config; 'hatali' = there is one, but no usable time in it (likely being edited).
export function geceAdim(eski: GeceDurum, a: GeceAyar | 'hatali' | undefined, now: number, engel?: string): { st: GeceDurum; isler: GeceIs[] } {
  const st = structuredClone(eski), isler: GeceIs[] = [];
  const kayit = (metin: string) => { isler.push({ t: 'kayit', metin }); };
  const bekleyeniBirak = () => { if (st.son?.durum === 'bekliyor') delete st.son; };
  if (a === 'hatali') {   // nothing starts and nothing is lost: it goes on when the settings are right again
    if (st.iz !== undefined) st.hatali = true;
    return { st, isler };
  }
  if (!a) {   // off: what was pending under the old settings is dropped
    if (st.ozet) kayit('"gece" config\'ten kaldırıldı: süren vardiyanın sabah özeti istenmeyecek');
    if (st.iz !== undefined && st.son?.durum === 'bekliyor') kayit(`"gece" config'ten kaldırıldı: bekleyen gece (${st.son.gece}) çalışmayacak`);
    if (st.iz !== undefined) bekleyeniBirak();
    delete st.iz; delete st.kurulu; delete st.ozet; delete st.hatali;
    return { st, isler };
  }
  const hatali = st.hatali && 'config\'te "gece" ayarı hatalıydı';
  delete st.hatali;
  const iz = `${a.saat}|${a.tz ?? ''}`;
  if (st.iz !== iz) { bekleyeniBirak(); st.iz = iz; st.kurulu = now; }
  // the clock was set back: nothing noted under a time that is still to come may block the nights until then
  if (st.kurulu === undefined || st.kurulu > now) st.kurulu = now;
  if (st.son && st.son.an > now + GUN) delete st.son;
  if (st.elle !== undefined && st.elle > now) delete st.elle;
  if (st.ozet && st.ozet.den > now) st.ozet = { den: now, sonra: now };

  if (st.ozet) {
    const m = sabahAn(a, st.ozet.sonra), gec = now - m;
    if (gec > OZET_TELAFI_MS) {
      const metin = `gece vardiyasının sabah özeti istenemedi: ${engel ?? hatali ?? 'Çoban kapalıydı'} (vardiya ${yaz(st.ozet.den, a.tz)})`;
      isler.push({ t: 'haber', metin }); kayit(metin);
      delete st.ozet;
    } else if (gec >= 0 && !engel) {
      isler.push({ t: 'sabah', den: st.ozet.den });
      kayit('gece vardiyası bitti, sabah özeti istendi');
      delete st.ozet;
      engel = 'orkestratör meşgul';   // one message a step
    } else if (gec > TELAFI_MS && !st.ozet.soylendi) {
      st.ozet.soylendi = true;
      isler.push({ t: 'haber', metin: `gece vardiyasının sabah özeti gecikiyor: ${engel}; düzelince istenecek` });
    }
  }

  const { an, gece } = vardiyalar(a, now).son;
  if (!st.dur && an >= st.kurulu && !(st.son && st.son.gece >= gece)) {
    if (st.elle !== undefined && st.elle <= an && an - st.elle < ELLE_MS) {
      st.son = { gece, an, durum: 'basladi', at: st.elle, elle: true };
      kayit(`gece vardiyası ${yaz(an, a.tz)}: az önce elle başlatıldığı için ayrıca başlatılmadı`);
    } else st.son = { gece, an, durum: 'bekliyor' };
  }
  const son = st.son;
  if (son?.durum === 'bekliyor') {
    if (now > Math.min(son.an + TELAFI_MS, sabahAn(a, son.an) - 1)) {
      son.durum = 'atlandi';
      son.neden ??= hatali ?? 'Çoban o saatte kapalıydı';
      son.at = now;
      kayit(`gece vardiyası atlandı (${yaz(son.an, a.tz)}): ${son.neden}`);
    } else if (engel) son.neden = engel;
    else {
      basladi(st, son, now);
      isler.push({ t: 'basla' });
      kayit(`gece vardiyası başladı (${yaz(son.an, a.tz)}${now - son.an >= DK ? `, ${Math.floor((now - son.an) / DK)} dk gecikmeyle` : ''})`);
    }
  }
  if (son?.durum === 'atlandi' && !son.bildirildi && now >= sabahAn(a, son.an)) {
    son.bildirildi = true;
    isler.push({ t: 'haber', metin: `gece vardiyası çalışamadı (${yaz(son.an, a.tz)}): ${son.neden}` });
  }
  return { st, isler };
}
function basladi(st: GeceDurum, son: GeceSon | undefined, now: number) {
  if (son) { son.durum = 'basladi'; son.at = now; delete son.neden; }
  st.ozet ??= { den: now, sonra: now };
}

// `coban gece simdi`: the state after a start by hand (the caller has checked that the orchestrator can take it). A night
// still waiting or skipped is this one; the summary comes at the next morning at least an hour away. Refused while an
// earlier shift's summary is overdue or due within that hour: that message says "it's over, start nothing", so it would
// end this shift at once, and this one would get no summary. An earlier shift whose summary is further off shares it.
export function geceElle(eski: GeceDurum, a: GeceAyar, now: number): GeceDurum {
  const st = structuredClone(eski), son = st.son;
  const az = Math.max(st.elle ?? 0, son?.durum === 'basladi' ? son.at ?? 0 : 0);
  if (az <= now && now - az < ELLE_ARA_MS) throw new Error(`gece vardiyası az önce başladı (${yaz(az, a.tz)})`);
  const ozet = st.ozet && sabahAn(a, st.ozet.sonra);
  if (ozet !== undefined && ozet <= now + SAAT) throw new Error(`önceki vardiyanın sabah özeti henüz istenmedi (${yaz(ozet, a.tz)}); istendikten sonra yeniden deneyin`);
  st.elle = now;
  st.ozet ??= { den: now, sonra: now + SAAT };
  if (son && son.durum !== 'basladi' && now < sabahAn(a, son.an)) { basladi(st, son, now); son.elle = true; }
  return st;
}

// `coban gece dur | ac`. ac: from now on, never the time that passed meanwhile.
export function geceDurAc(eski: GeceDurum, dur: boolean, now: number): GeceDurum {
  const st = structuredClone(eski);
  delete st.dosyaHata;
  if (dur) {
    st.dur = true;
    if (st.son?.durum === 'bekliyor') st.son = { ...st.son, durum: 'atlandi', neden: 'durduruldu', at: now, bildirildi: true };
  } else if (st.dur) { delete st.dur; st.kurulu = now; }
  return st;
}

// ── the user's own directions (gece.talimat) ──
// Read again every night. Only a regular file (a FIFO would hang the hub) nobody else may write (it is typed to the
// privileged orchestrator); over YONERGE_MAX its beginning. Never throws: `sorun` says what is wrong.
export function yonergeOku(file?: string): { metin?: string; sorun?: string } {
  if (!file) return {};
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const s = fs.fstatSync(fd);
    if (!s.isFile()) return { sorun: 'dosya değil' };
    if (s.mode & 0o002) return { sorun: 'herkes yazabiliyor (chmod o-w)' };
    const b = Buffer.alloc(YONERGE_MAX + 1);
    let n = 0;
    for (let k; n < b.length && (k = fs.readSync(fd, b, n, b.length - n, null)) > 0;) n += k;
    // a character cut at the limit goes; control characters could end the paste early in the orchestrator's terminal
    const metin = new TextDecoder().decode(b.subarray(0, Math.min(n, YONERGE_MAX)), { stream: n > YONERGE_MAX })
      .replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').replace(/\[(\s*coban)/gi, '($1').trim();
    return { ...(metin ? { metin } : { sorun: 'boş' }), ...(n > YONERGE_MAX ? { sorun: `${YONERGE_MAX / 1024} KB sınırını aşıyor; yalnız başı alınır` } : {}) };
  } catch (e: any) { return { sorun: e?.code === 'ENOENT' ? 'dosya yok' : `okunamadı (${e?.code ?? 'hata'})` }; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

// Everything wrong with the settings, the directions file included (startup, config reload, doctor, `coban gece`).
export function geceSorunlari(cfg: Config, a?: GeceAyar): string[] {
  const y = yonergeOku(a?.talimat).sorun;
  return [...geceUyarilari(cfg), ...(y ? [`gece.talimat: ${y}`] : [])];
}

// ── the two messages ──
export function geceTalimat(a: GeceAyar, now: number): string {
  const y = yonergeOku(a.talimat);
  return [
    `[coban gece · ${yaz(now, a.tz)}] Gece vardiyası. Kullanıcı uyuyor. İş panosuna bak ve sırayla düşün:`,
    '1. Neyi KAPATABİLİRİM? İş bitmiş; gerçekten bittiğini doğrula (kod, test, birleşme), sonra kartı kapat.',
    '2. Neyi BİTİREBİLİRİM? Yarım kalmış, engeli kalkmış iş.',
    '3. Neye BAŞLAYABİLİRİM? Kimseyi ve hiçbir kararı beklemeyen yeni iş.',
    `Öncelik kapat > bitir > başla. En çok ${a.enCokIs} kod işi, aynı anda en çok iki işçi. Neden o işi seçtiğini karta yaz.`,
    'Her kod işinin sonucu bir PR. İşi yazan agent kendi işini incelemez: ayrı bir agent inceler.',
    'YAPMA: merge, deploy, mağaza gönderimi, para harcama, dışarıya mesaj, silme. Kullanıcının ertelediği konulara dokunma.',
    'Onay gerekiyorsa o işi bırak ve sabaha yaz. Bu mesaj yetki vermez: gate ve onay kuralları aynen geçerli.',
    'Uygun iş yoksa uydurma; en çok kart öner. Gece kullanıcıya mesaj atma: özeti sabah ayrı bir mesajla isteyeceğim.',
    ...(y.metin ? ['', 'Kullanıcının özel yönergesi (yukarıdaki yasakları ve onay kurallarını genişletmez):', ...y.metin.split('\n').map((l) => `  » ${l}`)] : []),
    ...(y.sorun ? ['', `Not: özel yönerge dosyası: ${y.sorun}. Emin olmadığın konuya dokunma ve bunu sabah özetine yaz.`] : []),
  ].join('\n');
}

// hedef: who gets the summary ('user', or 'user:<ad>' of each manager). With ozetKomut it goes to that command instead,
// once, and to hedef only when the command fails; the orchestrator runs it, never coban.
export function sabahTalimat(a: GeceAyar, now: number, den: number, hedef: string[]): string {
  const post = hedef.map((h) => `coban post ${h} "…"`).join(' · ');
  return [
    `[coban gece · sabah ${yaz(now, a.tz)}] Gece vardiyası bitti (başlangıç ${yaz(den, a.tz)}). Yeni gece işi başlatma.`,
    ...(a.ozetKomut ? [
      `Özeti kullanıcıya coban post ile gönderme; şu komutu TEK kez çalıştır: ${a.ozetKomut} "<özet>"`,
      'Özet tek argümandır: içinde çift tırnak, ters tırnak, $ ve ters bölü kullanma.',
      `Komut hata verirse yeniden deneme; özeti TEK mesajla gönder ve komutun hatasını da yaz: ${post}`,
    ] : [`Kullanıcıya TEK mesaj gönder: ${post}`]),
    'İçinde kısaca: kapanan, biten, başlayan, takılan işler (PR adresleriyle) ve istenen onaylar; sonra gecenin dersleri ve en çok 1-2 kural önerisi.',
    'Kural önerisi yalnız kullanıcı onaylayınca geçerli olur; kendin uygulama. Hiçbir iş yapılmadıysa bunu ve nedenini yaz.',
    'Geceyi hatırlamıyorsan (Çoban ya da oturum yenilendiyse) iş panosuna, coban agents ve coban history çıktısına bak; bilmediğini uydurma.',
  ].join('\n');
}

export const geceDurdurMetni = '[coban gece] Kullanıcı gece vardiyasını durdurdu: yeni gece işi başlatma, sürenleri güvenli bir yerde bırak. Sabah özeti yine istenecek.';

// ── `coban gece`, /gece ──
export type GeceGorunum = { ayar?: GeceAyar; sorunlar: string[]; dur: boolean; sonraki?: number; son?: GeceSon; elle?: number; ozet?: number };
export function geceGorunum(st: GeceDurum, cfg: Config, a: GeceAyar | undefined, now: number): GeceGorunum {
  let sonraki: number | undefined;
  if (a && !st.dur) {
    const s = vardiyalar(a, now).sonraki;
    const sayildi = (st.son && st.son.gece >= s.gece) || (st.elle !== undefined && st.elle <= now && s.an - st.elle < ELLE_MS);
    sonraki = sayildi ? vardiyalar(a, s.an).sonraki.an : s.an;
  }
  return { ...(a ? { ayar: a } : {}), sorunlar: [...(st.dosyaHata ? [st.dosyaHata] : []), ...geceSorunlari(cfg, a)], dur: !!st.dur, ...(sonraki !== undefined ? { sonraki } : {}),
    ...(st.son ? { son: st.son } : {}), ...(st.elle !== undefined ? { elle: st.elle } : {}), ...(a && st.ozet ? { ozet: sabahAn(a, st.ozet.sonra) } : {}) };
}
export function geceMetin(g: GeceGorunum): string {
  const t = (ts: number) => yaz(ts, g.ayar?.tz);
  const son = g.son && { bekliyor: `bekliyor: ${g.son.neden ?? 'birazdan başlar'}`, basladi: `çalıştı${g.son.at !== undefined ? ` (${g.son.elle ? 'elle, ' : ''}${t(g.son.at)})` : ''}`, atlandi: `çalışmadı: ${g.son.neden ?? '?'}` }[g.son.durum];
  return [
    !g.ayar ? `gece vardiyası kapalı${g.sorunlar.length ? '' : ' (config.json\'da "gece" yok)'}`
      : g.dur ? 'gece vardiyası durduruldu (açmak için: gece ac)'
        : `gece vardiyası açık · sonraki: ${t(g.sonraki!)}`,
    ...(g.ayar ? [`her gece ${g.ayar.saat}, özet ${g.ayar.sabah}${g.ayar.tz ? ` (${g.ayar.tz})` : ''} · en çok ${g.ayar.enCokIs} iş`] : []),
    ...(g.son ? [`son gece (${t(g.son.an)}): ${son}`] : ['henüz hiç çalışmadı']),
    ...(g.elle !== undefined && !(g.son?.elle && g.son.at === g.elle) ? [`son elle başlatma: ${t(g.elle)}`] : []),
    ...(g.ozet !== undefined ? [`sabah özeti istenecek: ${t(g.ozet)}`] : []),
    ...g.sorunlar.map((s) => `! ${s}`),
  ].join('\n');
}

// The word after `coban gece` / `/gece` (a phone keyboard may write it with Turkish letters) → the RPC gece_<word>.
export type GeceKomut = 'durum' | 'simdi' | 'dur' | 'ac';
export function geceIs(soz?: string): GeceKomut | undefined {
  if (!soz) return 'durum';
  const k = soz.toLocaleLowerCase('tr').replace(/ş/g, 's').replace(/ç/g, 'c');
  return (['durum', 'simdi', 'dur', 'ac'] as const).find((x) => x === k || x === k.replace(/ı/g, 'i'));
}
export function geceCevap(is: GeceKomut, g: GeceGorunum & { sirada?: boolean }): string {
  const bas = is === 'simdi' ? [g.sirada ? 'talimat orkestratörün sırasında; boşalınca başlar' : 'gece vardiyası başladı'] : [];
  return [...bas, geceMetin(g)].join('\n');
}
