// User-only gates: an external tool (say a release script running inside a worker) asks the human before an irreversible step.
// Anyone may open one and wait on it; only the human decides (hub: gate_decide is USER_ONLY). Pure data, no I/O.
// A gate has a class (`normal` unless the opener asks for another one the config knows) and may carry the exact
// command it approves (`run`, frozen when opened: what is shown is what was approved). owner/rol come from the
// caller's identity (the hub derives them), approvers from the config's gatePolicy (absent = anyone linked decides).
import { createHash } from 'node:crypto';

export type Decision = 'yes' | 'no';
export type Gate = {
  seq: number; from: string; title: string; detail: string; at: number;
  cls: string; run?: string[]; owner?: string; rol?: string; approvers?: string[];
  by?: string; decision?: Decision; decidedAt?: number; claimedAt?: number;
};
export type GateOpts = { cls?: string; run?: string[]; owner?: string; rol?: string; approvers?: string[] };

// One argv as a single shell line: a plain word as it is, anything else in single quotes ('…'\''…'). Single spaces.
export function runLine(run: readonly string[]): string {
  return run.map((a) => (/^[A-Za-z0-9_\-+=.,/:@%]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

// What binds a decision to a command: sha256 of the argv's JSON (an array of strings has one JSON form).
export function runSha(run: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(run)).digest('hex');
}

const KEEP_DECIDED = 500;

export class Gates {
  private open_: Gate[] = [];
  private decided_ = new Map<number, Gate>();   // seq → the decided gate (with its answer), for later waits and claims
  private waiters = new Map<number, Set<(d: Decision) => void>>();
  private seq = 0;

  open(from: string, title: string, detail = '', o: GateOpts = {}): number {
    const g: Gate = { seq: ++this.seq, from, title, detail, at: Date.now(), cls: o.cls ?? 'normal' };
    if (o.run) g.run = [...o.run];
    if (o.owner) g.owner = o.owner;
    if (o.rol) g.rol = o.rol;
    if (o.approvers) g.approvers = [...o.approvers];
    this.open_.push(g);
    return g.seq;
  }

  list(): Gate[] { return this.open_.map((g) => ({ ...g })); }

  get(seq: number): Gate | undefined { return this.open_.find((g) => g.seq === seq); }

  // A gate already decided (or dropped), as it was then; undefined while open or long forgotten.
  decided(seq: number): Gate | undefined { const g = this.decided_.get(seq); return g && { ...g }; }

  decide(seq: number, d: Decision, by?: string): void {
    if (d !== 'yes' && d !== 'no') throw new Error(`karar yes ya da no olmalı: ${String(d)}`);
    if (!this.get(seq)) throw new Error(`gate yok: #${seq}`);
    this.settle(seq, d, by);
  }

  wait(seq: number, ms: number): Promise<Decision | 'pending'> {
    const d = this.decided_.get(seq)?.decision;
    if (d) return Promise.resolve(d);
    if (!this.get(seq)) return Promise.reject(new Error(`gate yok: #${seq}`));
    return new Promise((resolve) => {
      const done = (x: Decision | 'pending') => { clearTimeout(t); this.waiters.get(seq)?.delete(fn); resolve(x); };
      const fn = (x: Decision) => done(x);
      const t = setTimeout(() => done('pending'), Math.max(0, ms));
      if (!this.waiters.has(seq)) this.waiters.set(seq, new Set());
      this.waiters.get(seq)!.add(fn);
    });
  }

  // The agent that opened them is gone: its gates are refused (nobody is left to act on a yes).
  dropFrom(agentId: string): number {
    const gone = this.open_.filter((g) => g.from === agentId);
    for (const g of gone) this.settle(g.seq, 'no');
    return gone.length;
  }

  private settle(seq: number, d: Decision, by?: string) {
    const g = this.get(seq)!;
    this.open_ = this.open_.filter((x) => x.seq !== seq);
    this.decided_.set(seq, { ...g, decision: d, decidedAt: Date.now(), ...(by ? { by } : {}) });
    if (this.decided_.size > KEEP_DECIDED) this.decided_.delete(this.decided_.keys().next().value!);
    for (const fn of this.waiters.get(seq) ?? []) fn(d);
    this.waiters.delete(seq);
  }
}
