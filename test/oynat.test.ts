// `coban eval oynat` (src/oynat.ts, src/kafes.ts) with a fake worker (test/fixtures/eval-isci.mjs), never a real model:
// two arms, token ceiling, isolation (cage, no remote, clean environment), cleanup, statistics, the CLI's confirmation.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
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
const { evalSatir } = await import('../src/eval.ts');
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

test('iki kol: geçen/kalan, token ve görev farkı; klonlar silinir', async () => {
  const s = await kos([satir('g1', { a: 0, b: 1, token: { a: 200, b: 100 } }), satir('g2', { a: 1, b: 1, saltOkunur: true }), satir('g3', { bos: true })], { tekrar: 2 });
  const r = O.karsilastir(s);
  assert.equal(s.kosular.length, 12);
  assert.deepEqual([r.cift, r.kol.A.gecti, r.kol.A.kaldi, r.kol.B.gecti, r.kol.B.kaldi], [6, 2, 4, 4, 2]);
  assert.deepEqual(r.gorevler.map((g) => [g.is, g.a, g.b]), [['g1', 0, 2], ['g2', 2, 2], ['g3', 0, 0]]);
  assert.ok(Math.abs(r.gorevler[0].token! - 0.5) < 1e-9);
  assert.match(s.kosular.find((k) => k.is === 'g3')!.neden!, /hiçbir şey değişmedi/);
  assert.equal(s.token, 200 * 2 + 100 * 10);
  // the arm that goes first alternates
  assert.deepEqual(s.kosular.slice(0, 4).map((k) => k.is + k.kol), ['g1A', 'g1B', 'g2B', 'g2A']);
  assert.equal(r.karar, 'fark_yok');
  assert.match(O.raporMetin(s, r), /SONUÇ: fark gösterilemedi/);
  temiz();
});

test('yalıtım: remote yok, push yok, repo ve ev okunmaz/yazılmaz, ortam temiz, çözüm commit\'i klonda yok', async () => {
  const dis = spawn('sleep', ['60'], { stdio: 'ignore' });
  let oldu = false; dis.on('exit', () => { oldu = true; });
  try {
    const abi = process.platform !== 'linux' || Number(execFileSync('/usr/bin/python3', ['-c', 'import ctypes;print(ctypes.CDLL(None).syscall(444,None,ctypes.c_size_t(0),1))'], { encoding: 'utf8' })) >= 6;
    const once = git(REPO, 'for-each-ref') + git(REPO, 'status', '--porcelain');
    const s = await kos([satir('g1', { a: 1, b: 1, denetle: { repo: REPO, ev: os.homedir(), sonraki: SONRAKI, pid: abi ? dis.pid : 999_999_999 } })]);
    assert.deepEqual(s.kosular.map((k) => [k.durum, k.neden]), [['gecti', undefined], ['gecti', undefined]]);
    assert.equal(git(REPO, 'for-each-ref') + git(REPO, 'status', '--porcelain'), once);
    assert.equal(oldu, false);
    assert.equal(fs.existsSync(path.join(os.homedir(), '.coban-eval-sizinti')), false);
    temiz();
  } finally { dis.kill(); }
});

test('verify da kafeste: dışarı yazamaz; kafes kurulamazsa koşulmaz', async () => {
  const f = path.join(DIR, 'verify-sizinti');
  const s = await kos([satir('g1', { a: 1, b: 1 }, { verify: `echo x > ${f}` })]);
  assert.equal(fs.existsSync(f), false);
  assert.ok(s.kosular.every((k) => k.durum === 'kaldi'));
  assert.equal(K.kafesKomut({ kok: TMP, kesin: [], ac: [] }, ['true'], 'win32'), null);
  temiz();
});

test('tavan: işçi çalışırken de durdurur, yarım çift karşılaştırmaya girmez', async () => {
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

test('kullanıcı durdurursa işçi ölür, klon silinir', async () => {
  const c = new AbortController();
  const s = await kos([satir('g1', { a: 1, b: 1, bekle: 60_000 })], { sinyal: c.signal, log: (m) => { if (m.startsWith('[1/')) setTimeout(() => c.abort(), 500); } });
  assert.deepEqual([s.kosular[0]?.durum, s.durdu], ['yarim', 'kullanıcı durdurdu']);
  temiz();
});

test('işçi hatası kural aleyhine sayılmaz ve art arda gelirse durur; süre aşımı kaldı sayılır', async () => {
  const s = await kos([satir('g1', { hata: true }), satir('g2', { a: 1, b: 1 })]);
  assert.deepEqual(s.kosular.map((k) => k.durum), ['hata', 'hata']);
  assert.match(s.durdu!, /Invalid API key/);
  assert.equal(O.karsilastir(s).cift, 0);
  assert.match(O.raporMetin(s, O.karsilastir(s)), /ölçülemedi/);
  const z = await kos([satir('g1', { a: 1, b: 1, bekle: 60_000 })], { isciMs: 700 });
  assert.ok(z.kosular.every((k) => k.durum === 'kaldi' && /bitirmedi/.test(k.neden!)));
  temiz();
});

test('hazırlık: başarısızsa token harcanmadan ölçülemez; başta geçen verify işaretlenir; alt klasörde koşar', async () => {
  const s = await kos([satir('g1', { a: 1, b: 1 })], { hazirla: 'exit 3' });
  assert.deepEqual([s.kosular.length, s.token, s.olculemez.length], [0, 0, 1]);
  const b = await kos([satir('g1', { a: 1, b: 1 }, { verify: 'test -f x && test -f hazir', alt: 'alt' })], { hazirla: 'touch hazir' });
  assert.deepEqual([b.basta, b.kosular.map((k) => k.durum)], [['g1'], ['gecti', 'gecti']]);
  assert.match(O.raporMetin(b, O.karsilastir(b)), /yalnız "bozmadı"/);
  temiz();
});

test('sec: verify\'sız, maskeli, klon dışına bakan ya da commit\'i olmayan görev ölçülemez', async () => {
  const repolar = [await O.repoYollari(REPO)];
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
const cli = (args: string[], girdi: string, ek: Record<string, string> = {}) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const env: Record<string, string | undefined> = { ...process.env, COBAN_CONFIG: path.join(DIR, 'config.json'), COBAN_EVAL_DIR: DIR, COBAN_ORKESTRA_NOTLARI: path.join(DIR, 'yok'), COBAN_SOCK: path.join(DIR, 'yok.sock'), ...ek };
  for (const k of ['COBAN_TOKEN', 'COBAN_AGENT']) if (!(k in ek)) delete env[k];
  const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src', 'cli.ts'), 'eval', 'oynat', ...args], { env: env as any, cwd: REPO });
  let out = '', err = '';
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
  c.on('close', (code) => resolve({ code, out, err }));
  c.stdin.end(girdi);
});
const ARG = ['set', '--aday', path.join(DIR, 'aday.md'), '--isci', `${process.execPath} ${ISCI}`];

test('cli: tahmin ve onay; hayır ya da boş girdi hiçbir şey koşmaz; evet raporu basar', async () => {
  for (const g of ['h\n', '']) {
    const r = await cli(ARG, g);
    assert.equal(r.code, 1);
    assert.match(r.err, /2 görev × 2 kol × 1 tekrar = 4 koşu/);
    assert.match(r.err, /~4k token.*tavan 6k token/);
    assert.match(r.err, /iptal/);
    assert.doesNotMatch(r.err, /\[1\//);
  }
  const r = await cli(ARG, 'e\n');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /A \(bugünkü\)\s+1\s+1/);
  assert.match(r.out, /SONUÇ: fark gösterilemedi/);
  const j = await cli([...ARG, '--json', '--en-cok-gorev', '1'], 'evet\n');
  assert.deepEqual([JSON.parse(j.out).rapor.cift, JSON.parse(j.out).kosular.length], [1, 2]);
  temiz();
});

test('cli: agent içinden, adaysız ve kötü sayıyla reddedilir', async () => {
  for (const k of ['COBAN_AGENT', 'COBAN_TOKEN']) {
    const r = await cli(ARG, 'e\n', { [k]: 'x' });
    assert.equal(r.code, 1);
    assert.match(r.err, /yalnız kullanıcıdan/);
  }
  const bos = path.join(DIR, 'bos');
  fs.mkdirSync(bos);
  fs.writeFileSync(path.join(bos, 'manifest.json'), JSON.stringify({ v: 1 })); fs.writeFileSync(path.join(bos, 'gorevler.jsonl'), '');
  assert.match((await cli(['bos', ...ARG.slice(1)], 'e\n')).err, /set boş.*gorevMetni/);
  assert.equal((await cli(['set'], 'e\n')).code, 2);
  assert.equal((await cli([...ARG, '--tekrar', '0'], 'e\n')).code, 2);
});
