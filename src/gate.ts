// User-only gates: an external tool (say a release script running inside a worker) asks the human before an irreversible step.
// Anyone may open one and wait on it; only the human decides (hub: gate_decide is USER_ONLY). Pure data, no I/O.
export type Decision = 'yes' | 'no';
export type Gate = { seq: number; from: string; title: string; detail: string; at: number };

export class Gates {
  private open_: Gate[] = [];
  private decided = new Map<number, Decision>();   // seq → answer, kept for waits that come after the decision
  private waiters = new Map<number, Set<(d: Decision) => void>>();
  private seq = 0;

  open(from: string, title: string, detail = ''): number {
    const g: Gate = { seq: ++this.seq, from, title, detail, at: Date.now() };
    this.open_.push(g);
    return g.seq;
  }

  list(): Gate[] { return this.open_.map((g) => ({ ...g })); }

  get(seq: number): Gate | undefined { return this.open_.find((g) => g.seq === seq); }

  decide(seq: number, d: Decision): void {
    if (d !== 'yes' && d !== 'no') throw new Error(`karar yes ya da no olmalı: ${String(d)}`);
    if (!this.get(seq)) throw new Error(`gate yok: #${seq}`);
    this.settle(seq, d);
  }

  wait(seq: number, ms: number): Promise<Decision | 'pending'> {
    const d = this.decided.get(seq);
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

  private settle(seq: number, d: Decision) {
    this.open_ = this.open_.filter((g) => g.seq !== seq);
    this.decided.set(seq, d);
    if (this.decided.size > 500) this.decided.delete(this.decided.keys().next().value!);
    for (const fn of this.waiters.get(seq) ?? []) fn(d);
    this.waiters.delete(seq);
  }
}
