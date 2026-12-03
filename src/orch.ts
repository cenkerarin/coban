// Orchestration helpers used by the hub: git worktrees for isolated workers and the verify gate's command runner.
import fs from 'node:fs';
import path from 'node:path';
import { exec, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { safeTest } from './config.ts';

// Per-worker extras set at spawn time (`--worktree`, `--verify`).
export type Job = {
  worktree?: string;       // directory of the git worktree coban created for this worker
  branch?: string;
  verify?: string;         // shell command run in the worker's cwd whenever it settles after working
  verifyState?: 'running' | 'pass' | 'fail' | 'gaveup';
  verifyTries: number;
  passedFp?: string;       // workFingerprint of the cwd when verify last passed
};

// A spawn waiting for other agents (`--after`).
// profile absent: an owner's job whose account the hub picks when it starts (profilSec); for: the job's owner.
export type Queued = { id: string; after: string[]; spawn: { profile?: string; task?: string; cwd?: string; worktree?: string | true; verify?: string; for?: string } };

function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e: any) {
    throw new Error(`git ${args[0]}: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
  }
}

// New worktree next to the repo (<repo>-<id>) on branch `branch` (default coban/<id>; reused if it already exists).
export function addWorktree(base: string, id: string, branch?: string): { dir: string; branch: string } {
  const root = git(base, 'rev-parse', '--show-toplevel');
  const br = branch || `coban/${id}`;
  // A branch name is passed to git as an argument: never let it read as an option, and only accept valid ref names.
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(br) || br.includes('..')) throw new Error(`geçersiz dal adı: ${JSON.stringify(br)}`);
  git(root, 'check-ref-format', '--branch', br);
  let dir = path.join(path.dirname(root), `${path.basename(root)}-${id}`);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(path.dirname(root), `${path.basename(root)}-${id}-${n}`);
  let exists = true;
  try { git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${br}`); } catch { exists = false; }
  git(root, 'worktree', 'add', ...(exists ? [dir, br] : ['-b', br, dir]));
  return { dir, branch: br };
}

// Removes the worktree directory (refuses when it has uncommitted changes). The branch is kept: it may hold the work.
export function removeWorktree(dir: string) {
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  git(path.dirname(common), 'worktree', 'remove', dir);
}

export function runVerify(cmd: string, cwd: string, timeoutMs = 600_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    exec(cmd, { cwd, shell: '/bin/sh', timeout: timeoutMs, maxBuffer: 16 << 20 }, (err: any, so, se) => {
      const out = `${so}${se ? (so ? '\n' : '') + se : ''}`;
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: err?.killed ? out + '\n(zaman aşımı)' : out });
    });
  });
}

export function tail(text: string, lines = 40, chars = 3000): string {
  let t = text.trimEnd().split('\n').slice(-lines).join('\n');
  if (t.length > chars) t = '…' + t.slice(-chars);
  return t;
}

// What a worker has changed in `cwd`, without running anything there: the worker controls that directory (and its .git
// config/attributes, where fsmonitor, diff drivers or filters would run as coban, outside the worker's sandbox), so this
// only stats files. Key = HEAD (read from .git) + path/size/mtime of every file, skipping .git and bulky generated dirs.
// null when there is nothing sensible to compare (no cwd, too many files): the caller then falls back to re-running.
const FP_SKIP = new Set(['.git', 'node_modules', 'Pods', '.expo', 'dist', 'build', 'cdk.out', 'DerivedData', '.coban']);
export function workFingerprint(cwd: string | undefined, maxFiles = 20000): string | null {
  if (!cwd) return null;
  try {
    const h = createHash('sha1');
    h.update(gitHead(cwd) ?? '-');
    let n = 0;
    const walk = (dir: string): boolean => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (dir === cwd && FP_SKIP.has(e.name)) continue; // only top-level generated dirs are skipped
        if (e.name === '.git') continue;
        const p = path.join(dir, e.name), rel = path.relative(cwd, p);
        if (++n > maxFiles) return false;
        if (e.isSymbolicLink()) { h.update(`${rel}\0->${fs.readlinkSync(p)}\n`); continue; } // never followed
        if (e.isDirectory()) { if (!walk(p)) return false; continue; }
        if (!e.isFile()) { h.update(`${rel}\0special\n`); continue; }
        const st = fs.lstatSync(p, { bigint: true }); // ctime + inode: cannot be set back from userland like mtime
        h.update(`${rel}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}\0${st.ino}\n`);
      }
      return true;
    };
    return walk(cwd) ? h.digest('hex') : null;
  } catch { return null; }
}

// Reads a small regular file only: a worker could replace .git/HEAD etc. with a FIFO/device/symlink to hang or steer coban.
function smallFile(p: string, max = 4096): string {
  // One open, then checks on the descriptor (no lstat→read race); O_NONBLOCK so a FIFO swapped in can't block the open.
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('not a regular file');
    const buf = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, buf, 0, max + 1, 0);
    if (n > max) throw new Error('too large');
    return buf.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}

// HEAD commit read from files (no git process). Handles worktrees (.git file → gitdir), loose and packed refs.
function gitHead(cwd: string): string | null {
  try {
    let gd = path.join(cwd, '.git');
    if (fs.lstatSync(gd).isFile()) gd = path.resolve(cwd, smallFile(gd).replace(/^gitdir:\s*/, '').trim());
    const head = smallFile(path.join(gd, 'HEAD')).trim();
    if (!head.startsWith('ref: ')) return head;
    const ref = head.slice(5);
    if (!/^refs\/[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes('..')) return null;
    const common = fs.existsSync(path.join(gd, 'commondir')) ? path.resolve(gd, smallFile(path.join(gd, 'commondir')).trim()) : gd;
    for (const d of [gd, common]) { try { return smallFile(path.join(d, ref)).trim(); } catch {} }
    const packed = smallFile(path.join(common, 'packed-refs'), 1 << 20).split('\n').find((l) => l.endsWith(' ' + ref));
    return packed ? packed.split(' ')[0] : ref;
  } catch { return null; }
}

// Config `verifyAllow`: when set, a verify command must fully match one of these regexes; unset keeps the old behaviour.
export function checkVerify(cmd: string | undefined, allow: string[] | undefined) {
  if (!cmd || !allow) return;
  const ok = allow.some((r) => { try { return safeTest(new RegExp(`^(?:${r})$`), cmd); } catch { return false; } });
  if (!ok) throw new Error(`doğrulama komutu verifyAllow listesinde değil: ${cmd}`);
}

export type MergeResult = { id?: string; branch: string; merged: boolean; upToDate?: boolean; tested?: 'pass' | 'skipped'; removed?: boolean; head: string; summary: string };

// Merges a worker's worktree branch into the branch checked out in `repo` (--no-ff). The main tree is left exactly as it was
// on a conflict (merge --abort) or a failing test (reset to the pre-merge commit). Throws with a readable message on refusal.
export async function mergeWorktree(repo: string, job: { worktree?: string; branch?: string }, opts: { test?: boolean; remove?: boolean } = {}): Promise<MergeResult> {
  const { worktree, branch } = job;
  if (!worktree || !branch) throw new Error('bu işçinin worktree dalı yok (--worktree ile açılmamış)');
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(branch) || branch.includes('..')) throw new Error(`geçersiz dal adı: ${JSON.stringify(branch)}`);
  const root = git(repo, 'rev-parse', '--show-toplevel');
  if (git(worktree, 'status', '--porcelain')) throw new Error(`işçinin worktree'si kirli (commit edilmemiş değişiklik): ${worktree}`);
  if (path.resolve(git(worktree, 'rev-parse', '--show-toplevel')) === path.resolve(root)) throw new Error('hedef dal işçinin kendi worktree\'si; ana repoda çalıştır');
  if (git(root, 'status', '--porcelain', '--untracked-files=no')) throw new Error(`ana ağaç temiz değil: ${root}`);
  const current = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (current === branch) throw new Error(`ana ağaç zaten ${branch} dalında`);
  git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
  const before = git(root, 'rev-parse', 'HEAD');
  const res = (r: Partial<MergeResult> & { merged: boolean; summary: string }): MergeResult => ({ branch, head: git(root, 'rev-parse', '--short', 'HEAD'), ...r });

  try {
    execFileSync('git', ['-C', root, 'merge', '--no-ff', '--no-edit', branch], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e: any) {
    let files: string[] = [];
    try { files = git(root, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean); } catch {}
    try { git(root, 'merge', '--abort'); } catch { try { git(root, 'reset', '--hard', before); } catch {} }
    if (files.length) throw new Error(`çakışma, birleştirme geri alındı (${branch}): ${files.join(', ')}`);
    throw new Error(`birleştirme başarısız, geri alındı: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
  }
  if (git(root, 'rev-parse', 'HEAD') === before) return res({ merged: false, upToDate: true, summary: `${branch} zaten güncel, birleştirilecek bir şey yok` });

  let tested: 'pass' | 'skipped' = 'skipped';
  if (opts.test !== false) {
    let hasTest = false;
    try { hasTest = !!JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))?.scripts?.test; } catch {}
    if (hasTest) {
      const t = await runVerify('npm test', root);
      if (t.code !== 0) {
        git(root, 'reset', '--hard', before);
        throw new Error(`test başarısız (çıkış ${t.code}), birleştirme geri alındı (${branch}):\n${tail(t.out, 20, 2000)}`);
      }
      tested = 'pass';
    }
  }
  let removed = false;
  if (opts.remove) { removeWorktree(worktree); removed = true; }
  return res({ merged: true, tested, removed, summary: `${branch} → ${current} birleştirildi (${git(root, 'rev-parse', '--short', 'HEAD')}), test: ${tested === 'pass' ? 'geçti' : 'atlandı'}${removed ? ', worktree silindi' : ''}` });
}
