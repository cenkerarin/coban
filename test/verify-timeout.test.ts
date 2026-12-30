// verify gate's time limit: configurable, stops the command's whole process group (and nothing else), the next run starts
// only after the old one is gone, and running out of time is told apart from a failing test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Hub } from '../src/hub.ts';
import { addWorktree, mergeWorktree, runVerify, VERIFY_KILL, verifyTimeoutS } from '../src/orch.ts';
import type { Config } from '../src/config.ts';
import { fakeProfile, until } from './helpers.ts';

const cfg: Config = { orchestrator: 'fake', verifyTries: 2, profiles: [fakeProfile()] };
const hub = new Hub(cfg);
after(() => { for (const id of [...hub.order]) hub.kill(id); });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-verify-'));
const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const said = (to: string, s: string) => hub.log.filter((m) => m.to === to && m.text.includes(s));
// a zombie (killed, its new parent has not reaped it yet) is not running
const running = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  const s = read(`/proc/${pid}/stat`);
  return !!s && s.slice(s.lastIndexOf(')') + 2)[0] !== 'Z';
};

test('time out: child, grandchild and one that ignores SIGTERM are all gone when it resolves; other processes stay', async () => {
  const dir = tmp();
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });   // same parent (this process), not the command's group
  try {
    const cmd = `echo ONCE; echo $$ >> pids
      sh -c 'echo $$ >> pids; sleep 60 & echo $! >> pids; wait' &
      sh -c 'trap "" TERM; echo $$ >> pids; while :; do sleep 0.2; done' &
      wait`;
    const run = runVerify(cmd, dir, 4000, 500);
    await until(() => read(path.join(dir, 'pids')).trim().split('\n').length === 4, 3800, 20);
    const pids = read(path.join(dir, 'pids')).trim().split('\n').map(Number);
    assert.ok(pids.every(running), 'all four run before the limit');
    const r = await run;
    assert.deepEqual(pids.filter(running), [], 'nothing of the command is left');
    assert.equal(r.timedOut, true);
    assert.match(r.out, /ONCE/);
    assert.ok(running(other.pid!), 'a process outside the group is untouched');
  } finally { other.kill('SIGKILL'); }
});

test('an exit code of its own is not a time out, even with a background process still holding the output', async () => {
  const dir = tmp();
  assert.deepEqual(await runVerify('echo a; echo b >&2; exit 7', dir, 5000), { code: 7, out: 'a\n\nb\n', timedOut: false });
  assert.deepEqual(await runVerify('true', dir, 5000), { code: 0, out: '', timedOut: false });
  const r = await runVerify('sleep 60 & echo $! > bg; exit 3', dir, 500, 200);
  assert.deepEqual([r.code, r.timedOut], [3, false]);
  assert.ok(!running(Number(read(path.join(dir, 'bg')))));
  // the holder left the group (own session): the empty group's number is never signalled, the run still ends at the limit
  const kill = process.kill, sent: unknown[] = [];
  process.kill = ((p: number, sig?: string | number) => { if (p < 0 && sig !== 0) sent.push([p, sig]); return kill.call(process, p, sig); }) as typeof process.kill;
  try {
    const js = "const c=require('child_process').spawn('sleep',['60'],{detached:true,stdio:'inherit'});require('fs').writeFileSync('ayri',String(c.pid));c.unref()";
    const e = await runVerify(`"${process.execPath}" -e "${js}"; exit 4`, dir, 2500, 200);
    assert.deepEqual([e.code, e.timedOut, sent], [4, false, []]);
  } finally { process.kill = kill; try { process.kill(Number(read(path.join(dir, 'ayri'))), 'SIGKILL'); } catch {} }
  assert.equal((await runVerify('true', path.join(dir, 'yok'), 5000)).code, 1, 'missing directory: a failure, not a crash');
});

test('coban exiting takes a running verify command along', async () => {
  const dir = tmp(), pid = path.join(dir, 'pid');
  const js = `import { runVerify } from ${JSON.stringify(new URL('../src/orch.ts', import.meta.url).href)}; import fs from 'node:fs';
    runVerify('echo $$ > pid; sleep 60', ${JSON.stringify(dir)}); setInterval(() => { if (fs.existsSync(${JSON.stringify(pid)}) && fs.readFileSync(${JSON.stringify(pid)}, 'utf8').trim()) process.exit(0); }, 20);`;
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', js], { stdio: 'ignore' });
  assert.equal(await new Promise((r) => p.on('exit', r)), 0);
  await until(() => !running(Number(read(pid))), 3000, 20);
});

test('hub: worker and orchestrator hear "süre doldu", tries are untouched, runs never overlap, then it gives up', async () => {
  const dir = tmp();
  // Takes 0.7 s to clean up after SIGTERM; a run that starts before that finds the lock.
  const cmd = `[ -e lock ] && echo x >> overlap; touch lock; echo r >> runs; trap 'sleep 0.7; rm -f lock; exit 1' TERM; while :; do sleep 0.1; done`;
  hub.spawn({ profile: 'fake', role: 'worker', name: 't', task: 'iş', cwd: dir, verify: cmd, verifyTimeout: 1 });
  hub.enqueue({ profile: 'fake', name: 't2', task: 'x', cwd: dir, after: ['t'] });
  await until(() => said('t', 'DOĞRULAMA SÜRESİ DOLDU (1/2)').length === 1, 15000, 20);
  assert.match(said('t', 'DOĞRULAMA SÜRESİ')[0].text, /süre doldu \(1 sn\), test hatası bilinmiyor.*test hatası değil/s);
  assert.equal(said('user', 't doğrulama süre doldu (1 sn)').length, 1, 'the orchestrator is told too');
  assert.equal(hub.jobs.get('t')!.verifyTries, 0, 'not counted as a failed try');
  assert.ok(!hub.agents.has('t2'), 'dependent waits');
  await until(() => said('user', '2/2; yeniden denenmeyecek').length === 1, 20000);
  assert.equal(said('t', 'DOĞRULAMA BAŞARISIZ').length, 0);
  assert.equal(said('user', 'başarısız').length, 0);
  assert.equal(read(path.join(dir, 'runs')).trim().split('\n').length, 2);
  assert.equal(read(path.join(dir, 'overlap')), '', 'the second run started only after the first was gone');
  await until(() => hub.agents.has('t2'), 5000);   // gave up counts as done for the queue, as with failures
});

// Signals to groups are swallowed, so the group outlives them; `release` lets them through again.
function undying() {
  const kill = process.kill, old = { ...VERIFY_KILL };
  Object.assign(VERIFY_KILL, { GRACE_MS: 100, STUCK_MS: 300 });
  process.kill = ((p: number, sig?: string | number) => (p < 0 && sig !== 0 ? true : kill.call(process, p, sig))) as typeof process.kill;
  return { release: () => { process.kill = kill; Object.assign(VERIFY_KILL, old); } };
}

test('hub: a group that will not die is reported once; kill --done lets the dependent start', async () => {
  const dir = tmp(), u = undying();
  try {
    hub.spawn({ profile: 'fake', role: 'worker', name: 's', task: 'iş', cwd: dir, verify: 'echo $$ > pid; sleep 60', verifyTimeout: 1 });
    hub.enqueue({ profile: 'fake', name: 's2', task: 'x', cwd: dir, after: ['s'] });
    await until(() => said('user', 'doğrulama süreci kapanmıyor').length > 0, 15000, 20);
    const pid = Number(read(path.join(dir, 'pid')));
    assert.match(said('user', 'kapanmıyor')[0].text, new RegExp(`^s: .*\\(pid ${pid}\\), işçi bekliyor; .*coban kill s --done`));
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(said('user', 'kapanmıyor').length, 1, 'once');
    assert.ok(running(pid) && hub.jobs.get('s')!.verifyState === 'running' && !hub.agents.has('s2'), 'still waiting');
    await hub.handle('user', 'kill', { id: 's', done: true });
    await until(() => hub.agents.has('s2'), 5000);
    u.release();
    await until(() => !running(pid), 5000);
  } finally { u.release(); }
});

test('merge: tests that will not die → an error saying the main tree stays merged, no rollback', async () => {
  const dir = fs.realpathSync(tmp()), r = path.join(dir, 'r');
  const g = (d: string, ...a: string[]) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8' }).trim();
  fs.mkdirSync(r);
  g(r, 'init', '-q', '-b', 'main'); g(r, 'config', 'user.name', 't'); g(r, 'config', 'user.email', 't@t');
  fs.writeFileSync(path.join(r, 'package.json'), JSON.stringify({ scripts: { test: 'sleep 60' } }));
  g(r, 'add', '.'); g(r, 'commit', '-qm', 'base');
  const wt = addWorktree(r, 'w'), before = g(r, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(wt.dir, 'b.txt'), 'x'); g(wt.dir, 'add', '.'); g(wt.dir, 'commit', '-qm', 'b');
  const u = undying();
  let pid = 0;
  try {
    await assert.rejects(mergeWorktree(r, { worktree: wt.dir, branch: wt.branch }, { timeoutS: 1, remove: true }), (e: Error) => {
      pid = Number(/pid (\d+)/.exec(e.message)?.[1]);
      return /kapanmıyor/.test(e.message) && /BİRLEŞTİRME GERİ ALINMADI/.test(e.message) && e.message.includes(before);
    });
    assert.ok(running(pid));
    assert.ok(fs.existsSync(path.join(r, 'b.txt')) && g(r, 'rev-parse', 'HEAD') !== before, 'still merged');
    assert.ok(fs.existsSync(wt.dir), 'worktree kept');
  } finally { u.release(); }
  await until(() => !running(pid), 5000);
});

test('limit: job > config > 1200; an unusable config value counts as absent, an unusable spawn value is refused', async () => {
  assert.equal(verifyTimeoutS(undefined, undefined), 1200);
  assert.equal(verifyTimeoutS(undefined, 1800), 1800);
  assert.equal(verifyTimeoutS(30, 1800), 30);
  for (const bad of ['900', 0, -5, NaN, null, 1e9]) assert.equal(verifyTimeoutS(undefined, bad), 1200, String(bad));
  const sp = (o: object) => hub.handle('user', 'spawn', { profile: 'fake', task: 'x', cwd: tmp(), ...o });
  for (const bad of ['900', 0, -5, null, 1e9]) await assert.rejects(sp({ verify: 'true', verifyTimeout: bad }), /geçersiz --verify-timeout/, String(bad));
  await assert.rejects(sp({ verifyTimeout: 60 }), /yalnız --verify ile/);
  hub.spawn({ profile: 'fake', role: 'worker', name: 'q', task: 'x', cwd: tmp() });
  const r = await sp({ name: 'q2', verify: 'true', verifyTimeout: 60, after: ['q'] }) as any;
  assert.equal(r.queued, true);
  await until(() => hub.agents.has('q2'), 15000);
  assert.equal(hub.jobs.get('q2')!.verifyTimeout, 60, 'survives the queue');
});
