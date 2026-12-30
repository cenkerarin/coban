// Event log stage 5 (docs/specs/2026-12-24-olay-kaydi-design.md §9): an eval set out of the past. Folded tasks
// (gorevKatla) → candidates (finished, basSha known, full task text available, privacy exclusions) → a label from the
// recorded outcome (iyi / kotu / belirsiz) → a deterministic, stratified sample → <out>/manifest.json + gorevler.jsonl.
// The output format is the stable interface a replayer reads (§9.2); `coban eval oynat` (src/oynat.ts) is one.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { commitler, yakinRepolar } from './repo.ts';
import { olayAyar, STATE_DIR, type Config } from './config.ts';
import { MASK } from './redact.ts';
import { GOREV_KIRP, metinDir, type GorevKatli, type OlayV1 } from './olay.ts';

export const EVAL_V = 1;
export const GERI_ALMA_MS = 14 * 86_400_000;   // a revert later than this after the merge no longer spoils the label
export const IYI_ORAN = 0.7;                    // default share of `iyi` in the set (the rest `kotu`)
const KOTU_SONUC = new Set(['oldurildu', 'coktu']);

export type Etiket = 'iyi' | 'kotu' | 'belirsiz';
export type EvalAday = { g: GorevKatli; gorev: string; etiket: Etiket; plan?: { baslik?: string; dugum?: string; after: string[] } };
export type EvalSatir = {
  is: string; sahip?: string; repo?: string; alt?: string; basSha: string; dal?: string; gorev: string; verify?: string;
  plan?: { baslik?: string; dugum?: string; after: string[] }; profil?: string; model?: string;
  beklenen: { etiket: Etiket; sonuc?: string; verifyDeneme: number; pr?: { durum: string } };
  olcum: { ms?: number; usd?: number; token: number; devir: number; gateBeklemeMs: number; elleOnay: number };
};
export type AdayOpts = {
  cfg?: Config;
  olaylar?: OlayV1[];       // the raw events behind the folded rows: revert timing and plan titles
  sahip?: string[];         // when given: only tasks without an owner plus these owners (K3: otherwise every owner)
  maskeli?: boolean;        // also tasks whose text had something masked (‹gizli›)
  dir?: string;             // the log dir (full texts under metin/ in gorevMetni 'tam')
};
export type Dislanan = Record<'bitmedi' | 'basSha' | 'metin' | 'maskeli' | 'sahip' | 'repo' | 'repoBilinmiyor' | 'tekrar', number>;

// When a task's merge was reverted: ms from the merge (first `birlesti` or `pr{durum:birlesti}`, else the task's end)
// to the first revert. Absent: never reverted.
export function geriAlmaGecikme(olaylar: OlayV1[]): Map<string, number> {
  const birlesme = new Map<string, number>(), bitis = new Map<string, number>(), geri = new Map<string, number>();
  const ilk = (m: Map<string, number>, k: string, ts: number) => { if (!(m.get(k)! <= ts)) m.set(k, ts); };
  for (const e of olaylar) {
    if (typeof e.is !== 'string') continue;
    if (e.t === 'birlesti' || (e.t === 'pr' && e.durum === 'birlesti')) ilk(birlesme, e.is, e.ts);
    else if (e.t === 'gorev.bitti') ilk(bitis, e.is, e.ts);
    else if (e.t === 'geri_alindi') ilk(geri, e.is, e.ts);
  }
  const out = new Map<string, number>();
  for (const [is, ts] of geri) out.set(is, Math.max(0, ts - (birlesme.get(is) ?? bitis.get(is) ?? ts)));
  return out;
}

// §9.1.2: iyi = finished + verify passed (when it had one) + (PR/merge known ⇒ merged and not reverted within 14
// days); kotu = killed / crashed / verify gave up, or reverted within 14 days; everything else belirsiz.
// `geriAlma`: geriAlmaGecikme()'s value for this task; unknown timing with a revert on record counts as a revert.
export function etiketle(g: GorevKatli, geriAlma?: number): Etiket {
  const geriAlindi = g.geriAlindi.length > 0 && (geriAlma === undefined || geriAlma <= GERI_ALMA_MS);
  if (KOTU_SONUC.has(g.sonuc ?? '') || g.verifySon === 'vazgecti' || geriAlindi) return 'kotu';
  if (g.sonuc !== 'bitti') return 'belirsiz';
  if (g.verify && g.verifySon !== 'gecti') return 'belirsiz';
  const birlesti = g.birlesti.length > 0 || g.pr?.durum === 'birlesti';
  if (g.pr && !birlesti) return 'belirsiz';   // PR open or closed unmerged: not settled
  return 'iyi';
}

// The task's full text, or undefined when the log does not have it whole: 'tam' → metin/<gorevSha>.txt; 'kirp' →
// the line's text when the original fit in 500 characters; 'yok' (or an owner in olay.haric) → nothing.
export function tamMetin(g: GorevKatli, dir?: string): string | undefined {
  if (g.gorevSha && /^[0-9a-f]{64}$/.test(g.gorevSha)) {
    try { return fs.readFileSync(path.join(metinDir(dir), `${g.gorevSha}.txt`), 'utf8'); } catch {}
  }
  if (typeof g.gorev === 'string' && typeof g.gorevUzunluk === 'number' && g.gorevUzunluk <= GOREV_KIRP) return g.gorev;
  return undefined;
}

// olay.haricRepo: the repo itself, or a worktree of it named "<repo>-…" (names only: the log knows no more).
export const repoHaric = (ad: string | undefined, liste: string[]) => { const a = ad?.toLowerCase(); return !!a && liste.some((h) => a === h.toLowerCase() || a.startsWith(`${h.toLowerCase()}-`)); };

// The same by the repo itself, for worktrees with any name, also ones deleted since: a task belongs to the repos that
// have its starting commit. With a haricRepo list a task stays only when that commit is in a known repo and in none of
// the closed ones; a repo that cannot be found counts as closed (it could not be replayed here anyway).
export async function repoEle(xs: EvalAday[], dizinler: string[], cfg?: Config): Promise<{ adaylar: EvalAday[]; repo: number; repoBilinmiyor: number }> {
  const { haricRepo } = olayAyar(cfg), out = { adaylar: xs, repo: 0, repoBilinmiyor: 0 };
  if (!haricRepo.length || !xs.length) return out;
  const shalar = [...new Set(xs.map((a) => a.g.basSha!))], acik = new Set<string>(), kapali = new Set<string>();
  for (const r of await yakinRepolar(dizinler)) {
    const hedef = r.adlar.some((a) => repoHaric(a, haricRepo)) ? kapali : acik;
    for (const s of await commitler(r, shalar)) hedef.add(s);
  }
  out.adaylar = xs.filter(({ g }) => {
    if (kapali.has(g.basSha!)) { out.repo++; return false; }
    if (!acik.has(g.basSha!)) { out.repoBilinmiyor++; return false; }
    return true;
  });
  return out;
}

export function onayAl(soru: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let cevap = false;
    rl.on('close', () => resolve(cevap));   // end of input: no
    rl.on('SIGINT', () => rl.close());
    rl.question(soru, (c) => { cevap = /^(e|evet)$/i.test(c.trim()); rl.close(); });
  });
}

// Whether a private repo may enter is the user's decision, made once in the config: an empty list is one, a missing or
// broken setting is not. Without it: asked at a terminal, refused elsewhere.
export const haricRepoSecili = (cfg?: Config) => { const h = (cfg?.olay as any)?.haricRepo; return Array.isArray(h) && h.length === olayAyar(cfg).haricRepo.length; };
export async function haricRepoSor(cfg: Config, tty = !!process.stdin.isTTY && !!process.stderr.isTTY): Promise<boolean> {
  if (haricRepoSecili(cfg)) return true;
  console.error(`DİKKAT: olay.haricRepo ${(cfg?.olay as any)?.haricRepo === undefined ? 'ayarlı değil' : 'geçersiz'}: hiçbir repo güvenilir biçimde dışarıda bırakılmıyor, özel repoların görevleri de sete girebilir.\n` +
    'Kapatmak için config: "olay": { "haricRepo": ["repo-adi"] }; hepsi açık olsun diyorsan: "haricRepo": []');
  return tty && onayAl('Bütün repolar açıkken sürsün mü? [e/H] ');
}

// §9.1.1 + §9.1.4: which folded tasks may enter the set, labelled. Repeats of the same task text (gorevSha) keep the
// most recent one. `dislanan` counts what was left out and why (for the manifest; never the tasks themselves).
export function adaylar(katlanmis: GorevKatli[], o: AdayOpts = {}): { adaylar: EvalAday[]; dislanan: Dislanan } {
  const { haric: haricAd, haricRepo } = olayAyar(o.cfg), haric = new Set(haricAd);
  const istenen = o.sahip?.length ? new Set(o.sahip) : undefined;
  const geri = geriAlmaGecikme(o.olaylar ?? []);
  const planlar = planBilgisi(o.olaylar ?? []);
  const dislanan: Dislanan = { bitmedi: 0, basSha: 0, metin: 0, maskeli: 0, sahip: 0, repo: 0, repoBilinmiyor: 0, tekrar: 0 };
  const bySha = new Map<string, EvalAday>();
  const out: EvalAday[] = [];
  for (const g of katlanmis) {
    if (g.basladi === undefined || g.bitti === undefined) { dislanan.bitmedi++; continue; }
    if (g.sahip && (haric.has(g.sahip) || (istenen && !istenen.has(g.sahip)))) { dislanan.sahip++; continue; }
    if (repoHaric(g.repo, haricRepo)) { dislanan.repo++; continue; }
    if (!g.basSha) { dislanan.basSha++; continue; }
    const gorev = tamMetin(g, o.dir);
    if (!gorev) { dislanan.metin++; continue; }
    if (!o.maskeli && gorev.includes(MASK)) { dislanan.maskeli++; continue; }
    const p = g.plan ? planlar.get(g.plan) : undefined;
    const a: EvalAday = { g, gorev, etiket: etiketle(g, geri.get(g.is)),
      ...(g.plan || g.dugum ? { plan: { ...(p?.baslik ? { baslik: p.baslik } : {}), ...(g.dugum ? { dugum: g.dugum } : {}), after: (g.dugum && p?.after.get(g.dugum)) || [] } } : {}) };
    const sha = g.gorevSha;
    if (sha) {
      const onceki = bySha.get(sha);
      if (onceki) {
        dislanan.tekrar++;
        if ((onceki.g.basladi ?? 0) >= g.basladi) continue;
        out[out.indexOf(onceki)] = a;
      } else out.push(a);
      bySha.set(sha, a);
    } else out.push(a);
  }
  return { adaylar: out, dislanan };
}

// plan.onerildi → { baslik, after per node } (the node list carries no task text).
function planBilgisi(olaylar: OlayV1[]): Map<string, { baslik?: string; after: Map<string, string[]> }> {
  const m = new Map<string, { baslik?: string; after: Map<string, string[]> }>();
  for (const e of olaylar) {
    if (e.t !== 'plan.onerildi' || typeof e.plan !== 'string') continue;
    const after = new Map<string, string[]>();
    if (Array.isArray(e.dugumler)) for (const d of e.dugumler as any[]) {
      if (d && typeof d.id === 'string') after.set(d.id, Array.isArray(d.after) ? d.after.filter((x: unknown) => typeof x === 'string') : []);
    }
    m.set(e.plan, { ...(typeof e.baslik === 'string' ? { baslik: e.baslik } : {}), after });
  }
  return m;
}

// Seeded PRNG (mulberry32): the same seed and candidates give the same set.
function rng(tohum: number): () => number {
  let a = tohum >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function karistir<T>(xs: T[], r: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export const sureDilimi = (ms?: number) => (ms === undefined ? '?' : ms < 10 * 60_000 ? '<10dk' : ms <= 60 * 60_000 ? '10-60dk' : '>60dk');
const katman = (a: EvalAday) => `${a.g.verify ? 'v' : '-'}|${sureDilimi(a.g.ms)}|${a.g.repo ?? ''}`;

// Up to `n` from one label's candidates, balanced over strata (verify yes/no × duration band × repo): each stratum
// shuffled, strata visited round-robin in a shuffled order.
function katmanli(xs: EvalAday[], n: number, r: () => number): EvalAday[] {
  const gruplar = new Map<string, EvalAday[]>();
  for (const a of [...xs].sort((x, y) => (x.g.is < y.g.is ? -1 : 1))) {   // input order must not matter
    const k = katman(a);
    if (!gruplar.has(k)) gruplar.set(k, []);
    gruplar.get(k)!.push(a);
  }
  const kuyruklar = karistir([...gruplar.keys()].sort(), r).map((k) => karistir(gruplar.get(k)!, r));
  const out: EvalAday[] = [];
  while (out.length < n && kuyruklar.some((q) => q.length)) for (const q of kuyruklar) if (q.length && out.length < n) out.push(q.shift()!);
  return out;
}

// §9.1.3: n tasks, ~70 % iyi / 30 % kotu, a short label topped up from the other; belirsiz (only with `belirsiz`)
// fills what is still missing. Deterministic for a seed; the result is ordered by task id.
export function ornekle(xs: EvalAday[], n: number, tohum = 1, o: { belirsiz?: boolean; iyiOran?: number } = {}): EvalAday[] {
  const r = rng(tohum);
  const by = (e: Etiket) => xs.filter((a) => a.etiket === e);
  const iyi = by('iyi'), kotu = by('kotu');
  let nIyi = Math.round(n * (o.iyiOran ?? IYI_ORAN)), nKotu = n - nIyi;
  if (iyi.length < nIyi) { nKotu += nIyi - iyi.length; nIyi = iyi.length; }
  if (kotu.length < nKotu) { nIyi = Math.min(iyi.length, nIyi + nKotu - kotu.length); nKotu = kotu.length; }
  const secilen = [...katmanli(iyi, nIyi, r), ...katmanli(kotu, nKotu, r)];
  if (o.belirsiz && secilen.length < n) secilen.push(...katmanli(by('belirsiz'), n - secilen.length, r));
  return secilen.sort((a, b) => (a.g.is < b.g.is ? -1 : 1));
}

export function evalSatir(a: EvalAday): EvalSatir {
  const g = a.g, m = g.maliyet;
  return {
    is: g.is, ...(g.sahip ? { sahip: g.sahip } : {}), ...(g.repo ? { repo: g.repo } : {}), ...(g.alt && g.alt !== '.' ? { alt: g.alt } : {}), basSha: g.basSha!, ...(g.dal ? { dal: g.dal } : {}), gorev: a.gorev,
    ...(g.verify ? { verify: g.verify } : {}), ...(a.plan ? { plan: a.plan } : {}),
    ...(g.profil ? { profil: g.profil } : {}), ...(g.model ? { model: g.model } : {}),
    beklenen: { etiket: a.etiket, ...(g.sonuc ? { sonuc: g.sonuc } : {}), verifyDeneme: g.verifyDeneme,
      ...(g.pr || g.birlesti.length ? { pr: { durum: g.birlesti.length ? 'birlesti' : g.pr!.durum } } : {}) },
    olcum: { ...(g.ms !== undefined ? { ms: g.ms } : {}), ...(m.usd !== undefined ? { usd: Math.round(m.usd * 1e4) / 1e4 } : {}),
      token: m.in + m.out + m.cacheWrite + m.cacheRead, devir: g.devir,
      gateBeklemeMs: g.gate.reduce((s, x) => s + (x.beklemeMs ?? 0), 0), elleOnay: g.elleOnay },
  };
}

export type Manifest = { v: number; olusturma: string; kaynakAralik: { from: string; to: string }; tohum: number; n: number; filtreler: Record<string, unknown> };
export const evalDir = () => process.env.COBAN_EVAL_DIR || path.join(STATE_DIR, 'eval');

// §9.2: <out>/manifest.json + <out>/gorevler.jsonl. Task texts are private data: dir 0700, files 0600.
export function yazEval(out: string, secilen: EvalAday[], m: Omit<Manifest, 'v' | 'n'>): { out: string; n: number } {
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const manifest: Manifest = { v: EVAL_V, olusturma: m.olusturma, kaynakAralik: m.kaynakAralik, tohum: m.tohum, n: secilen.length, filtreler: m.filtreler };
  fs.writeFileSync(path.join(out, 'gorevler.jsonl'), secilen.map((a) => JSON.stringify(evalSatir(a)) + '\n').join(''), { mode: 0o600 });
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return { out, n: secilen.length };
}

// How many owners olay.haric leaves out (the manifest records the count, not the names).
export const haricSayisi = (cfg?: Config) => olayAyar(cfg).haric.length;
