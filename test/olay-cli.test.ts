// Event log stage 3 (docs/specs/2026-12-24-olay-kaydi-design.md §14.3): gorevKatla, added-later events (olay_ekle with
// the worker exception, K8), `coban olay tara` over git (and gh, K5), the one-time history import (v:0, K6) and the CLI.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fakeProfile, ROOT } from './helpers.ts';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-olaycli-'));
process.env.COBAN_OLAY_DIR = DIR;
const { Hub } = await import('../src/hub.ts');
const O = await import('../src/olay.ts');
const { taraGit, taraGh, mergeDali } = await import('../src/olay-tara.ts');
type Config = import('../src/config.ts').Config;
type OlayV1 = import('../src/olay.ts').OlayV1;

const hubs: InstanceType<typeof Hub>[] = [];
const newHub = (cfg: Config) => { const h = new Hub(cfg); h.notifier = () => {}; hubs.push(h); return h; };
after(() => { for (const h of hubs) for (const id of [...h.order]) try { h.kill(id); } catch {} });

const temizle = () => { for (const f of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, f), { recursive: true, force: true }); };
const olaylar = (dir = DIR): OlayV1[] => O.readOlay({ dir, uyar: () => {} });
const yaz = (e: Record<string, unknown>, dir = DIR) => assert.ok(O.appendOlay(e as any, { dir }), JSON.stringify(e));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-olaycli-r-'));
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();

test('gorevKatla: one row per task, takeover workers fold in, counts and sums', () => {
  const is = O.newIs(), is2 = O.newIs();
  const ev = (ts: number, e: Record<string, unknown>) => ({ v: 1, ts, ...e }) as OlayV1;
  const rows = O.gorevKatla([
    ev(9, { t: 'gorev.bitti', is, id: 'w-devir', sonuc: 'bitti', ms: 8000, verifySon: 'gecti', sonSha: 'b'.repeat(40), commitSayisi: 2, msgIn: 1, msgOut: 3 }),
    ev(1, { t: 'gorev.basladi', is, id: 'w', sahip: 'bob', profil: 'h1', model: 'm', repo: 'r', dal: 'coban/w', basSha: 'a'.repeat(40), verify: 'npm test', gorev: 'iş', gorevSha: 'f'.repeat(64), gorevUzunluk: 2, worktree: true }),
    ev(2, { t: 'verify', is, id: 'w', deneme: 1, sonuc: 'kaldi' }),
    ev(3, { t: 'limit', is, id: 'w' }),
    ev(4, { t: 'devir', is, id: 'w', sonuc: 'devredildi', sonraki: 'w-devir' }),
    ev(5, { t: 'gorev.basladi', is, id: 'w-devir', profil: 'h2' }),
    ev(5, { t: 'gate.acildi', is, id: 'w-devir', gate: 7 }),
    ev(6, { t: 'gate.karar', is, id: 'w-devir', gate: 7, karar: 'evet', beklemeMs: 1500 }),
    ev(6, { t: 'onay', is, id: 'w-devir', by: 'kural:1' }),
    ev(6, { t: 'onay', is, id: 'w-devir', by: 'mac' }),
    ev(7, { t: 'verify', is, id: 'w-devir', deneme: 2, sonuc: 'gecti' }),
    ev(8, { t: 'maliyet', is, id: 'w', in: 10, out: 5, cacheWrite: 1, cacheRead: 2, ms: 100, usd: 0.5 }),
    ev(9, { t: 'maliyet', is, id: 'w-devir', in: 20, out: 5, cacheWrite: 0, cacheRead: 0, ms: 50 }),
    ev(10, { t: 'pr', is, url: 'https://x/pr/1', durum: 'acik' }),
    ev(11, { t: 'pr', is, url: 'https://x/pr/1', durum: 'birlesti', mergeSha: 'c'.repeat(40) }),
    ev(11, { t: 'birlesti', is, sha: 'c'.repeat(40) }),
    ev(12, { t: 'geri_alindi', is, sha: 'd'.repeat(40) }),
    ev(3, { t: 'gorev.kuyruk', is: is2, id: 'q', gorev: 'sonra', gorevSha: 'e'.repeat(64) }),
    ev(4, { t: 'gate.acildi', id: 'orch', gate: 9 }),   // no is: not a task
  ]);
  assert.deepEqual(rows.map((r) => r.is), [is, is2]);
  const g = rows[0];
  assert.deepEqual(g.ids, ['w', 'w-devir']);
  assert.equal(g.sahip, 'bob');
  assert.equal(g.profil, 'h1', 'the first worker\'s start fields are kept');
  assert.deepEqual([g.basladi, g.bitti, g.sonuc, g.ms, g.verifyDeneme, g.verifySon, g.devir, g.limit], [1, 9, 'bitti', 8000, 2, 'gecti', 1, 1]);
  assert.deepEqual(g.gate, [{ gate: 7, karar: 'evet', beklemeMs: 1500 }]);
  assert.deepEqual([g.onay, g.elleOnay], [2, 1]);
  assert.deepEqual(g.maliyet, { in: 30, out: 10, cacheWrite: 1, cacheRead: 2, ms: 150, usd: 0.5 });
  assert.deepEqual(g.pr, { url: 'https://x/pr/1', durum: 'birlesti', mergeSha: 'c'.repeat(40) });
  assert.deepEqual([g.birlesti.length, g.geriAlindi.length, g.commitSayisi, g.msgOut], [1, 1, 2, 3]);
  assert.equal(rows[1].gorev, 'sonra');
  assert.equal(rows[1].basladi, undefined);
});

test('sonradanDogrula: only pr/geri_alindi/birlesti with checked fields; olayAnahtar compares short and full shas', () => {
  assert.throws(() => O.sonradanDogrula({ t: 'gorev.bitti', id: 'w' }), /tür/);
  assert.throws(() => O.sonradanDogrula({ t: 'pr', id: 'w', url: 'javascript:alert(1)' }), /url/);
  assert.throws(() => O.sonradanDogrula({ t: 'pr', id: 'w', url: 'https://x', durum: 'belki' }), /durum/);
  assert.throws(() => O.sonradanDogrula({ t: 'pr', url: 'https://x' }), /is ya da agent id/);
  assert.throws(() => O.sonradanDogrula({ t: 'geri_alindi', id: 'w', sha: 'xyz' }), /sha/);
  assert.throws(() => O.sonradanDogrula({ t: 'birlesti', id: 'w', sha: 'abcdef1', dal: '--upload-pack=x' }), /dal/);
  const { ref, e } = O.sonradanDogrula({ t: 'pr', id: 'w', url: 'https://github.com/o/r/pull/3', no: 3, ekran: 'gizli', gorev: 'x' });
  assert.equal(ref, 'w');
  assert.deepEqual(e, { t: 'pr', url: 'https://github.com/o/r/pull/3', no: 3, durum: 'acik', kaynak: 'elle' });
  assert.equal(O.olayAnahtar({ t: 'birlesti', is: 'X', sha: 'ABCDEF1' }), O.olayAnahtar({ t: 'birlesti', is: 'X', sha: 'abcdef1' + '0'.repeat(33) }));
  assert.notEqual(O.olayAnahtar({ t: 'pr', is: 'X', url: 'u', durum: 'acik' }), O.olayAnahtar({ t: 'pr', is: 'X', url: 'u', durum: 'birlesti' }));
});

test('history import (K6): v:0 maliyet and gate lines only, nothing after the first v1 event, never twice', () => {
  temizle();
  const hdir = tmp(), hfile = path.join(hdir, 'history.jsonl');
  const cost = { profile: 'h1', model: 'm', role: 'worker', status: 'exited', ms: 10, in: 1, out: 2, cacheWrite: 0, cacheRead: 0 };
  const sat = [
    { ts: 1000, kind: 'event', id: 'w', text: 'başladı: gizli görev sk-ant-xxx' },
    { ts: 1001, kind: 'msg', id: 'w', to: 'orch', text: 'mesaj gövdesi' },
    { ts: 1002, kind: 'cost', id: 'w', text: 'maliyet', cost, sahip: 'bob' },
    { ts: 1003, kind: 'event', id: 'w', text: 'gate #4 açıldı [deploy]: Yayına al', gate: 4, cls: 'deploy', runSha: 'r'.repeat(64) },
    { ts: 1004, kind: 'event', id: 'w', text: 'gate #4 onaylandı: Yayına al', gate: 4, by: 'telegram:bob' },
    { ts: 1005, kind: 'event', id: 'w', text: 'gate #4 sonucu (w): ✓ · tamam · geri al: rm -rf', gate: 4 },
    { ts: 1006, kind: 'event', id: 'w', text: 'gate #5 reddedildi: x', gate: 5, by: 'mac' },
    { ts: 5000, kind: 'cost', id: 'sonra', text: 'maliyet', cost },
  ];
  fs.writeFileSync(hfile + '.1', JSON.stringify({ ts: 900, kind: 'cost', id: 'eski', text: '', cost }) + '\n');
  fs.writeFileSync(hfile, sat.map((x) => JSON.stringify(x)).join('\n') + '\n');
  yaz({ t: 'maliyet', ts: 4000, id: 'v1', ...cost });
  const r = O.historyIceAktar({ dir: DIR, history: hfile });
  assert.equal(r.eklendi, 6);
  const v0 = olaylar().filter((e) => e.v === 0);
  assert.deepEqual(v0.map((e) => `${e.t}:${e.id}`), ['maliyet:eski', 'maliyet:w', 'gate.acildi:w', 'gate.karar:w', 'gate.sonuc:w', 'gate.karar:w']);
  assert.equal(v0[1].sahip, 'bob');
  assert.deepEqual([v0[2].cls, v0[3].karar, v0[3].by, v0[4].ok, v0[5].karar], ['deploy', 'evet', 'telegram:bob', true, 'hayir']);
  const raw = fs.readFileSync(O.olayDosyasi(1000, DIR), 'utf8');
  for (const yasak of ['gizli görev', 'sk-ant', 'mesaj gövdesi', 'Yayına al', 'rm -rf']) assert.ok(!raw.includes(yasak), yasak);
  assert.throws(() => O.historyIceAktar({ dir: DIR, history: hfile }), /zaten içe aktarıldı/);
});

test('taraGit: a task branch merged and reverted → birlesti + geri_alindi once; another repo\'s same branch is not matched', () => {
  const repo = tmp();
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'ilk');
  const bas = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-qb', 'coban/w1');
  fs.writeFileSync(path.join(repo, 'b'), '2'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'iş');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', '-m', "Merge branch 'coban/w1'", 'coban/w1');
  const mergeSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'revert', '--no-edit', '-m', '1', 'HEAD');
  const revertSha = git(repo, 'rev-parse', 'HEAD');
  const is = O.newIs(), baska = O.newIs();
  const log: OlayV1[] = [
    { v: 1, ts: Date.now() - 60_000, t: 'gorev.basladi', is: baska, id: 'w1', repo: 'baska-repo', dal: 'coban/w1' },
    { v: 1, ts: Date.now() - 50_000, t: 'gorev.basladi', is, id: 'w1', sahip: 'bob', repo: path.basename(repo), dal: 'coban/w1', basSha: bas },
  ];
  const yeni = taraGit(path.join(repo), log);
  assert.equal(yeni.length, 2, JSON.stringify(yeni));
  const [b, g] = yeni;
  assert.deepEqual([b.t, b.is, b.id, b.sahip, b.dal, b.sha, b.kaynak], ['birlesti', is, 'w1', 'bob', 'coban/w1', mergeSha, 'tara']);
  assert.deepEqual([g.t, g.is, g.sha, g.hedefSha, g.kaynak], ['geri_alindi', is, revertSha, mergeSha, 'tara']);
  const sonra = [...log, ...yeni.map((e) => ({ v: 1, ts: e.ts ?? 0, ...e }) as OlayV1)];
  assert.deepEqual(taraGit(repo, sonra), [], 'second run adds nothing');
  assert.throws(() => taraGit(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-degil-')), log), /git deposu değil/);
  assert.equal(mergeDali('Merge pull request #12 from me/coban/ui-1'), 'coban/ui-1');
  assert.equal(mergeDali("Merge branch 'x' into main"), 'x');
});

test('taraGh: PRs of task branches → pr events; no gh / failing gh / bad output → [] silently', () => {
  const repo = tmp();
  git(repo, 'init', '-q');
  const is = O.newIs();
  const log: OlayV1[] = [{ v: 1, ts: Date.parse('2026-12-01T00:00:00Z'), t: 'gorev.basladi', is, id: 'w2', repo: path.basename(repo), dal: 'coban/w2' }];
  const bin = tmp();
  const gh = (name: string, body: string) => { const f = path.join(bin, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };
  const prs = [
    { number: 7, url: 'https://github.com/o/r/pull/7', headRefName: 'coban/w2', state: 'MERGED', mergeCommit: { oid: 'e'.repeat(40) }, createdAt: '2026-12-02T00:00:00Z' },
    { number: 8, url: 'https://github.com/o/r/pull/8', headRefName: 'baska', state: 'OPEN', mergeCommit: null, createdAt: '2026-12-02T00:00:00Z' },
  ];
  const ok = gh('gh-ok', `cat <<'EOF'\n${JSON.stringify(prs)}\nEOF`);
  const yeni = taraGh(repo, log, { gh: ok });
  assert.deepEqual(yeni, [{ is, id: 'w2', t: 'pr', url: 'https://github.com/o/r/pull/7', no: 7, dal: 'coban/w2', durum: 'birlesti', mergeSha: 'e'.repeat(40), kaynak: 'tara' }]);
  assert.deepEqual(taraGh(repo, [...log, { v: 1, ts: 1, ...yeni[0] } as OlayV1], { gh: ok }), []);
  assert.deepEqual(taraGh(repo, log, { gh: gh('gh-fail', 'echo auth >&2; exit 1') }), []);
  assert.deepEqual(taraGh(repo, log, { gh: gh('gh-bad', 'echo nope') }), []);
  assert.deepEqual(taraGh(repo, log, { gh: path.join(bin, 'yok') }), []);
});

test('olay_ekle: user/orchestrator add by agent id or is, duplicates skipped; a worker only its own PR as open (K8)', async () => {
  temizle();
  const h = newHub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  const cwd = tmp();
  const w = h.spawn({ profile: 'fake', role: 'worker', name: 'pw', task: 'iş', cwd });
  const v = h.spawn({ profile: 'fake', role: 'worker', name: 'pv', task: 'başka iş', cwd });
  const isW = olaylar().find((e) => e.t === 'gorev.basladi' && e.id === w.id)!.is as string;
  const isV = olaylar().find((e) => e.t === 'gorev.basladi' && e.id === v.id)!.is as string;
  const pr = { t: 'pr', id: w.id, url: 'https://github.com/o/r/pull/1' };

  assert.deepEqual(await h.handle('user', 'olay_ekle', { olaylar: [pr] }), { eklendi: 1, atlandi: 0 });
  assert.deepEqual(await h.handle('user', 'olay_ekle', { olaylar: [{ ...pr, id: undefined, is: isW }] }), { eklendi: 0, atlandi: 1 });
  const e = olaylar().find((x) => x.t === 'pr')!;
  assert.deepEqual([e.is, e.id, e.durum, e.kaynak, e.by], [isW, w.id, 'acik', 'elle', 'mac']);

  // the worker itself: its own PR as open → ok; anything else → refused, nothing written
  assert.deepEqual(await h.handle(v.id, 'olay_ekle', { olaylar: [{ t: 'pr', id: v.id, url: 'https://github.com/o/r/pull/2' }] }), { eklendi: 1, atlandi: 0 });
  assert.equal(olaylar().find((x) => x.t === 'pr' && x.is === isV)?.by, v.id);
  await assert.rejects(h.handle(v.id, 'olay_ekle', { olaylar: [{ t: 'pr', id: v.id, url: 'https://x/3', durum: 'birlesti' }] }), /yalnız kendi işinin/);
  await assert.rejects(h.handle(v.id, 'olay_ekle', { olaylar: [{ t: 'pr', is: isW, url: 'https://x/4' }] }), /yalnız kendi işinin/);
  await assert.rejects(h.handle(v.id, 'olay_ekle', { olaylar: [{ t: 'geri_alindi', id: v.id, sha: 'abcdef1' }] }), /yalnız kendi işinin/);
  await assert.rejects(h.handle('anon', 'olay_ekle', { olaylar: [pr] }), /yalnız kullanıcıdan/);
  await assert.rejects(h.handle('user', 'olay_ekle', { olaylar: [{ t: 'pr', id: 'yok', url: 'https://x' }] }), /böyle bir görev yok/);
  // one bad entry → none of the batch is written
  await assert.rejects(h.handle('user', 'olay_ekle', { olaylar: [{ t: 'geri_alindi', id: w.id, sha: '1234567' }, { t: 'geri_alindi', id: w.id, sha: 'zz' }] }), /sha/);
  assert.equal(olaylar().filter((x) => x.t === 'geri_alindi').length, 0);
  // a closed worker's task is still found by its agent id (from the log)
  h.kill(w.id, { force: true });
  assert.deepEqual(await h.handle('user', 'olay_ekle', { t: 'geri_alindi', id: w.id, sha: '1234567' }), { eklendi: 1, atlandi: 0 });
  assert.equal(olaylar().find((x) => x.t === 'geri_alindi')!.is, isW);
});

test('olay read over the socket: user all (sahip narrows), phone only that person, a worker only its own owner', async () => {
  temizle();
  const h = newHub({ orchestrator: 'fake', profiles: [fakeProfile()] });
  yaz({ t: 'gorev.bitti', is: O.newIs(), id: 'a', sahip: 'bob', sonuc: 'bitti' });
  yaz({ t: 'gorev.bitti', is: O.newIs(), id: 'b', sahip: 'ayse', sonuc: 'bitti' });
  yaz({ t: 'gorev.bitti', is: O.newIs(), id: 'c', sonuc: 'bitti' });
  const ids = async (caller: string, p: object) => ((await h.handle(caller, 'olay', p)) as any).olaylar.map((e: OlayV1) => e.id).sort();
  assert.deepEqual(await ids('user', {}), ['a', 'b', 'c']);
  assert.deepEqual(await ids('user', { sahip: 'ayse' }), ['b']);
  assert.deepEqual(await ids('user', { by: 'telegram:bob' }), ['a']);
  assert.deepEqual(await ids('user', { by: 'telegram:bob', sahip: 'ayse' }), ['a'], 'the phone cannot widen its view');
  const w = h.spawn({ profile: 'fake', role: 'worker', name: 'ow', task: 'iş', cwd: tmp() });
  assert.deepEqual((await ids(w.id, { sahip: 'bob' })).filter((x: string) => x !== w.id), ['c'], 'an ownerless worker: only ownerless rows');
});

test('ORCH_PROMPT tells the orchestrator to record PRs', () => {
  assert.match(fs.readFileSync(path.join(ROOT, 'src', 'hub.ts'), 'utf8'), /coban olay pr <id> --url <url>/);
});

// ── the CLI, without a running hub (reads/writes the log directly from the user's terminal) ──
const CLI = path.join(ROOT, 'src', 'cli.ts');
const cli = (args: string[], cwd = ROOT): Promise<{ code: number; out: string; err: string }> => new Promise((resolve) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'COBAN_TOKEN' && k !== 'COBAN_AGENT') env[k] = v;
  env.COBAN_SOCK = path.join(DIR, 'yok.sock');
  env.COBAN_OLAY_DIR = DIR;
  execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env, cwd }, (e: any, out, err) => resolve({ code: e ? e.code ?? 99 : 0, out: String(out), err: String(err) }));
});

test('cli: olay pr / geri-al / tara / export (--ozet, --tur, --gorev-metni) with no hub', async () => {
  temizle();
  const repo = tmp();
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'ilk');
  git(repo, 'checkout', '-qb', 'coban/c1');
  fs.writeFileSync(path.join(repo, 'b'), '2'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'iş');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', '-m', "Merge branch 'coban/c1'", 'coban/c1');
  const is = O.newIs();
  yaz({ t: 'gorev.basladi', ts: Date.now() - 60_000, is, id: 'c1', sahip: 'bob', repo: path.basename(repo), dal: 'coban/c1', gorev: 'x'.repeat(600), gorevSha: 'a'.repeat(64) });

  let r = await cli(['olay', 'pr', 'c1', '--url', 'https://github.com/o/r/pull/9', '--no', '9']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /eklendi: 1/);
  r = await cli(['olay', 'pr', 'c1', '--url', 'https://github.com/o/r/pull/9', '--no', '9']);
  assert.match(r.out, /eklendi: 0 · zaten kayıtlı: 1/);
  r = await cli(['olay', 'pr', 'c1', '--url', 'ftp://x']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /url/);
  r = await cli(['olay', 'tara', '--repo', repo, '--no-gh', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { eklendi: 1, atlandi: 0, git: 1, gh: 0 });
  r = await cli(['olay', 'tara', '--no-gh'], repo);
  assert.match(r.out, /yeni olay yok/);
  r = await cli(['olay', 'geri-al', is, '--sha', 'abcdef12']);
  assert.match(r.out, /eklendi: 1/);

  r = await cli(['olay', 'export', '--tur', 'pr,birlesti']);
  const satirlar = r.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(satirlar.map((e) => e.t), ['pr', 'birlesti']);
  assert.ok(satirlar.every((e) => e.is === is && e.sahip === 'bob'));
  r = await cli(['olay', 'export', '--tur', 'gorev.*', '--gorev-metni', 'yok']);
  assert.equal(JSON.parse(r.out).gorev, undefined);
  r = await cli(['olay', 'export', '--ozet', '--sahip', 'bob']);
  const oz = r.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(oz.length, 1);
  assert.deepEqual([oz[0].is, oz[0].pr.no, oz[0].birlesti.length, oz[0].geriAlindi.length], [is, 9, 1, 1]);
  r = await cli(['olay', 'export', '--sahip', 'ayse']);
  assert.equal(r.out, '');
  r = await cli(['olay', 'bilinmez']);
  assert.equal(r.code, 2);
});
