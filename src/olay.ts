// Structured event log (docs/specs/2026-12-24-olay-kaydi-design.md): machine-readable, versioned, append-only JSONL
// next to the human-oriented history.jsonl. One file per UTC month (STATE_DIR/olay/YYYY-MM.jsonl, YYYY-MM.N.jsonl past
// 50 MB), dir 0700 / files 0600, never rewritten; only month files older than `olay.saklamaAy` (default 12) are removed.
// Writing never throws (like the history): the log must not break or slow the hub.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createHash, randomBytes } from 'node:crypto';
import { olayAyar, STATE_DIR, type Config } from './config.ts';
import { MASK, redact } from './redact.ts';
import { historyPath, readHistory, type HistoryEntry } from './history.ts';

export const OLAY_V = 1;

// Fields every event may carry (§5.2). `is` only on task events, `by` only on decisions.
export const ORTAK_ALANLAR = ['v', 'ts', 't', 'is', 'id', 'sahip', 'rol', 'by'] as const;
// What gorevMetni() returns, carried by gorev.kuyruk / gorev.basladi (§7.2).
const GOREV = ['gorev', 'gorevSha', 'gorevUzunluk'] as const;

// §5.4: the fields each event type may carry beyond ORTAK_ALANLAR. appendOlay writes nothing else: a field without a
// source in the §6 table (screen text, message bodies, gate detail/run, prompt text…) can never reach the log.
export const OLAY_ALANLARI = {
  'gorev.kuyruk': ['after', 'profil', ...GOREV],
  'gorev.basladi': ['profil', 'model', 'hesap', 'cmd', 'cwd', 'repo', 'alt', 'dal', 'worktree', 'basSha', 'verify', 'plan', 'dugum', ...GOREV],
  'plan.onerildi': ['plan', 'baslik', 'dugumler', 'uyarilar'],
  'plan.karar': ['plan', 'karar', 'beklemeMs', 'baslayan', 'kuyruk', 'basarisiz'],
  'verify': ['deneme', 'max', 'sonuc', 'kod', 'ms'],
  'gate.acildi': ['gate', 'cls', 'runSha', 'onaylayanlar', 'oto'],
  'gate.karar': ['gate', 'karar', 'beklemeMs'],
  'gate.red': ['gate', 'neden'],
  'gate.sonuc': ['gate', 'ok', 'ms', 'geriAlVar'],
  'onay': ['soru', 'secim', 'beklemeMs'],
  'limit': ['profil', 'resetAt'],
  'devir': ['neden', 'onceki', 'sonraki', 'oncekiProfil', 'sonrakiProfil', 'sonuc', 'bekleUntil', 'denenen'],
  'maliyet': ['profile', 'model', 'role', 'status', 'ms', 'in', 'out', 'cacheWrite', 'cacheRead', 'usd', 'plan'],
  'gorev.bitti': ['sonuc', 'ms', 'verifySon', 'commitSayisi', 'sonSha', 'msgIn', 'msgOut'],
  'pr': ['url', 'no', 'dal', 'durum', 'mergeSha', 'kaynak'],
  'geri_alindi': ['sha', 'hedefSha', 'kaynak'],
  'birlesti': ['dal', 'sha', 'test', 'kaynak'],
  'retro.oneri': ['hafta', 'oneri'],
  'retro.karar': ['hafta', 'oneri', 'karar', 'hedef'],
} as const satisfies Record<string, readonly string[]>;

export type OlayTur = keyof typeof OLAY_ALANLARI;
export const OLAY_TURLERI = Object.keys(OLAY_ALANLARI) as OlayTur[];

// One line of the log. Type-specific fields are open here (stage 2 fills them at the hub's call sites); appendOlay
// keeps only those listed in OLAY_ALANLARI for `t`.
export type OlayV1 = {
  v: number;              // schema version (OLAY_V when written; 0 = imported from history.jsonl, K6)
  ts: number;             // ms, when it happened (the source's own time when it has one)
  t: OlayTur;
  is?: string;            // task id (newIs), on task events
  id?: string;            // agent id the event is about
  sahip?: string;
  rol?: string;
  by?: string;            // who decided: telegram:<ad> | mac | policy:<rol> | kural:<n> | agent id
  [alan: string]: unknown;
};
export type OlayGirdi = Omit<OlayV1, 'v' | 'ts'> & { ts?: number };

export const olayDir = () => process.env.COBAN_OLAY_DIR || path.join(STATE_DIR, 'olay');

const MAX_DOSYA = 50 * 1024 * 1024;   // a month file past this continues in YYYY-MM.N.jsonl
export const MAX_SATIR = 8 * 1024;    // bytes per line, newline included
const DOSYA_RE = /^(\d{4})-(\d{2})(?:\.(\d+))?\.jsonl$/;

export const ayOf = (ts: number) => new Date(ts).toISOString().slice(0, 7);   // UTC 'YYYY-MM'

// The file an event at `ts` goes to: this month's first file still under maxBytes (or the next free number).
export function olayDosyasi(ts: number, dir = olayDir(), maxBytes = MAX_DOSYA): string {
  const ay = ayOf(ts);
  for (let n = 1; ; n++) {
    const f = path.join(dir, n === 1 ? `${ay}.jsonl` : `${ay}.${n}.jsonl`);
    try { if (fs.statSync(f).size < maxBytes) return f; } catch { return f; }
  }
}

const SERBEST = ['gorev', 'ozet', 'baslik'];   // free text: shortened first when a line is too long
const clip = (s: string, n: number) => { const cp = Array.from(s); return cp.length > n ? cp.slice(0, n).join('') + '…' : s; };
const bytes = (o: unknown) => Buffer.byteLength(JSON.stringify(o)) + 1;

// Under MAX_SATIR: free text fields shortened, then every long string; numbers are never touched. null = cannot fit.
function sigdir(o: Record<string, unknown>): Record<string, unknown> | null {
  if (bytes(o) <= MAX_SATIR) return o;
  const out = { ...o };
  for (const k of SERBEST) {
    if (typeof out[k] !== 'string') continue;
    const s = out[k] as string;
    out[k] = '';
    const bos = MAX_SATIR - bytes(out) - 8;   // room for the text, its '…' and JSON escapes kept on the safe side
    let n = 0, b = 0;
    const cp = Array.from(s);
    while (n < cp.length && b + Buffer.byteLength(JSON.stringify(cp[n])) - 2 <= bos) b += Buffer.byteLength(JSON.stringify(cp[n++])) - 2;
    out[k] = n < cp.length ? cp.slice(0, n).join('') + '…' : s;
    if (bytes(out) <= MAX_SATIR) return out;
  }
  for (const [k, v] of Object.entries(out)) if (typeof v === 'string' && v.length > 100) out[k] = clip(v, 100);
  return bytes(out) <= MAX_SATIR ? out : null;
}

// v: 0 only for lines imported from history.jsonl (K6, historyIceAktar); everything else is written as OLAY_V.
export type YazOpts = { dir?: string; cfg?: Config; maxBytes?: number; v?: 0 };

// Appends one event. Only `t`'s known fields are kept (undefined ones dropped); v and ts are filled in. Returns whether
// it was written: false when the log is off (olay.kapali), the type is unknown, the line cannot fit or writing failed.
export function appendOlay(e: OlayGirdi, o: YazOpts = {}): boolean {
  try {
    if (o.cfg && olayAyar(o.cfg).kapali) return false;
    const izin = OLAY_ALANLARI[e.t as OlayTur] as readonly string[] | undefined;
    if (!izin) return false;
    const satir: Record<string, unknown> = { v: o.v === 0 ? 0 : OLAY_V, ts: typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : Date.now(), t: e.t };
    for (const k of [...ORTAK_ALANLAR.slice(3), ...izin]) if ((e as Record<string, unknown>)[k] !== undefined) satir[k] = (e as Record<string, unknown>)[k];
    const son = sigdir(satir);
    if (!son) return false;
    const dir = o.dir ?? olayDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
    const f = olayDosyasi(son.ts as number, dir, o.maxBytes);
    const yeni = !fs.existsSync(f);
    fs.appendFileSync(f, JSON.stringify(son) + '\n', { mode: 0o600 });
    if (yeni) try { fs.chmodSync(f, 0o600); } catch {}
    return true;
  } catch { return false; }   // the log must never break the hub
}

// Month files in order (month, then part number).
export function olayDosyalari(dir = olayDir()): { file: string; ay: string; n: number }[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: { file: string; ay: string; n: number }[] = [];
  for (const name of names) {
    const m = DOSYA_RE.exec(name);
    if (m) out.push({ file: path.join(dir, name), ay: `${m[1]}-${m[2]}`, n: m[3] ? Number(m[3]) : 1 });
  }
  return out.sort((a, b) => (a.ay < b.ay ? -1 : a.ay > b.ay ? 1 : a.n - b.n));
}

const zaman = (x: number | string | Date | undefined): number | undefined => {
  if (x === undefined) return undefined;
  const t = x instanceof Date ? x.getTime() : typeof x === 'number' ? x : Date.parse(x);
  return Number.isFinite(t) ? t : undefined;
};

export type OkuOpts = { from?: number | string | Date; to?: number | string | Date; sahip?: string; dir?: string; uyar?: (m: string) => void };

// Events in [from, to] (ms or a date string), oldest file first; with `sahip` only that owner's lines. Torn or
// malformed lines are skipped; a line with a newer `v` is still read (known fields) and warned about once.
export function readOlay(o: OkuOpts = {}): OlayV1[] {
  const from = zaman(o.from), to = zaman(o.to);
  const ayFrom = from === undefined ? undefined : ayOf(from), ayTo = to === undefined ? undefined : ayOf(to);
  const uyar = o.uyar ?? ((m: string) => { try { process.stderr.write(m + '\n'); } catch {} });
  let uyarildi = false;
  const out: OlayV1[] = [];
  for (const d of olayDosyalari(o.dir)) {
    if ((ayFrom && d.ay < ayFrom) || (ayTo && d.ay > ayTo)) continue;
    let raw = '';
    try { raw = fs.readFileSync(d.file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let e: OlayV1;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object' || !Number.isSafeInteger(e.v) || e.v < 0 || typeof e.ts !== 'number' || typeof e.t !== 'string') continue;
      if (from !== undefined && e.ts < from) continue;
      if (to !== undefined && e.ts > to) continue;
      if (o.sahip !== undefined && e.sahip !== o.sahip) continue;
      if (e.v > OLAY_V && !uyarildi) { uyarildi = true; uyar(`olay: şema v${e.v} bu sürümden yeni (v${OLAY_V}); bilinen alanlar okunuyor`); }
      out.push(e);
    }
  }
  return out;
}

// Retention (K2): month files more than `saklamaAy` months before `now`'s month are deleted; 0 = keep forever.
// Returns how many files went.
export function eskiOlaylariSil(saklamaAy: number, now = Date.now(), dir = olayDir()): number {
  if (!(Number.isSafeInteger(saklamaAy) && saklamaAy > 0)) return 0;
  const d = new Date(now);
  const sinir = ayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - saklamaAy, 1));   // this month and older go
  let n = 0;
  for (const f of olayDosyalari(dir)) {
    if (f.ay > sinir) continue;
    try { fs.unlinkSync(f.file); n++; } catch {}
  }
  return n;
}

// Task id: ULID-like, 48-bit ms + 80 random bits in Crockford base32 (26 chars). Sorts by time; within the same ms
// the random part is incremented, so ids from one process are strictly increasing and unique.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let sonMs = -1;
let sonRast = 0n;
export function newIs(now = Date.now()): string {
  const ms = Math.max(0, Math.floor(now));
  if (ms <= sonMs) { sonRast = (sonRast + 1n) & ((1n << 80n) - 1n); if (sonRast === 0n) sonMs++; }
  else { sonMs = ms; sonRast = BigInt('0x' + randomBytes(10).toString('hex')) >> 1n; }   // top bit clear: room to increment
  let t = BigInt(sonMs), r = sonRast, s = '';
  for (let i = 0; i < 16; i++) { s = B32[Number(r & 31n)] + s; r >>= 5n; }
  for (let i = 0; i < 10; i++) { s = B32[Number(t & 31n)] + s; t >>= 5n; }
  return s;
}
export const IS_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// §7.2: generic personal-data patterns, applied only to the event log (redact.ts's Telegram behaviour is unchanged).
const EPOSTA = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/g;
const TELEFON = /(?<![\w.])\+?\d(?:[ ().-]?\d){9,13}(?![\w])/g;
// eslint-disable-next-line no-control-regex
const KONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// olay.maske patterns come from the config but run on text a worker controls: under a time limit, in a vm. Over it
// (or a pattern that does not compile) the whole text is masked: the safe side.
const MASKE_MS = 50;
const mCtx = vm.createContext({ re: /$^/, s: '', M: MASK, out: '' });
const mRun = new vm.Script('out = s.replace(re, M)');
function maskele(text: string, kaynak: string): string {
  let re: RegExp;
  try { if (!kaynak.trim() || kaynak.length > 500) return MASK; re = new RegExp(kaynak, 'g'); } catch { return MASK; }
  mCtx.re = re; mCtx.s = text; mCtx.out = '';
  try { mRun.runInContext(mCtx, { timeout: MASKE_MS }); return String(mCtx.out); } catch { return MASK; } finally { mCtx.s = ''; mCtx.out = ''; }
}

export const GOREV_KIRP = 500;
export const GOREV_TAM_ONIZLEME = 200;
export type GorevAlanlari = { gorev?: string; gorevSha: string; gorevUzunluk: number };
export const metinDir = (dir = olayDir()) => path.join(dir, 'metin');

// What a task text becomes in the log (§7.2, K1). redact() → generic e-mail/phone masks → olay.maske → control chars
// removed; then by olay.gorevMetni: 'kirp' (default) first 500 chars + '…'; 'tam' the full cleaned text in
// metin/<gorevSha>.txt (0600) and the first 200 in the line; 'yok' (also for an owner in olay.haric) no text.
// gorevSha = sha256 of the original text (dedup across runs), gorevUzunluk = its length in characters.
export function gorevMetni(task: string, cfg?: Config, o: { sahip?: string; dir?: string } = {}): GorevAlanlari {
  const ayar = olayAyar(cfg);
  const gorevSha = createHash('sha256').update(task).digest('hex');
  const gorevUzunluk = Array.from(task).length;
  const kip = o.sahip && ayar.haric.includes(o.sahip) ? 'yok' : ayar.gorevMetni;
  if (kip === 'yok') return { gorevSha, gorevUzunluk };
  let s = redact(task).replace(EPOSTA, MASK).replace(TELEFON, MASK);
  for (const m of ayar.maske) s = maskele(s, m);
  s = s.replace(KONTROL, '');
  if (kip === 'tam') {
    try {
      const d = metinDir(o.dir);
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(d, `${gorevSha}.txt`), s, { mode: 0o600 });
    } catch {}   // like appendOlay: never throws; the line still carries the preview and the sha
    return { gorev: clip(s, GOREV_TAM_ONIZLEME), gorevSha, gorevUzunluk };
  }
  return { gorev: clip(s, GOREV_KIRP), gorevSha, gorevUzunluk };
}

// ── stage 3: added-later events, folding, history import ──

// Added-later events (§5.6) are written once: the same PR state, merge or revert of a task is the same fact whoever
// (olay pr, tara, the hub's merge) reports it. Shas compare on their first 7 hex digits (a short sha from the command
// line and a full one from git log are the same commit). undefined: the type has no such identity.
export function olayAnahtar(e: { [alan: string]: unknown }): string | undefined {
  const sha = (x: unknown) => String(x ?? '').toLowerCase().slice(0, 7);
  if (e.t === 'pr') return `${e.is}|pr|${e.url}|${e.durum}`;
  if (e.t === 'birlesti' || e.t === 'geri_alindi') return `${e.is}|${e.t}|${sha(e.sha)}`;
  return undefined;
}

// An added-later event as it comes over the socket (olay_ekle): only pr / geri_alindi / birlesti, each field checked
// (a URL, a sha, an enum), nothing else kept. `ref` = the task it is about (an is or an agent id), resolved by the hub.
// Throws with a one-line reason.
export const SONRADAN = ['pr', 'geri_alindi', 'birlesti'] as const;
const HEX = /^[0-9a-f]{7,40}$/;
const DAL = /^(?!-)[\w./-]{1,200}$/;
const URL_RE = /^https?:\/\/[^\s\p{Cc}]{1,500}$/u;
export function sonradanDogrula(x: unknown): { ref: string; e: OlayGirdi } {
  if (!x || typeof x !== 'object') throw new Error('olay: nesne bekleniyor');
  const o = x as Record<string, unknown>;
  const t = o.t;
  if (!SONRADAN.includes(t as typeof SONRADAN[number])) throw new Error(`olay: tür ${SONRADAN.join('|')} olmalı`);
  const ref = typeof o.is === 'string' && o.is ? o.is : typeof o.id === 'string' && o.id ? o.id : '';
  if (!ref || ref.length > 64 || !/^[\w.-]+$/.test(ref)) throw new Error('olay: is ya da agent id gerekli');
  const kaynak = o.kaynak === undefined ? 'elle' : o.kaynak;
  if (kaynak !== 'elle' && kaynak !== 'tara') throw new Error('olay: kaynak elle|tara olmalı');
  const ts = typeof o.ts === 'number' && Number.isFinite(o.ts) && o.ts > 0 ? o.ts : undefined;
  const sha = (k: string, zorunlu: boolean) => {
    const v = o[k];
    if (v === undefined && !zorunlu) return undefined;
    if (typeof v !== 'string' || !HEX.test(v.toLowerCase())) throw new Error(`olay: ${k} 7–40 haneli bir commit sha olmalı`);
    return v.toLowerCase();
  };
  const dal = (zorunlu: boolean) => {
    if (o.dal === undefined && !zorunlu) return undefined;
    if (typeof o.dal !== 'string' || !DAL.test(o.dal)) throw new Error('olay: dal geçerli bir dal adı olmalı');
    return o.dal;
  };
  const temiz = (e: Record<string, unknown>) => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as OlayGirdi;
  if (t === 'pr') {
    if (typeof o.url !== 'string' || !URL_RE.test(o.url)) throw new Error('olay: url http(s) adresi olmalı');
    const durum = o.durum ?? 'acik';
    if (durum !== 'acik' && durum !== 'birlesti' && durum !== 'kapandi') throw new Error('olay: durum acik|birlesti|kapandi olmalı');
    if (o.no !== undefined && !(Number.isSafeInteger(o.no) && (o.no as number) > 0)) throw new Error('olay: no pozitif tam sayı olmalı');
    return { ref, e: temiz({ t, ts, url: o.url, no: o.no, dal: dal(false), durum, mergeSha: sha('mergeSha', false), kaynak }) };
  }
  if (t === 'geri_alindi') return { ref, e: temiz({ t, ts, sha: sha('sha', true), hedefSha: sha('hedefSha', false), kaynak }) };
  const test = o.test;
  if (test !== undefined && test !== 'gecti' && test !== 'atlandi') throw new Error('olay: test gecti|atlandi olmalı');
  return { ref, e: temiz({ t, ts, dal: dal(true), sha: sha('sha', true), test, kaynak }) };
}

// Added-later events ready to write: each checked (sonradanDogrula), its task resolved (an is the log or `canli`
// knows; an agent id through `canli`, else its latest start/queue event), tagged with the task's id/owner/role from its
// start event and `by`; `izin` may refuse one (throws). All are checked before any is returned (one bad → nothing).
// Those already in `mevcut` (olayAnahtar), or twice in the list, go to `atlandi`.
export function sonradanHazirla(liste: unknown[], mevcut: OlayV1[], o: { by?: string; canli?: (ref: string) => { is: string; id?: string } | undefined; izin?: (e: OlayGirdi, is: string) => void } = {}): { hazir: OlayGirdi[]; atlandi: number } {
  const isBul = (ref: string): { is: string; id?: string } | undefined => {
    const c = o.canli?.(ref);
    if (c) return c;
    if (IS_RE.test(ref)) return mevcut.some((e) => e.is === ref) ? { is: ref } : undefined;
    const is = mevcut.filter((e) => e.id === ref && typeof e.is === 'string' && (e.t === 'gorev.basladi' || e.t === 'gorev.kuyruk')).pop()?.is;
    return is ? { is } : undefined;
  };
  const adaylar: OlayGirdi[] = [];
  for (const ham of liste) {
    const { ref, e } = sonradanDogrula(ham);
    const g = isBul(ref);
    if (!g) throw new Error(`${ref}: olay kaydında böyle bir görev yok`);
    o.izin?.(e, g.is);
    const bas = mevcut.find((x) => x.is === g.is && x.t === 'gorev.basladi') ?? mevcut.find((x) => x.is === g.is && x.t === 'gorev.kuyruk');
    adaylar.push({ ...e, is: g.is, id: bas?.id ?? g.id ?? (IS_RE.test(ref) ? undefined : ref), ...(bas?.sahip ? { sahip: bas.sahip } : {}), ...(bas?.rol ? { rol: bas.rol } : {}), ...(o.by ? { by: o.by } : {}) });
  }
  const var_ = new Set(mevcut.map(olayAnahtar).filter(Boolean));
  const hazir: OlayGirdi[] = [];
  let atlandi = 0;
  for (const e of adaylar) {
    const k = olayAnahtar(e);
    if (k && var_.has(k)) { atlandi++; continue; }
    if (k) var_.add(k);
    hazir.push(e);
  }
  return { hazir, atlandi };
}

// One task (all events with the same `is`) folded into one row (§10 export --ozet; shared with retro and eval).
export type GorevKatli = {
  is: string; ids: string[]; sahip?: string; rol?: string;
  kuyruk?: number; basladi?: number; bitti?: number; sonuc?: string; ms?: number;
  profil?: string; model?: string; hesap?: string; repo?: string; alt?: string; dal?: string; worktree?: boolean;
  basSha?: string; sonSha?: string; commitSayisi?: number; verify?: string; plan?: string; dugum?: string;
  gorev?: string; gorevSha?: string; gorevUzunluk?: number;
  verifyDeneme: number; verifySon?: string; devir: number; limit: number;
  gate: { gate: number; karar?: string; beklemeMs?: number }[];
  onay: number; elleOnay: number; msgIn?: number; msgOut?: number;
  maliyet: { usd?: number; in: number; out: number; cacheWrite: number; cacheRead: number; ms: number };
  pr?: { url: string; no?: number; durum: string; mergeSha?: string };
  birlesti: string[]; geriAlindi: string[];
};

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const str = (x: unknown) => (typeof x === 'string' ? x : undefined);

// Pure: events (any order) → one row per task, ordered by the task's first event. Events without `is` are ignored.
// Takeovers are one task (same is); the first worker's start fields are kept, later workers only add their ids.
export function gorevKatla(olaylar: OlayV1[]): GorevKatli[] {
  const map = new Map<string, GorevKatli>();
  const sirali = [...olaylar].filter((e) => typeof e.is === 'string' && e.is).sort((a, b) => a.ts - b.ts);
  for (const e of sirali) {
    const is = e.is as string;
    let g = map.get(is);
    if (!g) {
      g = { is, ids: [], verifyDeneme: 0, devir: 0, limit: 0, gate: [], onay: 0, elleOnay: 0,
        maliyet: { in: 0, out: 0, cacheWrite: 0, cacheRead: 0, ms: 0 }, birlesti: [], geriAlindi: [] };
      map.set(is, g);
    }
    if (typeof e.id === 'string' && !g.ids.includes(e.id)) g.ids.push(e.id);
    g.sahip ??= str(e.sahip); g.rol ??= str(e.rol);
    switch (e.t) {
      case 'gorev.kuyruk':
        g.kuyruk ??= e.ts; g.profil ??= str(e.profil);
        g.gorev ??= str(e.gorev); g.gorevSha ??= str(e.gorevSha); g.gorevUzunluk ??= typeof e.gorevUzunluk === 'number' ? e.gorevUzunluk : undefined;
        break;
      case 'gorev.basladi':
        if (g.basladi !== undefined) break;   // a second start for the same task: keep the first
        g.basladi = e.ts;
        for (const k of ['profil', 'model', 'hesap', 'repo', 'alt', 'dal', 'basSha', 'verify', 'plan', 'dugum'] as const) if (str(e[k])) g[k] = str(e[k]);
        if (typeof e.worktree === 'boolean') g.worktree = e.worktree;
        if (str(e.gorevSha)) { g.gorev = str(e.gorev); g.gorevSha = str(e.gorevSha); g.gorevUzunluk = typeof e.gorevUzunluk === 'number' ? e.gorevUzunluk : undefined; }
        break;
      case 'verify': g.verifyDeneme++; g.verifySon = str(e.sonuc) ?? g.verifySon; break;
      case 'devir': if (e.sonuc === 'devredildi') g.devir++; break;
      case 'limit': g.limit++; break;
      case 'gate.acildi': if (typeof e.gate === 'number' && !g.gate.some((x) => x.gate === e.gate)) g.gate.push({ gate: e.gate }); break;
      case 'gate.karar': {
        if (typeof e.gate !== 'number') break;
        let x = g.gate.find((y) => y.gate === e.gate);
        if (!x) g.gate.push(x = { gate: e.gate });
        x.karar = str(e.karar); if (typeof e.beklemeMs === 'number') x.beklemeMs = e.beklemeMs;
        break;
      }
      case 'onay': g.onay++; if (!String(e.by ?? '').startsWith('kural:')) g.elleOnay++; break;
      case 'maliyet':
        for (const k of ['in', 'out', 'cacheWrite', 'cacheRead', 'ms'] as const) g.maliyet[k] += num(e[k]);
        if (typeof e.usd === 'number') g.maliyet.usd = (g.maliyet.usd ?? 0) + e.usd;
        break;
      case 'gorev.bitti':
        if (g.bitti !== undefined) break;
        g.bitti = e.ts; g.sonuc = str(e.sonuc);
        if (typeof e.ms === 'number') g.ms = e.ms;
        if (str(e.verifySon)) g.verifySon = str(e.verifySon);
        if (str(e.sonSha)) g.sonSha = str(e.sonSha);
        if (typeof e.commitSayisi === 'number') g.commitSayisi = e.commitSayisi;
        if (typeof e.msgIn === 'number') g.msgIn = e.msgIn;
        if (typeof e.msgOut === 'number') g.msgOut = e.msgOut;
        break;
      case 'pr':
        if (str(e.url) && str(e.durum)) g.pr = { url: e.url as string, durum: e.durum as string, ...(typeof e.no === 'number' ? { no: e.no } : {}), ...(str(e.mergeSha) ? { mergeSha: e.mergeSha as string } : {}) };
        break;
      case 'birlesti': if (str(e.sha) && !g.birlesti.includes(e.sha as string)) g.birlesti.push(e.sha as string); break;
      case 'geri_alindi': if (str(e.sha) && !g.geriAlindi.includes(e.sha as string)) g.geriAlindi.push(e.sha as string); break;
    }
  }
  for (const g of map.values()) if (g.ms === undefined && g.bitti !== undefined && g.basladi !== undefined) g.ms = g.bitti - g.basladi;
  return [...map.values()];
}

// K6: history.jsonl → v:0 events, once. Only what history carries in fixed form: a worker's final spend (`cost` →
// maliyet) and gate lines (opened, decided, result: the numbers and decision, never the title or the command). No
// task id (history has none), so these never fold into a task; messages and free text are never imported.
// Only entries before `sinir` (the first v1 event): from then on the hub writes the same facts itself.
export function historyOlaylari(entries: HistoryEntry[], sinir = Infinity): OlayGirdi[] {
  const out: OlayGirdi[] = [];
  for (const h of entries) {
    if (!h || typeof h.ts !== 'number' || !(h.ts < sinir) || typeof h.id !== 'string') continue;
    const tag = { ts: h.ts, id: h.id, ...(h.sahip ? { sahip: h.sahip } : {}), ...(h.rol ? { rol: h.rol } : {}) };
    if (h.kind === 'cost' && h.cost && typeof h.cost === 'object') { out.push({ ...tag, t: 'maliyet', ...h.cost }); continue; }
    if (h.kind !== 'event' || typeof h.gate !== 'number' || typeof h.text !== 'string') continue;
    const by = h.by ? { by: h.by } : {};
    const pre = `gate #${h.gate}`;
    if (!h.text.startsWith(pre)) continue;
    const rest = h.text.slice(pre.length);
    if (/^ açıldı/.test(rest)) out.push({ ...tag, t: 'gate.acildi', gate: h.gate, ...(h.cls ? { cls: h.cls } : {}), ...(h.runSha ? { runSha: h.runSha } : {}) });
    else if (/^ onaylandı/.test(rest)) out.push({ ...tag, ...by, t: 'gate.karar', gate: h.gate, karar: 'evet' });
    else if (/^ reddedildi/.test(rest)) out.push({ ...tag, ...by, t: 'gate.karar', gate: h.gate, karar: 'hayir' });
    else if (/^ sonucu \(.*?\): [✓✗]/.test(rest)) out.push({ ...tag, t: 'gate.sonuc', gate: h.gate, ok: /\): ✓/.test(rest) });
  }
  return out;
}

export const iceAktarimIzi = (dir = olayDir()) => path.join(dir, 'history-ice-aktarildi');

// The one-time import (K6). Refuses a second run (a marker file in the log dir). history.jsonl and its rotated copy,
// oldest first. Returns how many lines were written.
export function historyIceAktar(o: { dir?: string; history?: string; cfg?: Config } = {}): { eklendi: number; okunan: number } {
  const dir = o.dir ?? olayDir();
  const iz = iceAktarimIzi(dir);
  if (fs.existsSync(iz)) throw new Error(`history zaten içe aktarıldı (${fs.readFileSync(iz, 'utf8').trim()}); tekrar için ${iz} dosyasını sil`);
  const file = o.history ?? historyPath();
  const entries = [...readHistory(Number.MAX_SAFE_INTEGER, file + '.1'), ...readHistory(Number.MAX_SAFE_INTEGER, file)];
  const ilkV1 = readOlay({ dir, uyar: () => {} }).reduce((m, e) => (e.v >= 1 && e.ts < m ? e.ts : m), Infinity);
  const yeni = historyOlaylari(entries, ilkV1);
  let eklendi = 0;
  for (const e of yeni) if (appendOlay(e, { dir, cfg: o.cfg, v: 0 })) eklendi++;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(iz, `${new Date().toISOString()} ${eklendi} satır\n`, { mode: 0o600 });
  return { eklendi, okunan: entries.length };
}
