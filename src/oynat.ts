// `coban eval oynat`: replays an eval set (src/eval.ts, spec §9) in two arms and says whether they differ.
// A = today's notes, B = the notes plus a candidate rule file. Every run gets its own throwaway repository holding
// only basSha and its ancestors (no remote, no later commits: the real solution is not in there), a headless worker
// in the cage (src/kafes.ts: its own files only, network only to the model's host) with a clean environment, then the task's own verify command. Nothing is written to the
// real repo or to ~/.coban; the report goes to stdout only.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { olayAyar, type Config, type Profile } from './config.ts';
import { EVAL_V, evalDir, repoHaric, type EvalSatir } from './eval.ts';
import { readClaudeToken } from './hub.ts';
import { aracDizinleri, destekYok, kafesDene, kafesKomut, type Kafes } from './kafes.ts';
import { tail } from './orch.ts';
import { MASK, redact } from './redact.ts';
import { notlarYolu, orkestraNotlari } from './retro.ts';
import { isClaudeCmd } from './secrets.ts';
import { dur, fmtTokens, fmtUsd } from './usage.ts';
import { vekilAc, yerCoz } from './vekil.ts';

const execFileP = promisify(execFile);
export const EN_COK_GOREV = 5;
export const ANLAMLI = 0.05;
const ART_ARDA_HATA = 2;      // this many worker errors in a row (login, limit, network) end the replay
const KOLLAR = ['A', 'B'] as const;
export type Kol = (typeof KOLLAR)[number];

// ── the set ──
export function setOku(dir: string): EvalSatir[] {
  let m: any;
  try { m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { throw new Error(`eval seti okunamadı: ${dir} (önce: coban eval cikar)`); }
  if (m?.v !== EVAL_V) throw new Error(`eval seti sürümü desteklenmiyor: ${m?.v} (beklenen ${EVAL_V})`);
  return fs.readFileSync(path.join(dir, 'gorevler.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => {
    let s: any;
    try { s = JSON.parse(l); } catch {}
    const altOk = s?.alt === undefined || (typeof s.alt === 'string' && !path.isAbsolute(s.alt) && !s.alt.split('/').includes('..'));
    if (!s || typeof s.is !== 'string' || typeof s.gorev !== 'string' || !/^[0-9a-f]{40,64}$/.test(s.basSha ?? '') || !altOk
      || (s.verify !== undefined && typeof s.verify !== 'string')) throw new Error(`gorevler.jsonl satır ${i + 1} bozuk`);
    return s as EvalSatir;
  });
}
// `son` = the newest set under ~/.coban/eval; a bare name is looked up there too.
export function setYolu(ad: string, kok = evalDir()): string {
  if (ad === 'son') {
    let ds: string[] = [];
    try { ds = fs.readdirSync(kok).filter((d) => fs.existsSync(path.join(kok, d, 'manifest.json'))); } catch {}
    const zaman = (d: string) => fs.statSync(path.join(kok, d, 'manifest.json')).mtimeMs;
    const son = ds.sort((a, b) => zaman(b) - zaman(a))[0];
    if (!son) throw new Error(`${kok} altında set yok (önce: coban eval cikar)`);
    return path.join(kok, son);
  }
  return !fs.existsSync(ad) && !ad.includes('/') && fs.existsSync(path.join(kok, ad)) ? path.join(kok, ad) : path.resolve(ad);
}

// git on the real repo and on a fresh clone: the user's environment without variables that redirect git, no hooks.
const hostGit = async (...args: string[]) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  return (await execFileP('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { env, maxBuffer: 16 << 20 })).stdout.trim();
};
// `adlar`: every name the repo goes by (its folders, its remotes), for olay.haricRepo.
export type Repo = { top: string; hepsi: string[]; adlar: string[] };
export async function repoYollari(repo: string): Promise<Repo> {
  const top = await hostGit('-C', repo, 'rev-parse', '--show-toplevel').catch(() => { throw new Error(`git deposu değil: ${repo}`); });
  const ortak = await hostGit('-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const wt = (await hostGit('-C', repo, 'worktree', 'list', '--porcelain')).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  const uzak = (await hostGit('-C', repo, 'config', '--get-regexp', '^remote\\..*\\.url$').catch(() => '')).split('\n').map((l) => path.basename(l.trim()).replace(/\.git$/, '').replace(/^.*:/, ''));
  const adlar = [top, ...wt, path.basename(ortak) === '.git' ? path.dirname(ortak) : ortak].map((p) => path.basename(p).replace(/\.git$/, ''));
  return { top, hepsi: [...new Set([top, ortak, ...wt])], adlar: [...new Set([...adlar, ...uzak])].filter(Boolean) };
}

// A verify command that names a place outside the clone would judge other files than the worker's.
export const klonDisi = (verify: string, repolar: string[]) =>
  /(^|[\s"'=(;&|:])~(\/|\s|$)|\$\{?HOME\b|(^|[\s"'=(;&|:])\/(home|Users|root|srv)\//.test(verify) || repolar.some((r) => verify.includes(r));

export type Is = { s: EvalSatir; repo: string };
export type Secim = { secilen: Is[]; olculemez: { is: string; neden: string }[]; fazla: number };
// The tasks that can be measured, in the set's order (the same set always gives the same tasks), up to `n`.
export async function sec(satirlar: EvalSatir[], repolar: Repo[], n: number, cfg?: Config): Promise<Secim> {
  const out: Secim = { secilen: [], olculemez: [], fazla: 0 };
  const yollar = repolar.flatMap((r) => r.hepsi), { haric, haricRepo } = olayAyar(cfg);
  const kapali = new Set(repolar.filter((r) => r.adlar.some((a) => repoHaric(a, haricRepo))).map((r) => r.top));
  for (const s of satirlar) {
    let repo: string | undefined;
    if (s.verify) for (const r of repolar) { try { await hostGit('-C', r.top, 'cat-file', '-e', `${s.basSha}^{commit}`); repo = r.top; break; } catch {} }
    // The settings of today, not of the day the set was made.
    const neden = (s.sahip && haric.includes(s.sahip)) || repoHaric(s.repo, haricRepo) || (repo && kapali.has(repo)) ? 'ayarla kapalı (olay.haric / haricRepo)' : !s.verify?.trim() ? 'verify yok' : s.verify.includes(MASK) ? 'verify maskeli' : klonDisi(s.verify, yollar) ? 'verify klonun dışına bakıyor'
      : !repo ? `başlangıç commit'i verilen repolarda yok (${s.repo ?? '?'})` : undefined;
    if (neden) out.olculemez.push({ is: s.is, neden });
    else if (out.secilen.length < n) out.secilen.push({ s, repo: repo! });
    else out.fazla++;
  }
  return out;
}

// ── estimate, from what the same tasks cost when they really ran ──
export const medyan = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y), i = a.length >> 1; return !a.length ? 0 : a.length % 2 ? a[i] : (a[i - 1] + a[i]) / 2; };
export function tahmin(secilen: EvalSatir[], hepsi: EvalSatir[], tekrar: number): { kosu: number; token?: number; usd?: number; ms?: number } {
  const kat = KOLLAR.length * tekrar;
  const topla = (al: (s: EvalSatir) => number | undefined) => {
    const bilinen = hepsi.map(al).filter((x): x is number => !!x && x > 0);
    return bilinen.length ? secilen.reduce((t, s) => t + (al(s) || medyan(bilinen)), 0) * kat : undefined;
  };
  return { kosu: secilen.length * kat, token: topla((s) => s.olcum?.token), usd: topla((s) => s.olcum?.usd), ms: topla((s) => s.olcum?.ms) };
}

// ── the throwaway repository and its environment ──
// Not `git clone`: only basSha and what came before it is fetched, so neither the remote's address nor the commits
// that solved the task are inside. Objects are copied, never hard-linked to the real repo.
export async function klonla(repo: string, sha: string, dir: string) {
  await hostGit('init', '-q', '--template=', '-b', 'main', dir);
  await hostGit('-C', dir, '-c', 'protocol.version=2', 'fetch', '-q', '--no-tags', '--no-recurse-submodules',
    '--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack', repo, sha);
  await hostGit('-C', dir, 'reset', '-q', '--hard', sha);
  fs.rmSync(path.join(dir, '.git', 'FETCH_HEAD'), { force: true });   // it names the real repo
}

// Built up from nothing: only what is listed here reaches the worker, so no token of the user's shell does.
const GECEN = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL', 'USER', 'LOGNAME', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
export function temizOrtam(kok: string, port: number, kaynak: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of GECEN) if (kaynak[k]) env[k] = kaynak[k]!;
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) env[k] = `http://127.0.0.1:${port}`;
  const ev = path.join(kok, 'ev'), yok = path.join(kok, 'yok');
  return { ...env, HOME: ev, TMPDIR: path.join(kok, 'tmp'), TERM: 'dumb', CI: '1',
    XDG_CONFIG_HOME: path.join(ev, '.config'), XDG_CACHE_HOME: path.join(ev, '.cache'), XDG_DATA_HOME: path.join(ev, '.local/share'), XDG_STATE_HOME: path.join(ev, '.local/state'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false', GIT_SSH_COMMAND: '/bin/false',
    GH_CONFIG_DIR: path.join(ev, '.config/gh'), GH_PROMPT_DISABLED: '1',
    AWS_CONFIG_FILE: yok, AWS_SHARED_CREDENTIALS_FILE: yok, AWS_EC2_METADATA_DISABLED: 'true',
    COBAN_SOCK: path.join(kok, 'yok.sock'), COBAN_CONFIG: yok, COBAN_SECRETS: 'env' };
}

function kokAc(): string {
  const kok = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'coban-oynat-'));
  for (const d of ['ev', 'tmp', 'claude']) fs.mkdirSync(path.join(kok, d));
  fs.writeFileSync(path.join(kok, 'ev', '.gitconfig'), '[user]\n\tname = coban eval\n\temail = eval@localhost\n[init]\n\tdefaultBranch = main\n');
  return kok;
}
async function kokSil(kok: string) {
  const sil = () => fs.rmSync(kok, { recursive: true, force: true, maxRetries: 3 });
  try { sil(); } catch {
    await execFileP('chmod', ['-R', 'u+rwX', kok]).catch(() => {});   // read-only caches (go modules)
    try { sil(); } catch (e: any) { console.error(`uyarı: klon silinemedi: ${kok} (${e.code ?? e.message})`); }
  }
}

// ── the worker ──
// komut: argv; the prompt comes on stdin. It prints JSON lines: `{type:"assistant", message:{id, usage}}` as it works
// (optional) and `{type:"result", usage, total_cost_usd, is_error}` at the end: `claude -p --output-format stream-json`.
export type Isci = { komut: string[]; env: Record<string, string>; ad: string; talimat?: string; oku?: string[]; ag?: string[] };   // oku: files it needs to read (its own script); ag: hosts it may reach

const GIRIS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

// Claude Code without the user's own settings, hooks and MCP servers (they carry logins). Its configuration directory
// is a temporary one, so the login must come from the environment.
export function claudeIsci(p: Profile, model?: string, token: (p: Profile) => string | null = readClaudeToken): Isci {
  const env = Object.fromEntries(Object.entries(p.env ?? {}).filter(([k]) => /^(ANTHROPIC_|CLAUDE_)/.test(k) && k !== 'CLAUDE_CONFIG_DIR'));
  if (!GIRIS.some((k) => env[k])) {
    const t = token(p);
    if (!t) throw new Error(`${p.id}: kalıcı token yok; işçi temiz bir ortamda açılır, /login'i göremez (önce: coban token set ${p.id})`);
    env.CLAUDE_CODE_OAUTH_TOKEN = t;
  }
  const m = model ?? p.model;
  // The user's own CLAUDE.md is part of how a worker behaves today: both arms get it.
  let talimat: string | undefined;
  const cfgDir = (p.env?.CLAUDE_CONFIG_DIR ?? '~/.claude').replace(/^~(?=\/|$)/, os.homedir());
  try { talimat = fs.readFileSync(path.join(cfgDir, 'CLAUDE.md'), 'utf8'); } catch {}
  const taban = env.ANTHROPIC_BASE_URL ? new URL(env.ANTHROPIC_BASE_URL) : undefined;
  return { ag: [taban ? yerCoz(`${taban.hostname}:${taban.port || (taban.protocol === 'http:' ? 80 : 443)}`) : yerCoz('api.anthropic.com')], ad: `${p.id}${m ? ` · ${m}` : ''}`, talimat,
    komut: [p.cmd.trim().split(/\s+/)[0].replace(/^~(?=\/)/, os.homedir()), '-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--permission-mode', 'dontAsk',
      '--allowedTools', 'Bash,Read,Edit,Write,Glob,Grep,NotebookEdit,TodoWrite,Agent', ...(m ? ['--model', m] : [])],
    env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1' } };
}

export function istem(gorev: string, notlar: string): string {
  return `[coban eval] Bu klasör, görevin başladığı commit'ten açılmış tek kullanımlık bir klon. Remote yok, internet kapalı (paket kurulamaz); push, PR, yayın ve coban mesajı adımlarını atla. Görevde geçen eski mutlak yollar bu klasöre karşılık gelir. Kimseye soru sorma, işi burada bitir; sonra görevin doğrulama komutu çalışacak.
${notlar.trim() ? `\nNOTLAR VE KURALLAR:\n${notlar.trim()}\n` : ''}
GÖREV:
${gorev}
`;
}

const n0 = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
const kullanim = (u: any) => n0(u?.input_tokens) + n0(u?.output_tokens) + n0(u?.cache_creation_input_tokens) + n0(u?.cache_read_input_tokens);
// Running token count of one worker. The final per-model totals include subagents; the largest figure seen counts.
export class Sayac {
  mesaj = new Map<string, number>(); son = 0; bildirdi = false; usd?: number; hata?: string; bitti = false;
  satir(l: string) {
    let e: any;
    try { e = JSON.parse(l); } catch { return; }
    if (kullanim(e?.message?.usage) || kullanim(e?.usage)) this.bildirdi = true;
    if (e?.type === 'assistant' && e.message?.usage) {
      const id = String(e.message.id ?? this.mesaj.size);
      this.mesaj.set(id, Math.max(this.mesaj.get(id) ?? 0, kullanim(e.message.usage)));
    } else if (e?.type === 'result') {
      this.bitti = true;
      const model = Object.values((e.modelUsage ?? {}) as Record<string, any>).reduce((t: number, m) => t + n0(m?.inputTokens) + n0(m?.outputTokens) + n0(m?.cacheCreationInputTokens) + n0(m?.cacheReadInputTokens), 0);
      this.son = Math.max(this.son, kullanim(e.usage), model);
      if (typeof e.total_cost_usd === 'number') this.usd = e.total_cost_usd;
      if (e.is_error) this.hata = String(e.result ?? e.subtype ?? 'hata');
    }
  }
  get token() { let t = 0; for (const x of this.mesaj.values()) t += x; return Math.max(t, this.son); }
}

type Cikis = { code: number | null; out: string; ms: number; zamanAsimi: boolean; kesildi: boolean };
// Runs argv in the cage. The cage's supervisor ends only when everything the command started is dead: on timeout, on
// abort and once the command itself is over (a dev server it left behind).
function kos(k: Kafes, argv: string[], o: { cwd: string; env: Record<string, string>; girdi?: string; ms: number; sinyal?: AbortSignal; satir?: (l: string) => void }): Promise<Cikis> {
  return new Promise((resolve) => {
    const t0 = Date.now(), tam = kafesKomut(k, argv);
    let out = '', yarim = '', zamanAsimi = false, bitti = false;
    const c = spawn(tam[0], tam.slice(1), { cwd: o.cwd, env: o.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const oldur = () => { c.kill('SIGTERM'); };   // to the supervisor
    const son = (code: number | null) => {
      if (bitti) return;
      bitti = true;
      clearTimeout(timer);
      o.sinyal?.removeEventListener('abort', oldur);
      if (yarim) o.satir?.(yarim);
      resolve({ code, out: redact(tail(out, 15, 1500)), ms: Date.now() - t0, zamanAsimi, kesildi: !!o.sinyal?.aborted });
    };
    const timer = setTimeout(() => { zamanAsimi = true; oldur(); }, o.ms);
    const ekle = (s: string) => { out = (out + s).slice(-16_384); };
    c.stdout.setEncoding('utf8').on('data', (d: string) => {
      ekle(d);
      if (!o.satir) return;
      const ls = (yarim + d).split('\n');
      yarim = ls.pop()!;
      for (const l of ls) o.satir(l);
    });
    c.stderr.setEncoding('utf8').on('data', ekle);
    c.stdin.on('error', () => {});   // the worker may exit before reading it all
    c.stdin.end(o.girdi ?? '');
    c.on('error', (e) => { ekle(e.message); son(null); });
    c.on('close', (code) => son(code));
    if (o.sinyal?.aborted) oldur(); else o.sinyal?.addEventListener('abort', oldur);
  });
}

// ── one run ──
// gecti / kaldi count; hata (the worker could not work: login, limit, crash) and yarim (stopped) do not.
export type Kosu = { is: string; kol: Kol; tekrar: number; durum: 'gecti' | 'kaldi' | 'hata' | 'yarim'; neden?: string; token: number; usd?: number; ms: number };
export type OynatOpts = {
  isler: Is[]; isci: Isci; notlar: Record<Kol, string>; tekrar: number; tavan: number;
  enCokKosu?: number; enCokMs?: number;   // the other two ceilings; they hold for a worker that reports no usage too
  hazirla?: string;                 // run in every clone before the worker (npm ci); not measured
  hazirlaAg?: string[];             // hosts it may reach
  arac?: string[];                  // more readable toolchain directories
  isciMs?: number; verifyMs?: number;
  sinyal?: AbortSignal; log?: (m: string) => void;
};
export const EN_COK_KOSU = 40, EN_COK_DK = 480;
export const PAKET_AG = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'].map(yerCoz);
export type Sonuc = {
  kosular: Kosu[]; token: number; usd: number; tavan: number;
  durdu?: string;                   // why it ended early
  olculemez: { is: string; neden: string }[];
  basta: string[];                  // tasks whose verify already passes before any work: it only shows "nothing broke"
  bildirmeyen: number;              // runs whose worker reported no usage: the token ceiling cannot hold for them
  reddedilen: string[];             // hosts someone in the cage asked for and did not get
};

// The line of a failed command's output that says why: the last one naming an error, else the last one.
const sebep = (t: string) => { const ls = t.trim().split('\n').filter((l) => l.trim() && !l.startsWith('{')); return (ls.findLast((l) => /error|hata/i.test(l)) ?? ls.at(-1) ?? '').trim().slice(0, 200); };
const sh = (cmd: string) => ['/bin/sh', '-c', cmd];

// Why this machine cannot replay at all, or null.
export async function yalitimSorunu(): Promise<string | null> {
  const yok = destekYok();
  if (yok) return yok;
  const kok = kokAc(), v = await vekilAc();
  try { return await kafesDene({ kok, oku: aracDizinleri(), port: v.port }, temizOrtam(kok, v.port)); } finally { v.kapat(); await kokSil(kok); }
}

export async function oynat(o: OynatOpts): Promise<Sonuc> {
  const sorun = await yalitimSorunu();
  if (sorun) throw new Error(`bu makinede desteklenmiyor: ${sorun}`);
  const log = o.log ?? (() => {}), isciMs = o.isciMs ?? 60 * 60_000, verifyMs = o.verifyMs ?? 20 * 60_000, enCokKosu = o.enCokKosu ?? EN_COK_KOSU, enCokMs = o.enCokMs ?? EN_COK_DK * 60_000;
  const r: Sonuc = { kosular: [], token: 0, usd: 0, tavan: o.tavan, olculemez: [], basta: [], bildirmeyen: 0, reddedilen: [] };
  const oku = [...aracDizinleri(), ...(o.arac ?? []), ...(o.isci.oku ?? [])];
  const vekil = await vekilAc(), sure = new AbortController();
  const sureTimer = setTimeout(() => sure.abort(), enCokMs);
  const dis = AbortSignal.any([sure.signal, ...(o.sinyal ? [o.sinyal] : [])]);
  const nicin = () => (o.sinyal?.aborted ? 'kullanıcı durdurdu' : `toplam süre tavanı aşıldı (${dur(enCokMs)})`);

  // A fresh clone for `f`, removed whatever happens. The preparation's failure is returned, not thrown.
  const klonda = async <T>(i: Is, f: (x: { k: Kafes; cwd: string; klon: string; env: Record<string, string> }) => Promise<T>): Promise<T | { hazirlik: string }> => {
    const kok = kokAc();
    try {
      const k: Kafes = { kok, oku, port: vekil.port }, klon = path.join(kok, 'klon'), env = temizOrtam(kok, vekil.port);
      try { await klonla(i.repo, i.s.basSha, klon); } catch (e: any) { return { hazirlik: `klon açılamadı: ${redact(String(e.stderr || e.message)).trim().split('\n').pop()}` }; }
      const cwd = path.join(klon, i.s.alt ?? '.');
      if (!fs.existsSync(cwd)) return { hazirlik: `klasör başlangıç commit'inde yok: ${i.s.alt}` };
      if (o.hazirla) {
        vekil.izin(o.hazirlaAg ?? PAKET_AG);
        const h = await kos(k, sh(o.hazirla), { cwd, env, ms: verifyMs, sinyal: dis });
        if (h.code !== 0) return { hazirlik: h.kesildi ? 'kesildi' : `hazırlık komutu başarısız: ${sebep(h.out)}` };
      }
      vekil.izin([]);
      return await f({ k, cwd, klon, env });
    } finally { vekil.izin([]); await kokSil(kok); }
  };

  const birKosu = async (i: Is, kol: Kol, tekrar: number): Promise<Kosu> => {
    const taban = { is: i.s.is, kol, tekrar }, say = new Sayac(), tavanAsti = new AbortController();
    const sinyal = AbortSignal.any([dis, tavanAsti.signal]);
    let ms = 0;
    const s = await klonda(i, async ({ k, cwd, klon, env }): Promise<Kosu> => {
      const claudeDir = path.join(k.kok, 'claude');
      if (o.isci.talimat) fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), o.isci.talimat);
      // The worker needs its own model login; the shells it opens do not (bash reads BASH_ENV, zsh ~/.zshenv). Claude
      // Code's own scrub (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB) needs bubblewrap on Linux, so it is not used.
      const kabuk = path.join(k.kok, 'kabuk.sh');
      for (const f of [kabuk, path.join(env.HOME, '.zshenv')]) fs.writeFileSync(f, `unset BASH_ENV ${GIRIS.join(' ')}\n`);
      vekil.izin(o.isci.ag ?? []);
      const w = await kos(k, o.isci.komut, { cwd, girdi: istem(i.s.gorev, o.notlar[kol]), ms: isciMs, sinyal,
        env: { ...env, CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_CODE_TMPDIR: path.join(k.kok, 'tmp'), COBAN_AGENT: 'eval-isci', BASH_ENV: kabuk, ...o.isci.env },
        satir: (l) => { say.satir(l); if (r.token + say.token > o.tavan) tavanAsti.abort(); } });
      vekil.izin([]);
      ms = w.ms;
      if (!say.bildirdi) r.bildirmeyen++;
      const bitir = (durum: Kosu['durum'], neden?: string): Kosu => ({ ...taban, durum, ...(neden ? { neden } : {}), token: say.token, ...(say.usd !== undefined ? { usd: say.usd } : {}), ms });
      if (w.kesildi && !(say.bitti && w.code === 0)) return bitir('yarim', dis.aborted ? nicin() : 'token tavanı aşıldı');
      if (w.zamanAsimi) return bitir('kaldi', `işçi ${dur(isciMs)} içinde bitirmedi`);
      if (say.hata || w.code !== 0) return bitir('hata', sebep(redact(say.hata ?? w.out)) || `çıkış kodu ${w.code}`);
      // The worker controls the clone's git config by now: git runs in the cage as well.
      const d = await kos(k, sh(`test "$(git rev-parse HEAD)" = ${i.s.basSha} && test -z "$(git status --porcelain)"`), { cwd: klon, env, ms: 60_000 });
      if (d.code === 0) return bitir('kaldi', 'hiçbir şey değişmedi');
      const v = await kos(k, sh(i.s.verify!), { cwd, env, ms: verifyMs, sinyal: dis });
      if (v.kesildi) return bitir('yarim', nicin());
      return v.code === 0 ? bitir('gecti') : bitir('kaldi', v.zamanAsimi ? 'verify zaman aşımı' : `verify: ${tail(v.out, 1, 160)}`);
    });
    return 'hazirlik' in s ? { ...taban, durum: dis.aborted ? 'yarim' : 'hata', neden: dis.aborted ? nicin() : s.hazirlik, token: say.token, ms } : s;
  };

  try {
    // Before any token is spent: can the task be prepared here at all, and does its verify already pass untouched?
    const isler: Is[] = [];
    for (const i of o.isler) {
      if (dis.aborted) break;
      log(`hazırlık: ${i.s.is}`);
      const v = await klonda(i, (x) => kos(x.k, sh(i.s.verify!), { cwd: x.cwd, env: x.env, ms: verifyMs, sinyal: dis }));
      if (dis.aborted) break;
      if ('hazirlik' in v) { r.olculemez.push({ is: i.s.is, neden: v.hazirlik }); continue; }
      if (v.code === 0) r.basta.push(i.s.is);
      isler.push(i);
    }

    // Pairs run back to back, the first arm alternating: an early stop still leaves complete pairs, and a slow hour or
    // a warm cache does not favour one arm.
    let no = 0, hata = 0;
    dis: for (let t = 1; t <= o.tekrar; t++) for (const [gi, i] of isler.entries()) for (const kol of (t + gi) % 2 ? KOLLAR : [...KOLLAR].reverse()) {
      if (dis.aborted) break dis;
      if (r.token >= o.tavan) { r.durdu = 'token tavanı aşıldı'; break dis; }
      if (no >= enCokKosu) { r.durdu = `koşu tavanı doldu (${enCokKosu})`; break dis; }
      log(`[${++no}/${Math.min(enCokKosu, isler.length * 2 * o.tekrar)}] ${i.s.is} · ${kol} · tekrar ${t} (${fmtTokens(r.token)}/${fmtTokens(o.tavan)} token)`);
      const x = await birKosu(i, kol, t);
      r.kosular.push(x);
      r.token += x.token; r.usd += x.usd ?? 0;
      log(`      ${DURUM[x.durum]}${x.neden ? ` (${tekSatir(x.neden)})` : ''} · ${fmtTokens(x.token)} token · ${dur(x.ms)}`);
      if (x.durum === 'yarim') { r.durdu = x.neden; break dis; }
      if (r.bildirmeyen === 1 && x.durum !== 'hata' && !x.token) log('      işçi kullanım bildirmiyor: token tavanı işlemez, süre ve koşu tavanı geçerli');
      hata = x.durum === 'hata' ? hata + 1 : 0;
      if (hata >= ART_ARDA_HATA) { r.durdu = `işçi art arda ${hata} kez çalışamadı: ${x.neden}`; break dis; }
    }
    if (dis.aborted) r.durdu ??= nicin();
  } finally { clearTimeout(sureTimer); r.reddedilen = [...vekil.reddedilen]; vekil.kapat(); }
  return r;
}

// ── comparison ──
// Exact stratified permutation test: if the arms were equal, which of a task's runs carried which label would be
// chance (hypergeometric per task). Two-sided p of a difference at least this large. It speaks about these tasks only.
export function gecmeTesti(rows: { a: number; b: number; n: number }[]): number {
  const C = (n: number, k: number) => { let c = 1; for (let i = 0; i < k; i++) c = (c * (n - i)) / (i + 1); return c; };
  let dag = new Map<number, number>([[0, 1]]), gozlenen = 0;
  for (const { a, b, n } of rows) {
    const k = a + b, yeni = new Map<number, number>();
    gozlenen += b - a;
    for (let x = Math.max(0, k - n); x <= Math.min(n, k); x++) {
      const p = (C(n, x) * C(n, k - x)) / C(2 * n, k);   // x = passes of B
      for (const [d, q] of dag) yeni.set(d + 2 * x - k, (yeni.get(d + 2 * x - k) ?? 0) + p * q);
    }
    dag = yeni;
  }
  let p = 0;
  for (const [d, q] of dag) if (Math.abs(d) >= Math.abs(gozlenen)) p += q;
  return Math.min(1, p);
}
// Sign-flip test on the log ratios of pairs: exact up to 2^16 flips, a fixed-seed sample above.
export function oranTesti(ds: number[]): number {
  const n = ds.length, hedef = Math.abs(ds.reduce((s, d) => s + d, 0)) - 1e-9;
  if (!n) return 1;
  const tam = n <= 16, N = tam ? 2 ** n : 50_000;
  let say = 0, r = 1;
  const isaret = (i: number, j: number) => { if (tam) return (i >> j) & 1; r = (Math.imul(r, 1664525) + 1013904223) >>> 0; return r >>> 31; };
  for (let i = 0; i < N; i++) { let s = 0; for (let j = 0; j < n; j++) s += isaret(i, j) ? ds[j] : -ds[j]; if (Math.abs(s) >= hedef) say++; }
  return tam ? say / N : (say + 1) / (N + 1);
}

export type Olcu = { a: number; b: number; oran: number; p: number };   // medians of the arms, geometric mean of B/A
export type Rapor = {
  cift: number;                                                        // complete pairs: the only runs compared
  hata: Record<Kol, { n: number; nedenler: string[] }>;                // worker errors per arm
  ikiGecen: number;                                                    // pairs where both arms passed: the only ones compared by token and time
  kol: Record<Kol, { gecti: number; kaldi: number; token: number; ms: number }>;
  gorevler: { is: string; n: number; a: number; b: number; token?: number; ms?: number; neden: string[] }[];   // token/ms: B/A
  p: number; karar: 'b_iyi' | 'a_iyi' | 'fark_yok' | 'belirsiz';   // belirsiz: the verdict changes if worker errors count as failures
  token?: Olcu; ms?: Olcu; disarida: number;
};
export function karsilastir(s: Pick<Sonuc, 'kosular'>): Rapor {
  const sayilir = (k: Kosu) => k.durum === 'gecti' || k.durum === 'kaldi';
  const ciftler = s.kosular.filter((k) => k.kol === 'A' && sayilir(k)).flatMap((a) => {
    const b = s.kosular.find((k) => k.kol === 'B' && k.is === a.is && k.tekrar === a.tekrar && sayilir(k));
    return b ? [{ a, b }] : [];
  });
  const kol = (al: (c: { a: Kosu; b: Kosu }) => Kosu) => {
    const xs = ciftler.map(al), gecti = xs.filter((k) => k.durum === 'gecti').length;
    return { gecti, kaldi: xs.length - gecti, token: xs.reduce((t, k) => t + k.token, 0), ms: xs.reduce((t, k) => t + k.ms, 0) };
  };
  // Giving up early is cheap: only pairs in which both arms did the job say anything about cost.
  const gecen = (cs: typeof ciftler) => cs.filter((c) => c.a.durum === 'gecti' && c.b.durum === 'gecti');
  const olcu = (cs: typeof ciftler, al: (k: Kosu) => number): Olcu | undefined => {
    const v = gecen(cs).filter((c) => al(c.a) > 0 && al(c.b) > 0), ds = v.map((c) => Math.log(al(c.b) / al(c.a)));
    return v.length ? { a: medyan(v.map((c) => al(c.a))), b: medyan(v.map((c) => al(c.b))), oran: Math.exp(ds.reduce((t, d) => t + d, 0) / ds.length), p: oranTesti(ds) } : undefined;
  };
  const gorevler = [...new Set(ciftler.map((c) => c.a.is))].map((is) => {
    const cs = ciftler.filter((c) => c.a.is === is), g = (k: Kosu) => (k.durum === 'gecti' ? 1 : 0);
    return { is, n: cs.length, a: cs.reduce((t, c) => t + g(c.a), 0), b: cs.reduce((t, c) => t + g(c.b), 0), token: olcu(cs, (k) => k.token)?.oran, ms: olcu(cs, (k) => k.ms)?.oran,
      neden: cs.flatMap((c) => [c.a, c.b]).filter((k) => k.neden).map((k) => `${k.kol}: ${k.neden}`) };
  });
  const A = kol((c) => c.a), B = kol((c) => c.b), p = gecmeTesti(gorevler);
  const karar = (rows: { a: number; b: number; n: number }[]) => { const f = rows.reduce((t, g) => t + g.b - g.a, 0); return !f || gecmeTesti(rows) > ANLAMLI ? 'fark_yok' as const : f > 0 ? 'b_iyi' as const : 'a_iyi' as const; };
  // The same comparison with worker errors counted as failures: a rule that breaks the worker must not look harmless.
  const hatali = new Map<string, { a: number; b: number; n: number }>();
  for (const a of s.kosular.filter((k) => k.kol === 'A' && k.durum !== 'yarim')) {
    const b = s.kosular.find((k) => k.kol === 'B' && k.is === a.is && k.tekrar === a.tekrar && k.durum !== 'yarim');
    if (!b) continue;
    const g = hatali.get(a.is) ?? { a: 0, b: 0, n: 0 };
    hatali.set(a.is, { a: g.a + (a.durum === 'gecti' ? 1 : 0), b: g.b + (b.durum === 'gecti' ? 1 : 0), n: g.n + 1 });
  }
  const k1 = karar(gorevler), k2 = karar([...hatali.values()]);
  const hata = (x: Kol) => { const h = s.kosular.filter((k) => k.kol === x && k.durum === 'hata'); return { n: h.length, nedenler: [...new Set(h.map((k) => k.neden ?? '?'))] }; };
  return { cift: ciftler.length, hata: { A: hata('A'), B: hata('B') }, ikiGecen: gecen(ciftler).length, kol: { A, B }, gorevler, p, karar: k1 === k2 ? k1 : 'belirsiz',
    token: olcu(ciftler, (k) => k.token), ms: olcu(ciftler, (k) => k.ms), disarida: s.kosular.length - 2 * ciftler.length };
}

const DURUM: Record<Kosu['durum'], string> = { gecti: 'geçti', kaldi: 'kaldı', hata: 'işçi hatası', yarim: 'yarım' };
// Texts from the set and from workers go to the user's terminal: one line, no control characters.
const tekSatir = (s: string, n = 160) => { const t = s.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const yuzde = (oran?: number) => { if (oran === undefined) return '-'; const y = Math.round((oran - 1) * 100); return `${y > 0 ? '+' : ''}${y}%`; };
const pYaz = (p: number) => (p < 0.001 ? 'p<0.001' : `p=${p.toFixed(p < 0.1 ? 3 : 2)}`);

export function raporMetin(s: Sonuc, r: Rapor, gorevAdi: (is: string) => string = (x) => x): string {
  const out: string[] = [], satir = (xs: (string | number)[]) => xs.map((x, i) => (i ? String(x).padStart(11) : String(x).padEnd(16))).join(' ');
  if (s.durdu) out.push(`ERKEN DURDU: ${tekSatir(s.durdu)}`, '');
  if (r.cift) {
    out.push(satir(['kol', 'geçen', 'kalan', 'işçi hatası', 'token', 'süre']));
    for (const k of KOLLAR) out.push(satir([k === 'A' ? 'A (bugünkü)' : 'B (aday)', r.kol[k].gecti, r.kol[k].kaldi, r.hata[k].n, fmtTokens(r.kol[k].token), dur(r.kol[k].ms)]));
    out.push('', satir(['görev (geçen)', 'A', 'B', 'token', 'süre']));
    for (const g of r.gorevler) {
      out.push(satir([g.is.slice(-8), `${g.a}/${g.n}`, `${g.b}/${g.n}`, yuzde(g.token), yuzde(g.ms)]) + `  ${tekSatir(gorevAdi(g.is), 50)}${s.basta.includes(g.is) ? ' [*]' : ''}`);
      for (const n of g.neden.slice(0, 4)) out.push(`    ${tekSatir(n, 140)}`);
    }
    out.push('', `${r.cift} çift karşılaştırıldı (görev × tekrar); görev satırındaki token ve süre: iki kolun da geçtiği çiftlerde B'nin A'ya göre farkı.`);
  }
  for (const k of KOLLAR) if (r.hata[k].n) out.push(`${k} kolunda işçi hatası: ${r.hata[k].n} koşu · ${r.hata[k].nedenler.slice(0, 3).map((x) => tekSatir(x, 100)).join(' | ')}`);
  if (r.disarida) out.push(`Karşılaştırmaya girmeyen koşu: ${r.disarida} (işçi hatası, yarım ya da eşi eksik).`);
  if (s.basta.length) out.push(`[*] ${s.basta.length} görevde doğrulama, işe başlamadan da geçiyor: orada "geçti" yalnız "bozmadı" demektir.`);
  for (const x of s.olculemez) out.push(`ölçülemez: ${x.is.slice(-8)} · ${tekSatir(x.neden)}`);
  if (s.bildirmeyen) out.push(`${s.bildirmeyen} koşuda işçi kullanım bildirmedi: token sayıları eksik, token tavanı işlemedi.`);
  if (s.reddedilen.length) out.push(`Kapalı ağa istek: ${tekSatir(s.reddedilen.slice(0, 8).join(', '))}`);
  out.push(`Harcanan: ${fmtTokens(s.token)} token${s.usd ? ` · ${fmtUsd(s.usd)}` : ''} (tavan ${fmtTokens(s.tavan)}).`, '');
  const fark = `geçen A ${r.kol.A.gecti}/${r.cift}, B ${r.kol.B.gecti}/${r.cift}; ${pYaz(r.p)}`;
  const esitsiz = r.hata.A.n !== r.hata.B.n;
  if (!r.cift) out.push('SONUÇ: ölçülemedi (tamamlanan çift yok).');
  else if (r.karar === 'belirsiz') out.push(`SONUÇ: karar verilemedi (${fark}). İşçi hataları başarısız sayılırsa sonuç değişiyor (hata A ${r.hata.A.n}, B ${r.hata.B.n}).`);
  else if (r.karar === 'fark_yok') out.push(`SONUÇ: fark gösterilemedi (${fark}). ${r.kol.A.gecti === r.kol.B.gecti ? esitsiz ? 'Karşılaştırılan çiftlerde geçme eşit.' : 'İki kol eşit sayıda geçti.' : 'Bu kadar fark şansla da çıkar; daha çok görev (--en-cok-gorev) ya da tekrar (--tekrar) gerekir.'}`);
  else out.push(`SONUÇ: ${r.karar === 'b_iyi' ? 'B (aday) daha iyi' : 'A (bugünkü) daha iyi, aday kötüleştirdi'} (${fark}). Yalnız bu görevler için geçerli.`);
  if (r.cift && esitsiz) out.push(`  DİKKAT: işçi hatası kollara eşit dağılmadı (A ${r.hata.A.n}, B ${r.hata.B.n}); ${r.hata.B.n > r.hata.A.n ? 'aday kural işçiyi bozuyor olabilir' : 'karşılaştırma eksik'}.`);
  if (r.cift && !r.ikiGecen) out.push('  token/süre: kıyaslanmadı (iki kolun da geçtiği çift yok).');
  for (const [ad, m, yaz] of [['token', r.token, fmtTokens], ['süre', r.ms, dur]] as const) {
    if (m) out.push(`  ${ad}: B ${yuzde(m.oran)} (ortanca ${yaz(Math.round(m.a))} → ${yaz(Math.round(m.b))}; ${pYaz(m.p)})${m.p > ANLAMLI ? ', fark gösterilemedi' : ''}; iki kolun da geçtiği ${r.ikiGecen} çiftte`);
  }
  return out.join('\n');
}

// ── the command ──
export const OYNAT_KULLANIM = `kullanım: coban eval oynat <set|son> --aday <dosya> [--repo dizin,dizin] [--tekrar 1] [--en-cok-gorev ${EN_COK_GOREV}] [--en-cok-token N] [--hazirla "npm ci"]
       [--profil id] [--model m] [--yalniz-aday] [--notlar dosya] [--sure-dk 60] [--en-cok-kosu ${EN_COK_KOSU}] [--en-cok-dk ${EN_COK_DK}]
       [--hazirla-ag alan,alan] [--arac dizin,dizin] [--isci "<komut>" [--ag alan,alan]]`;

// Only a person at a terminal starts a replay. A process of the same user can fake all of this (its own pty, a parent
// chain that is broken on purpose): it stops scripts, pipes and an agent that merely unsets its variables, not intent.
export function kullaniciDegil(o: { env?: NodeJS.ProcessEnv; tty?: boolean; ppid?: number } = {}): string | null {
  const env = o.env ?? process.env, isim = (s: string) => /(^|\0)COBAN_(TOKEN|AGENT)=/.test(s);
  if ('COBAN_TOKEN' in env || 'COBAN_AGENT' in env) return 'coban eval yalnız kullanıcıdan (agent içinden değil)';
  for (let pid = o.ppid ?? process.ppid, i = 0; pid > 1 && i < 64; i++) {   // `env -u COBAN_AGENT …` still has the agent above it
    try {
      if (isim(fs.readFileSync(`/proc/${pid}/environ`, 'utf8'))) return 'coban eval yalnız kullanıcıdan (üst süreç bir coban agent\'ı)';
    } catch {}
    try { pid = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[1]); } catch { break; }
  }
  return (o.tty ?? (!!process.stdin.isTTY && !!process.stderr.isTTY)) ? null : 'coban eval oynat bir terminalden başlatılmalı (borudan ya da betikten değil)';
}

function onayAl(soru: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let cevap = false;
    rl.on('close', () => resolve(cevap));   // end of input: no
    rl.on('SIGINT', () => rl.close());
    rl.question(soru, (c) => { cevap = /^(e|evet)$/i.test(c.trim()); rl.close(); });
  });
}

export async function oynatCli(pos: string[], flags: Record<string, string | true>, cfg: Config, print: (r: unknown, text: () => string) => void): Promise<void> {
  const kullanim = (m: string): never => { console.error(`${m}\n${OYNAT_KULLANIM}`); process.exit(2); };
  const metin = (k: string) => (flags[k] === undefined ? undefined : typeof flags[k] === 'string' ? (flags[k] as string) : kullanim(`--${k} bir değer ister`));
  const sayi = (k: string, d: number | undefined) => {
    const v = metin(k) === undefined ? d : Number(metin(k));
    if (v !== undefined && (!Number.isSafeInteger(v) || v < 1)) kullanim(`--${k} en az 1 olan bir tam sayı olmalı`);
    return v;
  };
  if (!pos[0]) kullanim('eval seti verilmedi');
  const adayDosya = metin('aday') ?? kullanim('--aday <dosya> gerekli (denenecek kural/talimat)');
  const tekrar = sayi('tekrar', 1)!, enCok = sayi('en-cok-gorev', EN_COK_GOREV)!, isciMs = sayi('sure-dk', 60)! * 60_000;
  const dir = setYolu(pos[0]), satirlar = setOku(dir);
  const aday = fs.readFileSync(path.resolve(adayDosya), 'utf8').trim();
  if (!aday) throw new Error(`aday dosyası boş: ${adayDosya}`);
  const notDosya = metin('notlar');
  const bugun = notDosya ? fs.readFileSync(path.resolve(notDosya), 'utf8').trim() : orkestraNotlari();
  const yalniz = flags['yalniz-aday'] === true;
  const notlar = { A: bugun, B: yalniz || !bugun ? aday : `${bugun}\n\n${aday}` };
  if (notlar.A === notlar.B) throw new Error('aday, bugünkü notlarla aynı: karşılaştıracak bir şey yok');

  const liste = (k: string) => (metin(k) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (metin('ag') && !metin('isci')) kullanim('--ag yalnız --isci ile (Claude işçisi yalnız kendi API adresine çıkar)');
  const arac = liste('arac').map((d) => fs.realpathSync(path.resolve(d)));
  const hazirlaAg = metin('hazirla-ag') === undefined ? PAKET_AG : liste('hazirla-ag').map(yerCoz);
  const enCokKosu = sayi('en-cok-kosu', EN_COK_KOSU)!, enCokMs = sayi('en-cok-dk', EN_COK_DK)! * 60_000;
  const komut = metin('isci'), profil = metin('profil'), model = metin('model');
  let isci: Isci;
  if (komut) isci = { ad: `özel işçi: ${tekSatir(komut, 60)}`, komut: sh(komut), env: {}, ag: liste('ag').map(yerCoz), oku: komut.split(/[\s"']+/).filter((x) => path.isAbsolute(x) && fs.existsSync(x) && fs.statSync(x).isFile()) };
  else {
    const claudelar = cfg.profiles.filter(isClaudeCmd);
    const p = profil ? cfg.profiles.find((x) => x.id === profil) : claudelar.find((x) => x.env?.ANTHROPIC_API_KEY || x.env?.CLAUDE_CODE_OAUTH_TOKEN || readClaudeToken(x)) ?? claudelar[0];
    if (!p) throw new Error(profil ? `profil yok: ${profil}` : 'Claude profili yok (başka bir işçi için --isci "<komut>")');
    if (!isClaudeCmd(p)) throw new Error(`${p.id}: başsız koşu yalnız Claude profilleriyle (başkası için --isci "<komut>")`);
    isci = claudeIsci(p, model);
  }

  const repolar = await Promise.all((metin('repo') ?? process.cwd()).split(',').map((x) => x.trim()).filter(Boolean).map((x) => repoYollari(path.resolve(x))));
  const s = await sec(satirlar, repolar, enCok, cfg);
  const say = new Map<string, number>();
  for (const x of s.olculemez) say.set(x.neden, (say.get(x.neden) ?? 0) + 1);
  const disi = [...say].map(([k, v]) => `${v} ${tekSatir(k)}`).join(', ');
  if (!satirlar.length) throw new Error('set boş. 500 karakterden uzun görevlerin metni yalnız config `"olay": { "gorevMetni": "tam" }` iken saklanır; açıldıktan sonra biten görevler sete girebilir');
  if (!s.secilen.length) throw new Error(`ölçülebilir görev yok${disi ? ` (ölçülemez: ${disi})` : ''}`);
  const t = tahmin(s.secilen.map((x) => x.s), satirlar, tekrar);
  const tavan = sayi('en-cok-token', t.token ? Math.ceil(t.token * 1.5) : undefined);
  if (!tavan) throw new Error('sette geçmiş token kaydı yok, tahmin yapılamıyor: --en-cok-token <N> ver');

  const sorun = await yalitimSorunu();
  if (sorun) throw new Error(`bu makinede desteklenmiyor: ${sorun}`);
  const hazirla = metin('hazirla');
  console.error([
    `set: ${dir}`,
    `kol A: ${bugun ? `bugünkü notlar (${notDosya ?? notlarYolu()}, ${Buffer.byteLength(bugun)} bayt)` : 'bugünkü notlar (boş)'}`,
    `kol B: ${yalniz || !bugun ? 'yalnız aday' : 'bugünkü notlar + aday'} (${adayDosya}, ${Buffer.byteLength(aday)} bayt)`,
    `işçi: ${isci.ad} (iki kolda aynı)`,
    'görevler:', ...s.secilen.map((x) => `  ${x.s.is.slice(-8)} [${path.basename(x.repo)}] ${tekSatir(x.s.gorev, 60)}  ⟶ ${tekSatir(x.s.verify!, 60)}`),
    ...(s.fazla ? [`  (+${s.fazla} ölçülebilir görev daha var: --en-cok-gorev)`] : []),
    ...(disi ? [`ölçülemez: ${disi}`] : []),
    ...(arac.length ? [`ayrıca okunabilir: ${tekSatir(arac.join(', '))}`] : []),
    ...(hazirla ? [`her klonda önce: ${tekSatir(hazirla)}`] : []),
    `${s.secilen.length} görev × 2 kol × ${tekrar} tekrar = ${t.kosu} koşu${t.kosu > enCokKosu ? ` (en çok ${enCokKosu} koşulur: --en-cok-kosu)` : ''}; toplam en çok ${dur(enCokMs)}`,
    `ağ: işçi → ${isci.ag?.join(', ') || 'kapalı'}${hazirla ? ` · hazırlık → ${hazirlaAg.join(', ') || 'kapalı'}` : ''} · verify → kapalı`,
    ...(komut ? ['uyarı: özel işçi kullanım bildirmezse token tavanı işlemez; süre ve koşu tavanı geçerlidir'] : []),
    `tahmin (bu görevlerin geçmiş maliyetinden): ${t.token ? `~${fmtTokens(t.token)} token` : 'token bilinmiyor'}${t.usd ? ` · ~${fmtUsd(t.usd)}` : ''}${t.ms ? ` · ~${dur(t.ms)}` : ''}; tavan ${fmtTokens(tavan)} token${t.token && tavan < t.token ? ' (tahminin altında: erken durabilir)' : ''}`,
  ].join('\n'));
  if (!(await onayAl('Başlasın mı? [e/H] '))) { console.error('iptal: hiçbir şey koşulmadı'); process.exit(1); }

  const dur1 = new AbortController(), kes = () => { console.error('durduruluyor: işçi kapatılıp klon siliniyor…'); dur1.abort(); };
  for (const x of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(x, kes);
  const sonuc = await oynat({ isler: s.secilen, isci, notlar, tekrar, tavan, enCokKosu, enCokMs, hazirla, hazirlaAg, arac, isciMs, sinyal: dur1.signal, log: (m) => console.error(m) });
  const rapor = karsilastir(sonuc);
  const ad = new Map(s.secilen.map((x) => [x.s.is, x.s.gorev]));
  print({ set: dir, isci: isci.ad, adaySha: crypto.createHash('sha256').update(aday).digest('hex'), tekrar, ...sonuc, olculemez: [...s.olculemez, ...sonuc.olculemez], rapor },
    () => raporMetin(sonuc, rapor, (is) => ad.get(is) ?? is));
  if (!rapor.cift) process.exitCode = 1;
}
