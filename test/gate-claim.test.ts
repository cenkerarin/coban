// gate_claim / gate_report: a tool outside coban (on the main socket only) consumes an approved gate exactly once,
// bound to its class and the exact command (sha256 of the argv's JSON), within a time limit, and — for the configured
// human-only classes — only when a person (not a policy) said yes; it then reports the result once, as one redacted line.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { runSha } from '../src/gate.ts';
import { readHistory } from '../src/history.ts';
import type { Config, TelegramUser } from '../src/config.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-gateclaim-'));
const WRAP = path.join(tmp, 'wrap');
fs.writeFileSync(WRAP, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
const USERS: TelegramUser[] = [
  { ad: 'alice', chatId: 1, rol: 'admin' },
  { ad: 'bob', chatId: 2, rol: 'member', runAs: WRAP },
  { ad: 'carol', chatId: 3, rol: 'member' },
];
const mk = (): Config => ({
  orchestrator: 'o',
  defaultRole: 'admin',
  telegram: { users: USERS },
  workerSocket: { path: path.join(tmp, 'w.sock') },
  gateRun: { cmd: ['/usr/bin/true'], cwd: tmp },   // bob (runAs) may open gates with a command only when there is an executor
  gateClasses: ['normal', 'prod', 'danger'],
  gateAutoAllowed: ['prod', 'danger'],
  gatePolicy: { admin: { prod: 'auto', danger: 'auto' }, member: { prod: { ask: ['admin'] }, danger: { ask: ['admin'] } } },
  gateHumanOnly: ['danger'],
  gateNotify: ['admin'],
  profiles: [{ id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' }],
} as Config);
const hubs: Hub[] = [];
const newHub = () => {
  const h = new Hub(mk());
  h.notifier = () => {};
  const sent: { ad: string; text: string }[] = [];
  h.bridge = { users: USERS, sendTo: async (u, text) => { sent.push({ ad: u.ad, text }); return 1; } };
  hubs.push(h);
  return { h, sent };
};
after(() => { for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} h.closeWorker(); } });
const worker = (h: Hub, owner: string, name: string) => h.spawn({ profile: 'o', role: 'worker', for: owner, task: 't', cwd: tmp, name }).id;
const RUN = ['gh', 'pr', 'merge', '12', '--repo', 'a/b'];
const why = async (p: Promise<unknown>) => { try { await p; } catch (e: any) { return e.message; } return 'ok'; };

// a member's prod gate that alice approves from the phone
const approved = async (h: Hub, name: string, cls = 'prod', run = RUN) => {
  const w = worker(h, 'carol', name);
  const r = await h.handle(w, 'gate_request', { title: 'deploy', class: cls, run }) as any;
  await h.handle('user', 'gate_decide', { seq: r.seq, decision: 'yes', by: 'telegram:alice' });
  return { w, seq: r.seq as number };
};

test('onaylı gate bir kez claim edilir, ikinci claim kullanildi', async () => {
  const { h } = newHub();
  const { w, seq } = await approved(h, 'c1');
  const r = await h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha(RUN) }) as any;
  assert.equal(r.owner, 'carol');
  assert.equal(r.rol, 'member');
  assert.equal(r.by, 'telegram:alice');
  assert.equal(r.agent, w);
  assert.equal(typeof r.decidedAt, 'number');
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha(RUN) })), 'kullanildi');
  assert.ok(readHistory(200).some((e) => e.gate === seq && /claim/.test(e.text)));
});

test('run bir karakter farklıysa komut, sınıf farklıysa sinif, karar no ise karar, yoksa yok', async () => {
  const { h } = newHub();
  const { seq } = await approved(h, 'c2');
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha([...RUN.slice(0, 5), 'a/c']) })), 'komut');
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq, cls: 'danger', runSha: runSha(RUN) })), 'sinif');
  const w = worker(h, 'carol', 'c2n');
  const n = await h.handle(w, 'gate_request', { title: 'x', class: 'prod', run: RUN }) as any;
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq: n.seq, cls: 'prod', runSha: runSha(RUN) })), 'karar');   // still open
  await h.handle('user', 'gate_decide', { seq: n.seq, decision: 'no', by: 'telegram:alice' });
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq: n.seq, cls: 'prod', runSha: runSha(RUN) })), 'karar');
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq: 9999, cls: 'prod', runSha: runSha(RUN) })), 'yok');
  // after the refusals the right claim still works
  assert.equal((await h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha(RUN) }) as any).owner, 'carol');
});

test('15 dk sonra sure (saat enjekte)', async () => {
  const { h } = newHub();
  let now = 1_000_000;
  h.gates.now = () => now;
  const { seq } = await approved(h, 'c3');
  now += 15 * 60_000 + 1;
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha(RUN) })), 'sure');
  const b = await approved(h, 'c3b');
  now += 15 * 60_000;
  assert.equal((await h.handle('anon', 'gate_claim', { seq: b.seq, cls: 'prod', runSha: runSha(RUN) }) as any).owner, 'carol');
});

test('gateHumanOnly sınıfında policy onayı insan', async () => {
  const { h } = newHub();
  const w = worker(h, 'alice', 'c4');
  const r = await h.handle(w, 'gate_request', { title: 'drop', class: 'danger', run: ['rm', 'x'] }) as any;
  assert.equal(r.decision, 'yes');
  assert.equal(r.by, 'policy:admin');
  assert.equal(await why(h.handle('anon', 'gate_claim', { seq: r.seq, cls: 'danger', runSha: runSha(['rm', 'x']) })), 'insan');
  // a person's yes on the same class is fine
  const { seq } = await approved(h, 'c4b', 'danger', ['rm', 'y']);
  assert.equal((await h.handle('anon', 'gate_claim', { seq, cls: 'danger', runSha: runSha(['rm', 'y']) }) as any).by, 'telegram:alice');
});

test('işçi soketinden gate_claim ve gate_report ret', async () => {
  const { h } = newHub();
  const w = worker(h, 'bob', 'c5');
  const tok = ((await h.handle('user', 'agent_token', { id: w })) as any).token as string;
  const r = await h.handleWorker(tok, 'gate_request', { title: 'x', class: 'prod', run: RUN }) as any;
  await h.handle('user', 'gate_decide', { seq: r.seq, decision: 'yes', by: 'telegram:alice' });
  await assert.rejects(h.handleWorker(tok, 'gate_claim', { seq: r.seq, cls: 'prod', runSha: runSha(RUN) }), /izinli değil/);
  await assert.rejects(h.handleWorker(tok, 'gate_report', { seq: r.seq, ok: true, summary: 'x' }), /izinli değil/);
  assert.equal((await h.handle('anon', 'gate_claim', { seq: r.seq, cls: 'prod', runSha: runSha(RUN) }) as any).owner, 'bob');
});

test("rapor claim'siz ret, ikinci rapor ret; Telegram satırı biçimi; sahte sır redakte", async () => {
  const { h, sent } = newHub();
  const { w, seq } = await approved(h, 'c6');
  await assert.rejects(h.handle('anon', 'gate_report', { seq, ok: true, summary: 'x' }), /claim/);
  await h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha(RUN) });
  sent.length = 0;
  const SECRET = 'sk-' + 'A'.repeat(30);
  await h.handle('anon', 'gate_report', { seq, ok: true, summary: `bitti ${SECRET}`, undo: `gh pr revert 12 ${SECRET}`, ms: 12_000 });
  const line = `🛠 [carol · ${w} · g${seq}] gh pr merge 12 --repo a/b · ✓ 12 sn · geri al: gh pr revert 12 ‹gizli›`;
  assert.deepEqual(sent.map((s) => s.ad).sort(), ['alice', 'carol']);   // gateNotify (admin) + the gate's owner
  for (const s of sent) assert.equal(s.text, line);
  const hist = readHistory(500).filter((e) => e.gate === seq);
  assert.ok(hist.some((e) => e.text.includes('bitti ‹gizli›')), JSON.stringify(hist));
  assert.ok(!JSON.stringify(readHistory(500)).includes(SECRET));
  await assert.rejects(h.handle('anon', 'gate_report', { seq, ok: false, summary: 'y' }), /bildirildi/);
});

test('human-only sınıfın raporu uyarı önekiyle, başarısız ✗', async () => {
  const { h, sent } = newHub();
  const { w, seq } = await approved(h, 'c7', 'danger', ['rm', 'z']);
  await h.handle('anon', 'gate_claim', { seq, cls: 'danger', runSha: runSha(['rm', 'z']) });
  sent.length = 0;
  await h.handle('anon', 'gate_report', { seq, ok: false, summary: 'hata' });
  assert.equal(sent[0].text, `⚠️ [danger · onaylı · carol · ${w} · g${seq}] rm z · ✗`);
});

test('2 saat rapor yoksa tek satır', async () => {
  const { h, sent } = newHub();
  let now = 5_000_000;
  h.gates.now = () => now;
  const { seq } = await approved(h, 'c8');
  await h.handle('anon', 'gate_claim', { seq, cls: 'prod', runSha: runSha(RUN) });
  sent.length = 0;
  now += 2 * 3600_000 - 1; h.gateReportSweep();
  assert.equal(sent.length, 0);
  now += 2; h.gateReportSweep(); h.gateReportSweep();
  assert.deepEqual(sent.map((s) => s.text), [`g${seq} sonuç bildirilmedi`, `g${seq} sonuç bildirilmedi`]);   // alice + carol, once
  assert.ok(readHistory(500).some((e) => e.gate === seq && e.text === `g${seq} sonuç bildirilmedi`));
});
