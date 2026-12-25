#!/usr/bin/env node
// Stand-in for a CLI whose screen never goes quiet: decoration glyphs keep moving over the conversation area while the
// input box at the bottom waits (seen live: a startup animation that never stopped). Full-screen redraws by cursor
// position, raw mode, bracketed paste. ANIM selects the screen:
//   box   → input box + animation; a submitted line is echoed with a reply and the box waits again
//   spin  → like box, but after a submitted line a spinner status line stays above the box (its counter frozen)
//   spinlist → like spin, but a fixed 20-line task list sits between the spinner line and the box
//   nobox → animation only, no input box (an animated login/splash screen)
const out = (s) => process.stdout.write(s);
const mode = process.env.ANIM ?? 'box';
const rows = process.stdout.rows || 30, cols = process.stdout.columns || 100;
const at = (r, c, s) => out(`\x1b[${r};${c}H${s}`);
const GLYPHS = ['✻', '*', '⠂', '⠈', '⡀', '·', '✢', '✶'];
const chat = ['✻ Welcome to Fake Code', '', '  cwd: /tmp/demo'];
let input = '';
let spinner = null;
let spinRow = 0;
const LIST = Array.from({ length: 20 }, (_, i) => `  ☐ task ${i + 1}: keep the tests green`);
const box = mode !== 'nobox';
const bottom = box ? rows - 5 : rows - 1;   // last conversation row

function frame() {
  out('\x1b[?2004h\x1b[2J');
  chat.forEach((l, i) => at(1 + i, 1, l));
  if (spinner && mode === 'spinlist') { spinRow = chat.length + 1; at(spinRow, 1, spinner); LIST.forEach((l, i) => at(spinRow + 1 + i, 1, l)); }
  else if (spinner) at(spinRow = bottom - 1, 1, spinner);
  if (box) {
    at(rows - 3, 1, '─'.repeat(cols));
    at(rows - 2, 1, input ? `❯ ${input}` : '❯ Try "fix lint errors"');
    at(rows - 1, 1, '─'.repeat(cols));
    at(rows, 1, '  ⏵⏵ auto mode on (shift+tab to cycle)');
  }
}
frame();

let flakes = [];
setInterval(() => {
  for (const [r, c] of flakes) at(r, c, ' ');
  flakes = Array.from({ length: 12 }, () => [6 + Math.floor(Math.random() * (bottom - 8)), 40 + Math.floor(Math.random() * 30)]);
  for (const [r, c] of flakes) at(r, c, GLYPHS[Math.floor(Math.random() * GLYPHS.length)]);
  if (spinner) at(spinRow, 1, `${GLYPHS[Math.floor(Math.random() * GLYPHS.length)]}${spinner.slice(1)}`);
  if (box) at(rows - 2, 3 + (input ? input.length : 0) + 1, '');
}, 80);

process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  d = d.replace(/\x1b\[20[01]~/g, '');
  for (const k of d.match(/\x1b(?:\[[0-9;]*[A-Za-z~]|O[A-Z])|[\s\S]/g) ?? []) {
    if (k === '\r') {
      const l = input.trim(); input = '';
      if (!l) continue;
      chat.push(`> ${l}`);
      if (mode === 'spin' || mode === 'spinlist') spinner = '✳ Puttering… (9m 46s · ↓ 21.7k tokens)';
      else chat.push(`⏺ done: ${l}`);
      frame();
    } else if (!k.startsWith('\x1b') && box) { input += k; frame(); }
  }
});
