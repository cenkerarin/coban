// Orchestration helpers used by the hub: git worktrees for isolated workers and the verify gate's command runner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { safeTest } from './config.ts';

// Per-worker extras set at spawn time (`--worktree`, `--verify`).
export type Job = {
  worktree?: string;       // directory of the git worktree coban created for this worker
  branch?: string;
  verify?: string;         // shell command run in the worker's cwd whenever it settles after working
  verifyTimeout?: number;  // seconds, for this job only (spawn --verify-timeout); absent = the config's
  verifyState?: 'running' | 'pass' | 'fail' | 'timeout' | 'gaveup';
  verifyTries: number;     // runs that ended (failed or passed); the ones that ran out of time are counted apart:
  verifyTimeouts?: number;
  verifyUnknown?: boolean; // gave up because time ran out, not because of a failing test
  passedFp?: string;       // workFingerprint of the cwd when verify last passed
  is?: string;             // task id (src/olay.ts newIs): every event of this task carries it; a takeover worker keeps it
};

// A spawn waiting for other agents (`--after`).
// profile absent: an owner's job whose account the hub picks when it starts (profilSec); for: the job's owner.
// is: the task id given at enqueue time; the worker started from the queue keeps it.
export type Queued = { id: string; after: string[]; is?: string; spawn: { profile?: string; task?: string; cwd?: string; worktree?: string | true; verify?: string; verifyTimeout?: number; for?: string } };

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

export const VERIFY_TIMEOUT_S = 1200;
const VERIFY_TIMEOUT_MAX_S = 24 * 3600;
// GRACE: SIGTERM → SIGKILL, time for test runners to clean up after themselves. STUCK: SIGKILL → onStuck, the group is
// still there (another user's process, uninterruptible I/O). An object so tests can shorten them.
export const VERIFY_KILL = { GRACE_MS: 5000, STUCK_MS: 30_000 };
const VERIFY_KEEP_OUT = 4 << 20;       // characters of output kept (the end); only its tail is ever shown

const validTimeout = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= VERIFY_TIMEOUT_MAX_S;

// Seconds a verify command may run: the job's own (spawn --verify-timeout), else the config's, else the default.
// An unusable config value counts as absent.
export function verifyTimeoutS(own: number | undefined, conf: unknown): number {
  return own ?? (validTimeout(conf) ? conf : VERIFY_TIMEOUT_S);
}

export function checkVerifyTimeout(v: unknown, verify: string | undefined) {
  if (v === undefined) return;
  if (!validTimeout(v)) throw new Error(`geçersiz --verify-timeout: ${JSON.stringify(v)} (saniye, 0'dan büyük, en çok ${VERIFY_TIMEOUT_MAX_S})`);
  if (!verify) throw new Error('--verify-timeout yalnız --verify ile kullanılır');
}

// Process groups of verify commands running now. They are no longer in coban's own group, so a Ctrl-C there would
// not reach them: coban's exit takes them along.
const liveGroups = new Set<number>();
let exitHook = false;

const signalGroup = (pgid: number, sig: NodeJS.Signals) => { try { process.kill(-pgid, sig); } catch {} };

// Is anything in the group still running? Zombies don't count (without a reaping init they stay forever): Linux only,
// elsewhere init always reaps. EPERM: someone is there, just not ours.
function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); } catch (e: any) { return e?.code === 'EPERM'; }
  if (process.platform !== 'linux') return true;
  let pids: string[];
  try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return true; }
  for (const p of pids) {
    try {
      const st = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
      const [state, , pgrp] = st.slice(st.lastIndexOf(')') + 2).split(' ');   // the name before it may hold anything
      if (Number(pgrp) === pgid && state !== 'Z' && state !== 'X') return true;
    } catch {}   // gone meanwhile
  }
  return false;
}

export type VerifyRun = { code: number; out: string; timedOut: boolean };

// Runs `cmd` with sh in its own process group. Out of time: the whole group is stopped (SIGTERM, then SIGKILL) and the
// promise resolves only once nothing of it runs any more, so the next run never overlaps this one. timedOut: the
// command had no exit code of its own by then, so whether it would have passed is unknown. onStuck: called once when the
// group outlives SIGKILL by STUCK_MS (the promise keeps waiting for it).
export function runVerify(cmd: string, cwd: string, timeoutMs = VERIFY_TIMEOUT_S * 1000, graceMs = VERIFY_KILL.GRACE_MS, onStuck?: (pgid: number) => void): Promise<VerifyRun> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const pgid = child.pid;
    let so = '', se = '', code: number | null = null, expired = false, timedOut = false, done = false, gone = false;
    const keep = (old: string, d: string) => (old + d).slice(-VERIFY_KEEP_OUT);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { so = keep(so, d); });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => { se = keep(se, d); });
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pgid) liveGroups.delete(pgid);
      child.stdout?.destroy(); child.stderr?.destroy();   // a process that left the group may still hold them
      resolve({ code: code ?? 1, out: `${so}${se ? (so ? '\n' : '') + se : ''}`, timedOut });
    };
    const timer = setTimeout(() => {
      expired = true;
      timedOut = code === null;
      if (!pgid || gone) return finish();
      signalGroup(pgid, 'SIGTERM');
      const killAt = Date.now() + graceMs, stuckAt = killAt + VERIFY_KILL.STUCK_MS;
      let told = false;
      const poll = () => {
        if (!groupAlive(pgid)) return finish();
        if (Date.now() >= killAt) signalGroup(pgid, 'SIGKILL');
        if (!told && Date.now() >= stuckAt) { told = true; onStuck?.(pgid); }
        setTimeout(poll, 100);
      };
      poll();
    }, timeoutMs);
    if (pgid) {
      liveGroups.add(pgid);
      if (!exitHook) { exitHook = true; process.on('exit', () => { for (const g of liveGroups) signalGroup(g, 'SIGKILL'); }); }
    }
    child.on('error', (e) => { se = keep(se, e.message); finish(); });   // e.g. the directory is gone
    // sh ended but its output is still held open: once its group is empty the number may be given to someone else, so
    // from then on nothing is ever sent to it.
    const watch = () => {
      if (done || expired || !pgid) return;
      if (groupAlive(pgid)) setTimeout(watch, 1000);
      else { gone = true; liveGroups.delete(pgid); }
    };
    child.on('exit', (c) => { code = c ?? 1; watch(); });
    child.on('close', () => { if (!expired) finish(); });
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
  try { return readHead(gitDirOf(cwd)).head; } catch { return null; }
}

function gitDirOf(top: string): string {
  const gd = path.join(top, '.git');
  return fs.lstatSync(gd).isFile() ? path.resolve(top, smallFile(gd).replace(/^gitdir:\s*/, '').trim()) : gd;
}

// head: the commit (or, for a ref that resolves nowhere, the ref name as before); ref: the symbolic ref, if any.
function readHead(gd: string): { head: string | null; ref: string | null; common: string } {
  const common = fs.existsSync(path.join(gd, 'commondir')) ? path.resolve(gd, smallFile(path.join(gd, 'commondir')).trim()) : gd;
  const head = smallFile(path.join(gd, 'HEAD')).trim();
  if (!head.startsWith('ref: ')) return { head, ref: null, common };
  const ref = head.slice(5);
  if (!/^refs\/[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes('..')) return { head: null, ref: null, common };
  for (const d of [gd, common]) { try { return { head: smallFile(path.join(d, ref)).trim(), ref, common }; } catch {} }
  const packed = smallFile(path.join(common, 'packed-refs'), 1 << 20).split('\n').find((l) => l.endsWith(' ' + ref));
  return { head: packed ? packed.split(' ')[0] : ref, ref, common };
}

// ── handoff note (hub.handoff): what the old worker left in its repo. Its directory is untrusted (the worker controls
// .git/config, hooks, attributes, the index): git must not run anything from there and must not change anything. ──

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// The repo around `cwd` (nearest .git upwards), read from files only. null when there is none or it can't be read.
function repoAt(cwd: string): { top: string; gitDir: string; common: string; head: string | null; ref: string | null } | null {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 64; i++) {
    if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) {
      try { const gitDir = gitDirOf(dir); const h = readHead(gitDir); return { top: dir, gitDir, ...h, head: h.head && SHA.test(h.head) ? h.head : null }; }
      catch { return null; }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

// The commit a worker starts from (recorded at spawn, for "commits since it started"). Files only, no git process.
export function gitStart(cwd: string): string | null {
  try { return repoAt(cwd)?.head ?? null; } catch { return null; }
}

// Top directory of the repo around `cwd` (files only), null outside git. For the event log's repo/alt fields.
export function gitTop(cwd: string): string | null {
  try { return repoAt(cwd)?.top ?? null; } catch { return null; }
}

// Reads a regular file of at most `max` bytes (same guards as smallFile), as a Buffer.
function boundedFile(p: string, max: number): Buffer {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) throw new Error('not a small regular file');
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) { const k = fs.readSync(fd, buf, n, st.size - n, n); if (!k) break; n += k; }
    return buf.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

export type HandoffGit = { branch?: string; detached?: string; commits?: string[]; status?: string[]; diffstat?: string[] };
const MAX_INDEX = 64 << 20;
const MAX_COMMITS = 20;

// Branch, commits since `since`, `git status --short` and `diff --stat` of the repo around `cwd`, for a handoff note.
// git never sees the repo's own git dir: it runs on a private copy holding only HEAD (the commit), a copy of the index
// and a fixed config, with the repo's objects read through GIT_OBJECT_DIRECTORY and its files as the work tree. So
// nothing configured there can run (fsmonitor, hooks/hooksPath, external diff, textconv, filter clean/process, gpg via
// log.showSignature, pager, aliases, lazy fetch of a promisor remote): none of it is configured in the copy, and
// attributes naming a driver find no driver. No system/global config either; submodules are never entered; no writes
// to the repo (the index copy is private, optional locks off). Each call is time-limited. Whatever fails or can't be
// established is left out (never guessed); not a repo → {}.
export async function handoffGit(cwd: string, since: string | null | undefined, o: { timeoutMs?: number; git?: string } = {}): Promise<HandoffGit> {
  let r: ReturnType<typeof repoAt>;
  try { r = repoAt(cwd); } catch { return {}; }
  if (!r) return {};
  const out: HandoffGit = {};
  if (r.ref?.startsWith('refs/heads/')) out.branch = r.ref.slice(11);
  else if (r.head && !r.ref) out.detached = r.head.slice(0, 12);
  if (!r.head) return out;
  const head = r.head;
  await safeGit(r, true, o, async (run, index) => {
    const sinceOk = !!since && SHA.test(since);
    const [commits, status, diffstat] = await Promise.all([
      !sinceOk ? undefined : since === head ? [] : run(['log', '--no-show-signature', '--no-decorate', '--no-color', `--format=%h %s`, `-n`, String(MAX_COMMITS + 1), `${since}..${head}`, '--']),
      index ? run(['status', '--short', '--ignore-submodules=all', '--untracked-files=normal']) : undefined,
      index ? run(['diff', '--stat=120', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-color', head, '--']) : undefined,
    ]);
    if (commits) out.commits = commits;
    if (status) out.status = status;
    if (diffstat) out.diffstat = diffstat;
  });
  return out;
}

// End of a task for the event log (gorev.bitti): the repo's HEAD now and how many commits it is past `since` (the
// task's start). Same sandbox as handoffGit; whatever can't be established is left out. Not a repo → {}.
export async function gitSonuc(cwd: string, since: string | null | undefined, o: { timeoutMs?: number; git?: string } = {}): Promise<{ sonSha?: string; commitSayisi?: number }> {
  let r: ReturnType<typeof repoAt>;
  try { r = repoAt(cwd); } catch { return {}; }
  if (!r?.head) return {};
  const head = r.head, out: { sonSha?: string; commitSayisi?: number } = { sonSha: head };
  if (!since || !SHA.test(since)) return out;
  if (since === head) return { ...out, commitSayisi: 0 };
  await safeGit(r, false, o, async (run) => {
    const n = (await run(['rev-list', '--count', `${since}..${head}`, '--']))?.[0];
    if (n && /^\d+$/.test(n)) out.commitSayisi = Number(n);
  });
  return out;
}

// git never sees the repo's own git dir: it runs on a private copy holding only HEAD (the commit), a copy of the index
// (withIndex) and a fixed config, with the repo's objects read through GIT_OBJECT_DIRECTORY and its files as the work
// tree. See handoffGit for what that rules out. Each call is time-limited; a failed call resolves undefined.
async function safeGit(r: NonNullable<ReturnType<typeof repoAt>>, withIndex: boolean, o: { timeoutMs?: number; git?: string },
  work: (run: (args: string[]) => Promise<string[] | undefined>, index: boolean) => Promise<void>): Promise<void> {
  let tmp = '';
  try {
    const objects = path.join(r.common, 'objects');
    if (!fs.statSync(objects).isDirectory()) return;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-git-'));
    fs.writeFileSync(path.join(tmp, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
    fs.writeFileSync(path.join(tmp, 'HEAD'), r.head + '\n');
    fs.mkdirSync(path.join(tmp, 'refs'));
    fs.mkdirSync(path.join(tmp, 'info'));
    try { fs.writeFileSync(path.join(tmp, 'info', 'exclude'), boundedFile(path.join(r.common, 'info', 'exclude'), 64 << 10)); } catch {}
    let index = false;
    if (withIndex) try {
      const b = boundedFile(path.join(r.gitDir, 'index'), MAX_INDEX);
      if (b.subarray(0, 4).toString('latin1') === 'DIRC') { fs.writeFileSync(path.join(tmp, 'index'), b); index = true; }
    } catch {}
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp, XDG_CONFIG_HOME: tmp, LANG: 'C', LC_ALL: 'C',
      GIT_DIR: tmp, GIT_WORK_TREE: r.top, GIT_OBJECT_DIRECTORY: objects, GIT_INDEX_FILE: path.join(tmp, 'index'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_PAGER: 'cat', PAGER: 'cat',
    };
    const base = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false',
      '-c', 'log.showSignature=false', '-c', 'protocol.allow=never', '-c', 'status.submoduleSummary=false',
      '-c', 'diff.ignoreSubmodules=all', '-c', 'submodule.recurse=false', '-c', 'core.quotePath=true', '-c', 'color.ui=false'];
    const run = (args: string[]) => new Promise<string[] | undefined>((resolve) => {
      execFile(o.git ?? 'git', [...base, ...args], { cwd: r.top, env, timeout: o.timeoutMs ?? 3000, killSignal: 'SIGKILL', maxBuffer: 1 << 20, encoding: 'utf8' },
        (err, so) => resolve(err ? undefined : so.split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean)));
    });
    await work(run, index);
  } catch {}
  finally { if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } }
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
export async function mergeWorktree(repo: string, job: { worktree?: string; branch?: string }, opts: { test?: boolean; remove?: boolean; timeoutS?: number } = {}): Promise<MergeResult> {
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
      const s = verifyTimeoutS(undefined, opts.timeoutS), t = await new Promise<VerifyRun>((resolve, reject) => {
        // Tests that can't be stopped may still be using the tree: leave it as it is and say so, instead of hanging.
        const stuck = (pgid: number) => reject(new Error(`test süresi doldu (${s} sn) ve test süreci kapanmıyor (pid ${pgid}); test sonucu bilinmiyor. ` +
          `BİRLEŞTİRME GERİ ALINMADI: ${root} birleşmiş halde (${branch} → ${current}). Geri almak istersen süreç kapandıktan sonra elle: git reset --hard ${before}`));
        runVerify('npm test', root, s * 1000, undefined, stuck).then(resolve, reject);
      });
      if (t.timedOut || t.code !== 0) {
        git(root, 'reset', '--hard', before);
        if (t.timedOut) throw new Error(`test süresi doldu (${s} sn), sonucu bilinmiyor; birleştirme geri alındı (${branch}). Süre: config verifyTimeout\n${tail(t.out, 20, 2000)}`);
        throw new Error(`test başarısız (çıkış ${t.code}), birleştirme geri alındı (${branch}):\n${tail(t.out, 20, 2000)}`);
      }
      tested = 'pass';
    }
  }
  let removed = false;
  if (opts.remove) { removeWorktree(worktree); removed = true; }
  return res({ merged: true, tested, removed, summary: `${branch} → ${current} birleştirildi (${git(root, 'rev-parse', '--short', 'HEAD')}), test: ${tested === 'pass' ? 'geçti' : 'atlandı'}${removed ? ', worktree silindi' : ''}` });
}
