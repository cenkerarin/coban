// Fake external update source for test/update-source.test.ts: a plain Node script.
// argv: <scenario.json> <dir>. Scenario: { lines: string[], stderr?: string[], exitAfter?: number (exit code once the
// lines are out) }. Appends each start/term to <dir>/runs and each ack it reads on stdin to <dir>/acks.
import fs from 'node:fs';
import path from 'node:path';

const [scenarioPath, dir] = process.argv.slice(2);
const sc = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
const log = (f, s) => fs.appendFileSync(path.join(dir, f), s + '\n');
log('runs', 'start');
process.on('SIGTERM', () => { log('runs', 'term'); process.exit(0); });

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    try { log('acks', JSON.parse(line).ack); } catch { log('acks', `?${line}`); }
  }
});

for (const l of sc.stderr ?? []) process.stderr.write(l + '\n');
process.stdout.write((sc.lines ?? []).map((l) => l + '\n').join(''), () => {
  if (typeof sc.exitAfter === 'number') setTimeout(() => process.exit(sc.exitAfter), 50);
});
setInterval(() => {}, 1 << 30);
