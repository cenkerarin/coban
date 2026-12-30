// The cage of `coban eval oynat`: runs a command that may write only under one directory (`kok`) and cannot read the
// user's home, temp directories or the real repos. The OS enforces it, so an absolute path in an old task text, or a
// `git push /path/to/repo`, fails instead of reaching the real files. Linux: Landlock (through python3, nothing to
// install, no root); macOS: sandbox-exec. Neither available: null, and the caller refuses to run. The network stays open.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Kafes = {
  kok: string;        // the only writable directory (besides /dev)
  kesin: string[];    // never readable: the real repos, coban's own state, the eval set
  ac: string[];       // readable although under the home directory: toolchains
};

const gercek = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const altinda = (p: string, ust: string) => p === ust || p.startsWith(ust === '/' ? '/' : ust + path.sep);

// Per-user toolchain directories; the rest of the home directory stays unreadable (logins, keys, transcripts).
const ARAC = ['.local', '.nvm', '.volta', '.fnm', '.asdf', '.bun', '.deno', '.cargo', '.rustup', '.pyenv', '.rbenv', '.sdkman', 'go', '.claude/local'];
// Credential stores that live inside a toolchain directory.
const ARAC_SIR = ['.local/share/keyrings', '.local/share/opencode', '.local/state', '.cargo/credentials', '.cargo/credentials.toml'];

export function aracDizinleri(PATH = process.env.PATH ?? '', home = os.homedir()): string[] {
  const h = gercek(home);
  const out = new Set(ARAC.map((d) => path.join(h, d)).filter((d) => fs.existsSync(d)).map(gercek));
  for (const d of [...PATH.split(path.delimiter), path.dirname(process.execPath)]) {
    if (!path.isAbsolute(d) || !fs.existsSync(d)) continue;
    const g = gercek(d), ust = path.dirname(g);
    if (altinda(h, g)) continue;                                                       // the home directory itself
    out.add(path.basename(g) === 'bin' && !altinda(h, ust) ? ust : g);                 // <tool>/bin → <tool> (its lib/ too)
  }
  return [...out];
}

const gizliler = (home = os.homedir()) => [...new Set([home, os.tmpdir(), '/tmp', '/var/tmp', '/run/user'].map(gercek))];

// `dir` as a list of paths that together cover it without anything in `gizle`. Symlinks are left out: their target is
// covered under its own path, or hidden.
function bol(dir: string, gizle: string[]): string[] {
  if (gizle.some((g) => altinda(dir, g))) return [];
  if (!gizle.some((g) => altinda(g, dir))) return [dir];
  let ic: fs.Dirent[] = [];
  try { ic = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  return ic.filter((e) => !e.isSymbolicLink()).flatMap((e) => bol(path.join(dir, e.name), gizle));
}

export function okunurlar(k: Kafes): string[] {
  const h = gercek(os.homedir());
  const kesin = [...k.kesin, ...ARAC_SIR.map((d) => path.join(h, d))].map(gercek), gizli = gizliler();
  return [...new Set([
    ...bol('/', [...gizli, ...kesin]),
    // An opened directory lifts the hiding of what contains it (home), never that of a repo.
    ...k.ac.map(gercek).flatMap((d) => bol(d, [...gizli.filter((g) => !altinda(d, g)), ...kesin])),
  ])];
}

// argv: JSON {oku, yaz}, then the command. ABI 3 is the first that also covers truncate(); 6 adds the signal scope
// (the caged process cannot signal anything outside, such as a running coban).
const LANDLOCK = `
import ctypes, json, os, stat, struct, sys
c = ctypes.CDLL(None, use_errno=True)
def bitir(m): sys.stderr.write('kafes: ' + m + '\\n'); sys.exit(97)
abi = c.syscall(444, None, ctypes.c_size_t(0), 1)
if abi < 3: bitir('landlock yok')
k = json.loads(sys.argv[1])
OKU = 0b1101
HEPSI = (1 << 15) - 1
DOSYA = 1 | 2 | 4 | (1 << 14)
attr = struct.pack('QQQ', HEPSI, 0, 3 if abi >= 6 else 0)[:24 if abi >= 6 else 16 if abi >= 4 else 8]
rs = c.syscall(444, attr, ctypes.c_size_t(len(attr)), 0)
if rs < 0: bitir('kural kumesi: ' + os.strerror(ctypes.get_errno()))
def ekle(p, izin):
    try: fd = os.open(p, os.O_PATH | os.O_CLOEXEC)
    except OSError: return
    if not stat.S_ISDIR(os.fstat(fd).st_mode): izin &= DOSYA
    if c.syscall(445, rs, 1, struct.pack('=Qi', izin, fd), 0): bitir(p + ': ' + os.strerror(ctypes.get_errno()))
    os.close(fd)
for p in k['oku']: ekle(p, OKU)
for p in k['yaz']: ekle(p, HEPSI)
if c.prctl(38, 1, 0, 0, 0) or c.syscall(446, rs, 0): bitir('uygulanamadi: ' + os.strerror(ctypes.get_errno()))
os.close(rs)
try: os.execvp(sys.argv[2], sys.argv[2:])
except OSError as e: bitir(sys.argv[2] + ': ' + str(e))
`;

function seatbelt(k: Kafes): string {
  const s = (xs: string[]) => xs.map((p) => `(subpath ${JSON.stringify(gercek(p))})`).join(' ');
  const h = gercek(os.homedir());
  return [
    '(version 1)', '(allow default)',
    '(deny file-write*)', `(allow file-write* ${s([k.kok, '/dev'])})`,
    `(deny file-read-data ${s(gizliler())})`,
    ...(k.ac.length ? [`(allow file-read-data ${s(k.ac)})`] : []),
    `(deny file-read-data ${s([...k.kesin, ...ARAC_SIR.map((d) => path.join(h, d))])})`,
    `(allow file-read-data ${s([k.kok])})`,
    '(deny signal)', '(allow signal (target same-sandbox))',
    '(deny mach-lookup (global-name "com.apple.SecurityServer"))',   // the login keychain (gh keeps its token there)
  ].join('\n');
}

const PYTHON = ['/usr/bin/python3', '/usr/local/bin/python3'];
export function kafesKomut(k: Kafes, argv: string[], platform: string = process.platform): string[] | null {
  if (platform === 'darwin') return fs.existsSync('/usr/bin/sandbox-exec') ? ['/usr/bin/sandbox-exec', '-p', seatbelt(k), ...argv] : null;
  const py = platform === 'linux' ? PYTHON.find((p) => fs.existsSync(p)) : undefined;
  return py ? [py, '-I', '-c', LANDLOCK, JSON.stringify({ oku: okunurlar(k), yaz: [gercek(k.kok), '/dev'] }), ...argv] : null;
}

// Proves the cage on this machine before anything is spent: inside is writable, a file outside is neither writable
// nor readable. Returns the reason when it is not.
export function kafesDene(k: Kafes, env: Record<string, string>): string | null {
  const dis = fs.mkdtempSync(path.join(gercek(os.tmpdir()), 'coban-kafes-'));
  const f = path.join(dis, 'dis');
  fs.writeFileSync(f, 'dis');
  try {
    const argv = kafesKomut(k, ['/bin/sh', '-c', 'echo ic > "$1/.kafes" && rm "$1/.kafes" || exit 3; (echo x > "$2") 2>/dev/null && exit 4; cat "$2" >/dev/null 2>&1 && exit 5; exit 0', 'sh', k.kok, f]);
    if (!argv) return process.platform === 'darwin' ? 'sandbox-exec yok' : 'python3 (/usr/bin/python3) yok ya da bu sistem desteklenmiyor';
    execFileSync(argv[0], argv.slice(1), { env, cwd: k.kok, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
    return fs.readFileSync(f, 'utf8') === 'dis' ? null : 'dışarıya yazılabildi';
  } catch (e: any) {
    return ({ 3: 'kafesin içine yazılamadı', 4: 'dışarıya yazılabildi', 5: 'dışarısı okunabildi' } as Record<number, string>)[e?.status] ?? (String(e?.stderr ?? '').trim() || String(e?.message ?? e)).split('\n')[0];
  } finally { fs.rmSync(dis, { recursive: true, force: true }); }
}
