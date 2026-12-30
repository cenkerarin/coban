// Which repository a folder or a commit really belongs to, for `coban eval`: by git (common directory, worktrees,
// remotes), not by the folder's name.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// git on the user's repos: their environment without variables that redirect git, no hooks, nothing in the background.
export const hostGit = (args: string[], girdi?: string): Promise<string> => new Promise((ok, ret) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const c = execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { env, maxBuffer: 16 << 20 },
    (e, out, err) => (e ? ret(Object.assign(e, { stderr: err })) : ok(out.trim())));
  c.stdin?.on('error', () => {}).end(girdi ?? '');
});

// `hepsi`: every folder of the repo (checkout, git directory, worktrees). `adlar`: every name it goes by (those
// folders, the main folder, its remotes).
export type Repo = { top: string; ortak: string; hepsi: string[]; adlar: string[] };
export async function repoYollari(repo: string): Promise<Repo> {
  const top = await hostGit(['-C', repo, 'rev-parse', '--show-toplevel']).catch(() => { throw new Error(`git deposu değil: ${repo}`); });
  const ortak = await hostGit(['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const wt = (await hostGit(['-C', repo, 'worktree', 'list', '--porcelain'])).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  const uzak = (await hostGit(['-C', repo, 'config', '--get-regexp', '^remote\\..*\\.url$']).catch(() => '')).split('\n').map((l) => path.basename(l.trim()).replace(/\.git$/, '').replace(/^.*:/, ''));
  const adlar = [top, ...wt, path.basename(ortak) === '.git' ? path.dirname(ortak) : ortak].map((p) => path.basename(p).replace(/\.git$/, ''));
  return { top, ortak, hepsi: [...new Set([top, ortak, ...wt])], adlar: [...new Set([...adlar, ...uzak])].filter(Boolean) };
}

// The repos on this machine that can be found from `dizinler` (folders tasks ran in; ~ allowed; missing ones are
// skipped): their own, and those next to them and next to their main folder. One entry per repo, not per worktree.
export async function yakinRepolar(dizinler: string[]): Promise<Repo[]> {
  const out = new Map<string, Repo>(), bakilan = new Set<string>(), ustler = new Set<string>();
  const ekle = async (d: string) => {
    if (bakilan.has(d) || !fs.existsSync(d)) return;
    bakilan.add(d);
    let r: Repo;
    try { r = await repoYollari(d); } catch { return; }
    if (!out.has(r.ortak)) out.set(r.ortak, r);
    for (const p of [r.top, path.basename(r.ortak) === '.git' ? path.dirname(r.ortak) : r.ortak]) ustler.add(path.dirname(p));
  };
  for (const d of dizinler) await ekle(d.replace(/^~(?=\/|$)/, os.homedir()));
  for (const u of [...ustler]) {
    let ic: string[] = [];
    try { ic = fs.readdirSync(u); } catch {}
    const xs = ic.map((x) => path.join(u, x)).filter((d) => fs.existsSync(path.join(d, '.git')) || (d.endsWith('.git') && fs.existsSync(path.join(d, 'HEAD'))));
    for (const d of xs) await ekle(d);
  }
  return [...out.values()];
}

// Of these commits, the ones this repo has.
export async function commitler(r: Repo, shalar: string[]): Promise<Set<string>> {
  if (!shalar.length) return new Set();
  const o = await hostGit(['--git-dir', r.ortak, 'cat-file', '--batch-check=%(objectname) %(objecttype)'], shalar.join('\n') + '\n').catch(() => '');
  return new Set(o.split('\n').map((l) => l.split(' ')).filter(([, t]) => t === 'commit').map(([s]) => s));
}
