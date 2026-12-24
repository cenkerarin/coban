// `coban olay tara` (docs/specs/2026-12-24-olay-kaydi-design.md §5.6.3): finds merges and reverts of logged tasks in a
// repo's history (git log, local) and their PRs (gh, K5: on by default, silently skipped when gh is missing or fails).
// Pure in what it returns: the events to add (kaynak: 'tara'), already filtered against what the log holds; writing
// them is the caller's (the hub's olay_ekle, or the CLI when no hub runs).
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { olayAnahtar, type OlayGirdi, type OlayV1 } from './olay.ts';

export type TaraOpts = { gun?: number; anaDal?: string; git?: string; gh?: string; now?: number; timeoutMs?: number };

const SHA_RE = /^[0-9a-f]{40}$/;

// git with nothing from the repo's config that could run a program on a read (fsmonitor, pager, signatures, external
// diff): this only reads the log. null on any failure.
function git(repo: string, args: string[], o: TaraOpts): string | null {
  const r = spawnSync(o.git ?? 'git', ['-C', repo, '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'diff.external=', ...args],
    { encoding: 'utf8', timeout: o.timeoutMs ?? 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null;
}

export function repoKoku(dir: string, o: TaraOpts = {}): string | null {
  const t = git(dir, ['rev-parse', '--show-toplevel'], o)?.trim();
  return t ? t : null;
}

// The branch merges land on: origin's HEAD, else main, else master, else what is checked out.
function anaDal(repo: string, o: TaraOpts): string {
  if (o.anaDal) return o.anaDal;
  const oh = git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], o)?.trim();
  if (oh) return oh;
  for (const b of ['main', 'master']) if (git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], o) !== null) return b;
  return 'HEAD';
}

// The tasks of this repo, by branch: a branch name is reused (coban/<id> with reused ids), so the task is the latest
// one started on that branch before `ts`.
type Gorev = { is: string; ts: number; dal?: string; sahip?: string; id?: string; rol?: string };
function gorevler(olaylar: OlayV1[], repoAdi: string): Gorev[] {
  const out: Gorev[] = [];
  for (const e of olaylar) {
    if (e.t !== 'gorev.basladi' || typeof e.is !== 'string') continue;
    if (typeof e.repo === 'string' && e.repo !== repoAdi) continue;
    out.push({ is: e.is, ts: e.ts, dal: typeof e.dal === 'string' ? e.dal : undefined, sahip: e.sahip, id: e.id, rol: e.rol });
  }
  return out.sort((a, b) => a.ts - b.ts);
}
const dalGorevi = (gs: Gorev[], dal: string, ts = Infinity) => gs.filter((g) => g.dal === dal && g.ts <= ts).pop();
const etiket = (g: Gorev) => ({ is: g.is, ...(g.id ? { id: g.id } : {}), ...(g.sahip ? { sahip: g.sahip } : {}), ...(g.rol ? { rol: g.rol } : {}) });

// "Merge branch 'coban/ui-1'", "Merge branch 'x' into main", "Merge pull request #12 from owner/coban/ui-1"
export function mergeDali(konu: string): string | undefined {
  const m = /^Merge branch '([^']+)'/.exec(konu) ?? /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(konu) ?? /^Merge remote-tracking branch '(?:[^/']+\/)?([^']+)'/.exec(konu);
  return m?.[1];
}

function yeniler(olaylar: OlayV1[], adaylar: OlayGirdi[]): OlayGirdi[] {
  const var_ = new Set(olaylar.map(olayAnahtar).filter(Boolean));
  const out: OlayGirdi[] = [];
  for (const e of adaylar) {
    const k = olayAnahtar(e);
    if (!k || var_.has(k)) continue;
    var_.add(k);
    out.push(e);
  }
  return out;
}

// Merges (first-parent history of the main branch) of logged task branches → birlesti; reverts of a known merge or
// task end commit → geri_alindi. Only the last `gun` days (default 30).
export function taraGit(repo: string, olaylar: OlayV1[], o: TaraOpts = {}): OlayGirdi[] {
  const top = repoKoku(repo, o);
  if (!top) throw new Error(`${repo}: git deposu değil`);
  const gs = gorevler(olaylar, path.basename(top));
  const now = o.now ?? Date.now();
  const since = `--since=@${Math.floor((now - (o.gun ?? 30) * 86_400_000) / 1000)}`;
  const ana = anaDal(top, o);
  const adaylar: OlayGirdi[] = [];
  // merges: sha, parents, commit time, subject
  const merges = git(top, ['log', '--merges', '--first-parent', since, '--format=%H%x1f%P%x1f%ct%x1f%s', ana, '--'], o) ?? '';
  const dalUcu = new Map<string, string>();   // a still-existing task branch's tip: a merge whose 2nd parent is it
  for (const g of gs) if (g.dal && !dalUcu.has(g.dal)) { const t = git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${g.dal}^{commit}`], o)?.trim(); if (t) dalUcu.set(g.dal, t); }
  const birlesmeIs = new Map<string, string>();   // merge sha → is
  for (const line of merges.split('\n')) {
    const [sha, parents = '', ct = '0', konu = ''] = line.split('\x1f');
    if (!SHA_RE.test(sha ?? '')) continue;
    const ts = Number(ct) * 1000;
    const ikinci = parents.split(' ')[1];
    let dal = mergeDali(konu);
    if (!dal || !gs.some((g) => g.dal === dal)) dal = [...dalUcu].find(([, ucu]) => ucu === ikinci)?.[0];
    const g = dal ? dalGorevi(gs, dal, ts) : undefined;
    if (!g || !dal) continue;
    birlesmeIs.set(sha, g.is);
    adaylar.push({ ...etiket(g), ts, t: 'birlesti', dal, sha, kaynak: 'tara' });
  }
  // reverts: a revert commit names its target; the target is a merge (logged or just found) or a task's end commit
  const hedefIs = (hedef: string): string | undefined => {
    for (const [s, is] of birlesmeIs) if (s.startsWith(hedef)) return is;
    for (const e of olaylar) {
      if (typeof e.is !== 'string') continue;
      for (const k of ['sha', 'mergeSha', 'sonSha'] as const) {
        const v = e[k];
        if ((e.t === 'birlesti' && k === 'sha') || (e.t === 'pr' && k === 'mergeSha') || (e.t === 'gorev.bitti' && k === 'sonSha'))
          if (typeof v === 'string' && v.length >= 7 && (v.startsWith(hedef) || hedef.startsWith(v))) return e.is;
      }
    }
    return undefined;
  };
  const reverts = git(top, ['log', since, '--grep=^This reverts commit', '--format=%H%x1f%ct%x1f%B%x1e', ana, '--'], o) ?? '';
  for (const kayit of reverts.split('\x1e')) {
    const [sha, ct = '0', govde = ''] = kayit.replace(/^\n+/, '').split('\x1f');
    if (!SHA_RE.test(sha ?? '')) continue;
    const m = /This reverts commit ([0-9a-f]{7,40})/.exec(govde);
    if (!m) continue;
    const is = hedefIs(m[1]);
    if (!is) continue;
    const g = gs.find((x) => x.is === is);
    adaylar.push({ ...(g ? etiket(g) : { is }), ts: Number(ct) * 1000, t: 'geri_alindi', sha, hedefSha: m[1], kaynak: 'tara' });
  }
  return yeniler(olaylar, adaylar);
}

const GH_DURUM: Record<string, string> = { OPEN: 'acik', MERGED: 'birlesti', CLOSED: 'kapandi' };

// PRs of logged task branches (gh pr list in the repo) → pr events. Any failure (no gh, not logged in, no network, not
// a GitHub repo, unexpected output) → [] without a word (K5): the local scan stands on its own.
export function taraGh(repo: string, olaylar: OlayV1[], o: TaraOpts = {}): OlayGirdi[] {
  const top = repoKoku(repo, o);
  if (!top) return [];
  let r;
  try {
    r = spawnSync(o.gh ?? 'gh', ['pr', 'list', '--state', 'all', '--limit', '200', '--json', 'number,url,headRefName,state,mergeCommit,createdAt'],
      { cwd: top, encoding: 'utf8', timeout: o.timeoutMs ?? 20_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
  } catch { return []; }
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return [];
  let prs: unknown;
  try { prs = JSON.parse(r.stdout); } catch { return []; }
  if (!Array.isArray(prs)) return [];
  const gs = gorevler(olaylar, path.basename(top));
  const adaylar: OlayGirdi[] = [];
  for (const p of prs as any[]) {
    if (!p || typeof p !== 'object' || typeof p.headRefName !== 'string' || typeof p.url !== 'string' || !/^https:\/\//.test(p.url)) continue;
    const durum = GH_DURUM[String(p.state)];
    const ts = Date.parse(String(p.createdAt ?? '')) || Infinity;
    const g = dalGorevi(gs, p.headRefName, ts);
    if (!durum || !g) continue;
    const mergeSha = typeof p.mergeCommit?.oid === 'string' && SHA_RE.test(p.mergeCommit.oid) ? p.mergeCommit.oid : undefined;
    adaylar.push({ ...etiket(g), t: 'pr', url: p.url, ...(Number.isSafeInteger(p.number) ? { no: p.number } : {}), dal: p.headRefName, durum, ...(mergeSha ? { mergeSha } : {}), kaynak: 'tara' });
  }
  return yeniler(olaylar, adaylar);
}
