// How coban launches codex so its sandbox lets the worker reach coban's unix socket and commit in a git worktree,
// without opening the network. Flags verified against codex-cli 0.172 on macOS (Seatbelt), see launchFor in hub.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchFor } from '../src/hub.ts';
import { SOCK } from '../src/config.ts';

const codex = { id: 'codex', title: 'Codex', cmd: 'codex' };
const conf = (args: string[], key: string) => args.find((a) => a.startsWith(`-c '${key}=`) || a.startsWith(`-c ${key}=`));
const tomlValue = (arg: string | undefined) => arg?.replace(/^-c '?[^=]+=/, '').replace(/'$/, '');

function repoWithWorktree() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cxl-')));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' });
  fs.mkdirSync(path.join(root, 'repo'));
  git(path.join(root, 'repo'), 'init', '-q');
  git(path.join(root, 'repo'), '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'i');
  git(path.join(root, 'repo'), 'worktree', 'add', '-q', path.join(root, 'wt'), '-b', 'wtb');
  return { root, repo: path.join(root, 'repo'), wt: path.join(root, 'wt') };
}

test('codex: a permission profile on top of :workspace, selected as the default', () => {
  const { args } = launchFor(codex);
  assert.ok(!args.some((a) => a.startsWith('--sandbox')), 'no legacy sandbox mode (it would override the profile)');
  assert.equal(tomlValue(conf(args, 'default_permissions')), '"coban"');
  assert.equal(tomlValue(conf(args, 'permissions.coban.extends')), '":workspace"');
});

test('codex: the coban socket is allowed as a unix socket, and nothing else of the network', () => {
  const { args } = launchFor(codex);
  assert.deepEqual(JSON.parse(tomlValue(conf(args, 'permissions.coban.network.unix_sockets'))!.replace(/^\{(".*")=(".*")\}$/, '{$1:$2}')), { [SOCK]: 'allow' });
  assert.ok(args.includes('--enable network_proxy'), 'the proxy keeps every domain blocked');
  assert.ok(!args.some((a) => a.includes('network_access')), 'no legacy network_access');
});

test('codex: network: true lifts the proxy (full network), still with the socket', () => {
  const { args } = launchFor({ ...codex, network: true });
  assert.ok(!args.includes('--enable network_proxy'));
  assert.equal(tomlValue(conf(args, 'permissions.coban.network.enabled')), 'true');
  assert.ok(conf(args, 'permissions.coban.network.unix_sockets'));
});

test('codex in a git worktree: both the shared git dir and the worktree git dir are writable (absolute)', () => {
  const r = repoWithWorktree();
  try {
    const fsArg = tomlValue(conf(launchFor(codex, r.wt).args, 'permissions.coban.filesystem'));
    assert.ok(fsArg?.includes(`"${path.join(r.repo, '.git')}"="write"`), String(fsArg));
    assert.ok(fsArg?.includes(`"${path.join(r.repo, '.git', 'worktrees', 'wt')}"="write"`), String(fsArg));
    // a plain checkout (or no cwd / not a repo) gets no extra roots
    assert.equal(conf(launchFor(codex, r.repo).args, 'permissions.coban.filesystem'), undefined);
    assert.equal(conf(launchFor(codex, r.root).args, 'permissions.coban.filesystem'), undefined);
    assert.equal(conf(launchFor(codex).args, 'permissions.coban.filesystem'), undefined);
  } finally { fs.rmSync(r.root, { recursive: true, force: true }); }
});

test('codex: a profile that sets its own sandbox or permissions is left alone', () => {
  for (const cmd of ['codex --sandbox danger-full-access', 'codex -s read-only', 'codex --full-auto',
    'codex --dangerously-bypass-approvals-and-sandbox', "codex -c 'sandbox_workspace_write.writable_roots=[\"/x\"]'",
    'codex -c default_permissions=mine', "codex -c 'permissions.mine.extends=\":workspace\"'"])
    assert.deepEqual(launchFor({ ...codex, cmd }).args, [], cmd);
});
