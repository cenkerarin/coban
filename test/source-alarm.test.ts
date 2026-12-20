// SourceAlarm (src/source-alarm.ts): a source failing over and over gives one notice, then a summary at most every
// 10 min, then one "✓ … yeniden çalışıyor".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SourceAlarm } from '../src/source-alarm.ts';
import { sleep } from './helpers.ts';

const ERR = 'kaynak: aws SQS işlemi başarısız';
const EXIT = (n: number) => `kaynak komutu bitti (çıkış kodu 1); ${n} sn sonra yeniden başlıyor`;

test('restart loop: one notice, silence, a summary after 10 min, one ✓ when fixed', async () => {
  let t = 0;
  const sent: string[] = [];
  const a = new SourceAlarm((m) => sent.push(m), { now: () => t, gatherMs: 30 });
  a.error(ERR); a.error(EXIT(1));
  await sleep(60);
  assert.deepEqual(sent, [`telegram kaynağı: ${ERR} · ${EXIT(1)}`]);
  for (let i = 2; i <= 12; i++) { t += 10_000; a.error(ERR); a.error(EXIT(Math.min(60, 2 ** (i - 1)))); }
  assert.equal(sent.length, 1, '24 lines in ~2 min → still one message');
  t = 10 * 60_000; a.error(ERR); a.error(EXIT(60));
  assert.equal(sent.length, 2);
  assert.match(sent[1], /^telegram kaynağı hâlâ başarısız \(12 kez\); son: kaynak: aws SQS/);
  t += 60_000; a.error(ERR); a.error(EXIT(60));
  assert.equal(sent.length, 2);
  a.healthy(); a.healthy();
  assert.deepEqual(sent.slice(2), ['✓ telegram kaynağı yeniden çalışıyor']);
  a.close();
});

test('no trouble → healthy says nothing; a different error after a fix is announced; the same one soon after is not', async () => {
  let t = 0;
  const sent: string[] = [];
  const a = new SourceAlarm((m) => sent.push(m), { now: () => t, gatherMs: 10 });
  a.healthy();
  assert.deepEqual(sent, []);
  a.error(ERR); await sleep(30); a.healthy();
  assert.equal(sent.length, 2);
  t += 60_000; a.error(ERR); await sleep(30);
  assert.equal(sent.length, 2, 'same error within 10 min: quiet');
  a.healthy();
  assert.equal(sent.length, 2, 'nothing announced → no ✓ either');
  a.error('kaynak: başka hata'); await sleep(30);
  assert.equal(sent[2], 'telegram kaynağı: kaynak: başka hata');
  a.close();
});

test('fixed while still gathering: the notice goes out, then ✓', () => {
  const sent: string[] = [];
  const a = new SourceAlarm((m) => sent.push(m), { gatherMs: 10_000 });
  a.error(ERR);
  a.healthy();
  assert.deepEqual(sent, [`telegram kaynağı: ${ERR}`, '✓ telegram kaynağı yeniden çalışıyor']);
  a.close();
});
