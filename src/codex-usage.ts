import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Profile } from './config.ts';

export type CodexLimits = {
  at: number;
  usedPct: number | null;
  windowMin: number | null;
  resetsAt: number | null;
  secondary?: { usedPct: number | null; windowMin: number | null; resetsAt: number | null };
  credits: number | null;
  plan: string | null;
};

export function codexHome(p: Profile, env: NodeJS.ProcessEnv = process.env): string {
  return p.env?.CODEX_HOME ?? env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
}

function dirs(root: string): string[] {
  let years: string[];
  try { years = fs.readdirSync(root).sort().reverse(); } catch { return []; }
  const found: string[] = [];
  for (const year of years) {
    const yp = path.join(root, year); let months: string[];
    try { months = fs.readdirSync(yp).sort().reverse(); } catch { continue; }
    for (const month of months) {
      const mp = path.join(yp, month); let days: string[];
      try { days = fs.readdirSync(mp).sort().reverse(); } catch { continue; }
      for (const day of days) {
        const dp = path.join(mp, day);
        try { if (fs.statSync(dp).isDirectory()) found.push(dp); } catch {}
      }
    }
  }
  return found;
}

function num(x: unknown): number | null {
  const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() ? Number(x) : NaN;
  return Number.isFinite(n) ? n : null;
}
function windowFields(x: any, at: number) {
  const usedPct = num(x?.used_percent);
  const windowMin = num(x?.window_minutes);
  const reset = num(x?.resets_at);
  const inSeconds = num(x?.resets_in_seconds);
  return { usedPct, windowMin, resetsAt: reset !== null ? reset * 1000 : inSeconds !== null ? at + inSeconds * 1000 : null };
}
function readTail(file: string, tailBytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, tailBytes);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

export function latestCodexLimits(home: string, o: { tailBytes?: number; maxFiles?: number } = {}): CodexLimits | null {
  const tailBytes = Math.max(1, Math.floor(o.tailBytes ?? 256 * 1024));
  const maxFiles = Math.max(1, Math.floor(o.maxFiles ?? 20));
  const files: string[] = [];
  for (const dir of dirs(path.join(home, 'sessions'))) {
    let names: string[];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort().reverse(); } catch { continue; }
    for (const name of names) {
      files.push(path.join(dir, name));
      if (files.length >= maxFiles) break;
    }
    if (files.length >= maxFiles) break;
  }
  for (const file of files) {
    let tail: string;
    try { tail = readTail(file, tailBytes); } catch { continue; }
    const lines = tail.split('\n');
    // A partial first line is intentionally ignored when the tail begins mid-record.
    for (let i = lines.length - 1; i >= 0; i--) {
      let row: any;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      const rate = row?.payload?.rate_limits ?? row?.rate_limits;
      if (!rate || typeof rate !== 'object') continue;
      let mtime: number;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      const parsed = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : num(row.timestamp);
      const at = Number.isFinite(parsed) ? (parsed! < 10_000_000_000 ? parsed! * 1000 : parsed!) : mtime;
      const primary = windowFields(rate.primary, at);
      const secondary = rate.secondary == null ? undefined : windowFields(rate.secondary, at);
      const creditValue = rate.credits?.balance ?? rate.balance;
      return { at, ...primary, ...(secondary ? { secondary } : {}), credits: num(creditValue), plan: typeof rate.plan_type === 'string' ? rate.plan_type : null };
    }
  }
  return null;
}
