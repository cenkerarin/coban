// Event log wired into the hub (docs/specs/2026-12-24-olay-kaydi-design.md §14 stage 2): one task id (`is`) per task,
// kept through the queue, a takeover and the next session (K4); the hub's decision points write their events; nothing
// from a screen, a gate's title/detail or a message body reaches the log.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fakeProfile, until, sleep } from './helpers.ts';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-olayhub-'));
process.env.COBAN_OLAY_DIR = DIR;   // before the hub module reads it (olayDir() reads it on every call anyway)
const { Hub } = await import('../src/hub.ts');
const { readOlay, IS_RE, OLAY_ALANLARI, ORTAK_ALANLAR } = await import('../src/olay.ts');
const { readSession } = await import('../src/session.ts');
const { runSha } = await import('../src/gate.ts');
type Config = import('../src/config.ts').Config;
type OlayV1 = import('../src/olay.ts').OlayV1;

const hubs: InstanceType<typeof Hub>[] = [];
const newHub = (cfg: Config) => { const h = new Hub(cfg); h.notifier = () => {}; hubs.push(h); return h; };
after(() => { for (const h of hubs) for (const id of [...h.order]) try { h.kill(id); } catch {} });

const olaylar = (): OlayV1[] => readOlay({ dir: DIR, uyar: () => {} });
const of = (t: string, f: (e: OlayV1) => boolean = () => true) => olaylar().filter((e) => e.t === t && f(e));
const one = (t: string, f: (e: OlayV1) => boolean = () => true) => { const x = of(t, f); assert.equal(x.length, 1, `${t}: ${JSON.stringify(x)}`); return x[0]; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-olayhub-w-'));
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });

test('spawn → verify fails → verify passes → done: basladi, 2 × verify, gorev.bitti with the same is; queue keeps its is', async () => {
  const h = newHub({ orchestrator: 'fake', verifyTries: 3, profiles: [fakeProfile()] });
  const dir = tmp();
  git(dir, 'init', '-q'); fs.writeFileSync(path.join(dir, 'a'), '1'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'ilk');
  const check = 'n=$(cat n 2>/dev/null || echo 0); n=$((n+1)); echo $n > n; [ $n -ge 2 ] || { echo FAIL-OUT; exit 4; }';
  const secret = 'sk-ant-api03-' + 'A'.repeat(40);
  h.spawn({ profile: 'fake', role: 'worker', name: 'v', task: `HEDEF: düzelt ${secret} ve bana yaz: ali@example.com`, cwd: dir, verify: check });
  h.enqueue({ profile: 'fake', name: 'sonra', task: 'sonraki iş', cwd: dir, after: ['v'] });

  const bas = one('gorev.basladi', (e) => e.id === 'v');
  assert.match(String(bas.is), IS_RE);
  assert.equal(bas.profil, 'fake');
  assert.equal(bas.cmd, path.basename(process.execPath));
  assert.equal(bas.worktree, false);
  assert.equal(bas.repo, path.basename(dir));
  assert.equal(bas.alt, '.');
  assert.match(String(bas.basSha), /^[0-9a-f]{40}$/);
  assert.equal(bas.verify, check);
  assert.ok(String(bas.gorev).startsWith('HEDEF: düzelt'));
  assert.ok(!String(bas.gorev).includes(secret) && !String(bas.gorev).includes('ali@example.com'), 'task text is redacted');
  assert.match(String(bas.gorevSha), /^[0-9a-f]{64}$/);
  const kuyruk = one('gorev.kuyruk', (e) => e.id === 'sonra');
  assert.deepEqual(kuyruk.after, ['v']);
  assert.notEqual(kuyruk.is, bas.is);

  await until(() => of('verify', (e) => e.is === bas.is).length >= 2, 20000);
  const [v1, v2] = of('verify', (e) => e.is === bas.is);
  assert.deepEqual([v1.deneme, v1.sonuc, v1.kod, v1.max], [1, 'kaldi', 4, 3]);
  assert.deepEqual([v2.deneme, v2.sonuc, v2.kod], [2, 'gecti', 0]);
  assert.equal(typeof v1.ms, 'number');

  // the queued job starts under the task id it was given in the queue
  await until(() => of('gorev.basladi', (e) => e.id === 'sonra').length === 1, 8000);
  assert.equal(one('gorev.basladi', (e) => e.id === 'sonra').is, kuyruk.is);

  fs.writeFileSync(path.join(dir, 'b'), '2'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'iş');
  h.post('v', 'user', 'mesaj gövdesi GIZLI-GOVDE');   // from v: does not wake it up
  h.kill('v');
  await until(() => of('gorev.bitti', (e) => e.is === bas.is).length === 1, 8000);
  const bitti = one('gorev.bitti', (e) => e.is === bas.is);
  assert.equal(bitti.sonuc, 'bitti');
  assert.equal(bitti.verifySon, 'gecti');
  assert.equal(bitti.commitSayisi, 1);
  assert.match(String(bitti.sonSha), /^[0-9a-f]{40}$/);
  assert.notEqual(bitti.sonSha, bas.basSha);
  assert.ok(Number(bitti.msgIn) >= 1, 'the verify failure');
  assert.equal(bitti.msgOut, 1);
  assert.equal(typeof bitti.ms, 'number');
  h.kill('sonra');
});

test('limit → takeover: the new worker keeps the is, devir{devredildi}, no second gorev.basladi, one gorev.bitti', async () => {
  const sh = (s: string) => `sh -c '${s}'`;
  const h = newHub({ orchestrator: 'a2', profiles: [
    { id: 'a1', title: 'A1', cmd: sh('echo working; echo You have hit your usage limit · resets 3pm; sleep 30'), promptArg: '' },
    { id: 'a2', title: 'A2', cmd: sh('sleep 30'), promptArg: '' },
  ] });
  h.handoffVerifyMs = 300;
  h.spawn({ profile: 'a1', role: 'worker', name: 'w', task: 'HEDEF: devir görevi', cwd: os.tmpdir() });
  const is = one('gorev.basladi', (e) => e.id === 'w').is;
  await until(() => h.agents.has('w-devir') && !h.agents.has('w'), 10000);
  const lim = one('limit', (e) => e.id === 'w');
  assert.equal(lim.is, is);
  assert.equal(lim.profil, 'a1');
  const d = one('devir', (e) => e.is === is && e.sonuc === 'devredildi');
  assert.deepEqual([d.neden, d.onceki, d.sonraki, d.oncekiProfil, d.sonrakiProfil], ['limit', 'w', 'w-devir', 'a1', 'a2']);
  assert.deepEqual(d.denenen, ['a1']);
  assert.equal(of('gorev.basladi', (e) => e.is === is).length, 1, 'the takeover worker writes no gorev.basladi (its task holds the old screen)');
  assert.equal(of('gorev.bitti', (e) => e.is === is).length, 0, 'retiring the old worker is not the end of the task');
  assert.ok(!JSON.stringify(olaylar()).includes('working'), 'no screen text');
  h.kill('w-devir', { force: true });
  await until(() => of('gorev.bitti', (e) => e.is === is).length === 1, 5000);
  assert.equal(one('gorev.bitti', (e) => e.is === is).sonuc, 'oldurildu');
  assert.equal(one('gorev.bitti', (e) => e.is === is).id, 'w-devir');
});

test('kill --done → bitti_sayildi, --force → oldurildu; a queued job dropped ends too', async () => {
  const h = newHub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  h.spawn({ profile: 'fake', role: 'worker', name: 'kd', task: 'iş', cwd: tmp(), verify: 'true' });
  h.spawn({ profile: 'fake', role: 'worker', name: 'kf', task: 'iş', cwd: tmp() });
  const q = h.enqueue({ profile: 'fake', name: 'kq', task: 'x', after: ['kf'] });
  h.kill('kd', { done: true });
  h.kill(q, { force: true });
  h.kill('kf', { force: true });
  await until(() => of('gorev.bitti').filter((e) => ['kd', 'kf', 'kq'].includes(String(e.id))).length === 3, 5000);
  const kd = one('gorev.bitti', (e) => e.id === 'kd');
  assert.equal(kd.sonuc, 'bitti_sayildi');
  assert.equal(kd.verifySon, 'calismadi', 'counted done before its verify passed');
  assert.equal(one('gorev.bitti', (e) => e.id === 'kf').sonuc, 'oldurildu');
  assert.equal(one('gorev.bitti', (e) => e.id === 'kq').sonuc, 'oldurildu');
});

test('gates: open → wait → decide gives beklemeMs and by; policy auto gives by policy:<rol>; refusals; timeout', async () => {
  const h = newHub({ orchestrator: 'fake', profiles: [fakeProfile()], defaultRole: 'admin', telegram: { users: [{ ad: 'ali', chatId: 1, rol: 'ops' }] },
    gateClasses: ['normal', 'prod'], gateAutoAllowed: ['prod'], gatePolicy: { admin: { prod: 'auto', normal: { ask: ['ops'] } } } } as Config);
  const w = h.spawn({ profile: 'fake', role: 'worker', name: 'gw', task: 'iş', cwd: tmp() });
  const is = one('gorev.basladi', (e) => e.id === 'gw').is;
  const { seq } = h.requestGate(w.id, 'BASLIK-GIZLI', 'DETAY-GIZLI', { run: ['echo', 'RUN-GIZLI'] });
  const ac = one('gate.acildi', (e) => e.gate === seq);
  assert.deepEqual([ac.is, ac.id, ac.cls, ac.oto, ac.rol], [is, 'gw', 'normal', false, 'admin']);
  assert.deepEqual(ac.onaylayanlar, ['ops']);
  assert.match(String(ac.runSha), /^[0-9a-f]{64}$/);
  assert.throws(() => h.decideGate(seq, 'yes', 'mac'), /yalnız ops/);
  assert.equal(one('gate.red', (e) => e.gate === seq).neden, 'yetki');
  // timeout of a wait: recorded, the gate stays open
  assert.deepEqual(await h.handle('user', 'gate_wait', { seq, timeout: 0 }), { decision: 'pending' });
  assert.equal(one('gate.karar', (e) => e.gate === seq).karar, 'zamanasimi');

  const { seq: s2 } = h.requestGate(w.id, 'ikinci', 'detay', {});
  await sleep(60);
  h.decideGate(s2, 'no', 'telegram:ali');
  const k2 = one('gate.karar', (e) => e.gate === s2);
  assert.deepEqual([k2.karar, k2.by, k2.is], ['hayir', 'telegram:ali', is]);
  assert.ok(Number(k2.beklemeMs) >= 50, String(k2.beklemeMs));

  const run = ['echo', 'RUN2-GIZLI'];
  const r = h.requestGate(w.id, 'oto', 'detay', { class: 'prod', run });
  assert.equal(r.decision, 'yes');
  assert.equal(one('gate.acildi', (e) => e.gate === r.seq).oto, true);
  const k3 = one('gate.karar', (e) => e.gate === r.seq);
  assert.deepEqual([k3.karar, k3.by], ['evet', 'policy:admin']);
  assert.ok(Number(k3.beklemeMs) >= 0 && Number(k3.beklemeMs) < 1000);

  assert.throws(() => h.claimGate('anon', { seq: r.seq, cls: 'prod', runSha: 'x'.repeat(64) }));
  assert.match(String(one('gate.red', (e) => e.gate === r.seq).neden), /^[a-z_]+$/);
  h.claimGate('anon', { seq: r.seq, cls: 'prod', runSha: runSha(run) });
  h.reportGate('anon', { seq: r.seq, ok: true, ms: 12, summary: 'OZET-GIZLI', undo: 'GERIAL-GIZLI' });
  const so = one('gate.sonuc', (e) => e.gate === r.seq);
  assert.deepEqual([so.ok, so.ms, so.geriAlVar], [true, 12, true]);

  const all = JSON.stringify(olaylar());
  for (const s of ['BASLIK-GIZLI', 'DETAY-GIZLI', 'RUN-GIZLI', 'RUN2-GIZLI', 'OZET-GIZLI', 'GERIAL-GIZLI']) assert.ok(!all.includes(s), s);
});

test('standing rule answers a permission question → onay{by:kural:1}, prompt only as a digest', async () => {
  const h = newHub({ orchestrator: 'fake', profiles: [fakeProfile()], rules: [{ match: 'Bash command · Remove the build folder · rm -rf build' }] });
  h.spawn({ profile: 'fake', role: 'worker', name: 'm', task: 'temizle MENU', cwd: tmp() });
  const is = one('gorev.basladi', (e) => e.id === 'm').is;
  await until(() => of('onay', (e) => e.id === 'm').length > 0, 15000);
  const o = of('onay', (e) => e.id === 'm')[0];
  assert.deepEqual([o.is, o.by, o.secim], [is, 'kural:1', 'evet']);
  assert.match(String(o.soru), /^[0-9a-f]{16}$/);
  assert.equal(typeof o.beklemeMs, 'number');
  assert.ok(!JSON.stringify(olaylar()).includes('rm -rf build'), 'no prompt text');
});

test('plan: onerildi (no task text), karar with started/queued, the node task carries plan + dugum', async () => {
  const h = newHub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  const cwd = tmp();
  h.setPlan({ title: 'Plan başlığı', cwd, nodes: [
    { id: 'p1', profile: 'fake', task: 'PLAN-GOREV-1', files: ['a.ts', 'b.ts'] },
    { id: 'p2', profile: 'fake', task: 'PLAN-GOREV-2', after: ['p1'], verify: 'true' },
  ] });
  const on = one('plan.onerildi');
  assert.equal(on.baslik, 'Plan başlığı');
  assert.deepEqual(on.dugumler, [
    { id: 'p1', profil: 'fake', after: [], dosyaSayisi: 2 },
    { id: 'p2', profil: 'fake', after: ['p1'], verify: 'true', dosyaSayisi: 0 },
  ]);
  assert.ok(!JSON.stringify(on).includes('PLAN-GOREV'));
  await sleep(30);
  h.approvePlan(undefined, 'telegram:ali');
  const k = one('plan.karar');
  assert.deepEqual([k.plan, k.karar, k.by, k.baslayan, k.kuyruk, k.basarisiz], [on.plan, 'onay', 'telegram:ali', ['p1'], ['p2'], 0]);
  assert.ok(Number(k.beklemeMs) >= 25);
  const b1 = one('gorev.basladi', (e) => e.id === 'p1');
  assert.deepEqual([b1.plan, b1.dugum], [on.plan, 'p1']);
  h.kill('p2');
  h.setPlan({ title: 'ikinci', cwd, nodes: [{ id: 'p3', profile: 'fake', task: 'x' }] });
  h.rejectPlan();
  assert.equal(one('plan.karar', (e) => e.karar === 'red').plan, one('plan.onerildi', (e) => e.baslik === 'ikinci').plan);
});

test('K4: session.json keeps the is; the job restarted under its name next session continues it; shutdown ends none of it', async () => {
  const file = path.join(tmp(), 'session.json');
  const h1 = newHub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  h1.resumeWaitMs = 10;
  h1.claimSession(file);
  h1.spawn({ profile: 'fake', role: 'worker', name: 'uzun', task: 'yarım kalacak', cwd: tmp() });
  h1.enqueue({ profile: 'fake', name: 'kuyrukta', task: 'bekleyen', after: ['uzun'] });
  const is = one('gorev.basladi', (e) => e.id === 'uzun').is;
  const qis = one('gorev.kuyruk', (e) => e.id === 'kuyrukta').is;
  await until(() => readSession(file).length === 2, 3000);
  assert.deepEqual(readSession(file).map((p) => [p.id, p.is]), [['uzun', is], ['kuyrukta', qis]]);
  h1.shutdown();
  await sleep(300);
  assert.equal(of('gorev.bitti', (e) => e.is === is || e.is === qis).length, 0, 'carried to the next session: not ended');

  const h2 = newHub({ orchestrator: 'fake', profiles: [fakeProfile()], telegram: { users: [{ ad: 'baskasi', chatId: 2 }] } } as Config);
  h2.resumeWaitMs = 10;
  h2.claimSession(file);
  h2.spawn({ profile: 'fake', role: 'worker', name: 'uzun', task: 'yarım kalan, sürdür', cwd: tmp() });
  h2.spawn({ profile: 'fake', role: 'worker', name: 'kuyrukta', for: 'baskasi', task: 'başka', cwd: tmp() });
  assert.equal(of('gorev.basladi', (e) => e.id === 'uzun').at(-1)!.is, is, 'same name: same task');
  assert.notEqual(of('gorev.basladi', (e) => e.id === 'kuyrukta').at(-1)!.is, qis, 'another owner: a new task');

  // without a session record, shutdown ends unfinished work as oturum_bitti
  const h3 = newHub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  h3.spawn({ profile: 'fake', role: 'worker', name: 'son', task: 'x', cwd: tmp() });
  const sis = one('gorev.basladi', (e) => e.id === 'son').is;
  h3.shutdown();
  assert.equal(one('gorev.bitti', (e) => e.is === sis).sonuc, 'oturum_bitti');
});

test('every written event carries only its type\'s fields; task events have an is', () => {
  const all = olaylar();
  assert.ok(all.length > 20);
  for (const e of all) {
    const izin = new Set<string>([...ORTAK_ALANLAR, ...OLAY_ALANLARI[e.t]]);
    for (const k of Object.keys(e)) assert.ok(izin.has(k), `${e.t}.${k}`);
    if (e.t.startsWith('gorev.') || e.t === 'verify' || e.t === 'devir') assert.match(String(e.is), IS_RE, JSON.stringify(e));
  }
  assert.ok(!JSON.stringify(all).includes('GIZLI-GOVDE'), 'no message body');
});

test('K2 retention: the hub drops month files older than olay.saklamaAy at start and daily; a failure is only logged', async () => {
  const { readHistory } = await import('../src/history.ts');
  const now = Date.UTC(2026, 11, 24);
  for (const ay of ['2020-01', '2025-11', '2025-12']) fs.writeFileSync(path.join(DIR, `${ay}.jsonl`), '');
  const h = newHub({ profiles: [fakeProfile('h1')] } as Config);
  assert.equal(h.olaySaklama(now), 3);   // default 12: 2025-12 and older go
  const kalan = fs.readdirSync(DIR);
  assert.ok(!kalan.includes('2020-01.jsonl') && !kalan.includes('2025-12.jsonl'));
  assert.ok(readHistory(200).some((e: any) => e.text === 'olay: 3 ay dosyası silindi'));
  fs.writeFileSync(path.join(DIR, '2020-02.jsonl'), '');
  assert.equal(newHub({ profiles: [], olay: { saklamaAy: 0 } } as unknown as Config).olaySaklama(now), 0, '0 = keep forever');
  assert.ok(fs.existsSync(path.join(DIR, '2020-02.jsonl')));
  // startup run + daily timer (unref'd), stopped by shutdown
  h.startOlaySaklama();
  assert.ok(!fs.existsSync(path.join(DIR, '2020-02.jsonl')));
  const timer = (h as any).olaySaklamaTimer;
  assert.ok(timer && !timer.hasRef());
  h.shutdown();
  assert.equal((h as any).olaySaklamaTimer, undefined);
  // never throws
  const bozuk = newHub({ profiles: [] } as unknown as Config);
  Object.defineProperty(bozuk.cfg, 'olay', { get() { throw new Error('bozuk config'); } });
  assert.equal(bozuk.olaySaklama(now), 0);
  assert.ok(readHistory(200).some((e: any) => String(e.text).startsWith('olay saklama temizliği başarısız: bozuk config')));
});
