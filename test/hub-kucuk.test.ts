// Small hub fixes: gate numbers survive a restart; a claim by an unauthenticated tool names whose gate it was; an
// automatic yes never reads as "waiting for approval"; socket text is decoded across chunks (no '��'); Telegram cuts
// never split an emoji; `coban post --as <ad>` names an agentless script instead of 'anon'.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import { Gates, gateDecisionLine, gateOpenedLine, runSha } from '../src/gate.ts';
import { gateSeqPath, historyPath, loadGateSeq, readHistory, saveGateSeq } from '../src/history.ts';
import { cutText } from '../src/telegram-api.ts';
import { SOCK, type Config, type TelegramUser } from '../src/config.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-kucuk-'));
const USERS: TelegramUser[] = [
  { ad: 'alice', chatId: 1, rol: 'admin' },
  { ad: 'carol', chatId: 3, rol: 'member' },
];
const mk = (): Config => ({
  orchestrator: 'o',
  defaultRole: 'admin',
  telegram: { users: USERS },
  gateClasses: ['normal', 'prod'],
  gateAutoAllowed: ['prod'],
  gatePolicy: { admin: { prod: 'auto' }, member: { prod: { ask: ['admin'] } } },
  gateNotify: ['admin'],
  profiles: [{ id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' }],
} as Config);
const hubs: Hub[] = [];
const newHub = () => {
  const h = new Hub(mk());
  const told: string[] = [];
  h.notifier = (_t, x) => { told.push(x); };
  const sent: { ad: string; text: string }[] = [];
  h.bridge = { users: USERS, sendTo: async (u, text) => { sent.push({ ad: u.ad, text }); return 1; } };
  hubs.push(h);
  return { h, sent, told };
};
after(() => { for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} h.closeWorker(); } });
const worker = (h: Hub, owner: string, name: string) => h.spawn({ profile: 'o', role: 'worker', for: owner, task: 't', cwd: tmp, name }).id;
const until = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('zaman aşımı'); await new Promise((r) => setTimeout(r, 20)); } };

// ── (1) gate numbers ──
test('Gates.resume: numaralar verilen sayıdan sonra devam eder, geri gitmez', () => {
  const g = new Gates();
  g.resume(41);
  assert.equal(g.open('w', 'a'), 42);
  g.resume(10);
  assert.equal(g.open('w', 'b'), 43);
  assert.equal(g.lastSeq, 43);
});

test('loadGateSeq: dosya ile geçmişteki (ve döndürülmüş kopyadaki) en büyük gate numarası', () => {
  const d = fs.mkdtempSync(path.join(tmp, 'seq-'));
  const hist = path.join(d, 'history.jsonl');
  assert.equal(loadGateSeq(hist), 0, 'nothing yet');
  fs.writeFileSync(hist, JSON.stringify({ ts: 1, kind: 'event', id: 'w', text: 'gate #7 açıldı', gate: 7 }) + '\n');
  fs.writeFileSync(hist + '.1', JSON.stringify({ ts: 1, kind: 'event', id: 'w', text: 'x', gate: 12, cls: 'prod' }) + '\n');
  assert.equal(loadGateSeq(hist), 12);
  saveGateSeq(30, hist);
  assert.equal(fs.readFileSync(gateSeqPath(hist), 'utf8').trim(), '30');
  assert.equal(loadGateSeq(hist), 30);
  fs.writeFileSync(gateSeqPath(hist), 'bozuk');
  assert.equal(loadGateSeq(hist), 12, 'a broken file falls back to the history');
});

test('yeniden başlayan hub (listen) gate numarasını kaldığı yerden sürdürür; kaynak kimliği tekrar etmez', async () => {
  const file = gateSeqPath(historyPath());
  fs.writeFileSync(file, '41\n');
  const h = new Hub(mk());
  h.notifier = () => {};
  h.listen();
  try {
    await until(() => fs.existsSync(SOCK));
    const { seq } = await h.handle('user', 'gate_request', { title: 'yeniden' }) as any;
    assert.equal(seq, 42);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), '42', 'written down for the next start');
  } finally { h.shutdown(); fs.rmSync(file, { force: true }); }
  await until(() => !fs.existsSync(SOCK));
});

// ── (2) claim feed line ──
test("anon claim satırı 'anon' değil gate'in sahibini ve rolünü yazar", async () => {
  const { h } = newHub();
  const w = worker(h, 'carol', 'c1');
  const RUN = ['deploy', 'web'];
  const r = await h.handle(w, 'gate_request', { title: 'deploy', class: 'prod', run: RUN }) as any;
  await h.handle('user', 'gate_decide', { seq: r.seq, decision: 'yes', by: 'telegram:alice' });
  await h.handle('anon', 'gate_claim', { seq: r.seq, cls: 'prod', runSha: runSha(RUN) });
  const line = readHistory(200).filter((e) => e.gate === r.seq && /claim edildi/.test(e.text)).at(-1)!;
  assert.equal(line.text, `gate #${r.seq} claim edildi (carol · member)`);
  await h.handle('anon', 'gate_report', { seq: r.seq, ok: true, summary: 'tamam' });
  const rep = readHistory(200).filter((e) => e.gate === r.seq && /sonucu/.test(e.text)).at(-1)!;
  assert.match(rep.text, /^gate #\d+ sonucu \(carol · member\): ✓/);
  assert.doesNotMatch(line.text + rep.text, /anon/);
});

// ── (3) automatic yes ──
test("otomatik onaylı gate: ⛔ bildirimi yok, notify satırı '✔ otomatik onaylandı' ile başlar", async () => {
  const { h, sent, told } = newHub();
  const w = worker(h, 'alice', 'a1');
  const r = await h.handle(w, 'gate_request', { title: 'deploy', class: 'prod' }) as any;
  assert.equal(r.decision, 'yes');
  assert.ok(!told.some((x) => x.includes('⛔')), 'no "waiting" notification');
  assert.match(sent[0].text, /^✔ otomatik onaylandı · \[alice · a1 · g\d+\] deploy$/);
});

test('coban gate satırları: otomatik onay açıkça söylenir, bekleniyor denmez', () => {
  const auto = gateOpenedLine({ seq: 5, decision: 'yes', by: 'policy:admin' });
  assert.match(auto, /✔ gate #5 otomatik onaylandı \(policy:admin\)/);
  assert.doesNotMatch(auto, /bekleniyor|⛔/);
  assert.match(gateOpenedLine({ seq: 6 }), /⛔ gate #6 açıldı, kullanıcının kararı bekleniyor/);
  assert.equal(gateDecisionLine(5, 'yes', 'policy:admin'), 'gate #5: ✔ otomatik onaylandı (policy:admin)');
  assert.equal(gateDecisionLine(6, 'yes', 'telegram:alice'), 'gate #6: onaylandı');
  assert.equal(gateDecisionLine(7, 'no'), 'gate #7: reddedildi');
  assert.equal(gateDecisionLine(8, 'pending'), 'gate #8: zaman aşımı (karar yok)');
});

// ── UTF-8 ──
test("soket: bir karakter iki okuma arasında bölünse de metin bozulmaz ('uyanır 💤')", async () => {
  const h = new Hub(mk());
  h.notifier = () => {};
  const got: any[] = [];
  h.on('notify', (m) => got.push(m));
  h.listen();
  try {
    await until(() => fs.existsSync(SOCK));
    const text = 'uyanır 💤 brifing ğüşiöç';
    const raw = Buffer.from(JSON.stringify({ method: 'post', params: { to: 'user', text, as: 'brifing' } }) + '\n');
    const cut = raw.indexOf(Buffer.from('ı')) + 1;   // inside 'ı' (2 bytes)
    const cut2 = raw.indexOf(Buffer.from('💤')) + 2; // inside the emoji (4 bytes)
    const s = net.connect(SOCK);
    await new Promise<void>((r) => s.once('connect', () => r()));
    for (const [a, b] of [[0, cut], [cut, cut2], [cut2, raw.length]]) { s.write(raw.subarray(a, b)); await new Promise((r) => setTimeout(r, 40)); }
    await until(() => got.length > 0);
    s.end();
    assert.equal(got[0].text, text);
    assert.equal(got[0].from, 'brifing');
  } finally { h.shutdown(); }
  await until(() => !fs.existsSync(SOCK));
});

test('cutText emojiyi ortadan bölmez', () => {
  const s = 'ab💤cd';
  assert.equal(cutText(s, 3), 'ab', 'would end in half of 💤');
  assert.equal(cutText(s, 4), 'ab💤');
  assert.equal(cutText(s, 99), s);
  assert.equal(cutText('uyanır', 5), 'uyanı');
});

// ── post --as ──
test("post --as: anon betik o adla görünür; agent'ta yok sayılır; başkasının adı reddedilir", async () => {
  const { h } = newHub();
  const got: any[] = [];
  h.on('notify', (m) => got.push(m));
  await h.handle('anon', 'post', { to: 'user', text: 'sabah brifingi', as: 'brifing' });
  assert.equal(got.at(-1).from, 'brifing');
  await h.handle('anon', 'post', { to: 'user', text: 'adsız' });
  assert.equal(got.at(-1).from, 'anon', 'no --as: as before');
  const w = worker(h, 'carol', 'k1');
  await h.handle(w, 'post', { to: 'user', text: 'işçi', as: 'brifing' });
  assert.equal(got.at(-1).from, w, "an agent's identity is its token");
  for (const bad of ['coban', 'user', 'alice', w, 'Büyük', 'a b', 'x'.repeat(25)]) {
    await assert.rejects(() => h.handle('anon', 'post', { to: 'user', text: 'x', as: bad }) as Promise<unknown>, /post --as/, bad);
  }
});
