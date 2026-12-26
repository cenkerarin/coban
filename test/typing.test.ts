// Typing into the chat: the CLI's echo of the keys must not start the "working" animation, and is drawn at once.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startCoban, until, sleep, type Coban } from './helpers.ts';

let c: Coban;
after(async () => { await c?.stop(); });

test('typing draws the echo and nothing else; submitting still animates', async () => {
  c = await startCoban();
  c.write('\r'); await sleep(300); c.write('1');
  await until(async () => /orkestra .*idle/.test(await c.cli('', 'agents')), 15000);
  await sleep(3000);

  for (const ch of 'merhaba') { c.write(ch); await sleep(120); }
  await until(() => c.screen().includes('merhaba'));
  // the echo still counts as activity for the hub: no queued mail may be typed into the half-written line
  await until(async () => /orkestra .*working/.test(await c.cli('', 'agents')), 1500);
  await sleep(300);
  const b0 = c.bytes();
  await sleep(700);
  assert.equal(c.bytes() - b0, 0, 'no animation frames for a typed echo');

  c.write('\r');
  await sleep(200);
  const b1 = c.bytes();
  await sleep(500);
  assert.ok(c.bytes() - b1 > 0, 'real work animates');
});
