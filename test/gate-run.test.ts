// gateRun: a runAs owner's worker (another OS user) can't run an approved command with someone else's rights itself.
// When such a gate carries `run` and the answer is yes, coban runs the config's fixed executor
// (`<cmd…> <seq> -- <run…>`) in the config's fixed directory, without a shell, with a clean environment, and hands the
// worker the (redacted, 8 KB tail) result through gate_wait. Owners without runAs run their command themselves.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.ts';
import type { Config, TelegramUser } from '../src/config.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-gaterun-')));
const WRAP = path.join(tmp, 'wrap');
fs.writeFileSync(WRAP, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
const CWD = path.join(tmp, 'uret');
fs.mkdirSync(CWD);
const OUT = path.join(tmp, 'out');
fs.mkdirSync(OUT);
// The executor: writes what it got (argv, cwd, env) to OUT/<seq>.json, then acts on the approved command.
const EXEC = path.join(tmp, 'yurut');
fs.writeFileSync(EXEC, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
fs.writeFileSync(path.join(${JSON.stringify(OUT)}, a[1] + '.json'), JSON.stringify({ argv: a, cwd: process.cwd(), env: process.env }));
const run = a.slice(a.indexOf('--') + 1);
if (run[0] === 'uyu') setTimeout(() => {}, 30000);
else if (run[0] === 'yavas') setTimeout(() => { console.log('bitti'); }, 400);
else if (run[0] === 'cok') { process.stdout.write('x'.repeat(20000)); process.stderr.write(' anahtar sk-sahteDEGER1234567890abcdef son\\n'); process.exit(3); }
else { console.log('tamam ' + run.join(' ')); }
`, { mode: 0o755 });

const USERS: TelegramUser[] = [
  { ad: 'alice', chatId: 1, rol: 'admin' },
  { ad: 'bob', chatId: 2, rol: 'member', runAs: WRAP },
  { ad: 'carol', chatId: 3, rol: 'member' },
];
const mk = (gateRun: Config['gateRun'] | null = { cmd: [EXEC, 'onayli'], cwd: CWD }): Config => ({
  orchestrator: 'o',
  defaultRole: 'admin',
  telegram: { users: USERS },
  workerSocket: { path: path.join(tmp, 'w.sock') },
  gateClasses: ['normal', 'prod'],
  gatePolicy: { member: { prod: { ask: ['admin'] } } },
  ...(gateRun ? { gateRun } : {}),
  profiles: [{ id: 'o', title: 'o', cmd: 'sleep 30', promptArg: '' }],
} as Config);
const hubs: Hub[] = [];
const newHub = (gateRun?: Config['gateRun'] | null) => {
  for (const f of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, f));   // seq starts at 1 in every hub
  const h = new Hub(mk(gateRun));
  h.notifier = () => {};
  h.bridge = { users: USERS, sendTo: async () => 1 };
  hubs.push(h);
  return h;
};
after(() => { for (const h of hubs) { for (const id of [...h.order]) try { h.kill(id); } catch {} h.closeWorker(); } });
const worker = (h: Hub, owner: string, name: string) => h.spawn({ profile: 'o', role: 'worker', for: owner, task: 't', cwd: tmp, name }).id;
const seen = (seq: number) => { const f = path.join(OUT, `${seq}.json`); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined; };
const why = async (p: Promise<unknown>) => { try { await p; } catch (e: any) { return e.message; } return 'ok'; };
const open = async (h: Hub, w: string, run: string[]) => (await h.handle(w, 'gate_request', { title: 'deploy', class: 'prod', run }) as any).seq as number;
const yes = (h: Hub, seq: number, d = 'yes') => h.handle('user', 'gate_decide', { seq, decision: d, by: 'telegram:alice' });

test("runAs sahibin onaylı gate'i yürütücüyle: argv sırası seq -- run…, cwd config'teki", async () => {
  const h = newHub();
  const w = worker(h, 'bob', 'r1');
  const RUN = ['pr-merge', 'a/b', '12', "it's"];
  const seq = await open(h, w, RUN);
  await yes(h, seq);
  const r = await h.handle(w, 'gate_wait', { seq, timeout: 10 }) as any;
  assert.equal(r.decision, 'yes');
  assert.deepEqual(r.run, { code: 0, out: "tamam pr-merge a/b 12 it's\n" });
  const s = seen(seq);
  assert.deepEqual(s.argv, ['onayli', String(seq), '--', ...RUN]);
  assert.equal(s.cwd, CWD);
});

test("karar no ise çalışmaz; runAs'sız sahipte çalışmaz", async () => {
  const h = newHub();
  const w = worker(h, 'bob', 'r2');
  const seq = await open(h, w, ['pr-merge', 'a/b', '1']);
  await yes(h, seq, 'no');
  assert.deepEqual(await h.handle(w, 'gate_wait', { seq, timeout: 1 }), { decision: 'no' });
  const c = worker(h, 'carol', 'r2c');
  const cs = await open(h, c, ['pr-merge', 'a/b', '2']);
  await yes(h, cs);
  assert.deepEqual(await h.handle(c, 'gate_wait', { seq: cs, timeout: 1, full: true }), { decision: 'yes', by: 'telegram:alice', run: ['pr-merge', 'a/b', '2'] });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(seen(seq), undefined);
  assert.equal(seen(cs), undefined);
});

test("ortam temiz: Çoban'ın process.env'inden sahte SIR_X aktarılmaz", async () => {
  process.env.SIR_X = 'gizli-deger';
  try {
    const h = newHub();
    const w = worker(h, 'bob', 'r3');
    const seq = await open(h, w, ['pr-merge', 'a/b', '3']);
    await yes(h, seq);
    await h.handle(w, 'gate_wait', { seq, timeout: 10 });
    const env = seen(seq).env;
    assert.deepEqual(Object.keys(env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort(), ['COBAN_SOCK', 'HOME', 'LANG', 'PATH']);   // macOS adds that one to every process
    assert.equal(env.COBAN_SOCK, process.env.COBAN_SOCK);
    assert.ok(!JSON.stringify(env).includes('gizli-deger'));
  } finally { delete process.env.SIR_X; }
});

test('çıktı redakte, 8 KB kuyruk; gate_wait pending → sonuç', async () => {
  const h = newHub();
  const w = worker(h, 'bob', 'r4');
  const seq = await open(h, w, ['cok']);
  await yes(h, seq);
  const r = await h.handle(w, 'gate_wait', { seq, timeout: 10 }) as any;
  assert.equal(r.run.code, 3);
  assert.ok(Buffer.byteLength(r.run.out) <= 8192, `${Buffer.byteLength(r.run.out)} bayt`);
  assert.ok(r.run.out.endsWith('son\n'));
  assert.ok(!r.run.out.includes('sk-sahte'));
  assert.ok(r.run.out.includes('‹gizli›'));

  const s2 = await open(h, w, ['yavas']);
  await yes(h, s2);
  assert.deepEqual(await h.handle(w, 'gate_wait', { seq: s2, timeout: 0 }), { decision: 'yes', run: { pending: true } });
  assert.deepEqual(await h.handle(w, 'gate_wait', { seq: s2, timeout: 10 }), { decision: 'yes', run: { code: 0, out: 'bitti\n' } });
});

test('zaman aşımında süreç öldürülür, code null', async () => {
  const h = newHub({ cmd: [EXEC, 'onayli'], cwd: CWD, timeoutMs: 300 });
  const w = worker(h, 'bob', 'r5');
  const seq = await open(h, w, ['uyu']);
  const t0 = Date.now();
  await yes(h, seq);
  const r = await h.handle(w, 'gate_wait', { seq, timeout: 10 }) as any;
  assert.equal(r.run.code, null);
  assert.ok(Date.now() - t0 < 5000);
});

test("gateRun yoksa runAs sahibin run'lı gate'i ret", async () => {
  const h = newHub(null);
  const w = worker(h, 'bob', 'r6');
  assert.match(await why(h.handle(w, 'gate_request', { title: 'x', class: 'prod', run: ['pr-merge', 'a/b', '4'] })), /bu kullanıcının onaylı komutu için yürütücü yok/);
  assert.equal(await why(h.handle(w, 'gate_request', { title: 'x', class: 'prod' })), 'ok');   // no command: as before
  const c = worker(h, 'carol', 'r6c');
  assert.equal(await why(h.handle(c, 'gate_request', { title: 'x', class: 'prod', run: ['pr-merge', 'a/b', '5'] })), 'ok');
  // a broken gateRun counts as none
  const b = newHub({ cmd: [], cwd: 'goreli/dizin' } as any);
  const wb = worker(b, 'bob', 'r6b');
  assert.match(await why(b.handle(wb, 'gate_request', { title: 'x', class: 'prod', run: ['pr-merge', 'a/b', '6'] })), /yürütücü yok/);
});

test("runAs sahibin komutu: onaylayan rolsüz sınıfta açılmaz; sahibi kendi onaylarsa çalışmaz", async () => {
  const h = newHub();
  const w = worker(h, 'bob', 'r7');
  // 'normal' has no policy: anyone linked (bob too) could decide it
  assert.match(await why(h.handle(w, 'gate_request', { title: 'x', run: ['pr-merge', 'a/b', '7'] })), /onaylayan rol tanımlı değil/);
  // a policy that lets members approve: bob's own yes still doesn't run it with other rights
  const m = newHub();
  (m as any).cfg.gatePolicy = { member: { prod: { ask: ['member', 'admin'] } } };
  const wm = worker(m, 'bob', 'r7m');
  const seq = await open(m, wm, ['pr-merge', 'a/b', '8']);
  await m.handle('user', 'gate_decide', { seq, decision: 'yes', by: 'telegram:bob' });
  const r = await m.handle(wm, 'gate_wait', { seq, timeout: 5 }) as any;
  assert.deepEqual(r.run, { code: null, out: 'sahibi kendi komutunu onaylayamaz' });
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(seen(seq), undefined);
});

test('gateHumanOnly sınıfında politika onayı yürütücüyü çalıştırmaz', async () => {
  const h = newHub();
  (h as any).cfg.gateAutoAllowed = ['prod'];
  (h as any).cfg.gateHumanOnly = ['prod'];
  (h as any).cfg.gatePolicy = { member: { prod: 'auto' } };
  const w = worker(h, 'bob', 'r8');
  const r = await h.handle(w, 'gate_request', { title: 'x', class: 'prod', run: ['pr-merge', 'a/b', '9'] }) as any;
  assert.equal(r.by, 'policy:member');
  const x = await h.handle(w, 'gate_wait', { seq: r.seq, timeout: 5 }) as any;
  assert.deepEqual(x.run, { code: null, out: 'bu sınıfı yalnız bir kişi onaylar (gateHumanOnly)' });
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(seen(r.seq), undefined);
});
