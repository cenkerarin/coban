// `coban doctor`: environment checks that run without the TUI and without touching the hub (never writes files).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CONFIG_PATH, geceAyar, orkCwd, orkUsers, retroOto, retroUyarilari, sabahAyar, SOCK, telegramUsers, yoneticiler } from './config.ts';
import { claudeTokenName, hasSecret, readSecret, secretBackend, secretsDir, secretWrittenAt, setupHint, type Exec } from './secrets.ts';
import { readToken, type TokenRead } from './usage-fetch.ts';
import type { Profile } from './config.ts';
import { geceSorunlari } from './gece.ts';
import { SECRET_NAME } from './telegram.ts';

export type Check = { name: string; status: 'ok' | 'warn' | 'fail'; msg: string; hint?: string };
export type DoctorOpts = { configPath?: string; sock?: string; env?: NodeJS.ProcessEnv; nodeVersion?: string; exec?: Exec;
  now?: number; readCreds?: (p: Profile, now: number) => Promise<TokenRead> };   // tests: the stored /login, without the Keychain

// A setup-token token lasts a year: warn a month before.
const TOKEN_OLD_MS = 335 * 86_400_000;

const expand = (v: string) => v.replace(/^~(?=\/|$)/, os.homedir());

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  if (bin.includes('/')) return fs.existsSync(expand(bin));
  return (env.PATH ?? '').split(path.delimiter).some((d) => {
    if (!d) return false;
    try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch { return false; }
  });
}

function probeSocket(sock: string): Promise<'live' | 'stale' | 'absent'> {
  return new Promise((resolve) => {
    if (!fs.existsSync(sock)) return resolve('absent');
    const s = net.connect(sock);
    const done = (r: 'live' | 'stale') => { s.destroy(); resolve(r); };
    const t = setTimeout(() => done('stale'), 1500);
    s.on('connect', () => { clearTimeout(t); done('live'); });
    s.on('error', () => { clearTimeout(t); done('stale'); });
  });
}

export async function runDoctor(opts: DoctorOpts = {}): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? CONFIG_PATH;
  const out: Check[] = [];
  const add = (name: string, status: Check['status'], msg: string, hint?: string) => out.push({ name, status, msg, hint });

  const nodeV = opts.nodeVersion ?? process.versions.node;
  if (Number(nodeV.split('.')[0]) >= 24) add('node', 'ok', `Node ${nodeV}`);
  else add('node', 'fail', `Node ${nodeV} (>=24 gerekli)`, 'Node 24 veya üstünü kur');

  const git = spawnSync('git', ['--version'], { encoding: 'utf8', env });
  if (!git.error && git.status === 0) add('git', 'ok', git.stdout.trim());
  else add('git', 'warn', 'git bulunamadı', 'yalnızca spawn --worktree için gerekli; git kur');

  let cfg: any;
  if (!fs.existsSync(configPath)) {
    add('config', 'warn', `config yok (${configPath})`, 'ilk `coban` açılışında otomatik oluşur');
  } else {
    try {
      cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const problems: string[] = [];
      if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.profiles) || !cfg.profiles.length) problems.push('profiles boş/eksik');
      else {
        const seen = new Set<string>();
        cfg.profiles.forEach((p: any, i: number) => {
          if (!p || typeof p.id !== 'string' || typeof p.title !== 'string' || typeof p.cmd !== 'string') problems.push(`profiles[${i}]: id/title/cmd string olmalı`);
          else if (seen.has(p.id)) problems.push(`yinelenen profil id: ${p.id}`);
          else seen.add(p.id);
        });
        if (typeof cfg.orchestrator !== 'string' || !seen.has(cfg.orchestrator)) problems.push(`orchestrator "${cfg.orchestrator}" profillerde yok`);
      }
      if (problems.length) { add('config', 'fail', `${configPath}: ${problems.join('; ')}`, 'dosyayı düzelt veya silip coban\'ın yeniden üretmesini sağla'); cfg = undefined; }
      else add('config', 'ok', `${configPath} geçerli (${cfg.profiles.length} profil)`);
    } catch (e: any) {
      add('config', 'fail', `${configPath}: JSON okunamadı (${e.message})`, 'dosyayı düzelt veya sil');
      cfg = undefined;
    }
  }

  for (const p of cfg?.profiles ?? []) {
    const bin = String(p.cmd).trim().split(/\s+/)[0];
    if (onPath(bin, env)) add(`profil ${p.id}`, 'ok', `${bin} PATH'te`);
    else add(`profil ${p.id}`, 'fail', `${bin} PATH'te yok`, `${bin} kur veya profili config'ten çıkar`);
    if (bin === 'claude') {
      const hasToken = await claudeTokenCheck(p, env, opts, add);
      if (hasToken) { add(`profil ${p.id} giriş`, 'ok', 'kalıcı token kullanılıyor (/login gerekmez)'); continue; }
      const raw = p.env?.CLAUDE_CONFIG_DIR;
      if (!raw) { add(`profil ${p.id} giriş`, 'warn', 'CLAUDE_CONFIG_DIR tanımsız (varsayılan ~/.claude kullanılır)', 'ayrı hesap için env.CLAUDE_CONFIG_DIR ekle; `coban account add`'); continue; }
      const dir = expand(raw);
      let entries: string[] = [];
      try { entries = fs.readdirSync(dir); } catch {}
      if (entries.length) add(`profil ${p.id} giriş`, 'ok', `${dir} dolu (giriş izi var)`);
      else add(`profil ${p.id} giriş`, 'warn', `${dir} yok/boş: giriş yapılmamış olabilir`, `CLAUDE_CONFIG_DIR=${dir} claude ile giriş yap`);
    }
  }

  // runAs users (workers as another OS user): the worker socket they need, and the wrapper's programs.
  for (const u of Array.isArray(cfg?.telegram?.users) ? cfg.telegram.users : []) {
    if (!u || typeof u.runAs !== 'string' || !u.runAs.trim()) continue;
    const name = `runAs ${u.ad}`;
    if (typeof cfg.workerSocket?.path !== 'string' || !cfg.workerSocket.path) {
      add(name, 'fail', 'workerSocket tanımsız: bu kullanıcının işi başlatılamaz', 'config\'e "workerSocket": { "path": …, "group": … } ekle');
      continue;
    }
    const words: string[] = u.runAs.trim().split(/\s+/);
    const bad = [words[0], ...words.slice(1).filter((w) => w.startsWith('/'))].filter((w) => {
      if (!w.includes('/')) return !onPath(w, env);
      try { fs.accessSync(expand(w), fs.constants.X_OK); return !fs.statSync(expand(w)).isFile(); } catch { return true; }
    });
    if (bad.length) add(name, 'fail', `sarmalayıcı çalıştırılamaz: ${bad.join(', ')}`, 'yolu ve çalıştırma iznini kontrol et');
    else add(name, 'ok', `${words[words.length - 1]} çalıştırılabilir; işçi soketi ${cfg.workerSocket.path}`);
  }

  // People with an orchestrator of their own: a profile they may use, and a directory to start it in.
  for (const u of orkUsers(cfg)) {
    const pid = u.orchestrator.trim(), problems: string[] = [];
    if (!cfg.profiles.some((p: Profile) => p.id === pid)) problems.push(`profil "${pid}" yok`);
    else if (u.profiller && !u.profiller.includes(pid)) problems.push(`profil ${pid}, ${u.ad} için kapalı (profiller: ${u.profiller.join(', ')})`);
    try { orkCwd(cfg, u); } catch (e: any) { problems.push(e.message); }
    if (problems.length) add(`orkestratör ${u.ad}`, 'fail', problems.join('; '), 'telegram.users kaydındaki orchestrator / cwd / profiller alanlarını düzelt');
    else add(`orkestratör ${u.ad}`, 'ok', `profil ${pid}`);
  }

  if (orkUsers(cfg).length && !yoneticiler(cfg).length) add('telefon', 'warn', 'sahipsiz işlerin ve ana orkestratörün bildirimi kimseye gitmez', "telegram.users'ta bir kişiye \"rol\": \"kurucu\" ver");
  for (const u of telegramUsers(cfg)) if (u.enCokIsci !== undefined && !(Number.isInteger(u.enCokIsci) && u.enCokIsci >= 1)) add(`işçi sınırı ${u.ad}`, 'warn', `enCokIsci geçersiz (${JSON.stringify(u.enCokIsci)}); sınır uygulanmaz`, '1 ya da daha büyük bir tam sayı yaz');

  if (cfg?.gece !== undefined) {
    const a = geceAyar(cfg), sorun = geceSorunlari(cfg, a);
    if (!a && !sorun.length) add('gece vardiyası', 'ok', 'kapalı (gece.saat yok; saat ve dilim haftalık retro için)');
    else if (sorun.length) add('gece vardiyası', a ? 'warn' : 'fail', sorun.join('; '), 'config\'teki "gece" alanını düzelt (README: Gece vardiyası)');
    else add('gece vardiyası', 'ok', `her gece ${a!.saat}, özet ${a!.sabah}${a!.tz ? ` (${a!.tz})` : ' (sistem saati)'}, en çok ${a!.enCokIs} iş`);
  }

  if (retroOto(cfg)) {
    const gun = retroOto(cfg)!, sorun = retroUyarilari(cfg), s = sabahAyar(cfg);
    if (sorun.length) add('haftalık retro', gun === 'hatali' ? 'fail' : 'warn', sorun.join('; '), 'config\'teki "retro" alanını düzelt (README: Olay kaydı, retro, eval)');
    else add('haftalık retro', 'ok', `her hafta (${gun} gecesi), öneriler telefona ${s.sabah}${s.tz ? ` (${s.tz})` : ' (sistem saati)'}`);
  }

  // Secret backend, and whether the bot token is readable — only its state, never its value.
  const backend = secretBackend(env);
  const sdir = secretsDir(env);
  add('sır arka ucu', 'ok', `${backend} (${backend === 'keychain' ? 'login Keychain' : backend === 'env' ? 'COBAN_SECRET_*' : sdir})`);
  if (cfg?.telegram) {
    const r = await readSecret(SECRET_NAME, { env, exec: opts.exec });
    const hint = setupHint(SECRET_NAME, backend, sdir);
    if (r.value !== null) add('telegram token', 'ok', 'var');
    else if (r.why === 'perms') add('telegram token', 'fail', `izin yanlış (${SECRET_NAME}): izin 0400/0600 ve sahibi sen olmalı`, hint);
    else add('telegram token', 'warn', `yok (${backend}: ${SECRET_NAME})`, hint);
  }

  const sock = opts.sock ?? SOCK;
  const s = await probeSocket(sock);
  if (s === 'live') add('socket', 'ok', `coban çalışıyor (${sock})`);
  else if (s === 'absent') add('socket', 'ok', `coban açık değil (${sock} yok)`);
  else add('socket', 'warn', `bayat soket (${sock})`, `rm ${sock}`);
  return out;
}

// The profile's long-lived token (secret claude-token-<id>): its presence and age only, never its value. Without one,
// an expired stored /login gets the hint to set one up.
// Returns true when the profile has a stored long-lived token (then /login state does not matter).
async function claudeTokenCheck(p: Profile, env: NodeJS.ProcessEnv, opts: DoctorOpts, add: (n: string, s: Check['status'], m: string, h?: string) => void): Promise<boolean> {
  const name = claudeTokenName(p.id);
  if (!name) return false;
  const now = opts.now ?? Date.now();
  const setHint = `claude setup-token ile kalıcı token kur → coban token set ${p.id}`;
  if (await hasSecret(name, { env, exec: opts.exec })) {
    const at = await secretWrittenAt(name, { env, exec: opts.exec });
    const days = at === null ? null : Math.max(0, Math.floor((now - at) / 86_400_000));
    if (at !== null && now - at > TOKEN_OLD_MS) add(`profil ${p.id} token`, 'warn', `kalıcı token ${days} günlük (1 yılda biter)`, `yenile: ${setHint}`);
    else add(`profil ${p.id} token`, 'ok', `kalıcı token var${days === null ? '' : ` (${days} gün önce kuruldu)`}`);
    return true;
  }
  let r: TokenRead;
  try { r = await (opts.readCreds ?? ((q, n) => readToken(q, n, opts.exec)))(p, now); } catch { return false; }
  if (r.token === null && r.why === 'expired') add(`profil ${p.id} token`, 'warn', 'kalıcı token yok ve Claude girişinin süresi dolmuş', setHint);
  return false;
}

const ICON = { ok: '✓', warn: '!', fail: '✗' } as const;
export const formatDoctor = (checks: Check[]) =>
  checks.map((c) => `${ICON[c.status]} ${c.name}: ${c.msg}${c.hint && c.status !== 'ok' ? ` → ${c.hint}` : ''}`).join('\n');
export const doctorFailed = (checks: Check[]) => checks.some((c) => c.status === 'fail');
