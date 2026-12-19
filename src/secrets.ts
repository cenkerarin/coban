// Secret backends. `keychain` (the macOS login Keychain, via `security`), `file` (one file per secret under a
// directory, refused unless it is a regular file of ours readable by nobody else) and `env` (COBAN_SECRET_<NAME>).
// No branch ever puts a value into an error, a log line or a return other than { value }.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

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
