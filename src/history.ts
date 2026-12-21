import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.ts';

// Persistent session history: one JSON object per line (feed events and messages), newest last.
export type CostEvent = { profile: string; model: string; role: string; status: string; ms: number; in: number; out: number; cacheWrite: number; cacheRead: number; usd?: number; plan?: string };
// kind 'cost': an agent's final token spend (written once when it exits or is killed); `cost` carries the numbers.
// by: who decided ('telegram:<ad>' from the phone bridge, 'mac' otherwise), on decision entries (gate, plan, approval, kill).
// sahip: whose job the entry is about (the agent's owner, or a message's addressee), when it has one; a runAs worker's
// `coban history` shows only its own owner's entries.
// rol: the role (COBAN_ROL) of the agent the entry is about, when it has one (spawn and decision entries).
// gate/cls/runSha: on gate entries (opened, decided, refused): its number, class and the sha256 of its command (never
// the command itself: that stays in the gate).
export type HistoryEntry = { ts: number; kind: 'event' | 'msg' | 'cost'; id: string; text: string; to?: string; detail?: string; cost?: CostEvent; by?: string; rol?: string; sahip?: string; gate?: number; cls?: string; runSha?: string };

export const historyPath = () => process.env.COBAN_HISTORY || path.join(STATE_DIR, 'history.jsonl');
const MAX_BYTES = 5_000_000; // rotate to history.jsonl.1 beyond this
const MAX_TEXT = 2000;

export function appendHistory(e: HistoryEntry, file = historyPath()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1'); } catch {}
    const clip = (s?: string) => (s && s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '…' : s);
    fs.appendFileSync(file, JSON.stringify({ ...e, text: clip(e.text), detail: clip(e.detail) }) + '\n');
  } catch {} // history must never break the hub
}

export function readHistory(limit = 50, file = historyPath()): HistoryEntry[] {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out: HistoryEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch {} // skip a torn/corrupt line
  }
  return out.slice(-Math.max(1, limit));
}

// The last gate number handed out, kept across restarts: a small file next to the history, written on every gate
// opened. Missing or unreadable (first start after an upgrade) → the largest `gate` in the history (and its rotated
// copy); never lower than either.
export const gateSeqPath = (file = historyPath()) => path.join(path.dirname(file), 'gate-seq');

export function loadGateSeq(file = historyPath()): number {
  let n = 0;
  try { const v = Number(fs.readFileSync(gateSeqPath(file), 'utf8').trim()); if (Number.isSafeInteger(v) && v > 0) n = v; } catch {}
  for (const f of [file, file + '.1']) {
    let raw = '';
    try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const m of raw.matchAll(/"gate":(\d{1,15})[,}]/g)) n = Math.max(n, Number(m[1]));
  }
  return n;
}

export function saveGateSeq(n: number, file = historyPath()) {
  try {
    const p = gateSeqPath(file), tmp = `${p}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, `${n}\n`);
    fs.renameSync(tmp, p);
  } catch {} // like the history: never breaks the hub
}
