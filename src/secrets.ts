// Secret backends. `keychain` (the macOS login Keychain, via `security`), `file` (one file per secret under a
// directory, refused unless it is a regular file of ours readable by nobody else) and `env` (COBAN_SECRET_<NAME>).
// No branch ever puts a value into an error, a log line or a return other than { value }.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import type { Profile } from './config.ts';

export type SecretBackend = 'keychain' | 'file' | 'env';
export type Exec = (cmd: string, args: string[]) => Promise<string>;
export type SecretRead = { value: string } | { value: null; why: 'missing' | 'perms' | 'invalid-name' };
export type SecretOpts = { backend?: SecretBackend; dir?: string; env?: NodeJS.ProcessEnv; exec?: Exec; uid?: number };

const BACKENDS: readonly SecretBackend[] = ['keychain', 'file', 'env'];

// COBAN_SECRETS picks the backend; without it macOS uses the Keychain and every other system the file backend.
export function secretBackend(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): SecretBackend {
  const v = env.COBAN_SECRETS as SecretBackend | undefined;
  if (v && BACKENDS.includes(v)) return v;
  return platform === 'darwin' ? 'keychain' : 'file';
}

export function secretsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.COBAN_SECRETS_DIR || path.join(os.homedir(), '.config', 'coban', 'secrets');
}

export const SECRET_NAME_RE = /^[a-z0-9._-]+(\/[a-z0-9._-]+)*$/;
const validName = (name: string) => SECRET_NAME_RE.test(name) && !name.split('/').some((s) => s === '.' || s === '..');

export const secretEnvVar = (name: string) => `COBAN_SECRET_${name.replace(/[/.-]/g, '_').toUpperCase()}`;

const defaultExec: Exec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 10_000 }, (e, stdout) => (e ? reject(e) : resolve(String(stdout))));
});

const MISSING = { value: null, why: 'missing' } as const;
const PERMS = { value: null, why: 'perms' } as const;
const got = (raw: string | undefined): SecretRead => { const v = (raw ?? '').trim(); return v ? { value: v } : MISSING; };

async function readFileSecret(file: string, uid: number | undefined): Promise<SecretRead> {
  let st: fs.Stats;
  try { st = await fs.promises.lstat(file); } catch { return MISSING; }
  if (!st.isFile()) return st.isSymbolicLink() ? PERMS : MISSING;
  // O_NOFOLLOW + fstat: the file checked is the file read, even if the path is swapped between lstat and open.
  let fh: fs.promises.FileHandle;
  try { fh = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (e: any) { return e?.code === 'ENOENT' ? MISSING : PERMS; }
  try {
    const s = await fh.stat();
    if (!s.isFile()) return PERMS;
    if (uid !== undefined && s.uid !== uid) return PERMS;
    if (s.mode & 0o077) return PERMS;
    return got(await fh.readFile('utf8'));
  } catch { return PERMS; }
  finally { await fh.close().catch(() => {}); }
}

export async function readSecret(name: string, o: SecretOpts = {}): Promise<SecretRead> {
  if (!validName(name)) return { value: null, why: 'invalid-name' };
  const env = o.env ?? process.env;
  const backend = o.backend ?? secretBackend(env);
  if (backend === 'env') return got(env[secretEnvVar(name)]);
  if (backend === 'file') return readFileSecret(path.join(o.dir ?? secretsDir(env), name), o.uid ?? process.getuid?.());
  try { return got(await (o.exec ?? defaultExec)('security', ['find-generic-password', '-s', name, '-w'])); }
  catch { return MISSING; }
}

// The command that stores the secret <name> for <backend>; it never contains a value (the user types or pipes it).
export function setupHint(name: string, backend: SecretBackend, dir?: string): string {
  if (backend === 'keychain') return `security add-generic-password -s ${name} -a coban -w`;
  if (backend === 'env') return `export ${secretEnvVar(name)}=…`;
  const file = path.join(dir ?? secretsDir(), name);
  return `install -d -m 0700 ${path.dirname(file)} && install -m 0400 /dev/stdin ${file}`;
}

// Words for a failed read, for feed lines and doctor (no value, only the reason).
export const whyText = (why: 'missing' | 'perms' | 'invalid-name') =>
  why === 'perms' ? 'izin yanlış: izin 0400/0600 ve sahibi sen olmalı' : why === 'invalid-name' ? 'geçersiz sır adı' : 'yok';

// ── writing and inspecting secrets (coban token set/ls/rm) ──
// A value is written only through stdin or a 0600 file, never through argv (a process list shows argv to everyone).
export type ExecIn = (cmd: string, args: string[], input: string) => Promise<string>;
export type WriteOpts = SecretOpts & { execIn?: ExecIn };
export type SecretWrite = { ok: true } | { ok: false; why: 'invalid-name' | 'invalid-value' | 'env-backend' | 'perms' | 'failed' };

// What a secret value may look like: one printable token (OAuth/bot tokens are). It is also what keeps the value safe
// inside a quoted `security -i` command line.
export const SECRET_VALUE_RE = /^[A-Za-z0-9._~+/=:-]{8,4096}$/;

const defaultExecIn: ExecIn = (cmd, args, input) => new Promise((resolve, reject) => {
  const c = execFile(cmd, args, { timeout: 10_000 }, (e, stdout) => (e ? reject(new Error('komut başarısız')) : resolve(String(stdout))));
  c.stdin?.end(input);
});

export async function writeSecret(name: string, value: string, o: WriteOpts = {}): Promise<SecretWrite> {
  if (!validName(name)) return { ok: false, why: 'invalid-name' };
  const v = value.trim();
  if (!SECRET_VALUE_RE.test(v)) return { ok: false, why: 'invalid-value' };
  const env = o.env ?? process.env;
  const backend = o.backend ?? secretBackend(env);
  if (backend === 'env') return { ok: false, why: 'env-backend' };
  if (backend === 'keychain') {
    // `security -i` reads its command from stdin: the value never appears in an argv. -U updates an existing item.
    try { await (o.execIn ?? defaultExecIn)('security', ['-i'], `add-generic-password -U -s "${name}" -a coban -w "${v}"\n`); return { ok: true }; }
    catch { return { ok: false, why: 'failed' }; }
  }
  const file = path.join(o.dir ?? secretsDir(env), name);
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try { if ((await fs.promises.lstat(file)).isDirectory()) return { ok: false, why: 'perms' }; } catch {}
    // O_EXCL + 0600 from the first byte; rename replaces the old file (or a symlink in its place) atomically.
    const fh = await fs.promises.open(tmpFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try { await fh.writeFile(v + '\n'); await fh.chmod(0o600); } finally { await fh.close(); }
    await fs.promises.rename(tmpFile, file);
    return { ok: true };
  } catch {
    await fs.promises.unlink(tmpFile).catch(() => {});
    return { ok: false, why: 'failed' };
  }
}

export async function deleteSecret(name: string, o: SecretOpts = {}): Promise<boolean> {
  if (!validName(name)) return false;
  const env = o.env ?? process.env;
  const backend = o.backend ?? secretBackend(env);
  if (backend === 'env') return false;
  if (backend === 'file') { try { await fs.promises.unlink(path.join(o.dir ?? secretsDir(env), name)); return true; } catch { return false; } }
  try { await (o.exec ?? defaultExec)('security', ['delete-generic-password', '-s', name, '-a', 'coban']); return true; } catch { return false; }
}

// When the secret was last written (ms), or null when that is unknown (env backend, missing, unreadable). Never reads
// the value: the keychain branch asks only for the item's attributes (no -w), the file branch only stats.
export async function secretWrittenAt(name: string, o: SecretOpts = {}): Promise<number | null> {
  if (!validName(name)) return null;
  const env = o.env ?? process.env;
  const backend = o.backend ?? secretBackend(env);
  if (backend === 'env') return null;
  if (backend === 'file') { try { return (await fs.promises.lstat(path.join(o.dir ?? secretsDir(env), name))).mtimeMs; } catch { return null; } }
  try { return keychainMdat(await (o.exec ?? defaultExec)('security', ['find-generic-password', '-s', name])); } catch { return null; }
}

// `"mdat"<timedate>=0x… "20261219103000Z\000"` → ms.
export function keychainMdat(attrs: string): number | null {
  const m = /"mdat"<timedate>=\S*\s+"(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z/.exec(attrs);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

// Synchronous read for code that cannot wait (Hub.spawn). Same rules as readSecret.
export type ExecSync = (cmd: string, args: string[]) => string;
const defaultExecSync: ExecSync = (cmd, args) => execFileSync(cmd, args, { timeout: 5_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
export function readSecretSync(name: string, o: Omit<SecretOpts, 'exec'> & { execSync?: ExecSync } = {}): SecretRead {
  if (!validName(name)) return { value: null, why: 'invalid-name' };
  const env = o.env ?? process.env;
  const backend = o.backend ?? secretBackend(env);
  if (backend === 'env') return got(env[secretEnvVar(name)]);
  if (backend === 'file') {
    const file = path.join(o.dir ?? secretsDir(env), name);
    const uid = o.uid ?? process.getuid?.();
    let fd: number;
    try { if (!fs.lstatSync(file).isFile()) return PERMS; fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch (e: any) { return e?.code === 'ENOENT' ? MISSING : PERMS; }
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || (uid !== undefined && s.uid !== uid) || (s.mode & 0o077)) return PERMS;
      return got(fs.readFileSync(fd, 'utf8'));
    } catch { return PERMS; } finally { fs.closeSync(fd); }
  }
  try { return got((o.execSync ?? defaultExecSync)('security', ['find-generic-password', '-s', name, '-w'])); }
  catch { return MISSING; }
}

// The long-lived Claude token (`claude setup-token`) of a profile: secret `claude-token-<profile id>`, or null when the
// profile id cannot name a secret.
// A profile that starts Claude Code (`claude …` or a path ending in /claude).
export const isClaudeCmd = (p: Pick<Profile, 'cmd'>) => p.cmd.trim().split(/\s+/)[0].split('/').pop() === 'claude';
export const claudeTokenName = (profileId: string): string | null => {
  const n = `claude-token-${profileId}`;
  return /^[a-z0-9._-]+$/.test(profileId) && validName(n) ? n : null;   // one path segment: an id never reaches into another secret
};

// Whether the secret is there, without reading its value (keychain: attributes only; file: a regular file).
export async function hasSecret(name: string, o: SecretOpts = {}): Promise<boolean> {
  if (!validName(name)) return false;
  const env = o.env ?? process.env;
  const backend = o.backend ?? secretBackend(env);
  if (backend === 'env') return !!(env[secretEnvVar(name)] ?? '').trim();
  if (backend === 'file') { try { return (await fs.promises.lstat(path.join(o.dir ?? secretsDir(env), name))).isFile(); } catch { return false; } }
  try { await (o.exec ?? defaultExec)('security', ['find-generic-password', '-s', name]); return true; } catch { return false; }
}
