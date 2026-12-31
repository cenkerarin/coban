import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config, Profile } from './config.ts';
import { codexHome, latestCodexLimits } from './codex-usage.ts';

// Per-account usage read from Claude Code's own session logs
// (CLAUDE_CONFIG_DIR/projects/**/*.jsonl). "used" = input + output + cache_creation tokens;
// cache_read is cheap and excluded. Non-Claude profiles have no logs: used=0, limit5h=0.
export type AccountUsage = {
  profileId: string;
  title: string;
  used5h: number;
  used7d: number;
  used30m: number;        // recent burn, for the time-to-limit estimate
  limit5h: number;
  pct5h: number;          // used5h / limit5h, can exceed 1; 0 when unknown
  resetAt: number | null; // oldest message in the 5h window + 5h (or the server's reset time when known)
  limited: boolean;       // hit a limit: an agent showed the banner (last 5h), the logs have an unanswered limit error, or the server says ≥100%
  // Server-side utilization Claude Code caches in <config dir>/.claude.json (cachedUsageUtilization): the real numbers
  // behind /usage. null when absent or stale; then pct5h is the local token estimate (src 'tahmin').
  src: 'sunucu' | 'tahmin';
  pct7d: number | null;   // weekly (all models, or the highest scoped weekly limit such as Opus-only), 0..1+
  resetAt7d: number | null;
  limitKind: LimitKind | null;   // which window is full, when known
  limitResetAt: number | null;   // when that window resets, when known
  // Where limit5h comes from: the profile's config, a per-profile calibration from fresh server samples, or the
  // DEFAULT_LIMIT_5H guess (then a token-based % means nothing and is never shown as one).
  limitSrc?: LimitSrc;
  srvAt?: number | null;  // when the last server numbers were taken (any age), null = never
  srvErr?: string;        // why Coban's own fetch failed last (no secrets: status / short reason only)
  codex?: { usedPct: number | null; credits: number | null; plan: string | null; windowMin: number | null };
};
export type LimitSrc = 'config' | 'kalibre' | 'varsayılan';
export type LimitKind = '5s' | 'haftalık' | 'diğer';

export const WINDOW_5H = 5 * 3600_000;
const WINDOW_30M = 30 * 60_000;
const WINDOW_7D = 7 * 24 * 3600_000;
// Rough per-5h budget (tokens) when the profile sets no limit5h. Plans differ; tune it in config.json.
export const DEFAULT_LIMIT_5H = 5_000_000;

// Token split of one API message (or a sum of them). `used` figures elsewhere = in + out + cacheWrite.
export type Tok = { in: number; out: number; cacheWrite: number; cacheRead: number };
export const ZERO_TOK = (): Tok => ({ in: 0, out: 0, cacheWrite: 0, cacheRead: 0 });
export const addTok = (a: Tok, b: Tok): Tok => ({ in: a.in + b.in, out: a.out + b.out, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead });
export const tokTotal = (t: Tok) => t.in + t.out + t.cacheWrite;   // same definition of "spent" as AccountUsage.used*

type Entry = { ts: number; tokens: number; tok: Tok };
// A usage-limit error Claude Code logged as a synthetic assistant message (isApiErrorMessage, apiError usage_limit_reached).
export type LimitHit = { ts: number; kind: LimitKind; resetsAt: number | null };
type FileCache = { mtime: number; size: number; entries: Map<string, Entry>; lastReal: number; limits: LimitHit[] };
const cache = new Map<string, FileCache>(); // keeps hub-side re-scans cheap

export const isClaude = (p: Profile) => /^claude\b/.test(p.cmd.trim());
const isCodex = (p: Profile) => /^codex\b/.test(p.cmd.trim());
const configDir = (p: Profile) => p.env?.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

function jsonlFiles(dir: string, since: number, out: string[] = []): string[] {
  let ents: fs.Dirent[];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) jsonlFiles(f, since, out);
    else if (e.name.endsWith('.jsonl')) {
      try { if (fs.statSync(f).mtimeMs >= since) out.push(f); } catch {}
    }
  }
  return out;
}

export function limitKindOf(rateLimitType: unknown): LimitKind {
  const t = String(rateLimitType ?? '');
  return /five_hour|session/.test(t) ? '5s' : /seven_day|week/.test(t) ? 'haftalık' : 'diğer';
}

// One entry per API message: Claude Code writes a line per content block, all sharing message.id.
function scanFile(f: string): FileCache {
  const st = fs.statSync(f);
  const c = cache.get(f);
  if (c && c.mtime === st.mtimeMs && c.size === st.size) return c;
  const entries = new Map<string, Entry>();
  const limits: LimitHit[] = [];
  let lastReal = 0;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.includes('"assistant"')) continue;
    let d: any;
    if (line.includes('"isApiErrorMessage":true')) {
      try { d = JSON.parse(line); } catch { continue; }
      const q = d.quotaLimits ?? d.apiErrorParams?.rate_limit_info;
      if (d.type === 'assistant' && (d.apiError === 'usage_limit_reached' || (d.error === 'rate_limit' && q?.status === 'rejected'))) {
        const ts = Date.parse(d.timestamp);
        if (Number.isFinite(ts)) limits.push({ ts, kind: limitKindOf(q?.rateLimitType), resetsAt: typeof q?.resetsAt === 'number' ? q.resetsAt * 1000 : null });
      }
      continue; // synthetic: no real usage, and it is not progress
    }
    if (!line.includes('"usage"')) continue;
    try { d = JSON.parse(line); } catch { continue; }
    const u = d?.message?.usage;
    if (d.type !== 'assistant' || !u) continue;
    const tok: Tok = { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0 };
    const tokens = tokTotal(tok);
    const key = d.message.id ?? d.requestId ?? d.uuid;
    const prev = entries.get(key);
    const ts = Date.parse(d.timestamp);
    if (Number.isFinite(ts) && d.message?.model !== '<synthetic>') lastReal = Math.max(lastReal, ts);
    if (!prev || tokens > prev.tokens) entries.set(key, { ts, tokens, tok });
  }
  const fc = { mtime: st.mtimeMs, size: st.size, entries, lastReal, limits };
  cache.set(f, fc);
  return fc;
}
const readFile = (f: string) => scanFile(f).entries;

// The newest limit error in these logs that no real answer has followed since, and whose window hasn't reset yet.
// `since`: ignore anything older (an agent's own start). Without a reset time, a hit counts for 5h.
function openLimit(files: string[], since: number, now: number): LimitHit | null {
  let hit: LimitHit | null = null, real = 0;
  for (const f of files) {
    let c: FileCache;
    try { c = scanFile(f); } catch { continue; }
    real = Math.max(real, c.lastReal);
    for (const l of c.limits) if (l.ts >= since && (!hit || l.ts > hit.ts)) hit = l;
  }
  if (!hit || real > hit.ts) return null;
  if (hit.resetsAt !== null ? hit.resetsAt <= now : now - hit.ts >= WINDOW_5H) return null;
  return hit;
}

// ── server-side utilization (Claude Code's own cache of the /usage numbers) ──
export type ServerUsage = { at: number; pct5h: number | null; reset5h: number | null; pct7d: number | null; reset7d: number | null };
// Older than this, the server's % is not shown as the real one any more (the hub refreshes it every few minutes).
export const SERVER_MAX_AGE = 15 * 60_000;
const srvCache = new Map<string, { mtime: number; size: number; v: ServerUsage | null }>();
const claudeJson = (p: Profile) => (p.env?.CLAUDE_CONFIG_DIR ? path.join(p.env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json'));

export function parseServerUsage(raw: any): ServerUsage | null {
  const c = raw?.cachedUsageUtilization;
  const u = c?.utilization;
  if (!c || !u || typeof c.fetchedAtMs !== 'number') return null;
  const t = (x: unknown) => { const n = typeof x === 'string' ? Date.parse(x) : NaN; return Number.isFinite(n) ? n : null; };
  const pct = (x: any) => (typeof x?.utilization === 'number' ? x.utilization / 100 : null);
  let pct5h = pct(u.five_hour), reset5h = t(u.five_hour?.resets_at);
  let pct7d = pct(u.seven_day), reset7d = t(u.seven_day?.resets_at);
  // Scoped weeklies (e.g. Opus-only) can fill before the overall one: the worst one counts.
  for (const k of Object.keys(u)) {
    if (!/^seven_day_/.test(k) || typeof u[k]?.utilization !== 'number') continue;
    if (pct7d === null || u[k].utilization / 100 > pct7d) { pct7d = u[k].utilization / 100; reset7d = t(u[k].resets_at) ?? reset7d; }
  }
  for (const l of Array.isArray(u.limits) ? u.limits : []) {
    if (typeof l?.percent !== 'number') continue;
    const v = l.percent / 100;
    if (l.group === 'session' && (pct5h === null || v > pct5h)) { pct5h = v; reset5h = t(l.resets_at) ?? reset5h; }
    if (l.group === 'weekly' && (pct7d === null || v > pct7d)) { pct7d = v; reset7d = t(l.resets_at) ?? reset7d; }
  }
  return { at: c.fetchedAtMs, pct5h, reset5h, pct7d, reset7d };
}

function cachedServerUsage(p: Profile): ServerUsage | null {
  const f = claudeJson(p);
  try {
    const st = fs.statSync(f);
    const c = srvCache.get(f);
    if (c && c.mtime === st.mtimeMs && c.size === st.size) return c.v;
    let v: ServerUsage | null = null;
    try { v = parseServerUsage(JSON.parse(fs.readFileSync(f, 'utf8'))); } catch {}
    srvCache.set(f, { mtime: st.mtimeMs, size: st.size, v });
    return v;
  } catch { return null; }
}

// Numbers Coban fetched itself (usage-fetch.ts, only while a hub runs), by account config dir. A failed fetch keeps
// the last good value and records why it failed.
const fetched = new Map<string, { v: ServerUsage | null; err?: string }>();
export const accountKey = (p: Profile) => path.resolve(configDir(p));
export function setFetched(p: Profile, v: ServerUsage | null, err?: string) {
  const k = accountKey(p);
  fetched.set(k, { v: v ?? fetched.get(k)?.v ?? null, ...(err ? { err } : {}) });
}
export const fetchError = (p: Profile) => fetched.get(accountKey(p))?.err;

// The newest server numbers for this account: Claude Code's own cache or Coban's fetch.
export function serverUsage(p: Profile): ServerUsage | null {
  const a = cachedServerUsage(p), b = fetched.get(accountKey(p))?.v ?? null;
  return !a ? b : !b ? a : b.at >= a.at ? b : a;
}

// ── per-profile 5h token budget learnt from fresh server samples (used5h / server %), kept in ~/.coban ──
type Calib = { limit5h: number; n: number; lastAt: number };
const calibPath = () => process.env.COBAN_USAGE_CALIB || path.join(os.homedir(), '.coban', 'usage-calib.json');
let calibMem: { file: string; mtime: number; data: Record<string, Calib> } | null = null;
function readCalib(): Record<string, Calib> {
  const file = calibPath();
  let mtime = -1;
  try { mtime = fs.statSync(file).mtimeMs; } catch {}
  if (calibMem && calibMem.file === file && calibMem.mtime === mtime) return calibMem.data;
  let data: Record<string, Calib> = {};
  try { if (mtime >= 0) data = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch {}
  calibMem = { file, mtime, data };
  return data;
}
export function calibratedLimit(p: Profile): number | null {
  const c = readCalib()[accountKey(p)];
  return c && c.limit5h > 0 ? c.limit5h : null;
}
const CALIB_MIN_PCT = 0.05, CALIB_MIN_TOKENS = 100_000;
// One sample per server reading: tokens this machine's logs show inside the server's 5h window, over its %.
// Smoothed (the account may also be used elsewhere, which makes one sample read low).
function calibrate(p: Profile, srv: ServerUsage | null, win: { ts: number; tokens: number }[], now: number) {
  if (!srv || now - srv.at >= SERVER_MAX_AGE || srv.pct5h === null || srv.pct5h < CALIB_MIN_PCT || srv.pct5h > 1.5) return;
  if (srv.reset5h === null || srv.reset5h <= now) return;
  const start = srv.reset5h - WINDOW_5H;
  const tokens = win.reduce((n, e) => (e.ts >= start && e.ts <= srv.at ? n + e.tokens : n), 0);
  if (tokens < CALIB_MIN_TOKENS) return;
  const data = { ...readCalib() }, k = accountKey(p), old = data[k];
  if (old?.lastAt === srv.at) return;
  const sample = tokens / srv.pct5h;
  data[k] = { limit5h: Math.round(old ? old.limit5h * 0.7 + sample * 0.3 : sample), n: (old?.n ?? 0) + 1, lastAt: srv.at };
  const file = calibPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const t = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(t, JSON.stringify(data, null, 1));
    fs.renameSync(t, file);
  } catch {}
}

// Limit error in one agent's own project logs since it started (see openLimit). null for non-Claude CLIs.
export function agentLimit(p: Profile, cwd: string, since: number, now = Date.now()): LimitHit | null {
  if (!isClaude(p)) return null;
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch {}
  const files = [...new Set([cwd, real])].flatMap((c) => jsonlFiles(path.join(configDir(p), 'projects', encodeCwd(c)), since));
  return openLimit(files, since, now);
}

// ms since one agent's project logs last changed (any line), or null when it has none yet.
export function agentLogAge(p: Profile, cwd: string, since: number, now = Date.now()): number | null {
  if (!isClaude(p)) return null;
  let latest = 0;
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch {}
  for (const c of new Set([cwd, real])) for (const f of jsonlFiles(path.join(configDir(p), 'projects', encodeCwd(c)), since)) {
    try { latest = Math.max(latest, fs.statSync(f).mtimeMs); } catch {}
  }
  return latest ? now - latest : null;
}

export function profileUsage(p: Profile, limitedAt?: number, now = Date.now()): AccountUsage {
  const banner = !!limitedAt && now - limitedAt < WINDOW_5H;
  const base = { profileId: p.id, title: p.title, limited: banner, src: 'tahmin' as const, pct7d: null, resetAt7d: null, limitKind: null, limitResetAt: null };
  if (isCodex(p)) {
    const limits = latestCodexLimits(codexHome(p));
    if (!limits) return { ...base, used5h: 0, used7d: 0, used30m: 0, limit5h: 0, pct5h: 0, resetAt: null };
    const fresh = now - limits.at < SERVER_MAX_AGE;
    return { ...base, src: fresh ? 'sunucu' : 'tahmin', srvAt: limits.at, used5h: 0, used7d: 0, used30m: 0, limit5h: 0,
      pct5h: limits.usedPct === null ? 0 : limits.usedPct / 100, resetAt: limits.resetsAt,
      pct7d: limits.secondary?.usedPct === null || limits.secondary?.usedPct === undefined ? null : limits.secondary.usedPct / 100,
      resetAt7d: limits.secondary?.resetsAt ?? null, codex: { usedPct: limits.usedPct, credits: limits.credits, plan: limits.plan, windowMin: limits.windowMin } };
  }
  if (!isClaude(p)) return { ...base, used5h: 0, used7d: 0, used30m: 0, limit5h: 0, pct5h: 0, resetAt: null };
  const cal = p.limit5h ? null : calibratedLimit(p);
  const limit5h = p.limit5h ?? cal ?? DEFAULT_LIMIT_5H;
  const limitSrc: LimitSrc = p.limit5h ? 'config' : cal ? 'kalibre' : 'varsayılan';
  const win: { ts: number; tokens: number }[] = [];
  const seen = new Set<string>(); // a message can appear in several files (resumed/forked sessions)
  let used5h = 0, used7d = 0, used30m = 0, oldest5h = Infinity;
  const files = jsonlFiles(path.join(configDir(p), 'projects'), now - WINDOW_7D);
  for (const f of files) {
    let entries: Map<string, Entry>;
    try { entries = readFile(f); } catch { continue; }
    for (const [id, e] of entries) {
      if (!(now - e.ts < WINDOW_7D) || seen.has(id)) continue;
      seen.add(id);
      used7d += e.tokens;
      if (now - e.ts < WINDOW_30M) used30m += e.tokens;
      if (now - e.ts < WINDOW_5H) { used5h += e.tokens; oldest5h = Math.min(oldest5h, e.ts); win.push(e); }
    }
  }
  const srv = serverUsage(p);
  calibrate(p, srv, win, now);
  const err = fetchError(p);
  const est = { ...base, used5h, used7d, used30m, limit5h, pct5h: used5h / limit5h, resetAt: oldest5h === Infinity ? null : oldest5h + WINDOW_5H,
    limitSrc, srvAt: srv?.at ?? null, ...(err ? { srvErr: err } : {}) };
  return applyLimits(est, srv, openLimit(files, now - WINDOW_7D, now), now);
}

// An account's usage record with no log scan (for frequent checks that only need the server's numbers).
export function profileUsageBase(p: Profile): AccountUsage {
  const cal = isClaude(p) && !p.limit5h ? calibratedLimit(p) : null;
  return { profileId: p.id, title: p.title, limited: false, src: 'tahmin', pct7d: null, resetAt7d: null, limitKind: null, limitResetAt: null,
    used5h: 0, used7d: 0, used30m: 0, limit5h: isClaude(p) ? p.limit5h ?? cal ?? DEFAULT_LIMIT_5H : 0, pct5h: 0, resetAt: null,
    limitSrc: p.limit5h ? 'config' : cal ? 'kalibre' : 'varsayılan' };
}

// The 5h % that may be shown: the server's (fresh), else the token estimate when its budget is configured or
// calibrated (shown as a guess), else null: unknown. The DEFAULT_LIMIT_5H estimate is never a percentage.
export function shownPct5h(u: AccountUsage): number | null {
  if (!u.limit5h) return null;
  if (u.src === 'sunucu') return u.pct5h;
  return u.limitSrc === 'config' || u.limitSrc === 'kalibre' ? u.pct5h : null;
}
export const fmtAge = (ms: number) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))}dk` : ms < 48 * 3600_000 ? `${Math.round(ms / 3600_000)}sa` : `${Math.round(ms / 86400_000)}g`);
// Status-bar / `coban usage` text for the 5h window: "40%" (server, fresh), "40% 12dk" (server, a little old),
// "~35%? 2sa" (guess, with the age of the last server data), "? 2g" or "?" (unknown).
export function pctLabel(u: AccountUsage, now = Date.now()): string {
  const age = u.srvAt ? Math.max(0, now - u.srvAt) : null;
  if (u.codex) {
    if (u.codex.usedPct === null) return '?';
    const pct = `${Math.round(u.pct5h * 100)}%`;
    if (age !== null && age >= SERVER_MAX_AGE) return `~${pct}? ${fmtAge(age)}`;
    return pct;
  }
  const pct = shownPct5h(u);
  if (u.src === 'sunucu' && pct !== null) return `${Math.round(pct * 100)}%` + (age !== null && age >= 10 * 60_000 ? ` ${fmtAge(age)}` : '');
  return (pct === null ? '?' : `~${Math.round(pct * 100)}%?`) + (age !== null ? ` ${fmtAge(age)}` : '');
}

// Server numbers replace the estimate where fresh (a window whose reset time has passed reads 0); the account is
// limited when any source says so, and limitKind/limitResetAt tell which window and until when.
export function applyLimits(u: AccountUsage, srv: ServerUsage | null, hit: LimitHit | null, now = Date.now()): AccountUsage {
  const r: AccountUsage = { ...u };
  if (srv && now - srv.at < SERVER_MAX_AGE) {
    r.src = 'sunucu';
    if (srv.pct5h !== null) {
      const over = srv.reset5h !== null && srv.reset5h <= now;
      r.pct5h = over ? 0 : srv.pct5h;
      r.resetAt = over ? null : srv.reset5h ?? r.resetAt;
    }
    if (srv.pct7d !== null) {
      const over = srv.reset7d !== null && srv.reset7d <= now;
      r.pct7d = over ? 0 : srv.pct7d;
      r.resetAt7d = over ? null : srv.reset7d;
    }
  } else if (srv && srv.pct7d !== null && srv.reset7d !== null && srv.reset7d > now) {
    // stale for the 5h window, but a weekly number stays meaningful until its reset
    r.pct7d = srv.pct7d; r.resetAt7d = srv.reset7d;
  }
  if (r.pct7d !== null && r.pct7d >= 1) { r.limited = true; r.limitKind = 'haftalık'; r.limitResetAt = r.resetAt7d; }
  else if (r.src === 'sunucu' && r.pct5h >= 1) { r.limited = true; r.limitKind = '5s'; r.limitResetAt = r.resetAt; }
  if (hit && (!r.limitKind || hit.kind === 'haftalık')) { r.limited = true; r.limitKind = hit.kind; r.limitResetAt = hit.resetsAt ?? r.limitResetAt; }
  return r;
}

// Least-spent account first; accounts with unknown usage (non-Claude) last, limited ones after the rest.
// The weekly percentage, when known, is weighed in: an account at 30% of 5h but 95% of its week is not "least spent".
export function sortUsage(list: AccountUsage[]): AccountUsage[] {
  const rank = (u: AccountUsage) => (u.limited ? 2 : 0) + (u.limit5h ? 0 : 1);
  // an unknown 5h % counts as half full: neither "unused" (it may be at 90%) nor full; so does a Claude account's
  // unknown weekly % (other tools have no weekly number at all)
  const load = (u: AccountUsage) => Math.max(shownPct5h(u) ?? 0.5, u.pct7d ?? (u.limit5h ? 0.5 : 0));
  return [...list].sort((a, b) => rank(a) - rank(b) || load(a) - load(b) || a.pct5h - b.pct5h || a.used7d - b.used7d);
}

// limitedAt: profileId → last time one of its agents went 'limited' (the hub tracks this).
export function allUsage(cfg: Config, limitedAt?: Map<string, number>): AccountUsage[] {
  const now = Date.now();
  return sortUsage(cfg.profiles.map((p) => profileUsage(p, limitedAt?.get(p.id), now)));
}

// Claude Code stores a project's logs under projects/<cwd with every non-alphanumeric char replaced by '-'>.
const encodeCwd = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

// Tokens one worker has spent: its project's logs since it started. Approximate when several agents of the
// same account share a cwd (they are counted together). null = unknown (non-Claude CLI).
export function agentBreakdown(p: Profile, cwd: string, since: number, now = Date.now()): Tok | null {
  if (!isClaude(p)) return null;
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch {}
  const seen = new Set<string>();
  let total = ZERO_TOK();
  for (const c of new Set([cwd, real])) {
    for (const f of jsonlFiles(path.join(configDir(p), 'projects', encodeCwd(c)), since)) {
      let entries: Map<string, Entry>;
      try { entries = readFile(f); } catch { continue; }
      for (const [id, e] of entries) {
        if (e.ts < since || e.ts > now || seen.has(id)) continue;
        seen.add(id);
        total = addTok(total, e.tok);
      }
    }
  }
  return total;
}
export function agentTokens(p: Profile, cwd: string, since: number, now = Date.now()): number | null {
  const b = agentBreakdown(p, cwd, since, now);
  return b && tokTotal(b);
}

// ── cost: pure aggregation (the hub gathers the rows, this sums them) ──
// Prices come only from config.prices (USD per 1M tokens); nothing is hard-coded. cache writes are priced like input.
export type Price = { in: number; out: number; cacheRead: number };
export type Prices = Record<string, Price>;

// Exact model key first, else the longest key the model id contains (so "claude-sonnet-5-5" matches a "sonnet" entry).
export function priceFor(prices: Prices | undefined, model: string | undefined): Price | undefined {
  if (!prices || !model) return undefined;
  if (prices[model]) return prices[model];
  const k = Object.keys(prices).filter((x) => x && model.includes(x)).sort((a, b) => b.length - a.length)[0];
  return k ? prices[k] : undefined;
}
export const usd = (t: Tok, pr: Price) => ((t.in + t.cacheWrite) * pr.in + t.out * pr.out + t.cacheRead * pr.cacheRead) / 1e6;
export const fmtUsd = (n: number) => '$' + (n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3));

export type CostInput = {
  id: string; profile: string; model: string; role: string; status: string; startedAt: number; endedAt?: number;
  tok: Tok | null;    // null = unknown (non-Claude CLI)
  plan?: string;      // title of the approved plan this worker came from
  sahip?: string;     // whose job it was
};
export type CostRow = CostInput & { ms: number; tokens: number | null; usd?: number };
export type CostGroup = { key: string; agents: number; tokens: number; tok: Tok; usd?: number };
export type CostSummary = {
  pricesDefined: boolean;
  total: { tokens: number; tok: Tok; usd?: number };
  agents: CostRow[];        // most expensive first
  accounts: CostGroup[];    // per profile
  plans: CostGroup[];       // per approved plan
};

export function buildCost(rows: CostInput[], prices?: Prices, now = Date.now()): CostSummary {
  const pricesDefined = !!prices && Object.keys(prices).length > 0;
  const agents: CostRow[] = rows.map((r) => {
    const pr = pricesDefined && r.tok ? priceFor(prices, r.model) : undefined;
    return { ...r, ms: Math.max(0, (r.endedAt ?? now) - r.startedAt), tokens: r.tok ? tokTotal(r.tok) : null, ...(pr && r.tok ? { usd: usd(r.tok, pr) } : {}) };
  }).sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1));
  const group = (keyOf: (r: CostRow) => string | undefined): CostGroup[] => {
    const m = new Map<string, CostGroup>();
    for (const r of agents) {
      const key = keyOf(r);
      if (key === undefined) continue;
      const g = m.get(key) ?? { key, agents: 0, tokens: 0, tok: ZERO_TOK() };
      g.agents++;
      if (r.tok) { g.tok = addTok(g.tok, r.tok); g.tokens = tokTotal(g.tok); }
      if (r.usd !== undefined) g.usd = (g.usd ?? 0) + r.usd;
      m.set(key, g);
    }
    return [...m.values()].sort((a, b) => b.tokens - a.tokens);
  };
  let tok = ZERO_TOK(), sum: number | undefined;
  for (const r of agents) { if (r.tok) tok = addTok(tok, r.tok); if (r.usd !== undefined) sum = (sum ?? 0) + r.usd; }
  return { pricesDefined, total: { tokens: tokTotal(tok), tok, ...(sum !== undefined ? { usd: sum } : {}) }, agents, accounts: group((r) => r.profile), plans: group((r) => r.plan) };
}

export type Forecast = { remaining: number; remainPct: number; etaMs: number | null };

// What is left of an account's 5h budget, and (at the last 30 min's pace) how long until it runs out.
export function forecast(u: AccountUsage): Forecast | null {
  if (shownPct5h(u) === null) return null;   // no honest % → no "left" either
  // With the server's percentage, "left" follows it (the token budget is only a guess at the real one).
  const remaining = u.src === 'sunucu' ? Math.max(0, 1 - u.pct5h) * u.limit5h : Math.max(0, u.limit5h - u.used5h);
  const rate = u.used30m / WINDOW_30M; // tokens per ms
  return { remaining, remainPct: remaining / u.limit5h, etaMs: !remaining ? 0 : rate > 0 ? remaining / rate : null };
}

export const fmtTokens = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));
export const fmtEta = (ms: number | null) => (ms === null ? '' : ms >= 3600_000 ? `~${(ms / 3600_000).toFixed(1)}s` : `~${Math.max(1, Math.round(ms / 60_000))}dk`);

export const dur = (ms: number) => { const s = Math.round(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}sa${Math.floor((s % 3600) / 60)}dk` : s >= 60 ? `${Math.floor(s / 60)}dk${s % 60}sn` : `${s}sn`; };
const short = (m: string) => m.replace(/^claude-/, '');

// Text table for `coban cost`; the $ column and totals appear only when prices are configured.
export function renderCost(c: CostSummary): string {
  const usdCol = c.pricesDefined && c.agents.some((r) => r.usd !== undefined);
  const hasPlan = c.agents.some((r) => r.plan);
  const head = ['id', 'profil/model', 'süre', 'token', ...(usdCol ? ['$'] : []), 'durum', ...(hasPlan ? ['plan'] : [])];
  const rows = c.agents.map((r) => [r.id, r.profile + (r.model ? '/' + short(r.model) : ''), dur(r.ms), r.tokens === null ? '-' : fmtTokens(r.tokens),
    ...(usdCol ? [r.usd !== undefined ? fmtUsd(r.usd) : '-'] : []), r.status, ...(hasPlan ? [r.plan ?? '-'] : [])]);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((x, i) => x.padEnd(w[i])).join('  ').trimEnd();
  const split = (t: Tok) => `giriş ${fmtTokens(t.in)} · çıkış ${fmtTokens(t.out)} · cache yaz. ${fmtTokens(t.cacheWrite)} · cache okuma ${fmtTokens(t.cacheRead)}`;
  const out = [`OTURUM TOPLAMI: ${fmtTokens(c.total.tokens)} token${c.total.usd !== undefined ? ` · ~${fmtUsd(c.total.usd)}` : ''}  (${split(c.total.tok)})`];
  if (!c.pricesDefined) out.push('($ gösterilmiyor: config.json\'a "prices": {"<model>": {"in", "out", "cacheRead"}} (USD/1M token) ekle)');
  if (rows.length) out.push('', line(head), ...rows.map(line));
  const grp = (g: CostGroup) => `${g.key}: ${fmtTokens(g.tokens)} token${g.usd !== undefined ? ` · ~${fmtUsd(g.usd)}` : ''} (${g.agents} agent)`;
  if (c.accounts.length) out.push('', 'HESAP BAŞINA', ...c.accounts.map((g) => '  ' + grp(g)));
  if (c.plans.length) out.push('', 'PLAN', ...c.plans.map((g) => '  ' + grp(g)));
  return out.join('\n');
}
