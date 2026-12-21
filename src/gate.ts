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
  by?: string; decision?: Decision; decidedAt?: number; claimedAt?: number; reportedAt?: number; lateNoted?: boolean;
};
// Why a claim was refused, one word each (gate_claim's error message): unknown, not a yes, other class, other command,
// already used, too old, or a policy's yes on a class only a person may approve.
export type ClaimRefusal = 'yok' | 'karar' | 'sinif' | 'komut' | 'kullanildi' | 'sure' | 'insan';
export type ClaimOpts = { maxAgeMs: number; humanOnly: readonly string[] };
export type GateOpts = { cls?: string; run?: string[]; owner?: string; rol?: string; approvers?: string[] };

// One argv as a single shell line: a plain word as it is, anything else in single quotes ('…'\''…'). Single spaces.
export function runLine(run: readonly string[]): string {
  return run.map((a) => (/^[A-Za-z0-9_\-+=.,/:@%]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

// What binds a decision to a command: sha256 of the argv's JSON (an array of strings has one JSON form).
export function runSha(run: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(run)).digest('hex');
}

// `coban gate`'s lines (stderr when opened, stdout when settled): an automatic yes ('policy:<rol>') says so plainly,
// never "waiting for the user".
export function gateOpenedLine(r: { seq: number; decision?: string; by?: string }): string {
  return r.decision === 'yes'
    ? `coban: ✔ gate #${r.seq} otomatik onaylandı${r.by ? ` (${r.by})` : ''} — kullanıcı onayı gerekmiyor`
    : `coban: ⛔ gate #${r.seq} açıldı, kullanıcının kararı bekleniyor (arayüzde ^b g)…`;
}

export function gateDecisionLine(seq: number, decision: string, by?: string): string {
  if (decision === 'yes') return by?.startsWith('policy:') ? `gate #${seq}: ✔ otomatik onaylandı (${by})` : `gate #${seq}: onaylandı`;
  return `gate #${seq}: ${decision === 'no' ? 'reddedildi' : 'zaman aşımı (karar yok)'}`;
}

const KEEP_DECIDED = 500;

export class Gates {
  private open_: Gate[] = [];
  private decided_ = new Map<number, Gate>();   // seq → the decided gate (with its answer), for later waits and claims
  private waiters = new Map<number, Set<(d: Decision) => void>>();
  private seq = 0;
  now: () => number = () => Date.now();          // the clock (tests set it)

  open(from: string, title: string, detail = '', o: GateOpts = {}): number {
    const g: Gate = { seq: ++this.seq, from, title, detail, at: this.now(), cls: o.cls ?? 'normal' };
    if (o.run) g.run = [...o.run];
    if (o.owner) g.owner = o.owner;
    if (o.rol) g.rol = o.rol;
    if (o.approvers) g.approvers = [...o.approvers];
    this.open_.push(g);
    return g.seq;
  }

  // Numbers continue after `n` (the last one an earlier hub handed out): a restart never reuses a gate number, which
  // other tools bind to (claims, the gateRun executor's source identity uretim.<owner>.g<seq>).
  resume(n: number): void { if (Number.isSafeInteger(n) && n > this.seq) this.seq = n; }
  get lastSeq(): number { return this.seq; }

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

  // A decided gate taken into use, once: a yes for this class and exactly this command (sha256 of its argv's JSON), not
  // older than maxAgeMs, and on a humanOnly class given by a person (not 'policy:…'). Throws the refusal word.
  claim(seq: number, cls: string, sha: string, o: ClaimOpts): Gate {
    const g = this.decided_.get(seq);
    const no = (r: ClaimRefusal): never => { throw new Error(r); };
    if (!g) no(this.get(seq) ? 'karar' : 'yok');   // still open: not a yes (yet)
    if (g!.decision !== 'yes') no('karar');
    if (g!.cls !== cls) no('sinif');
    if (!g!.run || runSha(g!.run) !== sha) no('komut');
    if (g!.claimedAt !== undefined) no('kullanildi');
    if (this.now() - (g!.decidedAt ?? 0) > o.maxAgeMs) no('sure');
    if (o.humanOnly.includes(g!.cls) && (!g!.by || g!.by.startsWith('policy:'))) no('insan');
    g!.claimedAt = this.now();
    return { ...g! };
  }

  // The result of a claimed gate, once; returns the gate as it was claimed.
  report(seq: number): Gate {
    const g = this.decided_.get(seq);
    if (!g || g.claimedAt === undefined) throw new Error(`gate #${seq} claim edilmemiş`);
    if (g.reportedAt !== undefined) throw new Error(`gate #${seq} sonucu zaten bildirildi`);
    g.reportedAt = this.now();
    return { ...g };
  }

  // Claimed gates with no report for longer than ms, each returned once.
  unreported(ms: number): Gate[] {
    const out: Gate[] = [];
    for (const g of this.decided_.values()) {
      if (g.claimedAt === undefined || g.reportedAt !== undefined || g.lateNoted || this.now() - g.claimedAt <= ms) continue;
      g.lateNoted = true;
      out.push({ ...g });
    }
    return out;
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
    this.decided_.set(seq, { ...g, decision: d, decidedAt: this.now(), ...(by ? { by } : {}) });
    if (this.decided_.size > KEEP_DECIDED) this.decided_.delete(this.decided_.keys().next().value!);
    for (const fn of this.waiters.get(seq) ?? []) fn(d);
    this.waiters.delete(seq);
  }
}
