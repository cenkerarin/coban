// Skills shipped with coban (skills/): on the orchestrator's launch command only, for Claude only, and in the npm package.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, sleep, until } from './helpers.ts';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-skills-'));
process.env.COBAN_CONFIG = path.join(DIR, 'config.json');
process.env.COBAN_ORKESTRA_NOTLARI = path.join(DIR, 'orkestra-notlari.md');
const { Hub, orchSkillArgs } = await import('../src/hub.ts');

const SKILL = path.join(ROOT, 'skills', 'yeni-uygulama');
// Fake CLIs that write their argv down, one argument per line, and stay open.
const cli = (name: string) => {
  const f = path.join(DIR, name);
  fs.writeFileSync(f, `#!/bin/sh\nprintf '%s\\n' "$@" > "${DIR}/$COBAN_AGENT.argv.tmp"\nmv "${DIR}/$COBAN_AGENT.argv.tmp" "${DIR}/$COBAN_AGENT.argv"\nexec sleep 60\n`, { mode: 0o755 });
  return f;
};
const hub = new Hub({ orchestrator: 'c', profiles: [{ id: 'c', title: 'C', cmd: cli('claude') }, { id: 'x', title: 'X', cmd: cli('codex') }] });
hub.notifier = () => {};
after(async () => { for (const id of [...hub.order]) try { hub.kill(id, { force: true }); } catch {} await sleep(100); fs.rmSync(DIR, { recursive: true, force: true }); });
const argv = async (id: string) => {
  const f = path.join(DIR, `${id}.argv`);
  await until(() => fs.existsSync(f));
  return fs.readFileSync(f, 'utf8').split('\n');
};

test('orchestrator on Claude gets the skill, a worker does not, another CLI is launched without it', async () => {
  hub.spawn({ profile: 'c', role: 'orchestrator', name: 'ork', cwd: DIR });
  hub.spawn({ profile: 'c', role: 'worker', name: 'isci', task: 'iş', cwd: DIR });
  hub.spawn({ profile: 'x', role: 'orchestrator', name: 'ork-codex', cwd: DIR });
  const ork = await argv('ork');
  assert.equal(ork[ork.indexOf('--plugin-dir') + 1], SKILL);
  assert.ok(!(await argv('isci')).includes('--plugin-dir'));
  const cx = await argv('ork-codex');
  assert.ok(!cx.includes('--plugin-dir'));
  assert.ok(cx.join('\n').includes('ORKESTRATÖR'), 'still briefed as before');
});

test('orchSkillArgs: only claude itself; a missing skills/ or a folder without SKILL.md gives no flag', () => {
  assert.equal(orchSkillArgs({ cmd: 'claude --x' }).length, 1);
  assert.deepEqual(orchSkillArgs({ cmd: 'claude-wrapper' }), []);
  const root = fs.mkdtempSync(path.join(DIR, 'root-'));
  assert.deepEqual(orchSkillArgs({ cmd: 'claude' }, root), []);
  fs.mkdirSync(path.join(root, 'skills', 'bos'), { recursive: true });
  assert.deepEqual(orchSkillArgs({ cmd: 'claude' }, root), []);
});

test('SKILL.md: frontmatter, all 21 steps in order, the three gates', () => {
  const t = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
  assert.match(t, /^---\nname: yeni-uygulama\ndescription: \S[^\n]{1,1023}\n---\n/);
  assert.deepEqual([...t.matchAll(/^\| (\d+) \| \*\*/gm)].map((m) => Number(m[1])), Array.from({ length: 21 }, (_, i) => i + 1));
  for (const n of [1, 2, 3]) assert.match(t, new RegExp(`Kapı ${n}`));
});

// What npm would ship, unpacked next to a dist/ built here: the compiled hub finds the skill in the package.
test('package: skills/ is packed and the compiled code finds it', () => {
  const out = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, npm_config_cache: path.join(DIR, 'npm') } }));
  const files: string[] = (Array.isArray(out) ? out[0] : Object.values(out)[0] as any).files.map((f: any) => f.path);
  assert.ok(files.includes('skills/yeni-uygulama/SKILL.md'));
  const pkg = path.join(fs.realpathSync(DIR), 'paket');
  for (const f of files.filter((f) => !f.startsWith('dist/'))) { fs.mkdirSync(path.dirname(path.join(pkg, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(pkg, f)); }
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', path.join(pkg, 'dist')], { cwd: ROOT, stdio: 'pipe' });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(pkg, 'node_modules'));
  const got = execFileSync(process.execPath, ['--input-type=module', '-e', `const h = await import(${JSON.stringify(path.join(pkg, 'dist/hub.js'))}); console.log(JSON.stringify(h.orchSkillArgs({ cmd: 'claude' }))); process.exit(0);`], { encoding: 'utf8', env: process.env });
  assert.deepEqual(JSON.parse(got), [`--plugin-dir '${path.join(pkg, 'skills', 'yeni-uygulama')}'`]);
});
