// Turns the update source's error stream (src/update-source.ts onError / onHealthy) into few notices, so a source that
// keeps failing and restarting doesn't send the user one message per stderr line and per restart:
//   - first trouble: one notice, carrying the distinct lines that came within gatherMs (stderr + "command exited");
//   - while it goes on: silence, at most one "hâlâ başarısız (N kez)" summary every summaryMs;
//   - when the source works again: one "✓ … yeniden çalışıyor" (only if a failure notice went out).
// The same first line again within summaryMs of the last notice (a source that flaps) is not announced again; the
// summary still comes when it lasts.
export const GATHER_MS = 3000;
export const SUMMARY_MS = 10 * 60_000;
const MAX_LINES = 3;
const EXIT_RE = /^kaynak komutu bitti/;
const HEAD = 'telegram kaynağı';

export type AlarmOpts = { now?: () => number; gatherMs?: number; summaryMs?: number };

export class SourceAlarm {
  private failing = false;
  private announced = false;      // a failure notice went out for this episode
  private lines: string[] = [];   // gathered for the first notice
  private gather: ReturnType<typeof setTimeout> | null = null;
  private exits = 0;
  private errors = 0;
  private last = '';
  private lastNoticeAt = -Infinity;
  private lastFirst = '';
  private now: () => number;
  private gatherMs: number;
  private summaryMs: number;
  private notify: (text: string) => void;

  constructor(notify: (text: string) => void, o: AlarmOpts = {}) {
    this.notify = notify;
    this.now = o.now ?? Date.now;
    this.gatherMs = o.gatherMs ?? GATHER_MS;
    this.summaryMs = o.summaryMs ?? SUMMARY_MS;
  }

  error(msg: string) {
    this.errors++;
    if (EXIT_RE.test(msg)) this.exits++;
    this.last = msg;
    if (!this.failing) {
      this.failing = true;
      this.lines = [msg];
      this.gather = setTimeout(() => this.flush(), this.gatherMs);
      this.gather.unref?.();
      return;
    }
    if (this.gather) {
      if (this.lines.length < MAX_LINES && !this.lines.includes(msg)) this.lines.push(msg);
      return;
    }
    if (this.now() - this.lastNoticeAt >= this.summaryMs) {
      this.send(`${HEAD} hâlâ başarısız (${this.count()} kez); son: ${msg}`);
      this.announced = true;
    }
  }

  healthy() {
    if (!this.failing) return;
    if (this.gather) this.flush();
    if (this.announced) this.send(`✓ ${HEAD} yeniden çalışıyor`);
    this.failing = false;
    this.announced = false;
    this.exits = 0;
    this.errors = 0;
  }

  close() { if (this.gather) { clearTimeout(this.gather); this.gather = null; } }

  private count() { return this.exits || this.errors; }

  private flush() {
    if (this.gather) { clearTimeout(this.gather); this.gather = null; }
    const first = this.lines[0] ?? this.last;
    const again = first === this.lastFirst && this.now() - this.lastNoticeAt < this.summaryMs;
    this.lastFirst = first;
    if (again) return;
    this.send(`${HEAD}: ${this.lines.join(' · ')}`);
    this.announced = true;
  }

  private send(text: string) {
    this.lastNoticeAt = this.now();
    try { this.notify(text); } catch {}
  }
}
