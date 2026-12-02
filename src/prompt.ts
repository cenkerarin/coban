// Reads an agent's permission question off its screen and works out the keys that answer it.
// Built against real Claude Code screens (test/fixtures/prompts). Claude Code's dialog looks like:
//
//   ─────────────────────────     top separator
//    Bash command                 title
//    Create empty b.txt file      description
//   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
//    touch b.txt                  body (command / diff)
//   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
//    Do you want to proceed?      question
//    ❯ 1. Yes                     options; ❯ marks the selected one, long labels wrap
//      2. Yes, and always allow access to …
//      3. No
//
// Options are chosen by moving the selection with arrow keys and pressing Enter, never by digit: some menus (the
// folder-trust dialog) have no numbers, and there the default selection is "No, exit".

export type PromptOption = { label: string; selected: boolean };
export type Prompt = {
  title: string;        // e.g. "Bash command", "Create file"
  body: string[];       // the command, file name or diff lines (a few)
  question: string;     // e.g. "Do you want to proceed?"
  options: PromptOption[];
  kind: 'menu' | 'yn';  // arrow-key menu, or a plain (y/n) question
  key: string;          // identity, so an answer meant for one prompt never lands on the next (covers `text` too)
  text: string;         // what approval rules match: title and EVERY content line of the dialog (Tip: lines too), " · "
  complete: boolean;    // `text` is provably the whole dialog: its top separator is on screen, no line limit was hit and
                        // no line contains " · " itself (else line boundaries would be ambiguous). Rules need this.
};
export type Choice = 'yes' | 'always' | 'no';

const MARK = /^\s*[❯›▶]\s*/;
const NUM = /^\s*(?:[❯›▶]\s*)?\d[.)]\s+/;
const SOLID = /^[\s─━═]{10,}$/;
const DASHED = /^[\s╌┄┈╍]{10,}$/;
const FOOTER = /^\s*(Esc to|Enter to|Tab to|ctrl\+|↑↓)/i;
const YN = /\((y\/n)\)|\[y\/N\]|\[Y\/n\]/;

export function parsePrompt(screen: string): Prompt | null {
  const L = screen.split('\n').map((l) => l.replace(/\s+$/, ''));
  const tail = Math.max(0, L.length - 20);
  let mi = -1;
  for (let i = L.length - 1; i >= tail; i--) if (MARK.test(L[i]) && !/^\s*❯\s*$/.test(L[i])) { mi = i; break; }
  if (mi < 0) return parseYN(L);

  // the option block around the selected line
  const numbered = NUM.test(L[mi]);
  const isOpt = (l: string) => !!l.trim() && !FOOTER.test(l) && !SOLID.test(l) && !DASHED.test(l);
  const isNum = (l: string) => NUM.test(l);
  let a = mi, b = mi;
  if (numbered) {
    // upwards: numbered lines and their wrapped continuations, stopping at the question
    for (let i = mi - 1; i >= 0 && isOpt(L[i]); i--) {
      if (isNum(L[i])) a = i;
      else if (!/^\s{4,}\S/.test(L[i])) break;
    }
    while (b + 1 < L.length && isOpt(L[b + 1]) && (isNum(L[b + 1]) || /^\s{4,}\S/.test(L[b + 1]))) b++;
  } else {
    while (a > 0 && isOpt(L[a - 1])) a--;
    while (b + 1 < L.length && isOpt(L[b + 1])) b++;
  }
  const options: PromptOption[] = [];
  for (const l of L.slice(a, b + 1)) {
    const selected = MARK.test(l);
    const text = l.replace(MARK, '').replace(/^\s*\d[.)]\s+/, '').trim();
    if (numbered && !isNum(l) && options.length) options[options.length - 1].label += ' ' + text;
    else options.push({ label: text, selected });
  }

  // question: nearest non-empty line above; context: up to the solid separator
  let qi = a - 1;
  while (qi >= 0 && !L[qi].trim()) qi--;
  const question = (L[qi] ?? '').trim();
  // Frame lines (the solid top border, the dashed body separators) start at column 0; the dialog's content is indented.
  // So a separator-looking line inside a command (" ────") is content, never the border: it can't cut the lines above
  // it out of `text`. Every content line goes into `text`; a blank or unindented line inside the frame (unknown
  // layout) makes the prompt incomplete rather than silently dropping something.
  const ctx: string[] = [];
  let top = false, capped = false, odd = false;
  for (let i = qi - 1; i >= 0; i--) {
    const l = L[i];
    if (FRAME_SOLID.test(l)) { top = true; break; }
    if (FRAME_DASHED.test(l)) continue;
    if (!l.trim()) { odd = true; continue; }
    if (!/^\s/.test(l)) odd = true;
    if (ctx.length >= MAX_CTX) { capped = true; break; }
    ctx.unshift(l.trim());
  }
  const lines = ctx.filter((l) => !/^Tip:/i.test(l));   // display only; `text` keeps them
  const title = lines[0] ?? question;
  const body = lines.slice(1, 5);
  const text = ctx.join(' · ');
  const complete = top && !capped && !odd && ctx.length > 0 && !ctx.some((l) => l.includes('·'));
  return { title, body, question, options, kind: 'menu', text, complete, key: `${title}|${question}|${options.map((o) => o.label).join('|')}|${text}` };
}
const MAX_CTX = 14;
const FRAME_SOLID = /^[─━═]{10,}\s*$/;
const FRAME_DASHED = /^[╌┄┈╍]{10,}\s*$/;

function parseYN(L: string[]): Prompt | null {
  // only the question being answered right now: among the last two non-empty lines
  const recent = L.map((l, i) => [l, i] as const).filter(([l]) => l.trim()).slice(-2).map(([, i]) => i);
  for (const i of recent.reverse()) {
    if (!YN.test(L[i])) continue;
    const question = L[i].trim();
    const ctx = L.slice(Math.max(0, i - 4), i).map((l) => l.trim()).filter(Boolean);
    // A (y/n) question has no frame: what is above the last 4 lines is unknown, so it is never `complete`.
    const text = ctx.join(' · ');
    return { title: ctx[0] ?? question, body: ctx.slice(1), question, options: [], kind: 'yn', text, complete: false, key: `yn|${question}|${text}` };
  }
  return null;
}

// Which option a choice picks. "always" is only offered when the menu has a "Yes, and …" option that isn't a
// mode switch; the UI shows its exact label so the user knows what it grants.
export function pickOption(p: Prompt, choice: Choice): number {
  const o = p.options.map((x) => x.label);
  if (choice === 'yes') {
    const plain = o.findIndex((l) => /^(yes|evet)\b/i.test(l) && !/^yes,? and\b/i.test(l));
    if (plain >= 0) return plain;
    const yes = o.findIndex((l) => /^(yes|evet)\b/i.test(l));
    if (yes >= 0) return yes;
    return o.findIndex((l) => /^(trust|allow|approve|continue|proceed|accept|run|izin ver|İzin ver|devam)\b/i.test(l));
  }
  if (choice === 'always') return o.findIndex((l) => /^yes,? and\b/i.test(l) && !/auto mode|bypass/i.test(l));
  const no = o.findIndex((l) => /^(no|hayır|Hayır|back|cancel|deny|reject|iptal|İptal)\b/i.test(l));
  return no >= 0 ? no : o.length - 1;
}

// Keys that make the choice: arrows from the current selection, then Enter. `appCursor` follows the terminal's
// application-cursor mode (DECCKM), which changes what the arrow keys send.
export function answerKeys(p: Prompt, choice: Choice, appCursor: boolean): string[] | null {
  if (p.kind === 'yn') return [choice === 'no' ? 'n' : 'y', '\r'];
  const target = pickOption(p, choice);
  if (target < 0) return null;
  const from = Math.max(0, p.options.findIndex((o) => o.selected));
  const arrow = (appCursor ? '\x1bO' : '\x1b[') + (target > from ? 'B' : 'A');
  return [...Array(Math.abs(target - from)).fill(arrow), '\r'];
}

export function answerIndexKeys(p: Prompt, target: number, appCursor: boolean): string[] | null {
  if (p.kind !== 'menu' || !Number.isInteger(target) || target < 0 || target >= p.options.length) return null;
  const from = Math.max(0, p.options.findIndex((o) => o.selected));
  const arrow = (appCursor ? '\x1bO' : '\x1b[') + (target > from ? 'B' : 'A');
  return [...Array(Math.abs(target - from)).fill(arrow), '\r'];
}
