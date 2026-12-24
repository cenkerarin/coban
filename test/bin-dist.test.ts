// bin/coban picks dist/cli.js unless it is stale against src/**/*.ts, package.json or tsconfig.build.json.
// Runs a copy of the real launcher in a fake root whose entries just print which one ran.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REAL_BIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'coban');
const OLD = new Date('2026-01-01T00:00:00Z');
const NEW = new Date('2026-06-01T00:00:00Z');

function fakeRoot(withSrc = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-bin-'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(REAL_BIN, path.join(root, 'bin', 'coban'));
  fs.chmodSync(path.join(root, 'bin', 'coban'), 0o755);
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'cli.js'), "console.log('dist')\n");
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
  fs.writeFileSync(path.join(root, 'tsconfig.build.json'), '{}\n');
  const files = ['package.json', 'tsconfig.build.json'];
  if (withSrc) {
    fs.mkdirSync(path.join(root, 'src', 'ui'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'cli.ts'), "console.log('src')\n");
    fs.writeFileSync(path.join(root, 'src', 'ui', 'x.ts'), '\n');
    files.push('src/cli.ts', 'src/ui/x.ts');
  }
  for (const f of files) fs.utimesSync(path.join(root, f), OLD, OLD);
  fs.utimesSync(path.join(root, 'dist', 'cli.js'), NEW, NEW);
  return root;
}

const run = (root: string, env: Record<string, string> = {}) => {
  const e = { ...process.env, ...env };
  if (!('COBAN_FROM_SRC' in env)) delete e.COBAN_FROM_SRC;
  return execFileSync(path.join(root, 'bin', 'coban'), [], { env: e, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
};
const touch = (root: string, f: string) => fs.utimesSync(path.join(root, f), new Date(), new Date());

test('fresh dist/ is used', () => {
  assert.equal(run(fakeRoot()), 'dist');
});

test('a newer .ts anywhere under src/ makes it run src/, stdout stays clean', () => {
  const root = fakeRoot();
  touch(root, 'src/ui/x.ts');
  assert.equal(run(root), 'src');
});

test('newer package.json or tsconfig.build.json also counts as stale', () => {
  for (const f of ['package.json', 'tsconfig.build.json']) {
    const root = fakeRoot();
    touch(root, f);
    assert.equal(run(root), 'src', f);
  }
});

test('rebuilding dist/ switches back to dist/', () => {
  const root = fakeRoot();
  touch(root, 'src/cli.ts');
  assert.equal(run(root), 'src');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(root, 'dist', 'cli.js'), later, later);
  assert.equal(run(root), 'dist');
});

test('no src/ (npm package) keeps dist/ even if package.json is newer', () => {
  const root = fakeRoot(false);
  touch(root, 'package.json');
  assert.equal(run(root), 'dist');
});

test('COBAN_FROM_SRC=1 still forces src/', () => {
  assert.equal(run(fakeRoot(), { COBAN_FROM_SRC: '1' }), 'src');
});
