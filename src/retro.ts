// Weekly review (docs/specs/2026-12-24-olay-kaydi-design.md §8): a pure summary of the event log (retroOzet) goes to
// the orchestrator with a fixed instruction (retroTalimat); its proposals come back (`coban retro oner`), are checked
// (oneriDogrula) and kept in STATE_DIR/retro/<hafta>.json; the user decides each one (`coban retro karar`), and only an
// approved one is applied (uygula): kural → config rules (Mac only), talimat → STATE_DIR/orkestra-notlari.md (read into
// the next orchestrator's brief), skill → a file only (K7: retro.skillDizini unset → STATE_DIR/retro/skill-<ad>.md),
// config → never applied, only shown as the change to make. Rejected ones are kept and go into next week's summary.
// Task texts never enter the summary: only a problem task's id and the first 80 characters of its (already cut) text.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, RETRO_GUNLER, GECE_SABAH, retroAyar, ruleRegex, saveRules, STATE_DIR, type ApprovalRule, type Config, type RetroGun } from './config.ts';
import { geceAdi, gunEkle, sabahAn, yaz, yerel, yerelAn } from './gece.ts';
import { gorevKatla, IS_RE, type OlayGirdi, type OlayV1 } from './olay.ts';
import { redact } from './redact.ts';
import { cutText } from './telegram-api.ts';
import { NOTIFY_MAX, renderTg, type TgDoc } from './tgformat.ts';

export const retroDir = () => process.env.COBAN_RETRO_DIR || path.join(STATE_DIR, 'retro');
export const notlarYolu = () => process.env.COBAN_ORKESTRA_NOTLARI || path.join(STATE_DIR, 'orkestra-notlari.md');
export const NOTLAR_MAX = 8 * 1024;      // over this the summary asks for a "simplify the notes" proposal
export const ONERI_MAX = 5;
export const ONERI_BAYT = 4 * 1024;      // one proposal, as JSON
export const OZET_MAX = 400;             // a proposal's plain summary, in characters
export const ONERI_TURLERI = ['kural', 'talimat', 'skill', 'config'] as const;
export type OneriTur = (typeof ONERI_TURLERI)[number];
export const CONFIG_ANAHTARLARI = ['verifyTries', 'notifyDelay', 'gatePolicy'] as const;
// Decided only at the Mac: a rule widens permissions, a config change may touch gatePolicy (§8.1, §8.2).
export const YALNIZ_MAC: readonly OneriTur[] = ['kural', 'config'];

// ── ISO weeks (UTC) ──
const GUN = 86_400_000, SAAT = 3_600_000;
const pazartesi = (ts: number) => { const d = new Date(ts); const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); return t - ((new Date(t).getUTCDay() + 6) % 7) * GUN; };
const ilkHafta = (yil: number) => pazartesi(Date.UTC(yil, 0, 4));
export const HAFTA_RE = /^(\d{4})-W(\d{2})$/;
export function haftaOf(ts: number): string {
  const yil = new Date(pazartesi(ts) + 3 * GUN).getUTCFullYear();   // the week's Thursday decides its year
  const w = 1 + Math.round((pazartesi(ts) - ilkHafta(yil)) / (7 * GUN));
  return `${yil}-W${String(w).padStart(2, '0')}`;
}
// [from, to] in ms of an ISO week ('2026-W52'), Monday 00:00 UTC to Sunday 23:59:59.999.
export function haftaAralik(hafta: string): { from: number; to: number } {
  const m = HAFTA_RE.exec(hafta);
  if (!m) throw new Error(`hafta biçimi: 2026-W52 (verilen: ${JSON.stringify(hafta)})`);
  const from = ilkHafta(Number(m[1])) + (Number(m[2]) - 1) * 7 * GUN;
  if (Number(m[2]) < 1 || haftaOf(from) !== hafta) throw new Error(`böyle bir hafta yok: ${hafta}`);
  return { from, to: from + 7 * GUN - 1 };
}
export const gecenHafta = (now = Date.now()) => haftaOf(now - 7 * GUN);
export const oncekiHafta = (hafta: string) => haftaOf(haftaAralik(hafta).from - GUN);

// ── summary ──
type Dagilim = Record<string, number>;
export type RetroOzet = {
  hafta?: string; from: number; to: number;
  gorev: { toplam: number; biten: number; sonuc: Dagilim; ortMs?: number; enUzunMs?: number };
  verify: { gorev: number; deneme: Dagilim; kalanKomutlar: { komut: string; kez: number }[] };
  devir: { toplam: number; neden: Dagilim; sonuc: Dagilim };
  gate: { toplam: number; karar: Dagilim; medyanMs?: number; enUzunMs?: number; sinif: Record<string, { n: number; medyanMs?: number; enUzunMs?: number }> };
  onay: { elle: number; kural: number; adaylar: { soru: string; kez: number }[] };
  maliyet: { usd?: number; token: number; profil: Record<string, { n: number; token: number; usd?: number }>; model: Record<string, { n: number; token: number; usd?: number }> };
  pr: { acik: number; birlesti: number; geriAlindi: number };
  sorunlu: { is: string; sonuc?: string; verifySon?: string; geriAlindi?: boolean; gorev?: string }[];
  gecenHaftaReddedilen: { tur: string; baslik: string }[];
};

const medyan = (xs: number[]) => { if (!xs.length) return undefined; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const say = (d: Dagilim, k: string | undefined) => { if (k) d[k] = (d[k] ?? 0) + 1; };
const tek = (s: string, max: number) => { const t = redact(s).replace(/[\p{Cc}\u2028\u2029\u0085]+/gu, ' ').replace(/\s+/g, ' ').trim(); return [...t].length > max ? [...t].slice(0, max - 1).join('') + '…' : t; };
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const SORUNLU = new Set(['oldurildu', 'coktu', 'devredilemedi']);

// Pure: the events of [from, to] → the week's numbers. Tasks are folded with gorevKatla (a takeover chain is one task).
export function retroOzet(olaylar: OlayV1[], aralik: { from: number; to: number; hafta?: string }, o: { reddedilen?: { tur: string; baslik: string }[] } = {}): RetroOzet {
  const ev = olaylar.filter((e) => e.ts >= aralik.from && e.ts <= aralik.to);
  const gorevler = gorevKatla(ev).filter((g) => g.basladi !== undefined || g.bitti !== undefined);
  const katli = new Map(gorevler.map((g) => [g.is, g]));
  const sure = gorevler.map((g) => g.ms).filter((x): x is number => typeof x === 'number');
  const z: RetroOzet = {
    ...(aralik.hafta ? { hafta: aralik.hafta } : {}), from: aralik.from, to: aralik.to,
    gorev: { toplam: gorevler.length, biten: gorevler.filter((g) => g.sonuc).length, sonuc: {},
      ...(sure.length ? { ortMs: Math.round(sure.reduce((a, b) => a + b, 0) / sure.length), enUzunMs: Math.max(...sure) } : {}) },
    verify: { gorev: 0, deneme: {}, kalanKomutlar: [] },
    devir: { toplam: 0, neden: {}, sonuc: {} },
    gate: { toplam: 0, karar: {}, sinif: {} },
    onay: { elle: 0, kural: 0, adaylar: [] },
    maliyet: { token: 0, profil: {}, model: {} },
    pr: { acik: 0, birlesti: 0, geriAlindi: 0 },
    sorunlu: [],
    gecenHaftaReddedilen: (o.reddedilen ?? []).slice(0, 10).map((r) => ({ tur: r.tur, baslik: tek(r.baslik, 120) })),
  };
  for (const g of gorevler) {
    say(z.gorev.sonuc, g.sonuc ?? 'acik');
    if (g.verifyDeneme) { z.verify.gorev++; say(z.verify.deneme, g.verifyDeneme >= 3 ? '3+' : String(g.verifyDeneme)); }
    if (g.pr?.durum === 'acik') z.pr.acik++;
    if (g.birlesti.length || g.pr?.durum === 'birlesti') z.pr.birlesti++;
    if (g.geriAlindi.length) z.pr.geriAlindi++;
    const kotuVerify = g.verifySon === 'vazgecti' || (g.sonuc && g.verifySon === 'kaldi');
    if ((g.sonuc && SORUNLU.has(g.sonuc)) || kotuVerify || g.geriAlindi.length)
      z.sorunlu.push({ is: g.is, ...(g.sonuc ? { sonuc: g.sonuc } : {}), ...(g.verifySon ? { verifySon: g.verifySon } : {}),
        ...(g.geriAlindi.length ? { geriAlindi: true } : {}), ...(g.gorev ? { gorev: tek(g.gorev, 80) } : {}) });
  }
  z.sorunlu = z.sorunlu.slice(0, 10);
  const kalan: Dagilim = {}, soru: Dagilim = {};
  const gateCls = new Map<number, string>(), bekleme: { cls: string; ms: number }[] = [];
  for (const e of ev) {
    switch (e.t) {
      case 'verify': if (e.sonuc === 'kaldi' && typeof e.is === 'string') say(kalan, katli.get(e.is)?.verify ? tek(katli.get(e.is)!.verify!, 200) : undefined); break;
      case 'devir': z.devir.toplam++; say(z.devir.neden, typeof e.neden === 'string' ? e.neden : '?'); say(z.devir.sonuc, typeof e.sonuc === 'string' ? e.sonuc : '?'); break;
      case 'gate.acildi': z.gate.toplam++; if (typeof e.gate === 'number') gateCls.set(e.gate, typeof e.cls === 'string' ? e.cls : 'normal'); break;
      case 'gate.karar':
        say(z.gate.karar, typeof e.karar === 'string' ? e.karar : '?');
        if (typeof e.beklemeMs === 'number') bekleme.push({ cls: (typeof e.gate === 'number' && gateCls.get(e.gate)) || 'normal', ms: e.beklemeMs });
        break;
      case 'onay':
        if (String(e.by ?? '').startsWith('kural:')) z.onay.kural++;
        else { z.onay.elle++; say(soru, typeof e.soru === 'string' ? e.soru : undefined); }
        break;
      case 'maliyet': {
        const tok = num(e.in) + num(e.out) + num(e.cacheWrite) + num(e.cacheRead);
        z.maliyet.token += tok;
        if (typeof e.usd === 'number') z.maliyet.usd = (z.maliyet.usd ?? 0) + e.usd;
        for (const [map, k] of [[z.maliyet.profil, e.profile], [z.maliyet.model, e.model]] as const) {
          if (typeof k !== 'string' || !k) continue;
          const r = (map[k] ??= { n: 0, token: 0 });
          r.n++; r.token += tok;
          if (typeof e.usd === 'number') r.usd = (r.usd ?? 0) + e.usd;
        }
        break;
      }
    }
  }
  z.verify.kalanKomutlar = Object.entries(kalan).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([komut, kez]) => ({ komut, kez }));
  z.onay.adaylar = Object.entries(soru).filter(([, k]) => k >= 2).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([s, kez]) => ({ soru: s, kez }));
  const ms = bekleme.map((b) => b.ms);
  if (ms.length) { z.gate.medyanMs = medyan(ms); z.gate.enUzunMs = Math.max(...ms); }
  for (const cls of new Set(bekleme.map((b) => b.cls))) {
    const xs = bekleme.filter((b) => b.cls === cls).map((b) => b.ms);
    z.gate.sinif[cls] = { n: xs.length, medyanMs: medyan(xs), enUzunMs: Math.max(...xs) };
  }
  if (z.maliyet.usd !== undefined) z.maliyet.usd = Math.round(z.maliyet.usd * 100) / 100;
  return z;
}

const dk = (ms?: number) => (ms === undefined ? '-' : ms < 60_000 ? `${Math.round(ms / 1000)}sn` : `${Math.round(ms / 60_000)}dk`);
const dag = (d: Dagilim) => Object.entries(d).map(([k, v]) => `${k} ${v}`).join(', ') || '-';

// The summary as a few lines for a human (`coban retro`).
export function ozetMetin(z: RetroOzet): string {
  return [
    `retro ${z.hafta ?? ''} · ${new Date(z.from).toISOString().slice(0, 10)} – ${new Date(z.to).toISOString().slice(0, 10)}`.trim(),
    `görev: ${z.gorev.toplam} (${dag(z.gorev.sonuc)}) · ort ${dk(z.gorev.ortMs)} · en uzun ${dk(z.gorev.enUzunMs)}`,
    `verify: ${z.verify.gorev} görevde, deneme ${dag(z.verify.deneme)}${z.verify.kalanKomutlar.length ? ` · en çok kalan: ${z.verify.kalanKomutlar.map((k) => `${k.komut} ×${k.kez}`).join('; ')}` : ''}`,
    `devir: ${z.devir.toplam} (${dag(z.devir.neden)}) · gate: ${z.gate.toplam} (${dag(z.gate.karar)}) medyan ${dk(z.gate.medyanMs)} en uzun ${dk(z.gate.enUzunMs)}`,
    `izin: elle ${z.onay.elle}, kuralla ${z.onay.kural}${z.onay.adaylar.length ? ` · kural adayı ${z.onay.adaylar.length}` : ''}`,
    `maliyet: ${z.maliyet.usd !== undefined ? `$${z.maliyet.usd} · ` : ''}${z.maliyet.token} token · PR: açık ${z.pr.acik}, birleşen ${z.pr.birlesti}, geri alınan ${z.pr.geriAlindi}`,
    ...(z.sorunlu.length ? [`sorunlu: ${z.sorunlu.map((s) => `${s.is.slice(-6)} ${s.sonuc ?? s.verifySon ?? ''}${s.geriAlindi ? ' geri-alındı' : ''}`).join(' · ')}`] : []),
  ].join('\n');
}

// The fixed instruction the orchestrator gets with the summary (§8.1.3).
export function retroTalimat(z: RetroOzet, o: { hafta: string; notlarBayt?: number }): string {
  return [
    `[coban retro · ${o.hafta}] Haftalık özet (olay kaydından; görev metinleri yok, yalnız sorunlu görevlerin ilk 80 karakteri):`,
    JSON.stringify(z),
    '',
    `Bu özete bakarak en fazla ${ONERI_MAX} öneri yap. Her biri bir JSON nesnesi: {"tur","baslik","ozet","gerekce","icerik","kanit":[is…]}.`,
    `"ozet": kullanıcı telefonda bunu okuyup karar verir. Teknik bilmeyen birine sade Türkçe, en fazla 2 cümle ve ${OZET_MAX} karakter: ne değişecek, neden. Komut, regex, dosya adı, iş kimliği yazma.`,
    'tur: "kural" (izin kuralı; icerik = komut metniyle tam eşleşecek regex, isteğe bağlı "cwd"/"profile"), "talimat" (orkestratöre kalıcı not; icerik = not metni),',
    '"skill" (skill dosyası; "ad": küçük harf-tire, icerik = SKILL.md metni), "config" ("anahtar": verifyTries|notifyDelay|gatePolicy, icerik = önerilen değer ve neden).',
    `Her öneri en fazla ${ONERI_BAYT / 1024} KB; kanit yalnız özetteki is kimlikleri. Elle cevaplanan aynı izin sorusu (onay.adaylar) kural adayıdır.`,
    ...(z.gecenHaftaReddedilen.length ? ['Geçen hafta reddedilen öneriler (gecenHaftaReddedilen) tekrar önerilmesin.'] : []),
    ...((o.notlarBayt ?? 0) > NOTLAR_MAX ? [`orkestra-notlari.md ${Math.round((o.notlarBayt ?? 0) / 1024)} KB (sınır ${NOTLAR_MAX / 1024} KB): önerilerden biri notları sadeleştiren bir "talimat" olsun.`] : []),
    `Diziyi bir dosyaya yaz ve gönder: coban retro oner <dosya.json> --hafta ${o.hafta}. Önerin yoksa boş dizi ([]) gönder ki değerlendirmenin bittiği bilinsin.`,
    'Kullanıcı her öneriyi tek tek onaylar ya da reddeder; sen hiçbirini kendin uygulama.',
  ].join('\n');
}

// ── proposals ──
export type RetroOneri = {
  n: number; tur: OneriTur; baslik: string; gerekce: string; icerik: string; kanit: string[];
  ozet?: string;   // one or two plain sentences for the phone (files from before it have none)
  ad?: string; anahtar?: string; cwd?: string; profile?: string;   // skill / config / kural extras
  ts: number; karar?: 'evet' | 'hayir'; by?: string; kararTs?: number; hedef?: string; duzenlendi?: boolean;
};
export type RetroDosya = { v: 1; hafta: string; oneriler: RetroOneri[] };
export type OneriGirdi = Omit<RetroOneri, 'n' | 'ts' | 'karar' | 'by' | 'kararTs' | 'hedef' | 'duzenlendi'>;

const AD_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TR: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
const slug = (s: string) => s.toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => TR[c]).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
const temiz = (s: string, cokSatir: boolean) => (cokSatir ? s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, '') : s.replace(/[\p{Cc}\u2028\u2029\u0085]+/gu, ' ').replace(/\s+/g, ' ')).trim();

function metinAlan(x: Record<string, unknown>, k: string, max: number, cokSatir: boolean, n: number): string {
  const v = x[k];
  if (typeof v !== 'string' || !temiz(v, cokSatir)) throw new Error(`öneri ${n}: "${k}" boş olmayan metin olmalı`);
  const t = temiz(v, cokSatir);
  if (t.length > max) throw new Error(`öneri ${n}: "${k}" en fazla ${max} karakter`);
  return t;
}

// One proposal checked and normalized (§8.1.4): shape, ≤ 4 KB, a rule's regex compiles, a skill has a plain name,
// a config proposal names an allowed key. Throws with what is wrong.
export function oneriTek(raw: unknown, n = 1): OneriGirdi {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`öneri ${n}: JSON nesnesi olmalı`);
  const x = raw as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(x)) > ONERI_BAYT) throw new Error(`öneri ${n}: ${ONERI_BAYT / 1024} KB'tan büyük`);
  if (!ONERI_TURLERI.includes(x.tur as OneriTur)) throw new Error(`öneri ${n}: tur ${JSON.stringify(x.tur)} geçersiz (${ONERI_TURLERI.join('|')})`);
  const tur = x.tur as OneriTur;
  const kanit = x.kanit === undefined ? [] : x.kanit;
  if (!Array.isArray(kanit) || kanit.length > 20 || !kanit.every((k) => typeof k === 'string' && IS_RE.test(k))) throw new Error(`öneri ${n}: kanit en fazla 20 görev kimliği (is) dizisi olmalı`);
  const o: OneriGirdi = {
    tur, baslik: redact(metinAlan(x, 'baslik', 200, false, n)), gerekce: redact(metinAlan(x, 'gerekce', 1500, true, n)),
    icerik: metinAlan(x, 'icerik', 3500, true, n), kanit: [...new Set(kanit as string[])],
    ...(x.ozet === undefined ? {} : { ozet: redact(metinAlan(x, 'ozet', OZET_MAX, false, n)) }),
  };
  if (tur === 'kural') {
    try { ruleRegex(o.icerik); } catch (e: any) { throw new Error(`öneri ${n}: kural regex'i derlenmiyor: ${e.message}`); }
    if (o.icerik.includes('\n')) throw new Error(`öneri ${n}: kural regex'i tek satır olmalı`);
    for (const k of ['cwd', 'profile'] as const) if (x[k] !== undefined) {
      if (typeof x[k] !== 'string' || !(x[k] as string).trim() || (x[k] as string).length > 500) throw new Error(`öneri ${n}: ${k} metin olmalı`);
      o[k] = (x[k] as string).trim();
    }
  } else o.icerik = redact(o.icerik);
  if (tur === 'skill') {
    const ad = typeof x.ad === 'string' ? x.ad.trim() : slug(o.baslik);
    if (!AD_RE.test(ad)) throw new Error(`öneri ${n}: skill "ad" küçük harf, rakam ve tire olmalı (en fazla 40)`);
    o.ad = ad;
  }
  if (tur === 'config') {
    if (!CONFIG_ANAHTARLARI.includes(x.anahtar as any)) throw new Error(`öneri ${n}: config "anahtar" ${CONFIG_ANAHTARLARI.join('|')} olmalı`);
    o.anahtar = x.anahtar as string;
  }
  return o;
}

// A proposal list: an array, or {oneriler: [...]} (optionally with hafta). At most ONERI_MAX; all checked before any is kept.
export function oneriDogrula(json: unknown): { oneriler: OneriGirdi[]; hafta?: string } {
  const liste = Array.isArray(json) ? json : json && typeof json === 'object' && Array.isArray((json as any).oneriler) ? (json as any).oneriler : undefined;
  if (!liste) throw new Error('öneriler bir JSON dizisi (ya da {"oneriler": [...]}) olmalı');
  if (!liste.length) throw new Error('öneri yok');
  if (liste.length > ONERI_MAX) throw new Error(`en fazla ${ONERI_MAX} öneri (${liste.length} geldi)`);
  const hafta = !Array.isArray(json) && typeof (json as any).hafta === 'string' ? (json as any).hafta : undefined;
  if (hafta !== undefined) haftaAralik(hafta);
  return { oneriler: liste.map((x: unknown, i: number) => oneriTek(x, i + 1)), ...(hafta ? { hafta } : {}) };
}

// ── storage ──
const dosya = (hafta: string, dir = retroDir()) => path.join(dir, `${hafta}.json`);
function yazAtomik(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function retroOku(hafta: string, dir = retroDir()): RetroDosya | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(dosya(hafta, dir), 'utf8'));
    return d && Array.isArray(d.oneriler) ? { v: 1, hafta, oneriler: d.oneriler } : undefined;
  } catch { return undefined; }
}
export function retroHaftalari(dir = retroDir()): string[] {
  try { return fs.readdirSync(dir).map((f) => /^(\d{4}-W\d{2})\.json$/.exec(f)?.[1]).filter((x): x is string => !!x).sort(); } catch { return []; }
}
export type Bekleyen = RetroOneri & { hafta: string };
// Undecided proposals, oldest week first.
export function bekleyenler(dir = retroDir()): Bekleyen[] {
  return retroHaftalari(dir).flatMap((h) => (retroOku(h, dir)?.oneriler ?? []).filter((x) => !x.karar).map((x) => ({ ...x, hafta: h })));
}
export const reddedilenler = (hafta: string, dir = retroDir()) => (retroOku(hafta, dir)?.oneriler ?? []).filter((x) => x.karar === 'hayir').map((x) => ({ tur: x.tur, baslik: x.baslik }));

type Yazici = { olay?: (e: OlayGirdi) => void; dir?: string; now?: number };

// `retro oner`: checked proposals for a week. Undecided ones from an earlier send are replaced; decided ones stay;
// numbers keep counting. Writes retro.oneri to the event log.
export function retroOner(json: unknown, o: Yazici & { hafta?: string; by?: string } = {}): { hafta: string; eklenen: number[]; silinen: number } {
  const { oneriler, hafta: jh } = oneriDogrula(json);
  const hafta = o.hafta ?? jh ?? gecenHafta(o.now);
  haftaAralik(hafta);
  const now = o.now ?? Date.now();
  const eski = retroOku(hafta, o.dir)?.oneriler ?? [];
  const kalan = eski.filter((x) => x.karar);
  let n = eski.reduce((m, x) => Math.max(m, x.n), 0);
  const yeni = oneriler.map((x) => ({ ...x, n: ++n, ts: now }) as RetroOneri);
  yazAtomik(dosya(hafta, o.dir), JSON.stringify({ v: 1, hafta, oneriler: [...kalan, ...yeni] }, null, 1) + '\n');
  o.olay?.({ t: 'retro.oneri', ts: now, hafta, oneri: yeni.map((x) => x.n), ...(o.by ? { id: o.by } : {}) });
  return { hafta, eklenen: yeni.map((x) => x.n), silinen: eski.length - kalan.length };
}

export type Uygulama = { hedef: string; komut?: string };
export type UygulaOpts = { cfg?: Config; dir?: string; notlar?: string; now?: number; kuralEkle?: (r: ApprovalRule) => number };

// Where an approval would write: the file, or for a rule / setting the place in config.json. A skill file of the same
// name from another proposal is never overwritten.
export function retroHedef(x: RetroOneri, hafta: string, o: UygulaOpts = {}): string {
  switch (x.tur) {
    case 'talimat': return o.notlar ?? notlarYolu();
    case 'skill': {
      const sd = retroAyar(o.cfg).skillDizini, dir = o.dir ?? retroDir(), dosya = path.join(dir, `skill-${x.ad}.md`);
      return sd ? path.join(sd, x.ad!, 'SKILL.md') : fs.existsSync(dosya) ? path.join(dir, `skill-${x.ad}-${hafta}-${x.n}.md`) : dosya;
    }
    case 'kural': return 'config.json → rules';
    case 'config': return `config.json → ${x.anahtar}`;
  }
}
// What an approval would apply and where, as a digest: a yes given for one text never applies another.
export const oneriIz = (x: RetroOneri, hafta: string, o: UygulaOpts = {}) =>
  createHash('sha256').update(JSON.stringify([hafta, x.n, x.tur, x.baslik, x.gerekce, x.icerik, x.kanit, x.ad, x.anahtar, x.cwd, x.profile, x.ozet, retroHedef(x, hafta, o)])).digest('base64url').slice(0, 22);

// An approved proposal goes where §8.2 says. Returns where (hedef) and, for config, the change to make by hand.
export function uygula(x: RetroOneri, hafta: string, o: UygulaOpts = {}): Uygulama {
  const kaynak = `retro:${hafta}#${x.n}`;
  const now = o.now ?? Date.now();
  switch (x.tur) {
    case 'kural': {
      const r: ApprovalRule = { match: x.icerik, ...(x.cwd ? { cwd: x.cwd } : {}), ...(x.profile ? { profile: x.profile } : {}) };
      ruleRegex(r.match);
      const no = o.kuralEkle ? o.kuralEkle(r) : (() => { const rules = [...(loadConfig().rules ?? []), r]; saveRules(rules); return rules.length; })();
      return { hedef: `rules#${no} (${kaynak})` };
    }
    case 'talimat': {
      const file = o.notlar ?? notlarYolu();
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const bas = fs.existsSync(file) && fs.statSync(file).size > 0 ? '\n' : '';
      fs.appendFileSync(file, `${bas}## ${new Date(now).toISOString().slice(0, 10)} · ${kaynak} — ${x.baslik}\n\n${x.icerik.trim()}\n`, { mode: 0o600 });
      return { hedef: file };
    }
    case 'skill': {
      const sd = retroAyar(o.cfg).skillDizini;
      if (sd) {   // a configured skill directory: never overwrite someone's existing skill
        const file = path.join(sd, x.ad!, 'SKILL.md');
        if (fs.existsSync(file)) throw new Error(`${file} zaten var; üzerine yazılmaz (adı değiştirip yeniden öner)`);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, x.icerik.trim() + '\n', { mode: 0o600, flag: 'wx' });
        return { hedef: file };
      }
      const file = retroHedef(x, hafta, o);   // K7: a file only; the user moves it
      yazAtomik(file, `<!-- ${kaynak} — ${x.baslik} -->\n${x.icerik.trim()}\n`);
      return { hedef: file, komut: `skill dosyası: ${file} (kullandığın skill dizinine kendin taşı)` };
    }
    case 'config':   // never applied: gatePolicy is a security field (§8.2)
      return { hedef: dosya(hafta, o.dir), komut: `config.json → "${x.anahtar}": ${x.icerik}  (elle uygula; coban config'i kendisi değiştirmez)` };
  }
}

export const DEGISTI = 'öneri gösterildikten sonra değişmiş; karar uygulanmadı';
// iz: oneriIz of the proposal as it was shown; another one now → refused.
// `retro karar`: one proposal approved (optionally with edited content) or rejected, by `by`. kural/config only from
// the Mac. The decision is written to the week's file and as retro.karar to the event log.
export function retroKarar(p: { hafta?: string; n: number; karar: 'evet' | 'hayir'; by: string; icerik?: string; iz?: string }, o: Yazici & UygulaOpts = {}): { hafta: string; oneri: RetroOneri; uygulama?: Uygulama } {
  if (p.karar !== 'evet' && p.karar !== 'hayir') throw new Error('karar: evet | hayir');
  const hafta = p.hafta ?? bekleyenler(o.dir).find((x) => x.n === p.n)?.hafta;
  if (!hafta) throw new Error(`bekleyen öneri yok: #${p.n}`);
  const d = retroOku(hafta, o.dir);
  const i = d?.oneriler.findIndex((x) => x.n === p.n) ?? -1;
  if (!d || i < 0) throw new Error(`böyle bir öneri yok: ${hafta} #${p.n}`);
  let x = d.oneriler[i];
  if (x.karar) throw new Error(`${hafta} #${p.n} zaten karara bağlandı (${x.karar}, ${x.by ?? '?'})`);
  if (p.iz !== undefined && p.iz !== oneriIz(x, hafta, o)) throw new Error(DEGISTI);
  if (p.by.startsWith('telegram:') && YALNIZ_MAC.includes(x.tur)) throw new Error(`${x.tur} önerisi yalnız Mac'ten onaylanır/reddedilir (coban retro karar ${p.n})`);
  let uygulama: Uygulama | undefined;
  const now = o.now ?? Date.now();
  if (p.karar === 'evet') {
    if (p.icerik !== undefined && p.icerik !== x.icerik) {
      const { n, ts, karar, by, kararTs, hedef, duzenlendi, ...girdi } = x;
      x = { ...x, ...oneriTek({ ...girdi, icerik: p.icerik }, x.n), duzenlendi: true };
    }
    uygulama = uygula(x, hafta, { ...o, now });
  }
  x = { ...x, karar: p.karar, by: p.by, kararTs: now, ...(uygulama ? { hedef: uygulama.hedef } : {}) };
  d.oneriler[i] = x;
  yazAtomik(dosya(hafta, o.dir), JSON.stringify(d, null, 1) + '\n');
  o.olay?.({ t: 'retro.karar', ts: now, hafta, oneri: x.n, karar: p.karar, by: p.by, ...(uygulama ? { hedef: x.tur === 'talimat' ? 'orkestra-notlari.md' : uygulama.hedef.startsWith('/') ? path.basename(uygulama.hedef) : uygulama.hedef } : {}) });
  return { hafta, oneri: x, ...(uygulama ? { uygulama } : {}) };
}

// The approved notes for the orchestrator's brief (§8.2): at most NOTLAR_MAX bytes from the end of the file (the
// newest), '' when there are none.
export function orkestraNotlari(file = notlarYolu()): string {
  let t = '';
  try { t = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  const b = Buffer.from(t);
  if (b.length > NOTLAR_MAX) t = '…\n' + b.subarray(b.length - NOTLAR_MAX).toString('utf8').replace(/^[^\n]*\n/, '');
  return t.trim();
}
export const notlarBayt = (file = notlarYolu()) => { try { return fs.statSync(file).size; } catch { return 0; } };

// One line per proposal for the CLI / phone.
export function oneriSatir(x: RetroOneri & { hafta?: string }): string {
  const durum = x.karar ? (x.karar === 'evet' ? `✔ onaylandı (${x.by ?? '?'})` : `✗ reddedildi (${x.by ?? '?'})`) : 'bekliyor';
  const ek = x.tur === 'skill' ? ` [${x.ad}]` : x.tur === 'config' ? ` [${x.anahtar}]` : '';
  return `#${x.n} ${x.tur}${ek}: ${x.baslik} · ${durum}`;
}

// ── the automatic review (config retro.oto + retro.gun) ──
// Like the night shift: the clock lives in the hub (Hub.geceTik), every decision is made here by a pure function of the
// state on disk, and the hub stores the new state before it writes to the orchestrator, so a week is reviewed at most
// once whatever restarts in between. A night is named by the date of its evening (src/gece.ts). A night that was missed
// (coban closed, orchestrator busy or limited) is made up for as soon as the orchestrator is free, whenever that is;
// of several missed ones only the last. Which week a night reviews: the last full one; on Sunday the one ending then.
export const RETRO_SAAT = '02:00';   // with no night shift
// iz: the weekday in force, kurulu: since when (a night before it never runs, so switching this on starts nothing at
// once). hafta: the newest week reviewed, by the hub or by hand. hemen: the week the user asked for by hand; its
// proposals don't wait for the morning. acik: a review was started (at) and nothing has come back yet, not even "no
// proposals"; deneme: 1, or 2 = the one retry after it was cut off; soylendi: the user has been told.
export type RetroAcik = { hafta: string; at: number; deneme: 1 | 2; soylendi?: true };
export type RetroDurum = { v: 1; iz?: string; kurulu?: number; hafta?: string; hemen?: string; acik?: RetroAcik };
const durumYolu = () => path.join(retroDir(), 'oto.json');
export function retroDurumOku(): RetroDurum {
  try {
    const x = JSON.parse(fs.readFileSync(durumYolu(), 'utf8')), h = (k: string) => (HAFTA_RE.test(x[k]) ? { [k]: x[k] } : {}), a = x.acik;
    return { v: 1, ...(typeof x.iz === 'string' ? { iz: x.iz } : {}), ...(Number.isFinite(x.kurulu) ? { kurulu: x.kurulu } : {}), ...h('hafta'), ...h('hemen'),
      ...(a && HAFTA_RE.test(a.hafta) && Number.isFinite(a.at) && (a.deneme === 1 || a.deneme === 2) ? { acik: a } : {}) };
  } catch { return { v: 1 }; }   // missing or broken: as if just switched on, so nothing runs twice
}
// Throws: the caller must not act on a state it could not store.
export const retroDurumYaz = (st: RetroDurum) => yazAtomik(durumYolu(), JSON.stringify(st) + '\n');

// The last review night not after `now`: its time and the week it reviews.
export function retroGecesi(gun: RetroGun, a: { saat: string; tz?: string }, now: number): { an: number; hafta: string } {
  const bugun = yerel(now, a.tz).gun;
  for (let i = 1; i >= -8; i--) {
    const g = gunEkle(bugun, i), gece = geceAdi(g, a.saat), t = Date.parse(`${gece}T12:00:00Z`), an = yerelAn(g, a.saat, a.tz);
    if (an <= now && RETRO_GUNLER[(new Date(t).getUTCDay() + 6) % 7] === gun) return { an, hafta: gun === 'paz' ? haftaOf(t) : gecenHafta(t) };
  }
  throw new Error('retro: gece bulunamadı');   // 10 days always hold every weekday
}

// gun: undefined = off, 'hatali' = the settings can't be used now (nothing starts, nothing is lost). bekle: why it can't
// start at this moment. kopuk: the session that got the open review is gone (coban or the orchestrator restarted): it is
// started once more, only once. hafta: review that week now (st already says so). sirada: due, but waiting. haber: tell
// the user, once, in the first morning at least an hour after the start, that nothing came.
export function retroAdim(eski: RetroDurum, gun: RetroGun | 'hatali' | undefined, a: { saat: string; sabah?: string; tz?: string }, now: number, bekle?: string, kopuk = false): { st: RetroDurum; hafta?: string; sirada?: true; haber?: string } {
  const st = { ...eski };
  if (gun === 'hatali') return { st };
  if (!gun) { delete st.iz; delete st.kurulu; delete st.acik; return { st }; }
  if (st.iz !== gun || st.kurulu === undefined || st.kurulu > now) { st.iz = gun; st.kurulu = now; }
  if (st.hafta && st.hafta > haftaOf(now + GUN)) delete st.hafta;   // noted while the clock was wrong
  const { an, hafta } = retroGecesi(gun, a, now);
  if (an >= st.kurulu && !(st.hafta && st.hafta >= hafta)) {
    if (bekle) return { st, sirada: true };
    st.hafta = hafta;
    st.acik = { hafta, at: now, deneme: 1 };
    return { st, hafta };
  }
  if (!st.acik) return { st };
  const acik = st.acik = { ...st.acik, at: Math.min(st.acik.at, now) }, yeniden = kopuk && acik.deneme === 1;
  if (yeniden && !bekle) {
    st.acik = { hafta: acik.hafta, at: now, deneme: 2 };
    return { st, hafta: acik.hafta };
  }
  let haber: string | undefined;
  if (!acik.soylendi && now >= sabahAn({ sabah: a.sabah ?? GECE_SABAH, tz: a.tz }, acik.at + SAAT)) {
    haber = `haftalık değerlendirmeden öneri gelmedi (${acik.hafta}, başlangıç ${yaz(acik.at, a.tz)}${acik.deneme === 2 ? ', yarıda kaldığı için ikinci deneme' : ''}); ${yeniden ? 'yarıda kaldı, orkestratör uygun olunca bir kez daha denenecek' : 'yeniden başlatmak için: /retro simdi ya da coban retro'}`;
    if (yeniden) acik.soylendi = true; else delete st.acik;
  }
  return { st, ...(yeniden ? { sirada: true as const } : {}), ...(haber ? { haber } : {}) };
}

// ── the phone's one message (src/telegram.ts) ──
// The proposals of a message in the order shown; the text and the buttons are always made from the files, so a decision
// made anywhere, or after a restart, updates it. gorulen: everything pending when it was sent (those past the limit too):
// none of them causes another message. sinir: a longer text is shown cut (metinGoster). iz: digest of what is on the phone.
export type RetroMesaj = { chatId: number; id: number; maddeler: string[]; gorulen: string[]; iz: string; sinir: number };
export const LISTE_MAX = 8;
export const SINIRLAR = [900, 500, 250, 120];   // how much of each text a list shows: the most that fits (RetroMesaj.sinir)
const SATIR_MAX = 12;
export const maddeAdi = (x: { hafta: string; n: number }) => `${x.hafta}:${x.n}`;
const mesajYolu = () => path.join(retroDir(), 'telefon.json');
export function retroMesajlar(): RetroMesaj[] {
  try {
    const x = JSON.parse(fs.readFileSync(mesajYolu(), 'utf8')), dizi = (y: unknown) => Array.isArray(y) && y.every((k) => typeof k === 'string');
    return (Array.isArray(x) ? x : []).filter((m) => m && Number.isSafeInteger(m.chatId) && Number.isSafeInteger(m.id) && dizi(m.maddeler) && dizi(m.gorulen) && typeof m.iz === 'string' && Number.isSafeInteger(m.sinir));
  } catch { return []; }
}
export const retroMesajlarYaz = (m: RetroMesaj[]) => yazAtomik(mesajYolu(), JSON.stringify(m) + '\n');

const TUR_ADI: Record<OneriTur, string> = { talimat: 'orkestratöre kalıcı not', skill: 'yeni beceri dosyası', kural: 'izin kuralı', config: 'ayar değişikliği' };
const MAC_NEDEN: Record<string, string> = { kural: 'agent\'lara sormadan komut çalıştırma izni verir', config: 'Çoban\'ın ayarlarını ilgilendirir, elle uygulanır' };
const kim = (by?: string) => (by?.startsWith('telegram:') ? by.slice(9) : 'bilgisayardan');
// A long path can look like a key to redact(), which would hide where the text goes: then its end only ("…/retro/x.md").
export function yerGoster(p: string): string {
  let t = p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p;
  for (let k = t.split('/').slice(1); redact(t) !== t && k.length > 1;) { k = k.slice(1); t = `…/${k.join('/')}`; }
  return t;
}

// Text as shown: nothing invisible stays invisible (bidi, zero-width, fillers, controls → \u escapes); only what joins or
// styles an emoji stays.
export const gorunur = (s: string) => s.replace(/[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu, (c, i: number) => {
  if (c === '\n' || c === '\t') return c;
  const once = s.slice(0, i), sonra = s.slice(i + 1);
  if (c === '\ufe0f' && /[\p{Extended_Pictographic}0-9#*]$/u.test(once)) return c;
  if (c === '\u200d' && /(?:\p{Extended_Pictographic}\ufe0f?|[\u{1f3fb}-\u{1f3ff}])$/u.test(once) && /^\p{Extended_Pictographic}/u.test(sonra)) return c;
  const h = c.codePointAt(0)!.toString(16);
  return h.length > 4 ? `\\u{${h}}` : `\\u${h.padStart(4, '0')}`;
});
// One field of a message, masked on its own: what a proposal says can hide nothing outside its own field.
const alan = (s: string) => redact(gorunur(s));
const asil = (x: RetroOneri) => gorunur(`${x.baslik}\n${x.icerik}`);
// Why the phone can never show it word for word (then it is decided at the computer), or undefined.
function telefonEngeli(x: RetroOneri): string | undefined {
  const t = asil(x), y = yerGoster(x.hedef ?? '');
  if (redact(t) !== t || redact(y) !== y) return 'anahtar gibi görünen bir bölüm maskelendi, metin birebir gösterilemiyor';
  if (t.length + 2 * t.split('\n').length > 11_000) return 'metin telefonda tam gösterilemeyecek kadar uzun';
}
const BOSLUK_RE = /[^\S\n]{20,}/;   // a long blank run pushes what follows out of sight
// tam: all of it is there. A cut one can't be approved from the list, only from its own message (Ayrıntı).
export function metinGoster(x: RetroOneri, sinir: number): { satirlar: string[]; tam: boolean; uzunluk: number } {
  const t = asil(x);
  let satirlar = (t.length > sinir ? cutText(t, sinir) : t).split('\n');
  const tam = t.length <= sinir && satirlar.length <= SATIR_MAX && !BOSLUK_RE.test(t);
  satirlar = satirlar.slice(0, SATIR_MAX);
  return { satirlar: satirlar.map(redact), tam, uzunluk: t.length };
}
type Madde = { ad: string; x?: Bekleyen; iz?: string };   // iz: oneriIz; x.hedef: where it would go (Hub.retroBul)
const acikMi = (m: Madde) => !!m.x && !m.x.karar;
export const telefondan = (x: RetroOneri) => !YALNIZ_MAC.includes(x.tur) && !telefonEngeli(x);
const ozetle = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('base64url').slice(0, 22);
export const hepsiIz = (m: Madde[]) => ozetle(m.map((x) => [x.ad, x.iz]));

export type RetroGorunum = { doc: TgDoc; parca: number; buttons: { text: string; data: string }[][]; hepsi: Madde[]; iz: string };
// The list as it goes out. onayli (`hepsi`: approvable by their own button or "approve all") are only those whose whole
// entry stands word for word in one part of the very text sent, checked on that text after masking and splitting.
export function retroListe(maddeler: Madde[], fazla = 0, sinir = SINIRLAR[0]): RetroGorunum {
  let hepsi = maddeler.filter((m) => acikMi(m) && telefondan(m.x!) && metinGoster(m.x!, sinir).tam);
  for (;;) {
    const { title, body, bloklar } = listeMetni(maddeler, hepsi, fazla, sinir);
    const doc: TgDoc = { title: maskele(title), body: maskele(body), duz: true }, parcalar = renderTg(doc, { max: NOTIFY_MAX }).map((p) => `${p.plain}\n`);
    const kalan = hepsi.filter((m) => parcalar.some((p) => p.includes(`\n${bloklar[maddeler.indexOf(m)]}\n`)));
    if (kalan.length === hepsi.length) {
      const buttons = retroDugmeler(maddeler, hepsi);
      return { doc, parca: parcalar.length, buttons, hepsi, iz: ozetle([doc, buttons]) };
    }
    hepsi = kalan;   // they are now said to be cut: the text changes, look again (each round has fewer)
  }
}
// As sendTo will (it masks once more: nothing may change then).
function maskele(s: string): string { for (let i = 0; i < 5; i++) { const t = redact(s); if (t === s) break; s = t; } return s; }

// x undefined = a newer send replaced it.
function listeMetni(maddeler: Madde[], hepsi: Madde[], fazla: number, sinir: number): { title: string; body: string; bloklar: string[] } {
  const acik = maddeler.filter(acikMi);
  const no = (ms: Madde[]) => ms.map((m) => maddeler.indexOf(m) + 1).join(', ');
  const bloklar = maddeler.map((madde, i) => {
    const { x } = madde;
    if (!x) return [`${i + 1}. ⏹ artık geçerli değil (yerine yeni öneri geldi)`];
    const bas = `${i + 1}. ${x.karar ? (x.karar === 'evet' ? '✅ ' : '❌ ') : ''}`;
    if (x.karar) return [`${bas}${alan(tek(x.ozet ?? x.baslik, 160))}`, `   ${x.karar === 'evet' ? 'Onaylandı' : 'Reddedildi'} (${kim(x.by)})${x.karar === 'evet' && x.hedef ? ` → ${yerGoster(x.hedef)}` : ''}`,
      ...(x.karar === 'evet' && x.tur === 'skill' && path.basename(x.hedef ?? '') !== 'SKILL.md' ? ['   Kullanılması için beceri dizinine kendin taşı.'] : [])];
    const g = metinGoster(x, sinir), mac = YALNIZ_MAC.includes(x.tur), gizli = !mac && telefonEngeli(x), tam = g.tam && (mac || gizli || hepsi.includes(madde));
    return [...(x.ozet ? [`${bas}${alan(tek(x.ozet, OZET_MAX))}`] : [`${bas}${alan(tek(x.baslik, 200))}`, `   Neden: ${alan(tek(x.gerekce, 200))}`]),
      `   ${TUR_ADI[x.tur]} · ${x.kanit?.length ? `${x.kanit.length} işte görüldü` : 'iş sayısı belirtilmemiş'}`,
      `   ${mac ? 'Önerilen' : 'Yazılacak'} asıl metin → ${yerGoster(x.hedef ?? '')}`,
      ...g.satirlar.map((l) => `   │ ${l}`),
      ...(x.cwd || x.profile ? [`   │ (yalnız ${[x.cwd && `dizin ${alan(x.cwd)}`, x.profile && `profil ${alan(x.profile)}`].filter(Boolean).join(', ')})`] : []),
      ...(tam ? [] : [`   ✂️ KESİLDİ: metin ${g.uzunluk} karakter, tamamı burada görünmüyor.${mac || gizli ? ' Tamamı: 🔎 Ayrıntı.' : ' Onaylamak için önce 🔎 Ayrıntı\'yı aç.'}`]),
      ...(mac || gizli ? [`   🖥 Yalnız bilgisayardan: ${mac ? MAC_NEDEN[x.tur] : gizli}. coban retro karar ${x.n} evet|hayir --hafta ${x.hafta}`] : [])];
  }).map((b) => b.join('\n'));
  const dista = acik.filter((m) => !hepsi.includes(m)), bilgisayar = dista.filter((m) => !telefondan(m.x!)), uzun = dista.filter((m) => telefondan(m.x!));
  return {
    title: acik.length ? `🔁 Haftalık değerlendirme: ${acik.length} öneri kararını bekliyor` : '🔁 Haftalık değerlendirme: hepsi karara bağlandı',
    body: [
      ...(acik.length ? ['Onaylamadığın hiçbir şey uygulanmaz. Özeti orkestratör yazdı; onayın "asıl metin" içindir.'] : []), ...bloklar.flatMap((b) => ['', b]),
      ...(hepsi.length > 1 && dista.length ? ['', '"Hepsini onayla" şunları kapsamaz:', ...(bilgisayar.length ? [`${no(bilgisayar)} (yalnız bilgisayardan onaylanır)`] : []), ...(uzun.length ? [`${no(uzun)} (metni kesik; tek tek açılıp onaylanır)`] : [])] : []),
      ...(fazla > 0 ? ['', `${fazla} eski öneri daha var; bunlara karar verince /retro yaz.`] : []),
    ].join('\n').trim(), bloklar,
  };
}

// Rows of buttons: one per undecided proposal, then "approve all" when it would do more than a single one. Every
// decision carries the digest of what is shown.
function retroDugmeler(maddeler: Madde[], hepsi: Madde[]): { text: string; data: string }[][] {
  return [
    ...maddeler.flatMap((m, i) => (!acikMi(m) ? [] : [[
      ...(hepsi.includes(m) ? [{ text: `✅ ${i + 1} Onayla`, data: `R:${m.ad}:ok:${m.iz}` }] : []),
      ...(telefondan(m.x!) ? [{ text: `❌ ${i + 1} Reddet`, data: `R:${m.ad}:no:${m.iz}` }] : []),
      { text: `🔎 ${i + 1} Ayrıntı`, data: `R:${m.ad}:ay` },
    ]])),
    ...(hepsi.length > 1 ? [[{ text: `✅ Hepsini onayla (${hepsi.length})`, data: `R:hepsi:${hepsiIz(hepsi)}` }]] : []),
  ];
}

// Without retro.oto: one proposal as a message of its own (doc: src/telegram.ts retroDoc). Approvable there (onayli)
// only when all of it stands in the text sent word for word: not cut at max, folded, masked or with anything invisible.
// Otherwise its first line says so (never cut or folded itself) and the way is Ayrıntı.
export function retroTek(m: Madde & { x: Bekleyen }, doc: TgDoc, max: number): { doc: TgDoc; onayli: boolean; buttons?: { text: string; data: string }[][] } {
  const x = m.x, body = doc.body ?? '';
  if (YALNIZ_MAC.includes(x.tur)) return { doc, onayli: false };
  const engel = telefonEngeli(x), parcalar = renderTg({ ...doc, body: maskele(body) }, { max });
  const onayli = !engel && !!m.iz && parcalar.length === 1 && !parcalar[0].html.includes('<blockquote') && parcalar[0].plain === `${doc.title}\n${body}`.trimEnd()
    && gorunur(body) === body && !BOSLUK_RE.test(body);
  const dugme = (text: string, is: string) => ({ text, data: `r:${m.ad}:${is}${is === 'ay' ? '' : `:${m.iz}`}` });
  if (onayli) return { doc, onayli, buttons: [[dugme('✅ Onayla', 'ok'), dugme('❌ Reddet', 'no')]] };
  const not = engel ? `🖥 Yalnız bilgisayardan: ${engel}. coban retro karar ${x.n} evet|hayir --hafta ${x.hafta}` : '✂️ Metnin tamamı burada birebir görünmüyor. Onaylamak için önce 🔎 Ayrıntı\'yı aç.';
  return { doc: { ...doc, body: `${not}\n${body}` }, onayli, buttons: [[...(engel ? [] : [dugme('❌ Reddet', 'no')]), dugme('🔎 Ayrıntı', 'ay')]] };
}

// One proposal in full, with its own buttons (D:…): the only place a cut one can be approved. It may take several
// messages; no buttons when any of its text is missing from what is sent (max: sendTo's limit).
export function retroAyrinti(m: Madde & { x: Bekleyen }, max: number): { doc: TgDoc; buttons?: { text: string; data: string }[][] } {
  const x = m.x, metin = [`→ ${yerGoster(x.hedef ?? '')}`, ...asil(x).split('\n').map((l) => `│ ${l}`), 'Metnin sonu.'].join('\n');
  const yap = (neden?: string): TgDoc => ({
    title: `🔎 öneri #${x.n} (${x.hafta}) · ${TUR_ADI[x.tur]}`, duz: true,
    body: maskele([`${YALNIZ_MAC.includes(x.tur) ? 'Önerilen' : 'Yazılacak'} asıl metin (tamamı) ${redact(metin)}`, '',
      ...(x.cwd ? [`yalnız dizin: ${alan(x.cwd)}`] : []), ...(x.profile ? [`yalnız profil: ${alan(x.profile)}`] : []),
      ...(acikMi(m) && neden ? [`🖥 Yalnız bilgisayardan: ${neden}. coban retro karar ${x.n} evet|hayir --hafta ${x.hafta}`, ''] : []),
      'Gerekçe:', alan(x.gerekce), ...(x.kanit?.length ? ['', `işler: ${alan(x.kanit.join(', '))}`] : [])].join('\n')),
  });
  const neden = YALNIZ_MAC.includes(x.tur) ? MAC_NEDEN[x.tur] : telefonEngeli(x);
  if (neden || !acikMi(m)) return { doc: yap(neden) };
  const doc = yap(), duz = (s: string) => s.replaceAll('\n', '');
  if (!duz(renderTg(doc, { max }).map((p) => p.plain).join('')).includes(duz(metin))) return { doc: yap('metin telefonda birebir gösterilemiyor') };
  return { doc, buttons: [[{ text: '✅ Bu metni onayla', data: `D:${m.ad}:ok:${m.iz}` }, { text: '❌ Reddet', data: `D:${m.ad}:no:${m.iz}` }]] };
}
