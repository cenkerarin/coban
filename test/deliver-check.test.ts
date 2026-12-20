// Delivery check: a prompt typed into an agent that never shows up (no busy marker, no echo) is typed once more; a
// second miss tells the user once. A prompt the agent did take is never typed twice.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { DELIVERY } from '../src/agent.ts';
import { until, sleep, fakeProfile, ROOT } from './helpers.ts';

DELIVERY.CHECK_MS = 2500;
const swallow = (id: string, n: number) => ({ id, title: id, cmd: `${process.execPath} ${path.join(ROOT, 'test', 'fixtures', 'swallow-agent.mjs')}`, promptArg: '', env: { SWALLOW: String(n) } });
const hubs: Hub[] = [];
after(() => { for (const h of hubs) for (const id of [...h.order]) { try { h.kill(id); } catch {} } });
const mk = (p: any) => { const h = new Hub({ orchestrator: p.id, profiles: [p] }); hubs.push(h); return h; };
const times = (s: string, sub: string) => s.split(sub).length - 1;

test('first prompt swallowed after start: typed once more and answered once', async () => {
  const hub = mk(swallow('sw1', 1));
  const a = hub.spawn({ profile: 'sw1', role: 'orchestrator', cwd: os.tmpdir() });
  await until(() => a.status === 'idle', 8000);
  const m = hub.post('user', a.id, 'ILK-MESAJ-123');
  assert.ok(m.delivered);
  await until(() => a.screenText(60, true).includes('done:'), 12000);
  await sleep(DELIVERY.CHECK_MS + 1500);
  const scr = a.screenText(200, true);
  assert.equal(times(scr, 'done:'), 1, scr);
  assert.match(scr, /ILK-MESAJ-123/);
  assert.ok(m.delivered);
  assert.ok(!hub.log.some((x) => x.to === 'user' && /teslim edilemedi/.test(x.text)), 'no warning after a good retry');
});

test('swallowed twice: one warning to the user, no third try', async () => {
  const hub = mk(swallow('sw9', 9));
  const a = hub.spawn({ profile: 'sw9', role: 'orchestrator', cwd: os.tmpdir() });
  await until(() => a.status === 'idle', 8000);
  const m = hub.post('user', a.id, 'KAYIP-MESAJ');
  await until(() => hub.log.some((x) => x.from === 'coban' && x.to === 'user' && /teslim edilemedi/.test(x.text)), 20000);
  await sleep(DELIVERY.CHECK_MS * 2 + 1000);
  const warns = hub.log.filter((x) => x.from === 'coban' && x.to === 'user' && /teslim edilemedi/.test(x.text));
  assert.equal(warns.length, 1);
  assert.match(warns[0].text, new RegExp(`#${m.id} user → ${a.id}`));
  assert.ok(!warns[0].text.includes('KAYIP-MESAJ'), 'ids only, never the text');
  assert.ok(m.delivered, 'not queued for a third try');
});

test('a prompt the agent took is never typed again', async () => {
  const hub = mk(fakeProfile());
  const a = hub.spawn({ profile: 'fake', role: 'orchestrator', cwd: os.tmpdir() });
  await until(() => a.status === 'idle', 8000);
  hub.post('user', a.id, 'TEK-SEFER');
  await until(() => a.screenText(60, true).includes('TEK-SEFER"'), 8000);
  await sleep(DELIVERY.CHECK_MS + 2000);
  const scr = a.screenText(200, true);
  assert.equal((scr.match(/done: "[^\n]*TEK-SEFER/g) ?? []).length, 1, scr);
  assert.ok(!hub.log.some((x) => x.to === 'user' && /teslim edilemedi/.test(x.text)));
});
