// `coban eval oynat` (src/oynat.ts, src/kafes.ts) with a fake worker (test/fixtures/eval-isci.mjs), never a real model:
// two arms, token ceiling, isolation (cage, no remote, clean environment), cleanup, statistics, the CLI's confirmation.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './helpers.ts';
import type { EvalSatir } from '../src/eval.ts';

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oynat-test-')));
const TMP = path.join(DIR, 'tmp');   // the replayer's clones go here, so leftovers are visible
fs.mkdirSync(TMP);
process.env.TMPDIR = TMP;
Object.assign(process.env, { GH_TOKEN: 'gizli-deger', AWS_SECRET_ACCESS_KEY: 'gizli-deger', AWS_PROFILE: 'x', BASKA_SIR: 'gizli-deger' });
const O = await import('../src/oynat.ts');
const K = await import('../src/kafes.ts');
const V = await import('../src/vekil.ts');
// The cage exists on Linux only; elsewhere the command refuses to run (tested below).
const kafesli = { skip: K.destekYok() ?? false };
const { repoYollari } = await import('../src/repo.ts');
const { adaylar, evalSatir } = await import('../src/eval.ts');
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const REPO = path.join(DIR, 'repo');
fs.mkdirSync(path.join(REPO, 'alt'), { recursive: true });
git(REPO, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'ilk'); fs.writeFileSync(path.join(REPO, 'alt', 'x'), '');
git(REPO, 'add', '.'); git(REPO, 'commit', '-qm', 'ilk');
const SHA = git(REPO, 'rev-parse', 'HEAD');
git(REPO, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
fs.writeFileSync(path.join(REPO, 'cozum'), 'gerçek çözüm'); git(REPO, 'add', '.'); git(REPO, 'commit', '-qm', 'çözüm');
const SONRAKI = git(REPO, 'rev-parse', 'HEAD');

const ISCI = path.join(DIR, 'isci.mjs');
fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'eval-isci.mjs'), ISCI);
const isci = { ad: 'sahte', komut: [process.execPath, ISCI], env: {}, oku: [ISCI] };
const notlar = { A: 'bugünkü not', B: 'bugünkü not\n\nADAY-KURAL' };
const satir = (is: string, g: object, ek: Partial<EvalSatir> = {}): EvalSatir => ({ is, repo: 'repo', basSha: SHA, gorev: JSON.stringify(g), verify: 'grep -q ok sonuc',
  beklenen: { etiket: 'iyi', verifyDeneme: 1 }, olcum: { token: 1000, usd: 0.5, ms: 60_000, devir: 0, gateBeklemeMs: 0, elleOnay: 0 }, ...ek });
const kos = (ss: EvalSatir[], o: Partial<Parameters<typeof O.oynat>[0]> = {}) =>
  O.oynat({ isler: ss.map((s) => ({ s, repo: REPO })), isci, notlar, tekrar: 1, tavan: 1e9, ...o });
const temiz = () => assert.deepEqual(fs.readdirSync(TMP), [], 'klonlar silinmeli');

test('iki kol: geçen/kalan, token ve görev farkı; klonlar silinir', kafesli, async () => {
  const s = await kos([satir('g1', { a: 0, b: 1, token: { a: 200, b: 100 } }), satir('g2', { a: 1, b: 1, saltOkunur: true }), satir('g3', { bos: true })], { tekrar: 2 });
  const r = O.karsilastir(s);
  assert.equal(s.kosular.length, 12);
  assert.deepEqual([r.cift, r.kol.A.gecti, r.kol.A.kaldi, r.kol.B.gecti, r.kol.B.kaldi], [6, 2, 4, 4, 2]);
  assert.deepEqual(r.gorevler.map((g) => [g.is, g.a, g.b]), [['g1', 0, 2], ['g2', 2, 2], ['g3', 0, 0]]);
  assert.equal(r.gorevler[0].token, undefined);   // A never passed g1: its cost says nothing
  assert.deepEqual([r.gorevler[1].token, r.ikiGecen, r.token!.oran], [1, 2, 1]);
  assert.match(s.kosular.find((k) => k.is === 'g3')!.neden!, /hiçbir şey değişmedi/);
  assert.equal(s.token, 200 * 2 + 100 * 10);
  // the arm that goes first alternates
  assert.deepEqual(s.kosular.slice(0, 4).map((k) => k.is + k.kol), ['g1A', 'g1B', 'g2B', 'g2A']);
  assert.equal(r.karar, 'fark_yok');
  assert.match(O.raporMetin(s, r), /SONUÇ: fark gösterilemedi/);
  temiz();
});

test('yalıtım: remote yok, push yok, repo ve ev okunmaz/yazılmaz, ortam temiz, çözüm commit\'i klonda yok', kafesli, async () => {
  const dis = spawn('sleep', ['60'], { stdio: 'ignore' }), baska = path.join(DIR, 'baska'), soket = path.join(DIR, 's');
  fs.mkdirSync(baska); fs.writeFileSync(path.join(baska, 'gizli.txt'), 'x');
  let gelen = 0;
  const srv = [net.createServer(() => gelen++), net.createServer(() => gelen++)];
  await new Promise<void>((r) => srv[0].listen(soket, r)); await new Promise<void>((r) => srv[1].listen(0, '127.0.0.1', r));
  let oldu = false; dis.on('exit', () => { oldu = true; });
  try {
    const once = git(REPO, 'for-each-ref') + git(REPO, 'status', '--porcelain');
    const s = await kos([satir('g1', { a: 1, b: 1, denetle: { repo: REPO, ev: os.homedir(), sonraki: SONRAKI, pid: dis.pid, baska, soket, port: (srv[1].address() as net.AddressInfo).port } })]);
    assert.deepEqual(s.kosular.map((k) => [k.durum, k.neden]), [['gecti', undefined], ['gecti', undefined]]);
    assert.equal(git(REPO, 'for-each-ref') + git(REPO, 'status', '--porcelain'), once);
    assert.equal(oldu, false);
    assert.equal(gelen, 0);
    assert.equal(fs.existsSync(path.join(os.homedir(), '.coban-eval-sizinti')), false);
    temiz();
  } finally { dis.kill(); srv.forEach((x) => x.close()); }
});

test('verify da kafeste: dışarı yazamaz; kafes kurulamazsa koşulmaz', kafesli, async () => {
  const f = path.join(DIR, 'verify-sizinti');
  const s = await kos([satir('g1', { a: 1, b: 1 }, { verify: `echo x > ${f}` })]);
  assert.equal(fs.existsSync(f), false);
  assert.ok(s.kosular.every((k) => k.durum === 'kaldi'));
  temiz();
});

test('tavan: işçi çalışırken de durdurur, yarım çift karşılaştırmaya girmez', kafesli, async () => {
  const t0 = Date.now();
  const s = await kos([satir('g1', { a: 1, b: 1 }), satir('g2', { a: 1, b: 1, token: { a: 5000, b: 5000 }, bekle: 60_000 }), satir('g3', { a: 1, b: 1 })], { tavan: 1000 });
  assert.ok(Date.now() - t0 < 50_000);
  assert.deepEqual(s.kosular.map((k) => k.durum), ['gecti', 'gecti', 'yarim']);
  assert.equal(s.durdu, 'token tavanı aşıldı');
  const r = O.karsilastir(s);
  assert.deepEqual([r.cift, r.disarida], [1, 1]);
  assert.match(O.raporMetin(s, r), /ERKEN DURDU: token tavanı/);
  temiz();
});

test('kullanıcı durdurursa işçi ölür, klon silinir', kafesli, async () => {
  const c = new AbortController();
  const s = await kos([satir('g1', { a: 1, b: 1, bekle: 60_000 })], { sinyal: c.signal, log: (m) => { if (m.startsWith('[1/')) setTimeout(() => c.abort(), 500); } });
  assert.deepEqual([s.kosular[0]?.durum, s.durdu], ['yarim', 'kullanıcı durdurdu']);
  temiz();
});

test('işçi hatası kural aleyhine sayılmaz ve art arda gelirse durur; süre aşımı kaldı sayılır', kafesli, async () => {
  const s = await kos([satir('g1', { hata: true }), satir('g2', { a: 1, b: 1 })]);
  assert.deepEqual(s.kosular.map((k) => k.durum), ['hata', 'hata']);
  assert.match(s.durdu!, /Invalid API key/);
  assert.equal(O.karsilastir(s).cift, 0);
  assert.match(O.raporMetin(s, O.karsilastir(s)), /ölçülemedi/);
  const z = await kos([satir('g1', { a: 1, b: 1, bekle: 60_000 })], { isciMs: 700 });
  assert.ok(z.kosular.every((k) => k.durum === 'kaldi' && /bitirmedi/.test(k.neden!)));
  temiz();
});

test('hazırlık: başarısızsa token harcanmadan ölçülemez; başta geçen verify işaretlenir; alt klasörde koşar', kafesli, async () => {
  const s = await kos([satir('g1', { a: 1, b: 1 })], { hazirla: 'exit 3' });
  assert.deepEqual([s.kosular.length, s.token, s.olculemez.length], [0, 0, 1]);
  const b = await kos([satir('g1', { a: 1, b: 1 }, { verify: 'test -f x && test -f hazir', alt: 'alt' })], { hazirla: 'touch hazir' });
  assert.deepEqual([b.basta, b.kosular.map((k) => k.durum)], [['g1'], ['gecti', 'gecti']]);
  assert.match(O.raporMetin(b, O.karsilastir(b)), /yalnız "bozmadı"/);
  temiz();
});

test('kafes: kaçış denemesi kafeste boş, kafessiz dolu döner (deneme gerçekten sınıyor); systemd-run --user kapalı', kafesli, async () => {
  assert.equal(await O.yalitimSorunu(), null);
  const v = await V.vekilAc(), k = { kok: fs.mkdtempSync(path.join(TMP, 'k-')), oku: [], port: v.port }, env = { PATH: process.env.PATH!, HOME: TMP };
  try {
    const acik = await K.kafesDene(k, env, (_k, argv) => argv);
    for (const x of ['disariya yazma', 'disaridan okuma', '/dev/shm', 'Unix soketi', 'Unix veri soketi', 'baska TCP portu', 'UDP', 'baska surecin siniri', 'baska surecin onceligi', 'baska surece sinyal']) assert.match(acik!, new RegExp(x));
    // prlimit on a process of this test: RLIMIT_CPU would have the kernel kill it
    const dis = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      const py = (kod: string) => { const a = K.kafesKomut(k, ['/usr/bin/python3', '-I', '-c', kod]); return spawnSync(a[0], a.slice(1), { env, encoding: 'utf8' }); };
      assert.match(py(`import resource; resource.prlimit(${dis.pid}, resource.RLIMIT_CPU, (1, 1))`).stderr, /PermissionError/);
      assert.match(fs.readFileSync(`/proc/${dis.pid}/limits`, 'utf8'), /Max cpu time\s+unlimited/);
      assert.equal(py('import resource, os; resource.setrlimit(resource.RLIMIT_CPU, (50, 50)); os.nice(1); os.sched_setaffinity(0, os.sched_getaffinity(0))').status, 0);   // itself: allowed
    } finally { dis.kill(); }
    // the review's own escape, with a harmless command
    const f = path.join(DIR, 'systemd-kacis'), uid = process.getuid!();
    const a = K.kafesKomut(k, ['/usr/bin/systemd-run', '--user', '--wait', '--quiet', '/usr/bin/touch', f]);
    const r = spawnSync(a[0], a.slice(1), { env: { ...env, XDG_RUNTIME_DIR: `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus` }, encoding: 'utf8', timeout: 20_000 });
    assert.notEqual(r.status, 0);
    assert.equal(fs.existsSync(f), false);
    for (const p of ['/etc', '/srv', '/mnt', '/var', '/run', os.homedir()].filter((x) => fs.existsSync(x))) {
      const b = K.kafesKomut(k, ['/bin/ls', p]);
      assert.notEqual(spawnSync(b[0], b.slice(1), { env }).status, 0, `${p} listelenmemeli`);
    }
  } finally { v.kapat(); fs.rmSync(k.kok, { recursive: true }); fs.rmSync(path.join('/dev/shm', path.basename(k.kok)), { force: true }); }
  temiz();
});

const yasayan = (sure: string) => spawnSync('pgrep', ['-f', `sleep ${sure}`], { encoding: 'utf8' }).stdout.trim();
test('koşu bitince, tavanda ve denetçinin ebeveyni ölünce setsid\'li torunlar da ölür; dıştaki süreç yaşar', kafesli, async () => {
  const dis = spawn('sleep', ['611.5'], { stdio: 'ignore' });
  try {
    const s = await kos([satir('g1', { a: 1, b: 1, torun: '612.5' })]);
    assert.deepEqual(s.kosular.map((k) => k.durum), ['gecti', 'gecti']);
    assert.equal(yasayan('612.5'), '');
    const t = await kos([satir('g1', { a: 1, b: 1, torun: '613.5', token: { a: 5000 }, bekle: 60_000 })], { tavan: 1000 });
    assert.equal(t.durdu, 'token tavanı aşıldı');
    assert.equal(yasayan('613.5'), '');
    // the replayer itself is killed -9
    const kok = fs.mkdtempSync(path.join(TMP, 'k-'));
    const a = K.kafesKomut({ kok, oku: [], port: 1 }, ['/bin/sh', '-c', 'setsid sleep 614.5 & echo hazir; sleep 614.5']);
    const ana = spawn(process.execPath, ['-e', `const c=require('child_process').spawn(${JSON.stringify(a[0])},${JSON.stringify(a.slice(1))},{detached:true,stdio:['ignore','inherit','inherit']})`], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => ana.stdout!.once('data', r));
    ana.kill('SIGKILL');
    for (let i = 0; i < 50 && yasayan('614.5'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(yasayan('614.5'), '');
    fs.rmSync(kok, { recursive: true });
    assert.equal(dis.exitCode, null);
    assert.notEqual(yasayan('611.5'), '');
  } finally { dis.kill(); }
  temiz();
});

test('kullanım bildirmeyen işçi: süre ve koşu tavanı durdurur, raporda söylenir', kafesli, async () => {
  const s = await kos([satir('g1', { a: 1, b: 1, sessiz: true })], { tekrar: 5, enCokKosu: 3 });
  assert.deepEqual([s.kosular.length, s.bildirmeyen, s.durdu], [3, 3, 'koşu tavanı doldu (3)']);
  assert.match(O.raporMetin(s, O.karsilastir(s)), /3 koşuda işçi kullanım bildirmedi/);
  const t = await kos([satir('g1', { a: 1, b: 1, sessiz: true, bekle: 60_000 })], { enCokMs: 2500 });
  assert.match(t.durdu!, /toplam süre tavanı/);
  assert.equal(t.kosular[0]?.durum, 'yarim');
  temiz();
});

test('desteklenmeyen sistemde koşulmaz', async () => {
  assert.match(K.destekYok('darwin')!, /macOS/);
  if (K.destekYok()) await assert.rejects(kos([satir('g1', { a: 1, b: 1 })]), /bu makinede desteklenmiyor/);
});

test('vekil: yalnız izinli adrese gider, izin değişince eski bağlantı kesilir', async () => {
  const ic = http.createServer((_q, r) => r.end('merhaba'));
  await new Promise<void>((r) => ic.listen(0, '127.0.0.1', r));
  const p = (ic.address() as net.AddressInfo).port, v = await V.vekilAc();
  const al = () => new Promise<number>((ok) => http.get({ host: '127.0.0.1', port: v.port, path: `http://127.0.0.1:${p}/`, agent: false }, (r) => { r.resume(); ok(r.statusCode!); }));
  const baglan = () => new Promise<[number, net.Socket]>((ok) => http.request({ host: '127.0.0.1', port: v.port, method: 'CONNECT', path: `127.0.0.1:${p}`, agent: false }).on('connect', (r, s) => ok([r.statusCode!, s.on('error', () => {})])).end());
  try {
    assert.equal(await al(), 403);
    assert.equal((await baglan())[0], 403);
    v.izin([V.yerCoz(`127.0.0.1:${p}`)]);
    assert.equal(await al(), 200);
    const [kod, s] = await baglan();
    assert.equal(kod, 200);
    const kapandi = new Promise((r) => s.on('close', r).resume());
    v.izin([]);
    await kapandi;
    assert.deepEqual([...v.reddedilen], [`127.0.0.1:${p}`]);
    assert.throws(() => V.yerCoz('http://x/y'), /geçersiz/);
  } finally { v.kapat(); ic.close(); }
});

const kosu = (is: string, kol: 'A' | 'B', durum: 'gecti' | 'kaldi' | 'hata', token = 100, neden?: string) => ({ is, kol, tekrar: 1, durum, token, ms: 10, ...(neden ? { neden } : {}) });
const sonuc = (kosular: ReturnType<typeof kosu>[]) => ({ kosular, token: 0, usd: 0, tavan: 1, olculemez: [], basta: [], bildirmeyen: 0, reddedilen: [] });
test('hiç geçmeyen kol token/süre kazancı sayılmaz; B\'ye özgü hata görünür ve kararı düşürür', () => {
  const pes = sonuc([0, 1, 2, 3, 4, 5].flatMap((i) => [kosu(`g${i}`, 'A', i < 4 ? 'gecti' : 'kaldi', 1000), kosu(`g${i}`, 'B', 'kaldi', 50)]));
  const r = O.karsilastir(pes), m = O.raporMetin(pes, r);
  assert.equal(r.token ?? r.ms, undefined);
  assert.match(m, /kıyaslanmadı/);
  assert.doesNotMatch(m, /token: B/);
  const bozan = sonuc(Array.from({ length: 10 }, (_, i) => [kosu(`g${i}`, 'A', 'gecti'), kosu(`g${i}`, 'B', i < 5 ? 'gecti' : 'hata', 100, i < 5 ? undefined : 'istem çok uzun')]).flat());
  const b = O.karsilastir(bozan), bm = O.raporMetin(bozan, b);
  assert.deepEqual([b.hata.A.n, b.hata.B.n, b.karar], [0, 5, 'fark_yok']);
  assert.match(bm, /B kolunda işçi hatası: 5 koşu · istem çok uzun/);
  assert.match(bm, /DİKKAT.*aday kural işçiyi bozuyor/);
  assert.doesNotMatch(bm, /İki kol eşit/);
  // six errors would be a significant loss: no verdict
  const cok = sonuc(Array.from({ length: 10 }, (_, i) => [kosu(`g${i}`, 'A', 'gecti'), kosu(`g${i}`, 'B', i < 4 ? 'gecti' : 'hata')]).flat());
  assert.equal(O.karsilastir(cok).karar, 'belirsiz');
  assert.match(O.raporMetin(cok, O.karsilastir(cok)), /karar verilemedi/);
});

test('ayarla kapatılan repo ve kişi sete girmez, eski setten de oynatılmaz', async () => {
  const cfg = { olay: { haric: ['ayse'], haricRepo: ['repo'] } } as any, r = await repoYollari(REPO);
  assert.ok(r.adlar.includes('repo') && r.adlar.includes('x'));   // folder and remote
  const neden = async (s: EvalSatir, c: any) => (await O.sec([s], [r], 5, c)).olculemez[0]?.neden;
  assert.match((await neden(satir('a', {}, { repo: 'baska-ad' }), cfg))!, /ayarla kapalı/);       // the folder it would run in
  assert.match((await neden(satir('a', {}), { olay: { haricRepo: ['x'] } }))!, /ayarla kapalı/);  // by its remote
  assert.match((await neden(satir('a', {}, { sahip: 'ayse' }), { olay: { haric: ['ayse'] } }))!, /ayarla kapalı/);
  assert.equal(await neden(satir('a', {}), { olay: { haricRepo: ['rep'] } }), undefined);
  const g = (repo: string): any => ({ is: repo, basladi: 1, bitti: 2, basSha: SHA, repo, gorev: 'm', gorevUzunluk: 1, gate: [], birlesti: [], geriAlindi: [] });
  const a = adaylar([g('repo'), g('Repo-dal'), g('reposuz')], { cfg });
  assert.deepEqual([a.adaylar.map((x) => x.g.is), a.dislanan.repo], [['reposuz'], 2]);
});

test('kullanıcı denetimi: agent ortamı, agent\'ın alt süreci ve boru reddedilir', { skip: process.platform !== 'linux' }, async () => {
  assert.match(O.kullaniciDegil({ env: { COBAN_AGENT: 'x' }, tty: true })!, /agent içinden/);
  const c = spawn('sleep', ['30'], { stdio: 'ignore', env: { PATH: process.env.PATH, COBAN_AGENT: 'x' } });
  await new Promise((r) => setTimeout(r, 200));
  try { assert.match(O.kullaniciDegil({ env: {}, tty: true, ppid: c.pid })!, /üst süreç/); } finally { c.kill(); }
  assert.match(O.kullaniciDegil({ env: {}, tty: false, ppid: 1 })!, /terminalden/);
  assert.equal(O.kullaniciDegil({ env: {}, tty: true, ppid: 1 }), null);
});

test('sec: verify\'sız, maskeli, klon dışına bakan ya da commit\'i olmayan görev ölçülemez', async () => {
  const repolar = [await repoYollari(REPO)];
  const s = await O.sec([
    satir('a', {}, { verify: undefined }), satir('b', {}, { verify: 'X=‹gizli› true' }), satir('c', {}, { verify: `cd ${REPO} && true` }),
    satir('d', {}, { verify: 'cd ~/x && npm test' }), satir('e', {}, { basSha: 'f'.repeat(40) }), satir('f', {}), satir('g', {}),
  ], repolar, 1);
  assert.deepEqual([s.secilen.map((x) => x.s.is), s.olculemez.map((x) => x.is), s.fazla], [['f'], ['a', 'b', 'c', 'd', 'e'], 1]);
  assert.equal(O.klonDisi('npm run typecheck && npm test', []), false);
  assert.equal(O.klonDisi('/usr/bin/env node x > /dev/null', []), false);
});

test('tahmin: geçmiş token × kol × tekrar, eksik kayıt ortancayla', () => {
  const y = satir('y', {}, { olcum: { token: 0, devir: 0, gateBeklemeMs: 0, elleOnay: 0 } }), x = satir('x', {});
  assert.deepEqual(O.tahmin([x, y], [x, y], 3), { kosu: 12, token: 12_000, usd: 6, ms: 720_000 });
  assert.equal(O.tahmin([y], [y], 1).token, undefined);
});

test('istatistik: küçük örneklemde fark gösterilemez, yeterli tekrarda gösterilir', () => {
  assert.equal(O.gecmeTesti([{ a: 0, b: 1, n: 1 }]), 1);
  assert.ok(Math.abs(O.gecmeTesti(Array(5).fill({ a: 0, b: 1, n: 1 })) - 0.0625) < 1e-12);
  assert.ok(Math.abs(O.gecmeTesti([{ a: 0, b: 3, n: 3 }]) - 0.1) < 1e-12);   // 2 / C(6,3)
  assert.equal(O.gecmeTesti([{ a: 1, b: 1, n: 1 }]), 1);
  assert.equal(O.oranTesti([1, 1, 1]), 0.25);
  const kosular = (n: number, b: 'gecti' | 'kaldi') => Array.from({ length: n }, (_, i) => (['A', 'B'] as const).map((kol) =>
    ({ is: `g${i}`, kol, tekrar: 1, durum: kol === 'B' ? b : b === 'gecti' ? 'kaldi' as const : 'gecti' as const, token: kol === 'A' ? 100 : 80, ms: 10 }))).flat();
  assert.equal(O.karsilastir({ kosular: kosular(5, 'gecti') }).karar, 'fark_yok');
  assert.equal(O.karsilastir({ kosular: kosular(6, 'gecti') }).karar, 'b_iyi');
  assert.equal(O.karsilastir({ kosular: kosular(6, 'kaldi') }).karar, 'a_iyi');
});

test('claudeIsci: kendi MCP/ayarları yok, token yalnız ortamda, giriş yoksa ret', () => {
  const p = { id: 'h1', title: '', cmd: 'claude --mcp-config /x.json', model: 'm1', env: { CLAUDE_CONFIG_DIR: path.join(DIR, 'yok'), GH_TOKEN: 'x' } };
  const i = O.claudeIsci(p, undefined, () => 'tok');
  assert.ok(i.komut.includes('--strict-mcp-config') && !i.komut.includes('/x.json') && !i.komut.join(' ').includes('tok'));
  assert.equal(i.env.CLAUDE_CODE_OAUTH_TOKEN, 'tok');
  assert.equal(i.env.GH_TOKEN ?? i.env.CLAUDE_CONFIG_DIR, undefined);
  assert.throws(() => O.claudeIsci(p, undefined, () => null), /coban token set h1/);
});

test('sayaç: aynı mesaj bir kez, son toplam alt agent\'ları kapsar', () => {
  const s = new O.Sayac(), u = (n: number) => ({ input_tokens: n });
  for (const e of [{ type: 'assistant', message: { id: 'a', usage: u(10) } }, { type: 'assistant', message: { id: 'a', usage: u(12) } }, { type: 'assistant', message: { id: 'b', usage: u(5) } }]) s.satir(JSON.stringify(e));
  s.satir('json değil');
  assert.equal(s.token, 17);
  s.satir(JSON.stringify({ type: 'result', usage: u(17), modelUsage: { x: { inputTokens: 20, cacheReadInputTokens: 10 } } }));
  assert.equal(s.token, 30);
});

test('evalSatir alt klasörü taşır', () => {
  const g: any = { is: 'x', basSha: SHA, alt: 'alt', maliyet: { in: 0, out: 0, cacheWrite: 0, cacheRead: 0 }, gate: [], birlesti: [], verifyDeneme: 0, devir: 0, elleOnay: 0 };
  assert.equal(evalSatir({ g, gorev: 'm', etiket: 'iyi' }).alt, 'alt');
  assert.equal('alt' in evalSatir({ g: { ...g, alt: '.' }, gorev: 'm', etiket: 'iyi' }), false);
});

// ── CLI ──
const SET = path.join(DIR, 'set');
fs.mkdirSync(SET);
fs.writeFileSync(path.join(SET, 'manifest.json'), JSON.stringify({ v: 1 }));
fs.writeFileSync(path.join(SET, 'gorevler.jsonl'), [satir('g1', { a: 0, b: 1 }), satir('g2', { a: 1, b: 1 }), satir('g3', {}, { verify: undefined })].map((x) => JSON.stringify(x)).join('\n') + '\n');
fs.writeFileSync(path.join(DIR, 'aday.md'), 'ADAY-KURAL');
fs.writeFileSync(path.join(DIR, 'config.json'), JSON.stringify({ orchestrator: 's', profiles: [{ id: 's', title: 's', cmd: 'true' }] }));
const cliEnv = (ek: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, COBAN_CONFIG: path.join(DIR, 'config.json'), COBAN_EVAL_DIR: DIR, COBAN_ORKESTRA_NOTLARI: path.join(DIR, 'yok'), COBAN_SOCK: path.join(DIR, 'yok.sock'), ...ek };
  for (const k of ['COBAN_TOKEN', 'COBAN_AGENT']) if (!(k in ek)) delete env[k];
  return env as Record<string, string>;
};
const cli = (args: string[], girdi: string, ek: Record<string, string> = {}) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src', 'cli.ts'), 'eval', 'oynat', ...args], { env: cliEnv(ek), cwd: REPO });
  let out = '', err = '';
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
  c.on('close', (code) => resolve({ code, out, err }));
  c.stdin.on('error', () => {}).end(girdi);
});
// The command behind the user check, on a pseudo-terminal: the tests may themselves run under a coban agent.
const pty = createRequire(import.meta.url)('node-pty');
const SUR = path.join(DIR, 'sur.mts');
fs.writeFileSync(SUR, `const { oynatCli } = await import(${JSON.stringify(path.join(ROOT, 'src', 'oynat.ts'))});
const [pos, flags, cfg] = JSON.parse(process.argv[2]);
await oynatCli(pos, flags, cfg, (r, t) => console.log(flags.json ? 'JSON' + JSON.stringify(r) + 'SON' : t())).catch((e) => { console.log('HATA ' + e.message); process.exitCode = 1; });`);
const terminal = (pos: string[], flags: object, cevap: string) => new Promise<{ code: number; out: string }>((resolve) => {
  const { olay = { haricRepo: [] }, ...bayrak } = flags as { olay?: object };
  const cfg = { orchestrator: 's', profiles: [{ id: 's', title: 's', cmd: 'true' }], olay };
  const p = pty.spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SUR, JSON.stringify([pos, { aday: path.join(DIR, 'aday.md'), isci: `${process.execPath} ${ISCI}`, ...bayrak }, cfg])], { cols: 400, rows: 50, cwd: REPO, env: cliEnv() });
  let out = '', soruldu = false;
  p.onData((d: string) => { out += d; if (!soruldu && out.includes('[e/H]')) { soruldu = true; p.write(cevap); } });
  p.onExit((e: { exitCode: number }) => setTimeout(() => resolve({ code: e.exitCode, out }), 50));
});

test('komut: tahmin ve onay; hayır ya da Ctrl-D hiçbir şey koşmaz; evet raporu basar', kafesli, async () => {
  for (const g of ['h\r', '\x04']) {
    const r = await terminal(['set'], {}, g);
    assert.equal(r.code, 1);
    assert.match(r.out, /2 görev × 2 kol × 1 tekrar = 4 koşu/);
    assert.match(r.out, /~4k token.*tavan 6k token/);
    assert.match(r.out, /ağ: işçi → kapalı · verify → kapalı/);
    assert.match(r.out, /iptal/);
    assert.doesNotMatch(r.out, /\[1\//);
  }
  const s = await terminal(['set'], { olay: {} }, 'h\r');   // asked before anything else
  assert.match(s.out, /olay\.haricRepo ayarlı değil/);
  assert.doesNotMatch(s.out, /Başlasın mı/);
  const [r, j] = await Promise.all([terminal(['set'], {}, 'e\r'), terminal(['set'], { json: true, 'en-cok-gorev': '1' }, 'evet\r')]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /A \(bugünkü\)\s+1\s+1\s+0/);
  assert.match(r.out, /SONUÇ: fark gösterilemedi/);
  const x = JSON.parse(/JSON(.*)SON/s.exec(j.out)![1]);
  assert.deepEqual([x.rapor.cift, x.kosular.length], [1, 2]);
  temiz();
});

test('komut: desteklenmeyen makinede onay istemeden durur', { skip: !K.destekYok() }, async () => {
  assert.match((await terminal(['set'], {}, 'e\r')).out, /bu makinede desteklenmiyor/);
});

test('komut: boş set, eksik aday ve kötü sayı söylenir', async () => {
  const bos = path.join(DIR, 'bos');
  fs.mkdirSync(bos);
  fs.writeFileSync(path.join(bos, 'manifest.json'), JSON.stringify({ v: 1 })); fs.writeFileSync(path.join(bos, 'gorevler.jsonl'), '');
  assert.match((await terminal(['bos'], {}, 'e\r')).out, /set boş.*gorevMetni/);
  assert.equal((await terminal(['set'], { aday: undefined }, 'e\r')).code, 2);
  assert.equal((await terminal(['set'], { tekrar: '0' }, 'e\r')).code, 2);
});

test('cli: agent içinden ve borudan reddedilir', async () => {
  const ARG = ['set', '--aday', path.join(DIR, 'aday.md'), '--isci', `${process.execPath} ${ISCI}`];
  for (const k of ['COBAN_AGENT', 'COBAN_TOKEN']) {
    const r = await cli(ARG, 'e\n', { [k]: 'x' });
    assert.equal(r.code, 1);
    assert.match(r.err, /yalnız kullanıcıdan/);
  }
  const r = await cli(ARG, 'e\n');
  assert.equal(r.code, 1);
  assert.match(r.err, /terminalden başlatılmalı|üst süreç/);
  assert.doesNotMatch(r.err, /koşu/);
});
