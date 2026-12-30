// Files the orchestrator sends to a person's Telegram (`coban post user[:ad] --file <path>`): which paths may go out.
// The hub checks each one when the message is posted (checkSendFile) and the bridge again right before it reads the
// bytes (readSendFile), so a path swapped for a symlink in between is still refused. A path is resolved with realpath
// (no symlink escape), must lie under one of the allowed roots (config telegram.fileRoots) and must not be a secret
// (any dot-named directory or file, keychains, keys, credentials), whatever the roots say. The home folder is never a
// default root: it is allowed only when fileRoots names it. Errors are one short line
// naming only the file's base name: the full path never reaches a log or a chat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_FILES = 10;                    // sendMediaGroup's limit
export const PHOTO_MAX = 10 * 1024 * 1024;      // sendPhoto
export const DOC_MAX = 50 * 1024 * 1024;        // sendDocument
export const CAPTION_MAX = 1024;                // Telegram's caption limit, in characters
export const PHOTO_EXT = /\.(png|jpe?g|webp)$/i;

export type SendFile = { path: string; name: string; kind: 'photo' | 'document'; size: number; kisi?: { base: string; ad: string } };   // kisi: that person's own Telegram file (personSendFile)

// Directory names never sent from (anywhere in the path), and base names that are secrets.
const DENY_DIRS = /^(\.ssh|\.claude.*|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|Keychains|\.coban-secrets)$/i;
const DENY_NAMES: RegExp[] = [
  /\.(key|p8|p12|pfx|pem|keychain|keychain-db|kdbx)$/i,
  /^\.env(\..*)?$/i, /\.env$/i,
  /credential/i, /keychain/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i, /^authorized_keys$/i, /^known_hosts$/i,
  /^\.(netrc|npmrc|pypirc|pgpass|git-credentials)$/i,
];

// Why this path must never be sent, or null. Checks every segment (so ~/.ssh/x.png, ~/.config/x/key and a repo's
// .claude/ are out: any dot-named directory is hidden, so is any dot-named file), the base name, and the extra denied
// directories (coban's own secrets dir).
export function deniedPath(p: string, extraDirs: readonly string[] = []): string | null {
  const segs = p.split(/[\\/]+/).filter(Boolean);
  const dirs = segs.slice(0, -1);
  for (const s of dirs) if (DENY_DIRS.test(s)) return 'gizli dizin';
  const base = segs[segs.length - 1] ?? '';
  if (DENY_DIRS.test(base)) return 'gizli dizin';
  if (DENY_NAMES.some((re) => re.test(base))) return 'gizli dosya türü';
  if (dirs.some((s) => s.startsWith('.'))) return 'gizli dizin';
  if (base.startsWith('.')) return 'gizli dosya';
  for (const d of extraDirs) if (d && (p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep))) return 'gizli dizin';
  return null;
}

type Root = { dir: string; prefix?: string };
const real = (p: string): string | null => { try { return fs.realpathSync(p); } catch { return null; } };

// ~ expanded; "<dir>/<prefix>*" (only in the last segment) = any entry of dir whose name starts with prefix.
export function resolveRoots(roots: readonly string[], home = os.homedir()): Root[] {
  const out: Root[] = [];
  for (const r0 of roots) {
    if (typeof r0 !== 'string' || !r0.trim()) continue;
    const r = r0 === '~' ? home : r0.startsWith('~/') ? path.join(home, r0.slice(2)) : r0;
    if (!path.isAbsolute(r)) continue;
    const base = path.basename(r);
    if (base.endsWith('*')) {
      const prefix = base.slice(0, -1);
      const dir = real(path.dirname(r));
      if (dir && prefix && !prefix.includes('*')) out.push({ dir, prefix });
    } else if (!r.includes('*')) {
      const dir = real(r);
      if (dir) out.push({ dir });
    }
  }
  return out;
}

export function inRoots(p: string, roots: readonly Root[]): boolean {
  return roots.some((r) => {
    const rel = path.relative(r.dir, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    if (r.prefix === undefined) return true;
    const first = rel.split(path.sep)[0];
    return first.length > r.prefix.length && first.startsWith(r.prefix);
  });
}

// The default roots: the orchestrator's cwd, /srv/hub/repos, Claude's scratch dirs. Never the home folder: an
// orchestrator running in ~ itself (or in / or /Users, which hold it) adds no root; ~ goes in only via fileRoots.
export function defaultRoots(orchCwd?: string, home = os.homedir()): string[] {
  return [...(orchCwd && !holdsHome(orchCwd, home) ? [orchCwd] : []), '/srv/hub/repos', '/tmp/claude-*'];
}
function holdsHome(dir: string, home: string): boolean {
  const d = real(dir) ?? path.resolve(dir), h = real(home) ?? path.resolve(home);
  const rel = path.relative(d, h);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const MAGIC: [RegExp, (b: Buffer) => boolean][] = [
  [/\.png$/i, (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  [/\.jpe?g$/i, (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  [/\.webp$/i, (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'],
];
// A photo only when the extension says so and the bytes agree; anything else goes as a document.
function kindOf(name: string, head: Buffer): 'photo' | 'document' {
  const m = MAGIC.find(([re]) => re.test(name));
  return m && m[1](head) ? 'photo' : 'document';
}

function head(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { const b = Buffer.alloc(12); const n = fs.readSync(fd, b, 0, 12, 0); return b.subarray(0, n); } finally { fs.closeSync(fd); }
}

const fail = (name: string, why: string): never => { throw new Error(`dosya ${name}: ${why}`); };
const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

// One path from the CLI (absolute) → a SendFile, or a one-line error. Size and kind are checked here, before sending.
export function checkSendFile(input: unknown, roots: readonly Root[], extraDeny: readonly string[] = []): SendFile {
  if (typeof input !== 'string' || !input.trim()) throw new Error('dosya: yol boş');
  const name = path.basename(input).slice(0, 80) || '?';
  if (!path.isAbsolute(input)) fail(name, 'mutlak yol olmalı');
  if (deniedPath(path.normalize(input), extraDeny)) fail(name, 'gizli dosya, gönderilmez');
  const r = real(input);
  if (!r) return fail(name, 'bulunamadı');
  if (deniedPath(r, extraDeny)) fail(name, 'gizli dosya, gönderilmez');
  if (!inRoots(r, roots)) fail(name, 'izinli dizinlerin dışında (telegram.fileRoots)');
  const st = fs.statSync(r);
  if (!st.isFile()) fail(name, 'düzenli dosya değil');
  if (st.size === 0) fail(name, 'boş');
  const kind = PHOTO_EXT.test(r) && st.size <= PHOTO_MAX ? kindOf(r, head(r)) : 'document';
  if (kind === 'document' && st.size > DOC_MAX) fail(name, `çok büyük (${mb(st.size)} > ${mb(DOC_MAX)})`);
  return { path: r, name: path.basename(r), kind, size: st.size };
}

// Right before sending: the same file, unchanged in kind (still its own real path, still not a secret, still within
// the limit), read through a descriptor opened without following a symlink.
export function readSendFile(f: SendFile, extraDeny: readonly string[] = []): Buffer {
  if (f.kisi) return readPersonFile(f.kisi.base, f.kisi.ad, f.name, f.size);
  const name = path.basename(f.path);
  if (real(f.path) !== f.path || deniedPath(f.path, extraDeny)) fail(name, 'yol değişmiş ya da gizli');
  let fd: number;
  try { fd = fs.openSync(f.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); } catch { return fail(name, 'açılamadı'); }
  try {
    const st = fs.fstatSync(fd);
    const max = f.kind === 'photo' ? PHOTO_MAX : DOC_MAX;
    if (!st.isFile()) fail(name, 'düzenli dosya değil');
    if (st.size > max) fail(name, `çok büyük (${mb(st.size)} > ${mb(max)})`);
    const b = Buffer.alloc(st.size);
    let off = 0;
    while (off < b.length) { const n = fs.readSync(fd, b, off, b.length - off, off); if (n <= 0) break; off += n; }
    return b.subarray(0, off);
  } finally { fs.closeSync(fd); }
}

// `coban dosya <name>`: a file a person sent on Telegram, for that person's own runAs agents (they can't open coban's
// private directory). By name only, within base/<ad>: no separators or dots-only names, neither the directory nor the
// file a symlink, a regular file, at most `max` bytes. "Not there" and "someone else's" read the same.
export function readPersonFile(base: string, ad: string, input: unknown, max: number): Buffer {
  if (typeof input !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input) || path.basename(input) !== input) throw new Error('dosya: yalnız dosya adı verilir (yol değil)');
  if (!/^[a-z0-9-]{1,20}$/.test(ad)) throw new Error('dosya: geçersiz sahip');
  const root = real(base), dir = root && path.join(root, ad);
  if (!dir || real(dir) !== dir || real(path.join(dir, input)) !== path.join(dir, input)) return fail(input, 'bulunamadı');
  let fd: number;
  try { fd = fs.openSync(path.join(dir, input), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); } catch { return fail(input, 'bulunamadı'); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail(input, 'düzenli dosya değil');
    if (st.size > max) fail(input, `çok büyük (en çok ${mb(max)})`);
    const b = Buffer.alloc(st.size);
    let off = 0;
    while (off < b.length) { const n = fs.readSync(fd, b, off, b.length - off, off); if (n <= 0) break; off += n; }
    return b.subarray(0, off);
  } finally { fs.closeSync(fd); }
}

// `coban post user:<ad> --dosya <name>`: that same file, to be sent on to another person. Read once now with every check
// above; readSendFile does so again right before it goes.
export function personSendFile(base: string, ad: string, input: unknown, max: number): SendFile {
  const b = readPersonFile(base, ad, input, max), name = input as string;
  if (!b.length) fail(name, 'boş');
  return { path: path.join(base, ad, name), name, kind: PHOTO_EXT.test(name) && b.length <= PHOTO_MAX ? kindOf(name, b) : 'document', size: b.length, kisi: { base, ad } };
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', zip: 'application/zip', html: 'text/html', svg: 'image/svg+xml', gif: 'image/gif', mp4: 'video/mp4' };
export function mimeOf(name: string): string {
  return MIME[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
}
