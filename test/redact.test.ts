// redact (src/redact.ts): linear time on hostile input (a 1 MiB commit subject or message must not lock the event loop),
// and the JWT pattern masks exactly what the earlier, quadratic pattern did (adjacent and prefixed tokens included).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, MASK } from '../src/redact.ts';

// The pattern set before the linear JWT rewrite: the reference for what must stay masked.
const OLD = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,
  /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bxox[bpas]-[A-Za-z0-9-]{10,}/g,
];
const B64 = /[A-Za-z0-9+/_-]{41,}={0,2}/g;
const looksRandom = (s: string) => /\d/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s);
function oldRedact(text: string) {
  let out = text;
  for (const re of OLD) out = out.replace(re, MASK);
  return out.replace(B64, (m) => (looksRandom(m) ? MASK : m));
}

test('redact is linear on hostile input: repeated eyJ, prefixes, base64 runs, PEM headers', () => {
  const big = 1 << 16;   // the old JWT pattern needed ~2 s here (quadratic); linear is a few ms
  const inputs = [
    'eyJ'.repeat(big / 3),
    'eyJabcd.'.repeat(big / 8),
    'eyJabcd.efgh'.repeat(big / 12),
    ('eyJ'.repeat(50) + '.').repeat(big / 151),
    'x' + 'eyJ'.repeat(big / 3),
    'sk-'.repeat(big / 3),
    'ghp_'.repeat(big / 4),
    'xoxb-'.repeat(big / 5),
    ('A1b'.repeat(13) + ' ').repeat(big / 40),
    '-----BEGIN A-----'.repeat(big / 17),
    '-----BEGIN '.repeat(big / 11),
    '-----BEGIN X-----' + '-----END '.repeat(big / 9),
  ];
  for (const s of inputs) {
    const t0 = performance.now();
    redact(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 400, `${JSON.stringify(s.slice(0, 24))}… (${s.length}) took ${ms.toFixed(0)} ms`);
  }
});

test('JWT masking unchanged: adjacent, prefixed, chained, dotted neighbours (fuzzed against the old pattern)', () => {
  const cases = [
    'eyJhbGciOi.eyJzdWIi.sig', 'xeyJabcd.efgh.ij', 'abc.eyJabcd.efgh.ij', 'eyJa.eyJabcd.efgh.x',
    'eyJabcd.efgh.ij.eyJabcd.efgh.kl', 'eyJabcd.efgh.eyJabcd.efgh.', 'a-eyJabcd.efgh.', 'eyJeyJeyJ.abcd.',
    'eyJab.eyJabcd.efgh.ij', 'eyJabcd.efg.eyJabcd.efgh.', '_eyJabcd.efgh.ij x', 'eyJabcd..efgh.', 'eyJabcd.efgh',
  ];
  for (const c of cases) assert.equal(redact(c), oldRedact(c), c);
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  const alpha = ['e', 'y', 'J', 'eyJ', 'eyJ', 'a', 'b', '1', '_', '-', '.', '.', ' ', 'x'];
  for (let i = 0; i < 30000; i++) {
    let s = '';
    for (let k = rnd(30); k > 0; k--) s += alpha[rnd(alpha.length)];
    assert.equal(redact(s), oldRedact(s), JSON.stringify(s));
  }
});
