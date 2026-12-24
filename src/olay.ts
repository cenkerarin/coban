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

export type YazOpts = { dir?: string; cfg?: Config; maxBytes?: number };

// Appends one event. Only `t`'s known fields are kept (undefined ones dropped); v and ts are filled in. Returns whether
// it was written: false when the log is off (olay.kapali), the type is unknown, the line cannot fit or writing failed.
export function appendOlay(e: OlayGirdi, o: YazOpts = {}): boolean {
  try {
    if (o.cfg && olayAyar(o.cfg).kapali) return false;
    const izin = OLAY_ALANLARI[e.t as OlayTur] as readonly string[] | undefined;
    if (!izin) return false;
    const satir: Record<string, unknown> = { v: OLAY_V, ts: typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : Date.now(), t: e.t };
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
