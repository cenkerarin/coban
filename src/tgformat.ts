// Telegram rendering (parse_mode=HTML) of everything the phone bridge sends. A message is a TgDoc: a title coban itself
// writes (always the first line, bold), an optional command (<pre>), a body and a detail (folded, <blockquote expandable>).
// Every piece of text is HTML-escaped: nothing a sender wrote can become markup, so a worker can't fake coban's bold
// title line or a "[coban …]" frame. Senders' own text (`coban post`, agents, scripts with --as) may use a tiny markup:
//   "## Başlık"   → a bold line (as the body's first line: joins the title, "💬 brifing · Başlık")
//   "--- ayrıntı" → everything after it goes into the folded quote
// A body longer than FOLD lines folds its rest too, unless the sender placed "--- ayrıntı" (then they chose the fold). Over Telegram's limit the message is split at line boundaries into
// several, each with its tags closed; the same split also yields the plain text sent when Telegram refuses the HTML.

export type TgDoc = { title: string; preLabel?: string; pre?: string; body?: string; detail?: string; markup?: boolean; duz?: boolean };   // duz: a long body is not folded
type Kind = 'title' | 'bold' | 'line' | 'pre' | 'quote';
type Seg = { kind: Kind; text: string };
export type TgChunk = { html: string; plain: string };

export const FOLD = 12;          // body lines shown before the rest folds
export const NOTIFY_MAX = 12_000;   // all of a message to the user (brifing, orchestrator, weekly review): folded, split if need be
export const TG_LIMIT = 4000;    // visible characters per message (Telegram: 4096 after entity parsing)
const DETAIL_RE = /^-{3,}\s*ayr[ıi]nt[ıi]\s*$/iu;
const HEAD_RE = /^##\s+(.+)$/u;

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const lines = (s?: string) => (s === undefined || s === '' ? [] : s.replace(/\r\n?/g, '\n').split(/\n|\u2028|\u2029|\u0085/));
// never end a piece on half of a surrogate pair
const cut = (s: string, n: number) => { const c = s.charCodeAt(n - 1); return c >= 0xd800 && c <= 0xdbff ? n - 1 : n; };

// A plain string (an event, a command's answer): first line is the title, the rest the body, no markup.
export const docOf = (t: string | TgDoc): TgDoc => {
  if (typeof t !== 'string') return t;
  const i = t.indexOf('\n');
  return i < 0 ? { title: t } : { title: t.slice(0, i), body: t.slice(i + 1) };
};

// The doc as lines, each knowing how it is shown. `max` caps the visible text (the rest is dropped, "…" marks it).
export function segments(d: TgDoc, max = Infinity): Seg[] {
  let title = lines(d.title).join(' ').trim();
  const body = lines(d.body), detail = lines(d.detail);
  const shown: Seg[] = [], folded: Seg[] = detail.map((text) => ({ kind: 'quote' as const, text }));
  let inDetail = false, n = 0;
  const fold = d.duz ? Infinity : d.markup && body.some((l) => DETAIL_RE.test(l.trim())) ? Infinity : FOLD;
  body.forEach((l, i) => {
    if (d.markup && !inDetail && DETAIL_RE.test(l.trim())) { inDetail = true; return; }
    if (inDetail) { folded.splice(folded.length - detail.length, 0, { kind: 'quote', text: l }); return; }
    const h = d.markup ? HEAD_RE.exec(l.trim()) : null;
    if (h && i === 0) { title = `${title} · ${h[1].trim()}`; return; }
    if (n++ >= fold) { folded.splice(folded.length - detail.length, 0, { kind: 'quote', text: l }); return; }
    shown.push(h ? { kind: 'bold', text: h[1].trim() } : { kind: 'line', text: l });
  });
  while (shown.length && !shown.at(-1)!.text.trim()) shown.pop();                 // no blank lines before the fold
  while (folded.length && !folded[0].text.trim()) folded.shift();
  while (folded.length && !folded.at(-1)!.text.trim()) folded.pop();
  const label: Seg[] = d.pre && d.preLabel ? [{ kind: 'line', text: d.preLabel }] : [];
  const all: Seg[] = [{ kind: 'title', text: title }, ...label, ...lines(d.pre).map((text) => ({ kind: 'pre' as const, text })), ...shown, ...folded];
  let left = max;
  const out: Seg[] = [];
  for (const s of all) {
    if (left <= 0) break;
    if (s.text.length + 1 > left && left < Infinity) { out.push({ kind: s.kind, text: s.text.slice(0, cut(s.text, Math.max(0, left - 2))) + '…' }); break; }
    out.push(s);
    left -= s.text.length + 1;
  }
  return out;
}

function renderGroup(kind: Kind, ls: string[]): { html: string; plain: string } {
  const t = ls.map(esc);
  const plain = ls.join('\n');
  switch (kind) {
    case 'title': case 'bold': return { html: t.map((l) => (l ? `<b>${l}</b>` : '')).join('\n'), plain };
    case 'pre': return { html: `<pre>${t.join('\n')}</pre>`, plain };
    case 'quote': return { html: `<blockquote expandable>${t.join('\n')}</blockquote>`, plain };
    default: return { html: t.join('\n'), plain };
  }
}

function renderChunk(segs: Seg[]): TgChunk {
  const html: string[] = [], plain: string[] = [];
  for (let i = 0; i < segs.length;) {
    let j = i;
    while (j < segs.length && segs[j].kind === segs[i].kind) j++;
    const g = renderGroup(segs[i].kind, segs.slice(i, j).map((s) => s.text));
    html.push(g.html); plain.push(g.plain);
    i = j;
  }
  return { html: html.join('\n'), plain: plain.join('\n') };
}

// The doc as one or more messages, each at most `limit` visible characters and with every tag it opens closed.
export function renderTg(doc: string | TgDoc, opts: { max?: number; limit?: number } = {}): TgChunk[] {
  const limit = Math.max(16, opts.limit ?? TG_LIMIT);
  const chunks: Seg[][] = [];
  let cur: Seg[] = [], size = 0;
  for (let s of segments(docOf(doc), opts.max)) {
    for (;;) {
      const room = limit - size - (cur.length ? 1 : 0);
      if (s.text.length <= room) { cur.push(s); size += s.text.length + (cur.length > 1 ? 1 : 0); break; }
      if (cur.length && room < Math.min(200, s.text.length)) { chunks.push(cur); cur = []; size = 0; continue; }   // a fresh message
      const k = cut(s.text, Math.max(1, room));
      cur.push({ kind: s.kind, text: s.text.slice(0, k) });
      chunks.push(cur); cur = []; size = 0;
      s = { kind: s.kind, text: s.text.slice(k) };
    }
  }
  if (cur.length) chunks.push(cur);
  return chunks.map(renderChunk);
}

// A sender's message from the hub: agentText() quoted every line after the first with "  » " for pasting into other
// terminals; on the phone the title is coban's own bold line and the body is escaped, so the quoting comes off.
export function unquoteAgent(text: string): string {
  return text.split('\n').map((l, i) => (i > 0 && l.startsWith('  » ') ? l.slice(4) : l)).join('\n');
}

// Telegram refused the HTML (400 "can't parse entities"): send the plain text instead.
export const PARSE_ERR = /can't parse entities|can't find end|unsupported start tag|unclosed|parse entities/i;
