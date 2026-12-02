// Fresh server usage for each Claude profile, fetched by Coban itself while a hub runs.
//
// Claude Code shows /usage from GET https://api.anthropic.com/api/oauth/usage, authorised with the account's OAuth
// access token, which it keeps in the macOS Keychain under "Claude Code-credentials" (default config dir) or
// "Claude Code-credentials-<sha256(CLAUDE_CONFIG_DIR)[:8]>". It caches the answer in .claude.json only when the user
// opens /usage, so that cache is often days old. Claude Code has no side-effect-free command that refreshes it, so
// Coban makes the same read-only call.
//
// The credential: read from the Keychain right before each call (`security find-generic-password`, read only), held
// in memory for that call alone, sent only to api.anthropic.com, never logged or put into an error. An expired token
// is NOT refreshed (that would rotate Claude Code's own login): the account just stays "unknown" until Claude Code
// itself renews it.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import type { Profile } from './config.ts';
import { redact } from './redact.ts';
import { accountKey, isClaude, parseServerUsage, setFetched, type ServerUsage } from './usage.ts';

export const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const INTERVAL_MS = 3 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const TIMEOUT_MS = 10_000;
const EXPIRY_SLACK_MS = 60_000;   // a token this close to expiry counts as expired

export type Exec = (file: string, args: string[]) => Promise<string>;
export type FetchFn = (url: string, init: any) => Promise<Response>;
const defaultExec: Exec = (file, args) => new Promise((res, rej) =>
  execFile(file, args, { timeout: 5000, maxBuffer: 1 << 20 }, (e, out) => (e ? rej(new Error('keychain okunamadı')) : res(String(out)))));

export function credentialService(configDir: string | undefined): string {
  if (!configDir) return 'Claude Code-credentials';
  return 'Claude Code-credentials-' + crypto.createHash('sha256').update(configDir).digest('hex').slice(0, 8);
}

// The profile's OAuth access token, or null (no login, unreadable, expired). Never throws, never says why in a way
// that could carry the secret.
export async function readToken(p: Profile, now = Date.now(), exec: Exec = defaultExec): Promise<string | null> {
  try {
    const out = await exec('security', ['find-generic-password', '-a', os.userInfo().username, '-w', '-s', credentialService(p.env?.CLAUDE_CONFIG_DIR)]);
    const o = JSON.parse(out)?.claudeAiOauth;
    const tok = o?.accessToken;
    if (typeof tok !== 'string' || !tok) return null;
    if (typeof o.expiresAt === 'number' && o.expiresAt - EXPIRY_SLACK_MS <= now) return null;
    return tok;
  } catch { return null; }
}

class FetchError extends Error {
  retryAfterMs: number;
  constructor(msg: string, retryAfterMs = 0) { super(msg); this.retryAfterMs = retryAfterMs; }
}

// One GET of the usage endpoint. Errors carry a status / short reason only, never the response body or headers.
export async function fetchUsage(token: string, fetchFn: FetchFn, now = Date.now()): Promise<ServerUsage> {
  let res: Response;
  try {
    res = await fetchFn(USAGE_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json', 'User-Agent': 'coban' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e: any) {
    throw new FetchError(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'zaman aşımı' : 'bağlantı hatası');
  }
  if (!res.ok) {
    const ra = Number(res.headers.get('retry-after'));
    try { await res.body?.cancel(); } catch {}
    throw new FetchError(`HTTP ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 0);
  }
  let body: any;
  try { body = await res.json(); } catch { throw new FetchError('yanıt okunamadı'); }
  const v = parseServerUsage({ cachedUsageUtilization: { fetchedAtMs: now, utilization: body } });
  if (!v || (v.pct5h === null && v.pct7d === null)) throw new FetchError('yanıtta kullanım yok');
  return v;
}

export type PollState = { nextAt: number; fails: number; okAt: number | null; err?: string };
type Opts = { profiles: () => Profile[]; fetch?: FetchFn; readToken?: (p: Profile, now: number) => Promise<string | null>; intervalMs?: number; maxBackoffMs?: number };

// Polls every Claude profile every few minutes; on an error it backs off (doubling, up to 30 min, at least what a
// 429's retry-after asks) and the last good numbers stay in use, with their age.
export class UsagePoller {
  private st = new Map<string, PollState>();
  private busy = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private interval: number;
  private maxBackoff: number;
  private o: Opts;
  constructor(o: Opts) { this.o = o; this.interval = o.intervalMs ?? INTERVAL_MS; this.maxBackoff = o.maxBackoffMs ?? MAX_BACKOFF_MS; }

  state(p: Profile): PollState | undefined { return this.st.get(accountKey(p)); }

  async tick(now = Date.now()): Promise<void> {
    const seen = new Set<string>();
    const jobs: Promise<void>[] = [];
    for (const p of this.o.profiles()) {
      if (!isClaude(p)) continue;
      const k = accountKey(p);
      if (seen.has(k) || this.busy.has(k)) continue;   // several profiles can share one account
      seen.add(k);
      const s = this.st.get(k);
      if (s && now < s.nextAt) continue;
      jobs.push(this.one(p, k, now));
    }
    await Promise.all(jobs);
  }

  private async one(p: Profile, k: string, now: number) {
    this.busy.add(k);
    const s: PollState = this.st.get(k) ?? { nextAt: 0, fails: 0, okAt: null };
    try {
      let token: string | null = await (this.o.readToken ?? ((q, n) => readToken(q, n)))(p, now);
      if (!token) { this.fail(p, k, s, now, 'giriş yok / süresi dolmuş'); return; }
      try {
        const v = await fetchUsage(token, this.o.fetch ?? (globalThis.fetch as FetchFn), now);
        token = null;
        setFetched(p, v);
        this.st.set(k, { nextAt: now + this.interval, fails: 0, okAt: now });
      } catch (e: any) {
        token = null;
        this.fail(p, k, s, now, e instanceof FetchError ? e.message : 'hata', e instanceof FetchError ? e.retryAfterMs : 0);
      }
    } catch {
      this.fail(p, k, s, now, 'hata');
    } finally { this.busy.delete(k); }
  }

  private fail(p: Profile, k: string, s: PollState, now: number, why: string, retryAfterMs = 0) {
    const fails = s.fails + 1;
    const wait = Math.max(Math.min(this.maxBackoff, this.interval * 2 ** fails), Math.min(retryAfterMs, 6 * 3600_000));
    const err = redact(why).slice(0, 80);
    this.st.set(k, { nextAt: now + wait, fails, okAt: s.okAt, err });
    setFetched(p, null, err);
  }

  // Runs while the hub does; timers never keep the process alive.
  start(everyMs = 20_000) {
    if (this.timer) return;
    const run = () => { this.tick().catch(() => {}); };
    run();
    this.timer = setInterval(run, everyMs);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
