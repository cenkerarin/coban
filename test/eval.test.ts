// Event log stage 5 (docs/specs/2026-12-24-olay-kaydi-design.md §9, §14.5): `coban eval cikar` — labels, candidates
// and privacy exclusions (K3: every owner by default, olay.haric / --sahip leave them out), the deterministic
// stratified sample, the output files and the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { ROOT } from './helpers.ts';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-eval-'));
const OLAY = path.join(DIR, 'olay');
process.env.COBAN_OLAY_DIR = OLAY;
const E = await import('../src/eval.ts');
const O = await import('../src/olay.ts');
type OlayV1 = import('../src/olay.ts').OlayV1;
type Config = import('../src/config.ts').Config;

const GUN = 86_400_000;
const T0 = Date.UTC(2026, 11, 1);
let seq = 0;
const sha = (c: string, n = 64) => c.repeat(n);
const hex = (i: number) => i.toString(16).padStart(64, '0');

// One task's events: started → (verify) → ended; `ek` adds later events (relative ts).
function gorev(o: { sonuc?: string; verify?: string; verifySon?: string; sahip?: string; gorev?: string; uzunluk?: number;
  basSha?: string | null; ms?: number; repo?: string; gorevSha?: string; ts?: number; ek?: Record<string, unknown>[]; plan?: string; dugum?: string } = {}): OlayV1[] {
  const n = seq++, is = O.newIs(T0 + n), ts = o.ts ?? T0 + n * 1000, ms = o.ms ?? 5 * 60_000;
  const metin = o.gorev ?? `görev ${seq}`;
  const ev = (d: number, e: Record<string, unknown>) => ({ v: 1, ts: ts + d, is, id: 'w', ...(o.sahip ? { sahip: o.sahip } : {}), ...e }) as OlayV1;
  const out = [ev(0, { t: 'gorev.basladi', profil: 'h1', model: 'm1', repo: o.repo ?? 'r', dal: 'coban/w', worktree: true,
    ...(o.basSha === null ? {} : { basSha: o.basSha ?? sha('a', 40) }), ...(o.verify ? { verify: o.verify } : {}),
    ...(o.plan ? { plan: o.plan, dugum: o.dugum } : {}),
    gorev: metin, gorevSha: o.gorevSha ?? hex(seq), gorevUzunluk: o.uzunluk ?? Array.from(metin).length })];
  if (o.verify) out.push(ev(1, { t: 'verify', deneme: 1, sonuc: o.verifySon ?? 'gecti' }));
  out.push(ev(2, { t: 'maliyet', in: 100, out: 50, cacheWrite: 10, cacheRead: 40, ms, usd: 0.12345 }));
  if (o.sonuc !== null) out.push(ev(ms, { t: 'gorev.bitti', sonuc: o.sonuc ?? 'bitti', ms, ...(o.verifySon ? { verifySon: o.verifySon } : {}) }));
  for (const e of o.ek ?? []) out.push(ev(Number(e.d ?? 0), { ...e, d: undefined }));
  return out;
}
const katla = (ev: OlayV1[]) => O.gorevKatla(ev);
const tek = (ev: OlayV1[]) => katla(ev)[0];

test('etiketle: iyi / kotu / belirsiz from the recorded outcome', () => {
  assert.equal(E.etiketle(tek(gorev())), 'iyi');
  assert.equal(E.etiketle(tek(gorev({ verify: 'npm test', verifySon: 'gecti' }))), 'iyi');
  assert.equal(E.etiketle(tek(gorev({ verify: 'npm test', verifySon: 'kaldi' }))), 'belirsiz');
  assert.equal(E.etiketle(tek(gorev({ verify: 'npm test', verifySon: 'vazgecti' }))), 'kotu');
  assert.equal(E.etiketle(tek(gorev({ sonuc: 'oldurildu' }))), 'kotu');
  assert.equal(E.etiketle(tek(gorev({ sonuc: 'coktu' }))), 'kotu');
  for (const s of ['bitti_sayildi', 'devredilemedi', 'oturum_bitti']) assert.equal(E.etiketle(tek(gorev({ sonuc: s }))), 'belirsiz', s);
  // PR known: must be merged
  assert.equal(E.etiketle(tek(gorev({ ek: [{ t: 'pr', url: 'u', durum: 'acik', d: 10 }] }))), 'belirsiz');
  assert.equal(E.etiketle(tek(gorev({ ek: [{ t: 'pr', url: 'u', durum: 'kapandi', d: 10 }] }))), 'belirsiz');
  assert.equal(E.etiketle(tek(gorev({ ek: [{ t: 'pr', url: 'u', durum: 'birlesti', d: 10 }] }))), 'iyi');
  assert.equal(E.etiketle(tek(gorev({ ek: [{ t: 'birlesti', sha: sha('c', 40), d: 10 }] }))), 'iyi');
  // reverted within 14 days of the merge → kotu; later → the merge held long enough
  const erken = gorev({ ek: [{ t: 'birlesti', sha: sha('c', 40), d: GUN }, { t: 'geri_alindi', sha: sha('d', 40), d: 3 * GUN }] });
  assert.equal(E.etiketle(tek(erken), E.geriAlmaGecikme(erken).get(tek(erken).is)), 'kotu');
  const gec = gorev({ ek: [{ t: 'birlesti', sha: sha('c', 40), d: GUN }, { t: 'geri_alindi', sha: sha('d', 40), d: 20 * GUN }] });
  assert.equal(E.geriAlmaGecikme(gec).get(tek(gec).is), 19 * GUN);
  assert.equal(E.etiketle(tek(gec), 19 * GUN), 'iyi');
  assert.equal(E.etiketle(tek(gec)), 'kotu', 'a revert with unknown timing counts');
});

test('adaylar: finished, basSha, whole text; repeats keep the latest; plan title and after', () => {
  const ev = [
    ...gorev({ gorev: 'tamam' }),
    ...gorev({ sonuc: null as any }),                              // not finished
    ...gorev({ basSha: null }),                                     // no git
    ...gorev({ gorev: 'x'.repeat(500) + '…', uzunluk: 900 }),      // clipped in 'kirp'
    ...gorev({ gorev: undefined, uzunluk: 10 }).map((e) => { const { gorev: _, ...r } = e; return r as OlayV1; }),   // 'yok'
    ...gorev({ gorev: 'anahtar ‹gizli› ile' }),                     // masked
    ...gorev({ gorev: 'aynı iş', gorevSha: sha('9'), ts: T0 + 10 * GUN }),
    ...gorev({ gorev: 'aynı iş', gorevSha: sha('9'), ts: T0 + 20 * GUN, sonuc: 'oldurildu' }),
    ...gorev({ gorev: 'plandan', plan: 'p-3', dugum: 'ui-2' }),
    { v: 1, ts: T0, t: 'plan.onerildi', plan: 'p-3', baslik: 'Arayüz', dugumler: [{ id: 'ui-1', after: [] }, { id: 'ui-2', after: ['ui-1'] }] } as OlayV1,
  ];
  const r = E.adaylar(katla(ev), { olaylar: ev, dir: OLAY });
  assert.deepEqual(r.adaylar.map((a) => a.gorev).sort(), ['aynı iş', 'plandan', 'tamam']);
  assert.deepEqual(r.dislanan, { bitmedi: 1, basSha: 1, metin: 2, maskeli: 1, sahip: 0, repo: 0, repoBilinmiyor: 0, tekrar: 1 });
  assert.equal(r.adaylar.find((a) => a.gorev === 'aynı iş')!.etiket, 'kotu', 'the later run of the same text is kept');
  assert.deepEqual(r.adaylar.find((a) => a.gorev === 'plandan')!.plan, { baslik: 'Arayüz', dugum: 'ui-2', after: ['ui-1'] });
  assert.equal(E.adaylar(katla(ev), { olaylar: ev, maskeli: true, dir: OLAY }).adaylar.length, 4, '--maskeli');
});

test("adaylar: 'tam' text comes from metin/<sha>.txt", () => {
  const cfg = { profiles: [], olay: { gorevMetni: 'tam' } } as unknown as Config;
  const uzun = 'uzun görev '.repeat(80);
  const g = O.gorevMetni(uzun, cfg, { dir: OLAY });
  assert.ok(g.gorev!.length < uzun.length);
  const ev = gorev({ gorev: g.gorev, gorevSha: g.gorevSha, uzunluk: g.gorevUzunluk });
  const r = E.adaylar(katla(ev), { olaylar: ev, dir: OLAY });
  assert.equal(r.adaylar.length, 1);
  assert.equal(r.adaylar[0].gorev, uzun);
});

test('adaylar: K3 — every owner by default; olay.haric and --sahip leave owners out', () => {
  const ev = [...gorev({ gorev: 'benim' }), ...gorev({ gorev: 'selin', sahip: 'selin' }), ...gorev({ gorev: 'ali', sahip: 'ali' })];
  const metin = (r: { adaylar: { gorev: string }[] }) => r.adaylar.map((a) => a.gorev).sort();
  assert.deepEqual(metin(E.adaylar(katla(ev), { olaylar: ev })), ['ali', 'benim', 'selin']);
  const cfg = { profiles: [], olay: { haric: ['selin'] } } as unknown as Config;
  const h = E.adaylar(katla(ev), { olaylar: ev, cfg });
  assert.deepEqual(metin(h), ['ali', 'benim']);
  assert.equal(h.dislanan.sahip, 1);
  assert.deepEqual(metin(E.adaylar(katla(ev), { olaylar: ev, sahip: ['ali'] })), ['ali', 'benim']);
  assert.deepEqual(metin(E.adaylar(katla(ev), { olaylar: ev, cfg, sahip: ['selin', 'ali'] })), ['ali', 'benim'], 'haric wins over --sahip');
});

test('ornekle: deterministic per seed, 70/30, topped up, belirsiz only on request, strata balanced', () => {
  const ev: OlayV1[] = [];
  for (let i = 0; i < 40; i++) ev.push(...gorev({ ms: (i % 3 === 0 ? 5 : i % 3 === 1 ? 30 : 90) * 60_000, repo: i % 2 ? 'a' : 'b', ...(i % 4 === 0 ? { verify: 'npm test', verifySon: 'gecti' } : {}) }));
  for (let i = 0; i < 12; i++) ev.push(...gorev({ sonuc: i % 2 ? 'oldurildu' : 'coktu' }));
  for (let i = 0; i < 5; i++) ev.push(...gorev({ sonuc: 'oturum_bitti' }));
  const { adaylar } = E.adaylar(katla(ev), { olaylar: ev });
  const say = (xs: { etiket: string }[], e: string) => xs.filter((a) => a.etiket === e).length;
  const a = E.ornekle(adaylar, 20, 7), b = E.ornekle([...adaylar].reverse(), 20, 7);
  assert.deepEqual(a.map((x) => x.g.is), b.map((x) => x.g.is), 'same seed, any input order → same set');
  assert.notDeepEqual(E.ornekle(adaylar, 20, 8).map((x) => x.g.is), a.map((x) => x.g.is));
  assert.equal(a.length, 20);
  assert.equal(say(a, 'iyi'), 14); assert.equal(say(a, 'kotu'), 6); assert.equal(say(a, 'belirsiz'), 0);
  // strata: 14 iyi spread over duration bands
  const bant = new Set(a.filter((x) => x.etiket === 'iyi').map((x) => E.sureDilimi(x.g.ms)));
  assert.equal(bant.size, 3);
  // kotu short → iyi tops up; belirsiz fills what is left only with the flag
  const c = E.ornekle(adaylar, 50, 1);
  assert.equal(say(c, 'kotu'), 12); assert.equal(say(c, 'iyi'), 38);
  const d = E.ornekle(adaylar, 60, 1);
  assert.equal(d.length, 52);
  assert.equal(E.ornekle(adaylar, 60, 1, { belirsiz: true }).length, 57);
});

test('yazEval: manifest + gorevler.jsonl in the §9.2 shape, 0600', () => {
  const ev = gorev({ gorev: 'yap', verify: 'npm test', verifySon: 'gecti', ms: 1_260_000,
    ek: [{ t: 'gate.karar', gate: 1, karar: 'evet', beklemeMs: 4000, d: 5 }, { t: 'onay', by: 'mac', d: 6 }, { t: 'onay', by: 'kural:1', d: 7 },
      { t: 'pr', url: 'u', durum: 'birlesti', d: 9 }] });
  const { adaylar } = E.adaylar(katla(ev), { olaylar: ev });
  const out = path.join(DIR, 'set');
  const r = E.yazEval(out, E.ornekle(adaylar, 30, 3), { olusturma: 'x', kaynakAralik: { from: 'a', to: 'b' }, tohum: 3, filtreler: { gun: 60 } });
  assert.equal(r.n, 1);
  const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.deepEqual(m, { v: 1, olusturma: 'x', kaynakAralik: { from: 'a', to: 'b' }, tohum: 3, n: 1, filtreler: { gun: 60 } });
  const [satir] = fs.readFileSync(path.join(out, 'gorevler.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(satir, {
    is: adaylar[0].g.is, repo: 'r', basSha: sha('a', 40), dal: 'coban/w', gorev: 'yap', verify: 'npm test', profil: 'h1', model: 'm1',
    beklenen: { etiket: 'iyi', sonuc: 'bitti', verifyDeneme: 1, pr: { durum: 'birlesti' } },
    olcum: { ms: 1_260_000, usd: 0.1235, token: 200, devir: 0, gateBeklemeMs: 4000, elleOnay: 1 },
  });
  for (const f of ['manifest.json', 'gorevler.jsonl']) assert.equal(fs.statSync(path.join(out, f)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
});

test('cli: coban eval cikar writes the set, no ‹gizli›, haric honoured; refused inside an agent', async () => {
  fs.rmSync(OLAY, { recursive: true, force: true });
  const now = Date.now();
  for (let i = 0; i < 6; i++) for (const e of gorev({ ts: now - (i + 1) * GUN, gorev: `iş ${i}`, sahip: i === 5 ? 'selin' : undefined })) O.appendOlay(e, { dir: OLAY });
  for (const e of gorev({ ts: now - GUN, gorev: 'sk ‹gizli›' })) O.appendOlay(e, { dir: OLAY });
  for (const e of gorev({ ts: now - 90 * GUN, gorev: 'eski' })) O.appendOlay(e, { dir: OLAY });
  const cfgFile = path.join(DIR, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ profiles: [], olay: { haric: ['selin'], haricRepo: [] } }));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-eval-cwd-'));
  const out = path.join(DIR, 'cli-set');
  const run = (args: string[], extra: Record<string, string> = {}) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'COBAN_TOKEN' && k !== 'COBAN_AGENT') env[k] = v;
    Object.assign(env, { COBAN_SOCK: path.join(DIR, 'yok.sock'), COBAN_OLAY_DIR: OLAY, COBAN_CONFIG: cfgFile }, extra);
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src', 'cli.ts'), ...args], { env, cwd },
      (e: any, o, er) => resolve({ code: e ? e.code ?? 99 : 0, out: String(o), err: String(er) }));
  });
  const r = await run(['eval', 'cikar', '--n', '10', '--out', out, '--tohum', '5']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /eval seti: 5 görev/);
  const satirlar = fs.readFileSync(path.join(out, 'gorevler.jsonl'), 'utf8').trim().split('\n');
  assert.equal(satirlar.length, 5);
  assert.ok(!satirlar.some((l) => l.includes('‹gizli›') || l.includes('eski')));
  const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(m.tohum, 5); assert.equal(m.n, 5); assert.equal(m.filtreler.haric, 1);
  assert.equal(m.filtreler.dislanan.sahip, 1); assert.equal(m.filtreler.dislanan.maskeli, 1);
  assert.ok(!JSON.stringify(m).includes('selin'), 'manifest carries the count, not the names');
  const r2 = await run(['eval', 'cikar', '--n', '10', '--out', path.join(DIR, 'cli-set2'), '--tohum', '5']);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(fs.readFileSync(path.join(DIR, 'cli-set2', 'gorevler.jsonl'), 'utf8'), satirlar.join('\n') + '\n', 'deterministic');
  const ag = await run(['eval', 'cikar', '--out', path.join(DIR, 'x')], { COBAN_AGENT: 'w1', COBAN_TOKEN: 't' });
  assert.equal(ag.code, 1);
  assert.ok(!fs.existsSync(path.join(DIR, 'x')));
  assert.equal((await run(['eval', 'cikar', '--n', '0'])).code, 2);
  // olay.haricRepo never decided (or broken): said, and nothing is written without a terminal to ask at
  for (const olay of [{}, { haricRepo: 'piyan' }, { haricRepo: ['../x'] }]) {
    fs.writeFileSync(cfgFile, JSON.stringify({ profiles: [], olay }));
    const s = await run(['eval', 'cikar', '--out', path.join(DIR, 'sorusuz')]);
    assert.equal(s.code, 1);
    assert.match(s.err, /olay\.haricRepo (ayarlı değil|geçersiz)/);
    assert.ok(!fs.existsSync(path.join(DIR, 'sorusuz')));
  }
});

test('cikar: haricRepo gerçek repo\'ya göre eler: başka adlı ve silinmiş worktree, remote adı; bulunamayan repo da girmez', async () => {
  const K = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-eval-repo-')));
  const git = (d: string, ...a: string[]) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const repo = (ad: string) => { const d = path.join(K, ad); fs.mkdirSync(d); git(d, 'init', '-q'); git(d, 'commit', '-q', '--allow-empty', '-m', ad); return d; };
  const gizli = repo('gizli'), acik = repo('acik'), uzakli = repo('takma');
  git(uzakli, 'remote', 'add', 'origin', 'git@example.invalid:o/gizli.git');
  git(gizli, 'worktree', 'add', '-q', path.join(gizli, '.worktrees', 'aso'));
  const wt = path.join(gizli, '.worktrees', 'aso');
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'dalda');
  const bas = (d: string) => git(d, 'rev-parse', 'HEAD');
  const ev = [[wt, 'aso'], [acik, 'acik'], [uzakli, 'takma']].flatMap(([d, ad]) => gorev({ basSha: bas(d), repo: ad, gorev: ad }));
  ev.push(...gorev({ basSha: sha('e', 40), repo: 'kayip', gorev: 'kayıp' }));
  const cfg = (haricRepo: string[]) => ({ profiles: [], olay: { haricRepo } } as unknown as Config);
  const ele = async (h: string[], dizin: string) => { const r = await E.repoEle(E.adaylar(katla(ev), { cfg: cfg(h) }).adaylar, [dizin, path.join(K, 'yok')], cfg(h)); return [r.adaylar.map((a) => a.g.repo), r.repo, r.repoBilinmiyor]; };
  assert.deepEqual(await ele(['gizli'], acik), [['acik'], 2, 1]);
  assert.deepEqual(await ele(['gizli'], wt), [['acik'], 2, 1]);
  git(gizli, 'worktree', 'remove', '--force', wt);
  assert.deepEqual(await ele(['gizli'], acik), [['acik'], 2, 1]);
  assert.deepEqual(await ele([], acik), [['aso', 'acik', 'takma', 'kayip'], 0, 0]);
  fs.rmSync(K, { recursive: true, force: true });
});
