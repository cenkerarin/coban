// The screen is drawn by diff against the previous frame (Tui.prev). These tests replay what render() writes into a
// tiny VT model and check that no row is left showing an old frame after a height change or a gate decision.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Tui } from '../src/tui.ts';
import { Gates } from '../src/gate.ts';
import type { Hub } from '../src/hub.ts';

// Minimal VT: CUP, ED 2, EL, SGR/private modes ignored, printable text. Height changes keep the bottom rows
// (content scrolls up on shrink, a blank row is added at the bottom on grow) — what cmux/ghostty do.
class Screen {
  grid: string[][];
  r = 0; c = 0; cols: number; rows: number;
  constructor(cols: number, rows: number) { this.cols = cols; this.rows = rows; this.grid = Array.from({ length: rows }, () => this.blank()); }
  blank() { return Array<string>(this.cols).fill(' '); }
  resize(rows: number) {
    while (this.grid.length > rows) this.grid.shift();
    while (this.grid.length < rows) this.grid.push(this.blank());
    this.rows = rows; this.r = Math.min(this.r, rows - 1);
  }
  write(s: string) {
    const re = /\x1b\[([?0-9;]*)([A-Za-z])|\x1b.|([^\x1b])/gsu;
    for (const m of s.matchAll(re)) {
      if (m[3] !== undefined) {
        const ch = m[3];
        if (ch < ' ') continue;
        if (this.c < this.cols) this.grid[this.r][this.c] = ch;
        this.c++;
        continue;
      }
      const [p, f] = [m[1] ?? '', m[2]];
      if (f === 'H') { const [y, x] = p.split(';').map((n) => +n || 1); this.r = Math.min(y - 1, this.rows - 1); this.c = x - 1; }
      else if (f === 'J' && p === '2') this.grid = Array.from({ length: this.rows }, () => this.blank());
      else if (f === 'K' && (p === '' || p === '0')) for (let x = this.c; x < this.cols; x++) this.grid[this.r][x] = ' ';
    }
  }
  text(y: number) { return this.grid[y].join(''); }
}

const out = process.stdout as unknown as { columns: number; rows: number; write: (s: string) => boolean };
const saved = { cols: Object.getOwnPropertyDescriptor(out, 'columns'), rows: Object.getOwnPropertyDescriptor(out, 'rows'), write: out.write };
afterEach(() => {
  for (const [k, d] of [['columns', saved.cols], ['rows', saved.rows]] as const) {
    if (d) Object.defineProperty(out, k, d); else delete (out as any)[k];
  }
  out.write = saved.write;
});

function setup(W: number, H: number) {
  const scr = new Screen(W, H);
  Object.defineProperty(out, 'columns', { value: W, configurable: true, writable: true });
  Object.defineProperty(out, 'rows', { value: H, configurable: true, writable: true });
  out.write = (s: string) => { scr.write(s); return true; };
  const hub = Object.assign(new EventEmitter(), {
    cfg: { profiles: [] }, agents: new Map(), order: [] as string[], log: [], board: [], focus: '', orchestratorId: '',
    confirms: [], confirmUI: false, gates: new Gates(), size: { cols: 0, rows: 0 },
    boardUnread: () => 0, markBoardRead: () => {}, record: () => {}, approvals: () => [], usage: () => [], stats: () => new Map(),
    resizeAll(c: number, r: number) { this.size = { cols: c, rows: r }; },
  });
  const tui = new Tui(hub as unknown as Hub);
  tui.schedule = () => {};
  tui.anim = false;
  return { scr, hub, tui };
}

const BANNER = /gate onay bekliyor/;

test('status bar row never left stale after rows shrink without resize event', () => {
  const { scr, tui } = setup(160, 30);
  tui.render();
  scr.resize(29); out.rows = 29;          // terminal shrank; no 'resize' event reached us (yet)
  tui.render();
  for (let y = 0; y < 28; y++) assert.doesNotMatch(scr.text(y), /\^b komut/, `row ${y} still shows a status bar`);
  assert.match(scr.text(28), /\^b komut/);
  for (let y = 0; y < 29; y++) assert.equal(scr.text(y).trimEnd(), tui.prev[y].replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trimEnd(), `row ${y} differs from the frame`);
});

test('gate banner gone after gate decided', () => {
  const { scr, hub, tui } = setup(160, 30);
  hub.gates.open('w1', 'deploy prod');
  tui.render();
  assert.match(scr.text(29), BANNER);
  // cmux resizes the pane down and back up (prompt box shown/hidden): the terminal scrolls the old bar up a row, but
  // stdout's size is the same by the time Node reads it, so no 'resize' event is emitted — only SIGWINCH.
  tui.watchSize();
  scr.resize(29); scr.resize(30);
  process.emit('SIGWINCH' as any);
  tui.render();
  hub.gates.decide(1, 'yes');               // decided from the phone
  tui.render();
  for (let y = 0; y < 30; y++) assert.doesNotMatch(scr.text(y), BANNER, `row ${y}: ${scr.text(y).trim()}`);
  assert.match(scr.text(29), /\^b komut/);
  process.off('SIGWINCH', tui.winch); process.stdout.off('resize', tui.onResize);
});
