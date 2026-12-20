#!/usr/bin/env node
// Stand-in for a CLI that drops input it is not ready for (seen live: Claude Code after a restart, a startup notice
// took the first prompt's keys and its Enter only dismissed the notice). Raw mode, bracketed paste, no echo while
// swallowing. SWALLOW=n: the first n submitted lines vanish without a trace; after that it works like fake-agent.
const out = (s) => process.stdout.write(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let swallow = Number(process.env.SWALLOW ?? 1);
out('\x1b[?2004h✻ Welcome\r\n✔ Update installed · restart to apply\r\n> ');
let line = '';
let busy = false;
async function work(text) {
  busy = true;
  for (let i = 0; i < 3; i++) { out(`\r⠋ working… (esc to interrupt) ${i}`); await sleep(300); }
  out(`\r\x1b[K done: ${JSON.stringify(text.slice(-60))}\r\n> `);
  busy = false;
}
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  d = d.replace(/\x1b\[20[01]~/g, '');
  for (const k of d.match(/\x1b(?:\[[0-9;]*[A-Za-z~]|O[A-Z])|[\s\S]/g) ?? []) {
    if (k === '\r') {
      const l = line.trim(); line = '';
      if (swallow > 0) { swallow--; continue; }   // the notice closes; the prompt never existed
      out(`\r\n> ${l}\r\n`);
      if (l && !busy) work(l);
    } else if (!k.startsWith('\x1b')) { line += k; if (swallow <= 0) out(k); }
  }
});
