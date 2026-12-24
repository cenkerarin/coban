import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.ts';
import { IS_RE } from './olay.ts';

// Unfinished work of the running session, kept on disk so a new session can say what the last one left behind
// (coban quit, crashed or was killed -9). The hub rewrites it whenever its workers/queue change (Hub.saveSession), never
// only at shutdown. Only unfinished workers and queued jobs are kept; finished workers, manual agents and the
// orchestrator are not. `carried`: what an earlier session left and this one has not yet reported (kept until the
// notice went out, so a crash before that loses nothing).
export type Pending = {
  id: string;
  profile?: string;        // absent: a queued owner's job whose account is picked when it starts
  task: string;
  cwd: string;
  worktree?: string;       // the worker's git worktree (queued: absent, the branch is in `branch` if one was asked for)
  branch?: string;
  for?: string;            // owner (`--for`)
  after?: string[];        // set: still in the queue, never started (waiting for these)
  is?: string;             // task id (src/olay.ts): a job restarted under the same name next session keeps it (K4)
};
export type SessionFile = { v: 1; pid: number; at: number; live: Pending[]; carried: Pending[] };

export const sessionPath = () => process.env.COBAN_SESSION || path.join(STATE_DIR, 'session.json');
const MAX_TASK = 4000;   // what is stored; the notice shows ~120 characters

const str = (x: unknown): x is string => typeof x === 'string';
function valid(x: any): Pending | null {
  if (!x || typeof x !== 'object' || !str(x.id) || !x.id || !str(x.cwd)) return null;
  const p: Pending = { id: x.id, task: str(x.task) ? x.task : '', cwd: x.cwd };
  if (str(x.profile)) p.profile = x.profile;
  if (str(x.worktree)) p.worktree = x.worktree;
  if (str(x.branch)) p.branch = x.branch;
  if (str(x.for)) p.for = x.for;
  if (Array.isArray(x.after)) p.after = x.after.filter(str);
  if (str(x.is) && IS_RE.test(x.is)) p.is = x.is;
  return p;
}

// Everything a former session left unfinished (live + carried). A missing, torn or foreign file is just "nothing":
// it must never stop coban from opening.
export function readSession(file = sessionPath()): Pending[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const all = [...(Array.isArray(raw?.live) ? raw.live : []), ...(Array.isArray(raw?.carried) ? raw.carried : [])];
    return all.map(valid).filter((p): p is Pending => !!p);
  } catch { return []; }
}

// Atomic (temp file + rename) and private (0600 in a 0700 dir): a kill -9 mid-write leaves the old file whole.
export function writeSession(live: Pending[], carried: Pending[], file = sessionPath()): void {
  const clip = (p: Pending): Pending => (p.task.length > MAX_TASK ? { ...p, task: p.task.slice(0, MAX_TASK) } : p);
  const data: SessionFile = { v: 1, pid: process.pid, at: Date.now(), live: live.map(clip), carried: carried.map(clip) };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}

// The one notice a new session sends. Every field but the ids may hold untrusted text (the task above all): `clean`
// makes one field a single safe line (hub: redact + agentText, line breaks and control characters removed).
export const NOTICE_HEAD = 'Önceki oturumda yarım kalan işler:';
const MAX_ITEMS = 30;
export function resumeNotice(items: Pending[], clean: (s: string, max: number) => string): string {
  const lines = items.slice(0, MAX_ITEMS).map((p) => {
    const parts = [`- ${clean(p.id, 60)} (${p.profile ? clean(p.profile, 40) : 'profil seçilmemişti'}): ${clean(p.task, 120) || '(görev yok)'}`];
    parts.push(`cwd: ${clean(p.cwd, 200)}`);
    if (p.worktree) parts.push(`worktree: ${clean(p.worktree, 200)}${p.branch ? ` (dal ${clean(p.branch, 80)})` : ''}`);
    else if (p.branch) parts.push(`dal: ${clean(p.branch, 80)}`);
    if (p.for) parts.push(`sahibi: ${clean(p.for, 40)}`);
    if (p.after) parts.push(`hiç başlamadı (bekliyordu: ${p.after.length ? p.after.map((d) => clean(d, 60)).join(', ') : '—'})`);
    return parts.join(' · ');
  });
  if (items.length > MAX_ITEMS) lines.push(`- … ve ${items.length - MAX_ITEMS} iş daha`);
  return [NOTICE_HEAD, ...lines,
    'Bu işler kendiliğinden başlatılmadı. Dosyalardaki duruma (git status / git log) bakıp kullanıcıya ne yapılacağını sor.'].join('\n');
}
