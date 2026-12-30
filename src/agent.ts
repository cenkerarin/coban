import pty from 'node-pty';
import type { SendFile } from './tgfile.ts';
import xterm from '@xterm/headless';
import { EventEmitter } from 'node:events';
import type { Profile } from './config.ts';
import { parsePrompt, liveDialog, inputBoxReady, PERMISSION_Q } from './prompt.ts';

const { Terminal } = xterm;

export type Status = 'starting' | 'working' | 'blocked' | 'limited' | 'error' | 'idle' | 'exited';
export type Role = 'orchestrator' | 'worker' | 'manual';

// raw: typed as-is, alone (a slash command such as /model from the user or the orchestrator), never wrapped or batched.
// files/caption: a message to the user with files (`coban post user --file`): text = caption + one '📎 <path>' line
// per file (what the Mac shows); the bridge sends the files with the caption.
export type Msg = { id: number; from: string; to: string; text: string; ts: number; delivered: boolean; raw?: boolean; files?: SendFile[]; caption?: string;
  kime?: string[];    // to 'user': only these people's phones (absent = everyone's)
  adina?: string;     // a person's message to another person: who sent it
  karsi?: boolean };  // from another person's orchestrator: a request, never an approval

// Screen heuristics. Checked against the bottom of the visible screen.
const BLOCKED = PERMISSION_Q;
// A plain y/n question only counts while it is still the line being answered; tools rarely clear it afterwards.
const YN = /\(y\/n\)|\[y\/N\]|\[Y\/n\]/;
// A CLI's own limit banner: a short line of its own, optionally behind one bullet/box glyph, sitting in the last few
// non-chrome lines of the screen (just above the idle prompt). Line-anchored on purpose: the same words inside a task
// text, a prompt echo ('> …'), a quote or mid-sentence tool output must never trigger a handoff.
// Seen in Claude Code 2.1.x: "You've hit your session limit · resets 6:30pm (Europe/Istanbul)", "…your weekly limit…",
// "…your 5-hour limit…", "Opus weekly limit reached", and the lower-priority wait it can switch to at a limit
// ("Working at lower priority · waiting for capacity", "Continuing now at lower priority until …", "new messages wait for
// your usage limit to reset"): the agent then sits behind a spinner, which used to look like 'working'.
const LIMIT_BANNER = /^\s{0,4}(?:[⎿●•✻*·]\s{0,4})?(?:(?:Claude(?: AI)? )?usage limit reached|(?:(?:5-hour|weekly|session|daily|opus|sonnet|fable)\s+){1,2}limit reached|You(?:'|’)?ve (?:hit|reached) your (?:[\w-]+ ){0,3}(?:usage )?limit|You have (?:hit|reached) your (?:[\w-]+ ){0,3}(?:usage )?limit|You(?:'|’)re out of (?:credits|extra usage)|(?:Working|Continuing now) at lower priority|Lower priority until|[^\n]{0,40}new messages wait for your usage limit to reset)(?:\s*$|[\s.!,:;|∙·–—(-])/i;
const LIMIT_CHROME = /^\s*([─━═╌┄\-]{8,}|[╭╰│┃].*|❯.*|>.*|[⏵►▶]{2}.*|\? for shortcuts.*)$/;
const LOW_PRIORITY_WAIT = /(?:Working|Continuing now) at lower priority|waiting for (?:spare )?capacity/i;
const LIMIT_TAIL_LINES = 6; // room for a custom status line or two under the prompt box
// Broad form, only for masking quoted screen text (handoff tasks) so it can't re-trigger a limit in the new worker.
const LIMIT_WORDS = /(?:(?:usage|rate) limit|limit reached|(?:hit|reached) your[^\n]{0,24}?limit|out of (?:credits|extra usage))/gi;

// A question is live only while nothing has been printed after it: either it sits above an open selection menu
// (❯ …), or it is one of the last two non-empty lines. Answered questions that linger in the scrollback don't count.
export function waitingForAnswer(screen: string): boolean {
  // a framed selection dialog still open at the bottom (permission or not: the CLI waits either way)
  if (liveDialog(screen)) return true;
  const p = parsePrompt(screen);
  if (p?.kind === 'yn') return true;
  if (p?.kind === 'menu' && BLOCKED.test(screen)) return true;
  const lastTwo = screen.split('\n').filter((l) => l.trim()).slice(-2).join('\n');
  return BLOCKED.test(lastTwo) || YN.test(lastTwo);
}

export function limitBanner(screen: string): boolean {
  const lines = screen.split('\n').filter((l) => l.trim() && !LIMIT_CHROME.test(l)).slice(-LIMIT_TAIL_LINES);
  return lines.some((l) => l.length <= 200 && LIMIT_BANNER.test(l));
}

export function maskLimitText(text: string): string {
  return text.replace(LIMIT_WORDS, (m) => `[${m.replace(/limit/gi, 'l*mit')}]`);
}
// The CLI can't work at all: logged out / expired token, or its model provider rejects every request. Without this a
// failed agent looks 'idle' (finished) or stays 'starting' forever (Cursor's animated login screen), and the
// orchestrator waits for a summary that never comes. Seen on real screens: Cursor "Press any key to log in...",
// Codex "■ Your access token could not be refreshed … Please log out and sign in again.", OpenCode
// "Bad Request: {"error":{"code":"content-blocked",…,"type":"agent_router_api_error"}}".
// Codex prints non-fatal MCP startup warnings (⚠, incl. an HTTP 401 JSON body); those must not match.
// Only known, whole error lines (after an optional status glyph) count: a broad pattern would let any text a worker
// prints (or reads from a file) flip it to 'error'. Each pattern maps to a fixed category; the raw line is shown to
// the user in the feed but never forwarded to the orchestrator (see errorKind / Hub).
const ERROR_LINES: [RegExp, ErrorKind][] = [
  [/^Press any key to log in\.*$/, 'login'],                                               // Cursor
  [/^(?:Not logged in|Invalid API key) · Please run \/login$/, 'login'],                   // Claude Code
  [/^Your access token could not be refreshed because your refresh token has expired\./, 'token'], // Codex
  [/^(?:Bad Request|Unauthorized|Forbidden|Payment Required|Service Unavailable): \{"error":\{"code":"[\w-]+"/, 'provider'], // OpenCode
];
const ERROR_GLYPH = /^(?:[■✗✖×!]\s*)?/;
export type ErrorKind = 'login' | 'token' | 'provider';
export const ERROR_LABEL: Record<ErrorKind, string> = {
  login: 'giriş yapılmamış', token: 'erişim token\'ının süresi dolmuş', provider: 'sağlayıcı isteği reddediyor',
};
export function errorKind(line: string | null | undefined): ErrorKind | null {
  const l = (line ?? '').replace(ERROR_GLYPH, '');
  for (const [re, k] of ERROR_LINES) if (re.test(l)) return k;
  return null;
}
const ERROR_TAIL_LINES = 12;

// The error line, if the bottom of the screen shows one (box glyphs stripped, at most 160 chars).
export function agentError(screen: string): string | null {
  const lines = screen.split('\n').filter((l) => l.trim()).slice(-ERROR_TAIL_LINES);
  let warning = false; // inside a ⚠ block (Codex wraps a warning's JSON over many lines)
  for (const raw of lines) {
    const l = raw.replace(/^[\s┃│║▌]+|[\s┃│║▐]+$/g, '');
    if (/^⚠/.test(l)) { warning = true; continue; }
    if (/^[■●•›>✗✖×]/.test(l) || !/^\s/.test(raw)) warning = false;
    if (!warning && errorKind(l)) return l.slice(0, 160);
  }
  return null;
}
const BUSY = /esc to interrupt|esc to cancel|ctrl\+c to (interrupt|stop)|Working \(|Thinking\.\.\./i;
const QUIET_MS = 1500;
const BUSY_HOLD_MS = 2500; // a spinner/"esc to interrupt" seen this recently still counts as working (redraw gaps)
const RELEASE_MS = 3000;   // working → idle only after this much output silence (no flicker)
// starting → idle ("hazır"): a CLI that just opened goes quiet between drawing its banner and taking input (Claude Code
// loads MCP servers, checks for updates, may open a notice); 1.5 s of silence came too early, so the first prompt typed
// in could land before the input box listened.
const STARTUP_QUIET_MS = 3000;
// "Quiet" also when output never stops but nothing meaningful changes: a decoration animation (glyphs moving over the
// conversation, a startup effect) keeps writing while the input box waits. Then what counts is the screen's letters and
// digits (glyphs, punctuation and spacing out) staying the same for the same wait, and only while an input box sits at
// the bottom (an animated login or splash screen has none) and no spinner status line is anywhere on the visible screen
// (a long task list can push it far above the box): a working CLI may
// show no "esc to interrupt" at all, only "✳ Puttering… (9m 46s · ↓ 21.7k tokens)" with a counter that can stall.
const SIGNIFICANT = /[^\p{L}\p{N}]+/gu;
const ACTIVITY = /^\s*[^\p{L}\p{N}\s]\s*\p{Lu}\p{Ll}+(?:…|\.\.\.)|\(\s*(?:\d+h\s*)?(?:\d+m\s*)?\d+s\b|[↓↑]\s*[\d.,]+k?\s*tokens/mu;
// Delivery check (deliver with onCheck): a submitted prompt shows up as a busy marker or as its own text on screen.
// Nothing of it by DELIVERY_CHECK_MS while the agent sits idle: the CLI did not take it (a startup notice or dialog ate
// the keys, the Enter only dismissed it). Undecided by DELIVERY_GIVEUP_MS (output churning, no marker): 'unknown'.
export const DELIVERY = { CHECK_MS: 8000, GIVEUP_MS: 60_000, POLL_MS: 400 };
export type DeliveryResult = 'seen' | 'unseen' | 'unknown';
const PASTED = /\[Pastedtext#\d+/g;   // Claude Code folds a long paste into "[Pasted text #1 +12 lines]" (compacted form)
// Whitespace and box glyphs out: a wrapped or boxed echo of the prompt still compares equal.
const compact = (s: string) => s.replace(/[\s│┃║▌▐╭╮╰╯─━>❯›]+/g, '');
export function deliveryNeedle(text: string): string { return compact(text).slice(0, 48); }
function count(hay: string, needle: string | RegExp): number {
  if (typeof needle !== 'string') return (hay.match(needle) ?? []).length;
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

export class Agent extends EventEmitter {
  id: string;
  profile: Profile;
  role: Role;
  task: string;
  cwd: string;
  term: InstanceType<typeof Terminal>;
  proc: pty.IPty;
  status: Status = 'starting';
  settledSeq = 0;        // bumps every time the agent settles (idle/blocked/limited/exited)
  unread = false;        // settled while not focused
  startedAt = Date.now();
  lastOutput = Date.now();
  lastBusy = 0;           // last time a BUSY marker was on screen
  lastChange = Date.now(); // last time the visible screen's significant text (SIGNIFICANT) changed, seen by tick()
  private lastSig = '';
  private typedAt = 0;     // last key typed by the user that was not a submit (type())
  // 'working' only because the CLI echoes what the user is typing. The status itself stays 'working' on purpose: 'idle'
  // would let the hub type queued mail into the half-written line. The TUI just does not animate it.
  echoOnly = false;
  cursorVisible = true;
  exitCode: number | null = null;
  exitSignal = 0;       // the signal that ended it (exitCode is then 0), or 0
  inbox: Msg[] = [];
  model = '';
  error = '';           // the error line while status is 'error'
  errorNotified = '';   // last error line already reported to the orchestrator/user
  briefed = false;      // has received the coban worker brief
  limitHint: { kind: string; resetAt: number | null; why: string } | null = null; // set by Hub.checkLimits
  owner?: string;       // whose job this is (`spawn --for <ad>`, a Telegram user); absent = the Mac's
  handedOff = false;    // hit a limit and its task was already handed to another account (hub.handoff)

  constructor(o: { id: string; profile: Profile; role: Role; task: string; cwd: string; cmd: string; env: Record<string, string>; cols: number; rows: number; procCwd?: string }) {
    super();
    this.id = o.id;
    this.profile = o.profile;
    this.role = o.role;
    this.task = o.task;
    this.cwd = o.cwd;
    this.term = new Terminal({ cols: o.cols, rows: o.rows, scrollback: 2000, allowProposedApi: true });
    // Track DECTCEM (cursor show/hide); headless xterm doesn't expose it.
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (p) => { if (p.includes(25)) this.cursorVisible = true; return false; });
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (p) => { if (p.includes(25)) this.cursorVisible = false; return false; });

    // /bin/sh, not the user's shell: profiles are plain commands and sh exists everywhere (zsh is missing on most Linux).
    // `exec` keeps the agent as the pty's direct child, but `exec VAR=x cmd` would try to run "VAR=x": skip it then.
    this.proc = pty.spawn('/bin/sh', ['-c', /^\s*\w+=/.test(o.cmd) ? o.cmd : `exec ${o.cmd}`], {
      name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.procCwd ?? o.cwd, env: o.env,   // procCwd: where the pty starts when that differs from the job's cwd (runAs)
    });
    this.proc.onData((d) => {
      this.lastOutput = Date.now();
      this.term.write(d, () => this.emit('render'));
    });
    // Replies to terminal queries (DA, DSR, ...) go back to the program.
    this.term.onData((d) => { if (this.exitCode === null) this.proc.write(d); });
    this.proc.onExit(({ exitCode, signal }) => {
      this.exitCode = exitCode;
      this.exitSignal = signal ?? 0;
      this.setStatus('exited');
      this.emit('render');
    });
  }

  screenText(lines = 40, scrollback = false): string {
    const buf = this.term.buffer.active;
    // Drop blank rows below the content first, then take the last `lines` rows.
    let end = buf.length;
    while (end > 0 && !buf.getLine(end - 1)?.translateToString(true).trim()) end--;
    const start = Math.max(scrollback ? 0 : buf.baseY, end - lines);
    const out: string[] = [];
    for (let y = start; y < end; y++) out.push(buf.getLine(y)?.translateToString(true) ?? '');
    return out.join('\n');
  }

  // Keys the user typed into this agent's own input line.
  type(d: string) {
    const submit = /[\r\n]/.test(d) && !d.startsWith('\x1b[200~');
    this.typedAt = submit ? 0 : Date.now();
    if (submit) this.echoOnly = false;
    this.proc.write(d);
  }

  tick() {
    if (this.status === 'exited') return;
    const tail = this.screenText(18);
    // the whole visible screen: a spinner line can sit far above the tail (a long task list or tips drawn under it)
    const screen = this.screenText(40);
    const sig = screen.replace(SIGNIFICANT, '');
    if (sig !== this.lastSig) { this.lastSig = sig; this.lastChange = Date.now(); }
    let next: Status;
    const err = BUSY.test(tail) ? null : agentError(tail);
    // A spinner normally means the banner is stale (work resumed after a reset), except the lower-priority wait, which
    // keeps one going at the limit. limitHint: the hub's log/server check (Hub.checkLimits) found this agent limited.
    if ((limitBanner(tail) && (!BUSY.test(tail) || LOW_PRIORITY_WAIT.test(tail))) || this.limitHint) next = 'limited';
    else if (err) next = 'error';
    // the wider look finds a dialog whose top frame is above the 18-line tail (a long body)
    else if (waitingForAnswer(tail) || liveDialog(screen)) next = 'blocked';
    // A visible "esc to interrupt" means real work, even right after launch (workers get their task as an argv
    // prompt and never pass through idle). Bare output without it is still startup noise.
    else if (BUSY.test(tail)) { this.lastBusy = Date.now(); next = 'working'; }
    else if (this.status === 'working' && Date.now() - this.lastBusy < BUSY_HOLD_MS) next = 'working';
    else if (this.quietFor(tail, screen) < (this.status === 'working' ? RELEASE_MS : this.status === 'starting' ? STARTUP_QUIET_MS : QUIET_MS)) next = this.status === 'starting' ? 'starting' : 'working';
    else next = 'idle';
    this.error = next === 'error' ? err! : '';
    const wasEcho = this.echoOnly;
    if (next !== 'working' || BUSY.test(tail) || ACTIVITY.test(screen)) this.echoOnly = false;
    else if (this.status === 'idle') this.echoOnly = Date.now() - this.typedAt < QUIET_MS;
    this.setStatus(next);
    if (wasEcho && !this.echoOnly) this.emit('render');   // real work took over: start animating
  }

  // How long the screen has been quiet: output silence, or (input box waiting, no spinner line) no significant change.
  private quietFor(tail: string, screen: string): number {
    const now = Date.now(), silent = now - this.lastOutput;
    if (now - this.lastChange <= silent || !inputBoxReady(tail) || ACTIVITY.test(screen)) return silent;
    return now - this.lastChange;
  }

  setStatus(s: Status) {
    if (s === this.status) return;
    const prev = this.status;
    this.status = s;
    if (s !== 'working' && s !== 'starting') this.settledSeq++;
    this.emit('status', s, prev);
  }

  // Type a prompt into the agent and submit it. onCheck: afterwards, watch whether the CLI really took it (see DELIVERY).
  deliver(text: string, onCheck?: (r: DeliveryResult) => void) {
    if (this.exitCode !== null) return;
    const body = this.term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text.replace(/\s*\n\s*/g, ' ');
    const probe = onCheck ? this.deliveryProbe(deliveryNeedle(text)) : null;
    this.proc.write(body);
    setTimeout(() => { if (this.exitCode === null) this.proc.write('\r'); }, 250);
    this.lastOutput = this.lastChange = Date.now();
    this.echoOnly = false;
    this.setStatus('working');
    if (onCheck && probe) this.watchDelivery(probe, onCheck);
  }

  // What the screen shows from one screen above the cursor down, counted now; later calls of the returned function count
  // the same region again. The marker follows the line through scrollback trimming, so an old copy of the same text
  // scrolling away can't hide a new one.
  private deliveryProbe(needle: string) {
    const marker = this.term.registerMarker(0);
    const region = () => {
      const buf = this.term.buffer.active;
      const from = Math.max(0, (marker && marker.line >= 0 ? marker.line : buf.baseY) - this.term.rows);
      const out: string[] = [];
      for (let y = from; y < buf.length; y++) out.push(buf.getLine(y)?.translateToString(true) ?? '');
      return compact(out.join('\n'));
    };
    const measure = () => { const r = region(); return { text: count(r, needle), pasted: count(r, PASTED) }; };
    return { before: measure(), measure, dispose: () => marker?.dispose() };
  }

  private watchDelivery(p: NonNullable<ReturnType<Agent['deliveryProbe']>>, onCheck: (r: DeliveryResult) => void) {
    const at = Date.now();
    const done = (r: DeliveryResult) => { clearInterval(t); p.dispose(); onCheck(r); };
    const t = setInterval(() => {
      if (this.exitCode !== null) return done('unknown');
      const now = p.measure();
      if (this.lastBusy > at || BUSY.test(this.screenText(18)) || now.text > p.before.text || now.pasted > p.before.pasted) return done('seen');
      // a question, a limit or an error on screen is a reaction of its own: not provably ignored, never typed again
      if (this.status === 'blocked' || this.status === 'limited' || this.status === 'error') return done('unknown');
      const age = Date.now() - at;
      if (age >= DELIVERY.CHECK_MS && this.status === 'idle') return done('unseen');
      if (age >= DELIVERY.GIVEUP_MS) return done('unknown');
    }, DELIVERY.POLL_MS);
    t.unref?.();
  }

  resize(cols: number, rows: number) {
    if (cols === this.term.cols && rows === this.term.rows) return;
    this.term.resize(cols, rows);
    if (this.exitCode === null) this.proc.resize(cols, rows);
  }

  kill() {
    if (this.exitCode === null) this.proc.kill();
    this.term.dispose();
  }
}

const KEYS: Record<string, string> = {
  enter: '\r', esc: '\x1b', escape: '\x1b', tab: '\t', 'shift-tab': '\x1b[Z', space: ' ',
  backspace: '\x7f', 'ctrl-c': '\x03', 'ctrl-d': '\x04',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
};

export function keyBytes(agent: Agent, key: string): string {
  const k = key.toLowerCase();
  if (agent.term.modes.applicationCursorKeysMode && /^(up|down|left|right)$/.test(k)) {
    return '\x1bO' + { up: 'A', down: 'B', right: 'C', left: 'D' }[k as 'up'];
  }
  return KEYS[k] ?? key;
}
