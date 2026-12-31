import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

export type Profile = {
  id: string;
  title: string;
  cmd: string;                       // shell command that starts the agent
  model?: string;                    // appended as `--model <model>` (claude, codex, opencode and cursor-agent all accept it)
  promptArg?: string;                // how an initial task is passed, "{prompt}" is replaced (already quoted)
  env?: Record<string, string>;
  color?: string;
  limit5h?: number;                  // token budget per 5h window for `coban usage` (claude only; default in usage.ts)
  network?: boolean;                 // codex: opt in to network access inside its sandbox (see launchFor in hub.ts); off by default
};

export type Config = {
  orchestrator: string;          // profile preselected in the orchestrator picker
  autoOrchestrator?: boolean | string;   // true → start the orchestrator (profile `orchestrator`) as soon as coban opens, no picker; a profile id → that profile. For headless hubs; absent/false = wait for the picker (default)
  orchestratorModel?: string;    // overrides the profile's model when it runs as orchestrator
  notifyDelay?: number;          // seconds a worker must stay continuously blocked before a notification (default 20)
  stuckMinutes?: number;         // watchdog: a 'working' worker whose screen hasn't changed this long is reported as stuck (default 8, 0 = off)
  notify?: boolean;              // macOS notification when a worker waits for permission or hits a limit (default true)
  chatWidth?: number;            // chat column's share of the screen, 0.3-0.6; ^b ←/→ (or < / >) change and save it
  feedWidth?: number | null;     // feed column's share of the screen (30-70 cols); set by dragging the feed↔graph border or ^b [ / ]; absent = automatic
  feedHidden?: boolean;          // feed column hidden (^b l); saved so the panel layout survives restarts
  rules?: ApprovalRule[];        // standing approvals, see `coban rule`; none by default
  verifyAllow?: string[];        // spawn --verify: when set, only commands fully matching one of these regexes may run
  verifyTries?: number;          // spawn --verify: how many failed runs are sent back to the worker before giving up (default 3)
  verifyTimeout?: number;        // seconds a verify command (and merge's npm test) may run (default 1200); spawn --verify-timeout sets it for one job
  telegram?: { enabled?: boolean; chatId?: number; users?: TelegramUser[]; source?: TelegramSource; fileRoots?: string[] };   // enabled:false → no bridge on this machine (default true); phone bridge (src/telegram.ts): the people (each in their own private chat) it listens to; token only in Keychain (coban/telegram-bot); `coban telegram link/unlink` edit it. chatId: old single-chat form, read as user 'sahip'. fileRoots: where `coban post user --file` may send from (src/tgfile.ts; default: orchestrator cwd unless it is/holds home, /srv/hub/repos, /tmp/claude-*; home only if listed here, e.g. "~"; dot-named dirs/files never)
  workerSocket?: { path: string; mode?: number; group?: string };   // second socket for runAs workers (they can't reach the 0600 main one): file mode (default 0o660) and group; required when any user has runAs
  defaultRole?: string;          // role (COBAN_ROL) of a job with no owner (started from the TUI / this machine); absent = no role. coban only carries role names, never interprets them
  gateClasses?: string[];        // gate classes `coban gate --class` may ask for (default ['normal']; 'normal' is always one)
  gatePolicy?: Record<string, Record<string, GateRule>>;   // role → class → rule (see GateRule); none = ask, as before
  gateAutoAllowed?: string[];    // the only classes 'auto' may apply to (never 'normal'); 'auto' elsewhere → warning, {ask: [defaultRole]}
  gateNotify?: string[];         // roles whose users get a Telegram line for each automatic approval
  gateHumanOnly?: string[];      // classes whose gates gate_claim takes only when a person (not a 'policy:' auto yes) approved them
  gateClaimMaxAgeMs?: number;    // gate_claim: how old a yes may be (default 15 min)
  gateRun?: { cmd: string[]; cwd: string; timeoutMs?: number };   // executor for a runAs owner's approved command: `<cmd…> <seq> -- <run…>` in cwd (absolute, fixed), clean env, no shell (default timeout 30 min)
  prices?: Record<string, { in: number; out: number; cacheRead: number }>;   // optional USD per 1M tokens by model (exact id or a substring like "sonnet"); without it `coban cost` shows tokens only
  olay?: OlayConfig;             // structured event log (src/olay.ts); see olayAyar for defaults
  retro?: RetroConfig;           // weekly review (`coban retro`); see retroAyar
  gece?: GeceConfig;             // night shift (`coban gece`, src/gece.ts); absent = off; see geceAyar
  profiles: Profile[];
};

// One person on the phone bridge, in their own private chat. All have equal rights. profiller/sonCare: accounts
// their work may run on (hub, see the multi-user spec §5.9); absent = no limit. rol: handed to their jobs' workers as
// COBAN_ROL (coban only carries it; what a role may do is up to whoever reads it). runAs: a wrapper command their
// workers are started through, as another OS user (`<runAs> <cwd> env K=V… -- <cmd…>`, e.g. "sudo -n -u <user> -- <wrapper>").
// orchestrator: a profile id → this person gets an orchestrator of their own (hub "personal orchestrator"), started in
// `cwd` (required with runAs); absent = their messages go to the main one. enCokIsci: how many of their workers may be
// open at once; absent = no limit.
export type TelegramUser = { ad: string; chatId: number; profiller?: string[]; sonCare?: string[]; rol?: string; runAs?: string; orchestrator?: string; cwd?: string; enCokIsci?: number };
export const TG_AD_RE = /^[a-z0-9-]{1,20}$/;
export const TG_ROL_RE = /^[a-z0-9-]{1,20}$/;
const validRol = (r: unknown): string | undefined => (typeof r === 'string' && TG_ROL_RE.test(r) ? r : undefined);

// A job's role: its owner's `rol` when it has an owner (never defaultRole: an owner without a rol has none), else the
// config's defaultRole. An invalid name in the config is ignored (no role).
export function roleOf(cfg: Config, owner?: string): string | undefined {
  if (owner) return validRol(telegramUsers(cfg).find((u) => u.ad === owner)?.rol);
  return validRol(cfg?.defaultRole);
}

// Gate policy (role × class): 'auto' = approved at once (by 'policy:<rol>'), 'ask' = asked as always (the job's owner or
// any linked user), {ask: [roles]} = only users in these roles may decide. coban never interprets class or role names.
export type GateRule = 'auto' | 'ask' | { ask: string[] };
export const GATE_CLASS_RE = /^[a-z0-9-]{1,20}$/;

// Classes a gate may be opened with: the configured valid names, 'normal' always among them.
export function gateClasses(cfg: Config): string[] {
  const out = ['normal'];
  for (const c of Array.isArray(cfg?.gateClasses) ? cfg.gateClasses : []) if (typeof c === 'string' && GATE_CLASS_RE.test(c) && !out.includes(c)) out.push(c);
  return out;
}

const autoOk = (cfg: Config, cls: string) => cls !== 'normal' && Array.isArray(cfg?.gateAutoAllowed) && cfg.gateAutoAllowed.includes(cls);
const roles = (x: unknown): string[] => (Array.isArray(x) ? x.filter((r): r is string => !!validRol(r)) : []);

// What a gate of class `cls` opened by a job of role `rol` needs: { auto: true }, or who may decide (approvers absent =
// anyone, as before). 'auto' outside gateAutoAllowed (and for 'normal') or an unreadable rule falls back to
// {ask: [defaultRole]}; with no defaultRole nobody can approve it (it can still be withdrawn or time out).
export function gateRule(cfg: Config, rol: string | undefined, cls: string): { auto: true } | { auto?: false; approvers?: string[] } {
  const r: unknown = rol ? cfg?.gatePolicy?.[rol]?.[cls] : undefined;
  if (r === undefined || r === 'ask') return {};
  if (r && typeof r === 'object' && Array.isArray((r as any).ask)) return { approvers: roles((r as any).ask) };
  if (r === 'auto' && autoOk(cfg, cls)) return { auto: true };
  const d = validRol(cfg?.defaultRole);   // 'auto' where it isn't allowed, or a rule coban can't read: the safe side
  return { approvers: d ? [d] : [] };
}

// Problems in the gate settings, one line each, for the user when the config is (re)loaded.
export function gatePolicyWarnings(cfg: Config): string[] {
  const out: string[] = [];
  const known = gateClasses(cfg);
  for (const c of Array.isArray(cfg?.gateClasses) ? cfg.gateClasses : []) if (typeof c !== 'string' || !GATE_CLASS_RE.test(c)) out.push(`gateClasses: geçersiz sınıf adı ${JSON.stringify(c)} yok sayıldı`);
  for (const [rol, byCls] of Object.entries(cfg?.gatePolicy ?? {})) {
    if (!validRol(rol)) { out.push(`gatePolicy: geçersiz rol adı ${JSON.stringify(rol)}`); continue; }
    for (const [cls, rule] of Object.entries(byCls ?? {})) {
      if (!known.includes(cls)) out.push(`gatePolicy.${rol}.${cls}: sınıf gateClasses'ta yok`);
      if (rule === 'auto' && !autoOk(cfg, cls)) out.push(`gatePolicy.${rol}.${cls}: 'auto' yalnız gateAutoAllowed sınıflarında geçerli; bunun yerine ${cfg?.defaultRole ? `{ask: [${cfg.defaultRole}]}` : 'kimse onaylayamaz'} uygulanıyor`);
      else if (rule !== 'auto' && rule !== 'ask' && !(rule && typeof rule === 'object' && Array.isArray((rule as any).ask))) out.push(`gatePolicy.${rol}.${cls}: bilinmeyen kural ${JSON.stringify(rule)}; ${cfg?.defaultRole ? `{ask: [${cfg.defaultRole}]}` : 'kimse onaylayamaz'} uygulanıyor`);
    }
  }
  return out;
}

// The wrapper an owner's workers start through (TelegramUser.runAs), or undefined: they run as coban's own user.
export function runAsOf(cfg: Config, owner?: string): string | undefined {
  if (!owner) return undefined;
  const r = telegramUsers(cfg).find((u) => u.ad === owner)?.runAs;
  return typeof r === 'string' && r.trim() ? r.trim() : undefined;
}

// The people with an orchestrator of their own (TelegramUser.orchestrator).
export type OrkUser = TelegramUser & { orchestrator: string };
export const orkUsers = (cfg: Config): OrkUser[] =>
  telegramUsers(cfg).filter((u): u is OrkUser => typeof u.orchestrator === 'string' && !!u.orchestrator.trim() && TG_AD_RE.test(u.ad));
export const orkId = (ad: string) => `orkestra-${ad}`;

// The people who run what has no owner (the main orchestrator, its workers, coban's own notices) once someone has an
// orchestrator of their own: the 'kurucu' users; none → everyone who has none of their own.
export function yoneticiler(cfg: Config): string[] {
  const all = telegramUsers(cfg), kurucu = all.filter((u) => u.rol === 'kurucu'), ork = new Set(orkUsers(cfg).map((u) => u.ad));
  return (kurucu.length ? kurucu : all.filter((u) => !ork.has(u.ad))).map((u) => u.ad);
}

export function enCokIsci(cfg: Config, ad: string): number | undefined {
  const n = telegramUsers(cfg).find((u) => u.ad === ad)?.enCokIsci;
  return Number.isInteger(n) && n! >= 1 ? n : undefined;
}

// Where a person's orchestrator starts. runAs: an absolute path, required, not looked at (the directory may be closed to
// coban, and ~ would be coban's home). Otherwise an existing directory, default coban's own. Throws what is wrong.
export function orkCwd(cfg: Config, u: TelegramUser): string {
  const c = typeof u.cwd === 'string' ? u.cwd.trim() : '';
  if (runAsOf(cfg, u.ad)) {
    if (!c) throw new Error(`telegram.users ${u.ad}: cwd yok (runAs'lı kişinin orkestratörü için zorunlu)`);
    if (!path.isAbsolute(c)) throw new Error(`telegram.users ${u.ad}: cwd mutlak yol olmalı (runAs): ${c}`);
    return c;
  }
  if (!c) return process.cwd();
  const abs = expand(c);
  if (!path.isAbsolute(abs)) throw new Error(`telegram.users ${u.ad}: cwd mutlak yol (ya da ~/…) olmalı: ${c}`);
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`telegram.users ${u.ad}: cwd yok: ${abs}`);
  return abs;
}

// Event log settings (docs/specs/2026-12-24-olay-kaydi-design.md §5.1, §7.2, §12). kapali: write nothing.
// gorevMetni: how a task text is kept ('kirp' first 500 chars, default; 'tam' full text in a side file; 'yok' none).
// maske: extra regex sources masked in task texts (a project's own personal-data patterns). haric: owners whose task
// text is never written (counts still are). haricRepo: repos whose tasks never enter an eval set nor are replayed ("x" also covers
// its worktrees named "x-…"). saklamaAy: month files older than this are deleted (default 12, 0 = never).
export type OlayConfig = { kapali?: boolean; gorevMetni?: 'kirp' | 'tam' | 'yok'; maske?: string[]; haric?: string[]; haricRepo?: string[]; saklamaAy?: number };
// oto: true + gun: in the night that begins on that weekday the hub starts the weekly review itself (src/retro.ts
// retroAdim); without oto it is only started by hand. skillDizini: where approved skill proposals are written (absent =
// they stay under STATE_DIR/retro, K7).
export type RetroConfig = { oto?: boolean; gun?: RetroGun; skillDizini?: string };
export const RETRO_GUNLER = ['pzt', 'sal', 'car', 'per', 'cum', 'cmt', 'paz'] as const;
export type RetroGun = (typeof RETRO_GUNLER)[number];
export const OLAY_SAKLA_AY = 12;
const GOREV_KIPLERI = ['kirp', 'tam', 'yok'] as const;

const maskeOk = (m: unknown): m is string => {
  if (typeof m !== 'string' || !m.trim() || m.length > 500) return false;
  try { new RegExp(m, 'g'); return true; } catch { return false; }
};

const repoAdOk = (r: unknown): r is string => typeof r === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(r);

// The checked event log settings, defaults filled in; anything invalid is ignored (olayUyarilari says what).
export function olayAyar(cfg?: Config): Required<Omit<OlayConfig, 'maske' | 'haric' | 'haricRepo'>> & { maske: string[]; haric: string[]; haricRepo: string[] } {
  const o = (cfg?.olay && typeof cfg.olay === 'object' ? cfg.olay : {}) as Record<string, unknown>;
  const s = o.saklamaAy;
  return {
    kapali: o.kapali === true,
    gorevMetni: GOREV_KIPLERI.includes(o.gorevMetni as any) ? (o.gorevMetni as OlayConfig['gorevMetni'] & string) : 'kirp',
    maske: Array.isArray(o.maske) ? o.maske.filter(maskeOk) : [],
    haric: Array.isArray(o.haric) ? o.haric.filter((h): h is string => typeof h === 'string' && TG_AD_RE.test(h)) : [],
    haricRepo: Array.isArray(o.haricRepo) ? o.haricRepo.filter(repoAdOk) : [],
    saklamaAy: Number.isSafeInteger(s) && (s as number) >= 0 ? (s as number) : OLAY_SAKLA_AY,
  };
}

// The checked retro settings; invalid values ignored.
export function retroAyar(cfg?: Config): { gun?: RetroGun; skillDizini?: string } {
  const r = (cfg?.retro && typeof cfg.retro === 'object' ? cfg.retro : {}) as Record<string, unknown>;
  const out: { gun?: RetroGun; skillDizini?: string } = {};
  if (RETRO_GUNLER.includes(r.gun as any)) out.gun = r.gun as RetroGun;
  if (typeof r.skillDizini === 'string' && path.isAbsolute(expand(r.skillDizini))) out.skillDizini = expand(r.skillDizini);
  return out;
}

// Problems in the olay / retro settings, one line each (like gatePolicyWarnings).
export function olayUyarilari(cfg: Config): string[] {
  const out: string[] = [];
  const o = cfg?.olay as unknown;
  if (o !== undefined && (o === null || typeof o !== 'object' || Array.isArray(o))) out.push('olay: nesne olmalı; varsayılanlar kullanılıyor');
  else if (o) {
    const x = o as Record<string, unknown>;
    if (x.kapali !== undefined && typeof x.kapali !== 'boolean') out.push('olay.kapali: true/false olmalı');
    if (x.gorevMetni !== undefined && !GOREV_KIPLERI.includes(x.gorevMetni as any)) out.push(`olay.gorevMetni: ${JSON.stringify(x.gorevMetni)} geçersiz (kirp|tam|yok); 'kirp' kullanılıyor`);
    if (x.maske !== undefined && !Array.isArray(x.maske)) out.push('olay.maske: regex dizisi olmalı');
    else for (const m of (x.maske as unknown[] | undefined) ?? []) if (!maskeOk(m)) out.push(`olay.maske: ${JSON.stringify(m)} derlenemedi ya da boş/çok uzun; yok sayıldı`);
    if (x.haric !== undefined && !Array.isArray(x.haric)) out.push('olay.haric: ad dizisi olmalı');
    else for (const h of (x.haric as unknown[] | undefined) ?? []) if (typeof h !== 'string' || !TG_AD_RE.test(h)) out.push(`olay.haric: geçersiz ad ${JSON.stringify(h)} yok sayıldı`);
    if (x.haricRepo !== undefined && !Array.isArray(x.haricRepo)) out.push('olay.haricRepo: repo adı dizisi olmalı');
    else for (const h of (x.haricRepo as unknown[] | undefined) ?? []) if (!repoAdOk(h)) out.push(`olay.haricRepo: geçersiz ad ${JSON.stringify(h)} yok sayıldı (yol değil, klasör adı)`);
    if (x.saklamaAy !== undefined && !(Number.isSafeInteger(x.saklamaAy) && (x.saklamaAy as number) >= 0)) out.push(`olay.saklamaAy: 0 ya da pozitif tam sayı olmalı; ${OLAY_SAKLA_AY} kullanılıyor`);
  }
  return [...out, ...retroUyarilari(cfg)];
}

export function retroUyarilari(cfg?: Config): string[] {
  const out: string[] = [], r = cfg?.retro as unknown;
  if (r !== undefined && (r === null || typeof r !== 'object' || Array.isArray(r))) out.push('retro: nesne olmalı');
  else if (r) {
    const x = r as Record<string, unknown>;
    if (x.gun !== undefined && !RETRO_GUNLER.includes(x.gun as any)) out.push(`retro.gun: ${JSON.stringify(x.gun)} geçersiz (${RETRO_GUNLER.join('|')})`);
    if (x.oto !== undefined && typeof x.oto !== 'boolean') out.push('retro.oto: true/false olmalı; retro kendiliğinden başlamaz');
    else if (x.oto === true && x.gun === undefined) out.push(`retro.oto: retro.gun da gerekli (${RETRO_GUNLER.join('|')}); retro kendiliğinden başlamaz`);
    if (x.skillDizini !== undefined && !(typeof x.skillDizini === 'string' && path.isAbsolute(expand(x.skillDizini)))) out.push('retro.skillDizini: mutlak yol (ya da ~/…) olmalı; yok sayıldı');
  }
  return out;
}

// The weekday of the automatic review; undefined = not asked for; 'hatali' = asked for, but no usable day.
export function retroOto(cfg?: Config): RetroGun | 'hatali' | undefined {
  const r = cfg?.retro as Record<string, unknown> | null | undefined;
  if (r === undefined) return undefined;
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return 'hatali';
  if (r.oto === undefined || r.oto === false) return undefined;
  return r.oto === true ? retroAyar(cfg).gun ?? 'hatali' : 'hatali';
}

// Night shift (src/gece.ts). saat: when the main orchestrator is asked, every night; sabah: when it is asked for the
// summary (default 09:00); enCokIs: at most this many code jobs a night (default 2); talimat: a file with the user's own
// directions, read again every night; ozetKomut: a command the orchestrator is asked to hand the summary to, as its last
// argument, instead of `coban post` (coban never runs it); tz: an IANA zone (default the system's).
export type GeceConfig = { saat?: string; sabah?: string; enCokIs?: number; talimat?: string; ozetKomut?: string; tz?: string };
export type GeceAyar = { saat: string; sabah: string; enCokIs: number; talimat?: string; ozetKomut?: string; tz?: string };
export const GECE_SABAH = '09:00', GECE_IS = 2, GECE_IS_MAX = 10, GECE_KOMUT_MAX = 200;
const SAAT_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const saatOk = (x: unknown): x is string => typeof x === 'string' && SAAT_RE.test(x);
const tzOk = (x: unknown): x is string => { try { new Intl.DateTimeFormat('en-US', { timeZone: x as string }); return typeof x === 'string' && !!x; } catch { return false; } };
const isOk = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= GECE_IS_MAX;
// Typed to the orchestrator inside `<ozetKomut> "…"`: one line, nothing invisible, no quote that would end or open another.
const komutOk = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && x.length <= GECE_KOMUT_MAX && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}'"`‘’“”]/u.test(x);
const yolOk = (x: unknown): x is string => typeof x === 'string' && path.isAbsolute(expand(x));

// The checked settings and what is wrong with them. No usable time to run at (saat, tz, or both messages at the same
// time) → no ayar, the shift is off: never at a guessed time. Anything else invalid → its default.
function geceOku(cfg?: Config): { ayar?: GeceAyar; sorun: string[] } {
  const g = cfg?.gece as unknown;
  if (g === undefined) return { sorun: [] };
  if (g === null || typeof g !== 'object' || Array.isArray(g)) return { sorun: ['gece: nesne olmalı; gece vardiyası kapalı'] };
  const x = g as Record<string, unknown>, v = (y: unknown) => JSON.stringify(y), sorun: string[] = [];
  const kapali = (m: string) => { sorun.push(`${m}; gece vardiyası kapalı`); };
  const sabah = saatOk(x.sabah) ? x.sabah : GECE_SABAH;
  // only the hour and zone of the weekly review's message: the shift is off on purpose
  if (x.saat === undefined && retroOto(cfg) && Object.keys(x).length && Object.keys(x).every((k) => k === 'sabah' || k === 'tz'))
    return { sorun: [...(x.sabah !== undefined && !saatOk(x.sabah) ? [`gece.sabah: ${v(x.sabah)} geçersiz ("SS:DD" olmalı); ${GECE_SABAH} kullanılıyor`] : []), ...(x.tz !== undefined && !tzOk(x.tz) ? [`gece.tz: ${v(x.tz)} bilinmeyen saat dilimi (ör. "Europe/Istanbul"); sistem saati kullanılıyor`] : [])] };
  if (!saatOk(x.saat)) kapali(x.saat === undefined ? 'gece.saat: yok ("SS:DD" gerekli, ör. "02:00")' : `gece.saat: ${v(x.saat)} geçersiz ("SS:DD" olmalı, ör. "02:00")`);
  if (x.tz !== undefined && !tzOk(x.tz)) kapali(`gece.tz: ${v(x.tz)} bilinmeyen saat dilimi (ör. "Europe/Istanbul")`);
  if (x.saat === sabah) kapali(`gece.sabah: gece.saat ile aynı (${sabah})`);
  const ayar = sorun.length ? undefined : { saat: x.saat as string, sabah, enCokIs: isOk(x.enCokIs) ? x.enCokIs : GECE_IS,
    ...(yolOk(x.talimat) ? { talimat: expand(x.talimat) } : {}), ...(komutOk(x.ozetKomut) ? { ozetKomut: x.ozetKomut.trim() } : {}), ...(x.tz !== undefined ? { tz: x.tz as string } : {}) };
  if (x.sabah !== undefined && !saatOk(x.sabah)) sorun.push(`gece.sabah: ${v(x.sabah)} geçersiz ("SS:DD" olmalı); ${GECE_SABAH} kullanılıyor`);
  if (x.enCokIs !== undefined && !isOk(x.enCokIs)) sorun.push(`gece.enCokIs: ${v(x.enCokIs)} geçersiz (1-${GECE_IS_MAX} arası tam sayı); ${GECE_IS} kullanılıyor`);
  if (x.talimat !== undefined && !yolOk(x.talimat)) sorun.push('gece.talimat: mutlak yol (ya da ~/…) olmalı; yok sayıldı');
  if (x.ozetKomut !== undefined && !komutOk(x.ozetKomut)) sorun.push(`gece.ozetKomut: tek satır, tırnaksız, en çok ${GECE_KOMUT_MAX} karakterlik bir komut olmalı; yok sayıldı`);
  for (const k of Object.keys(x)) if (!['saat', 'sabah', 'enCokIs', 'talimat', 'ozetKomut', 'tz'].includes(k)) sorun.push(`gece.${k}: bilinmeyen alan; yok sayıldı`);
  return { ...(ayar ? { ayar } : {}), sorun };
}
export const geceAyar = (cfg?: Config): GeceAyar | undefined => geceOku(cfg).ayar;
// The morning hour and zone, also when the shift itself is off or not set up (the weekly review's message goes out then).
export function sabahAyar(cfg?: Config): { sabah: string; tz?: string } {
  const g = (cfg?.gece && typeof cfg.gece === 'object' ? cfg.gece : {}) as Record<string, unknown>;
  return { sabah: saatOk(g.sabah) ? g.sabah : GECE_SABAH, ...(tzOk(g.tz) ? { tz: g.tz } : {}) };
}
export const geceUyarilari = (cfg: Config): string[] => geceOku(cfg).sorun;

// telegram.source: updates come from an external command instead of getUpdates (src/update-source.ts). cmd: argv,
// cmd[0] an absolute path, run without a shell. maxAgeSec: a message older than this is acked but not handled, and its
// sender is told (default 900, 60–86400).
export type TelegramSource = { cmd: string[]; maxAgeSec?: number };
export const SOURCE_MAX_AGE = 900;

// The checked source (maxAgeSec filled in), undefined when none; a bad one throws (the config is refused).
export function telegramSource(cfg: Config): { cmd: string[]; maxAgeSec: number } | undefined {
  const src = cfg?.telegram?.source as unknown;
  if (src === undefined || src === null) return undefined;
  if (typeof src !== 'object') throw new Error('telegram.source: nesne olmalı');
  const { cmd, maxAgeSec } = src as Record<string, unknown>;
  if (!Array.isArray(cmd) || !cmd.length || !cmd.every((a) => typeof a === 'string' && a.length > 0)) throw new Error('telegram.source.cmd: boş olmayan string dizisi olmalı');
  if (!path.isAbsolute(cmd[0])) throw new Error('telegram.source.cmd[0]: mutlak yol olmalı');
  if (maxAgeSec !== undefined && !(Number.isInteger(maxAgeSec) && (maxAgeSec as number) >= 60 && (maxAgeSec as number) <= 86_400)) throw new Error('telegram.source.maxAgeSec: 60–86400 arası tam sayı olmalı');
  return { cmd: [...cmd] as string[], maxAgeSec: (maxAgeSec as number | undefined) ?? SOURCE_MAX_AGE };
}

// The bridge's users: the `users` list, or an old config's single `chatId` as the user "sahip".
export function telegramUsers(cfg: Config): TelegramUser[] {
  const tg = cfg?.telegram;
  if (!tg) return [];
  if (Array.isArray(tg.users)) return tg.users.filter((u) => u && typeof u.ad === 'string' && Number.isSafeInteger(u.chatId));
  if (typeof tg.chatId === 'number' && Number.isSafeInteger(tg.chatId)) return [{ ad: 'sahip', chatId: tg.chatId }];
  return [];
}

// Standing approval: a permission prompt is answered "yes" automatically when `match` (a regex, anchored: it must
// match the WHOLE prompt text as `coban approvals` shows it: title and every content line of the dialog, joined by
// " · ") fits and, if given, the agent runs in `cwd` (or below it) and uses `profile`.
export type ApprovalRule = { match: string; cwd?: string; profile?: string };

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const BIN_DIR = path.join(ROOT, 'bin');
export const STATE_DIR = path.join(os.homedir(), '.coban');
export const DEFAULT_SOCK = path.join(STATE_DIR, 'coban.sock');
export const SOCK = process.env.COBAN_SOCK || DEFAULT_SOCK;
export const CONFIG_PATH = process.env.COBAN_CONFIG || path.join(os.homedir(), '.config', 'coban', 'config.json');

export const OPUS = 'claude-opus-5-5';
export const SONNET = 'claude-sonnet-5-5';

// Claude may run `coban ...` without a permission prompt.
const CLAUDE_CMD = "claude --allowedTools 'Bash(coban:*)'";
const claude = (n: number, model: string, color: string): Profile => ({
  id: `h${n}`,
  title: `Claude H${n}`,
  cmd: CLAUDE_CMD,
  model,
  promptArg: '-- {prompt}',
  env: { CLAUDE_CONFIG_DIR: `~/.claude-hesap${n}` },
  color,
});

const COLORS = ['#F6D5C8', '#FFD9A0', '#C8E6C9', '#FFC8DD', '#BDE0FE', '#E2CFEA'];

// `coban account add`: the next free hN, its config dir, and a profile ready to append to the config file.
export function nextAccount(cfg: Config): { profile: Profile; dir: string } {
  const used = new Set(cfg.profiles.map((p) => p.id));
  let n = 1;
  while (used.has(`h${n}`)) n++;
  return { profile: claude(n, SONNET, COLORS[(n - 1) % COLORS.length]), dir: path.join(os.homedir(), `.claude-hesap${n}`) };
}

// Readers (other coban processes, tests) must never see a half-written config: write a tmp file next to it, then rename.
function writeConfigAtomic(cfg: unknown, mode?: number) {
  const tmp = `${CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', mode === undefined ? undefined : { mode });
    fs.renameSync(tmp, CONFIG_PATH);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}

export function saveLayout(patch: Partial<Pick<Config, 'chatWidth' | 'feedHidden' | 'feedWidth'>>) {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Config;   // raw file: keep `~` paths unexpanded
  Object.assign(raw, patch);
  if (raw.feedWidth == null) delete raw.feedWidth;   // null/undefined = back to automatic
  writeConfigAtomic(raw);
}
// Writes the users list; an old `chatId` goes away (it is in the list now, or was removed on purpose).
export function saveTelegramUsers(users: TelegramUser[]) {
  const ads = new Set<string>(), chats = new Set<number>();
  for (const u of users) {
    if (!TG_AD_RE.test(u.ad)) throw new Error(`geçersiz ad: ${JSON.stringify(u.ad)} (küçük harf, rakam, -; en fazla 20)`);
    if (!Number.isSafeInteger(u.chatId)) throw new Error(`geçersiz sohbet: ${u.ad}`);
    if (u.rol !== undefined && !TG_ROL_RE.test(u.rol)) throw new Error(`geçersiz rol: ${JSON.stringify(u.rol)} (küçük harf, rakam, -; en fazla 20)`);
    if (ads.has(u.ad) || chats.has(u.chatId)) throw new Error(`aynı ad ya da sohbet iki kez: ${u.ad}`);
    ads.add(u.ad); chats.add(u.chatId);
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Config;
  const { chatId: _old, ...rest } = raw.telegram ?? {};
  raw.telegram = { ...rest, users };
  writeConfigAtomic(raw, 0o600);
}
export const saveChatWidth = (share: number) => saveLayout({ chatWidth: share });

export function saveRules(rules: ApprovalRule[]) {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Config;
  raw.rules = rules;
  writeConfigAtomic(raw, 0o600);
}

// Anchored on purpose: a rule for `rm -rf build` must never fire for `rm -rf build /`.
export function ruleRegex(match: string): RegExp {
  if (!match.trim()) throw new Error('boş regex olmaz');
  if (match.length > 500) throw new Error('regex çok uzun (en fazla 500 karakter)');
  return new RegExp(`^(?:${match})$`);
}

// Regexes from config (rules, verifyAllow) run against text an agent controls (its screen, its verify command):
// a pattern with catastrophic backtracking must not freeze the hub. Each test runs under a time limit; over it,
// or over MAX_MATCH_TEXT, counts as no match.
const MATCH_MS = 50;
export const MAX_MATCH_TEXT = 4000;
const reCtx = vm.createContext({ re: /$^/, s: '' });
const reRun = new vm.Script('re.test(s)');
export function safeTest(re: RegExp, text: string): boolean {
  if (text.length > MAX_MATCH_TEXT) return false;
  reCtx.re = re; reCtx.s = text;
  try { return reRun.runInContext(reCtx, { timeout: MATCH_MS }) === true; } catch { return false; } finally { reCtx.s = ''; }
}

// Agent ids end up in file names (worktree dir, .coban/reports/<id>.md), env and messages: keep them plain.
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
export function checkName(name: string, what = 'ad') {
  if (!NAME_RE.test(name) || name.includes('..')) throw new Error(`geçersiz ${what}: ${JSON.stringify(name)} (harf, rakam, . _ - ; en fazla 48)`);
}

export function ruleMatches(r: ApprovalRule, text: string, cwd: string, profile: string): boolean {
  if (r.profile && r.profile !== profile) return false;
  if (r.cwd) {
    const d = path.resolve(expand(r.cwd));
    if (cwd !== d && !cwd.startsWith(d + path.sep)) return false;
  }
  let re: RegExp;
  try { re = ruleRegex(r.match); } catch { return false; }
  return safeTest(re, text);
}

export function appendProfile(p: Profile) {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Config;   // raw file: keep `~` paths unexpanded
  raw.profiles.push(p);
  writeConfigAtomic(raw);
}

const onPath = (bin: string) =>
  (process.env.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, bin)));

// First run on a fresh machine: only offer what is actually installed. A single `claude` login (~/.claude) becomes
// h1; extra accounts (h2, h3) appear only when their own config dir (~/.claude-hesapN) already exists.
export function detectConfig(): Config {
  const profiles: Profile[] = [];
  if (onPath('claude')) {
    const h1 = claude(1, OPUS, '#F6D5C8');
    if (!fs.existsSync(path.join(os.homedir(), '.claude-hesap1'))) delete h1.env;
    profiles.push(h1);
    for (const n of [2, 3]) {
      if (fs.existsSync(path.join(os.homedir(), `.claude-hesap${n}`))) profiles.push(claude(n, SONNET, n === 2 ? '#FFD9A0' : '#C8E6C9'));
    }
  }
  for (const p of DEFAULT_CONFIG.profiles) {
    if (!p.id.match(/^h\d$/) && onPath(p.cmd.split(' ')[0])) profiles.push(p);
  }
  if (!profiles.length) return DEFAULT_CONFIG;   // nothing found: keep the full template to edit
  const orchestrator = profiles[0].id;
  const cfg: Config = { ...DEFAULT_CONFIG, orchestrator, profiles };
  if (!/^h\d$/.test(orchestrator)) delete cfg.orchestratorModel;   // the Sonnet override is a Claude model id
  return cfg;
}

export const DEFAULT_CONFIG: Config = {
  orchestrator: 'h1',
  // Coordination is mostly reading and routing, so the orchestrator runs on Sonnet;
  // h1 keeps Opus for heavy coding work when it runs as a worker.
  orchestratorModel: SONNET,
  profiles: [
    claude(1, OPUS, '#F6D5C8'),
    claude(2, SONNET, '#FFD9A0'),
    claude(3, SONNET, '#C8E6C9'),
    { id: 'codex', title: 'Codex', cmd: 'codex', promptArg: '{prompt}', color: '#8FDBFF' },
    { id: 'opencode', title: 'OpenCode', cmd: 'opencode', promptArg: '--prompt {prompt}', color: '#B5E48C' },
    { id: 'cursor', title: 'Cursor', cmd: 'cursor-agent', promptArg: '{prompt}', color: '#D0B3FF' },
  ],
};

const expand = (v: string) => v.replace(/^~(?=\/|$)/, os.homedir());

// Identity of the config file's current contents (null when missing): a change means it must be read again.
export function configStamp(): string | null {
  try { const st = fs.statSync(CONFIG_PATH); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return null; }
}

export function loadConfig(): Config {
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    writeConfigAtomic(detectConfig());
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Config;
  for (const p of cfg.profiles) {
    // Older configs baked the model into cmd; lift it into `model` so overrides work.
    const m = p.cmd.match(/\s--model[ =](\S+)/);
    if (m) { p.model ??= m[1]; p.cmd = p.cmd.replace(m[0], ''); }
    for (const k of Object.keys(p.env ?? {})) p.env![k] = expand(p.env![k]);
  }
  telegramSource(cfg);   // a bad telegram.source refuses the whole file
  return cfg;
}
