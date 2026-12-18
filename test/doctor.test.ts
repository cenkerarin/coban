import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctor, formatDoctor, doctorFailed } from '../src/doctor.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coban-doctor-'));
const st = (cs: any[], name: string) => cs.find((c) => c.name === name)?.status;

test('doctor: healthy config, claude dir with login trace, absent socket', async () => {
  const d = tmp();
  const cfgDir = path.join(d, 'acc'); fs.mkdirSync(cfgDir); fs.writeFileSync(path.join(cfgDir, '.claude.json'), '{}');
  const cfg = path.join(d, 'c.json');
  fs.writeFileSync(cfg, JSON.stringify({ orchestrator: 'h1', profiles: [{ id: 'h1', title: 'H1', cmd: 'claude --x', env: { CLAUDE_CONFIG_DIR: cfgDir } }] }));
  const bin = path.join(d, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const cs = await runDoctor({ configPath: cfg, sock: path.join(d, 's.sock'), env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
  assert.equal(st(cs, 'config'), 'ok');
  assert.equal(st(cs, 'profil h1'), 'ok');
  assert.equal(st(cs, 'profil h1 giriş'), 'ok');
  assert.equal(st(cs, 'socket'), 'ok');
  assert.equal(doctorFailed(cs), false);
  assert.match(formatDoctor(cs), /^✓ node/);
});

test('doctor: failures — old node, bad config, missing cmd, stale socket', async () => {
  const d = tmp();
  const cfg = path.join(d, 'c.json');
  fs.writeFileSync(cfg, JSON.stringify({ orchestrator: 'zz', profiles: [{ id: 'a', title: 'A', cmd: 'definitely-not-a-cli' }] }));
  const sock = path.join(d, 's.sock'); fs.writeFileSync(sock, '');   // plain file: nothing listens
  const cs = await runDoctor({ configPath: cfg, sock, nodeVersion: '20.1.0' });
  assert.equal(st(cs, 'node'), 'fail');
  assert.equal(st(cs, 'config'), 'fail');
  assert.equal(st(cs, 'socket'), 'warn');
  assert.equal(doctorFailed(cs), true);

  fs.writeFileSync(cfg, JSON.stringify({ orchestrator: 'a', profiles: [{ id: 'a', title: 'A', cmd: 'definitely-not-a-cli' }] }));
  const cs2 = await runDoctor({ configPath: cfg, sock: path.join(d, 'none') });
  assert.equal(st(cs2, 'profil a'), 'fail');
  fs.writeFileSync(cfg, '{nope');
  assert.equal(st(await runDoctor({ configPath: cfg, sock: path.join(d, 'none') }), 'config'), 'fail');
});

test('doctor: file secret backend — 0644 token → "izin yanlış", value never printed; 0400 → var', async () => {
  const d = tmp();
  const cfg = path.join(d, 'c.json');
  fs.writeFileSync(cfg, JSON.stringify({ orchestrator: 'a', profiles: [{ id: 'a', title: 'A', cmd: 'sh' }], telegram: { chatId: 5 } }));
  const sdir = path.join(d, 'secrets'); fs.mkdirSync(path.join(sdir, 'coban'), { recursive: true });
  const tok = path.join(sdir, 'coban', 'telegram-bot');
  fs.writeFileSync(tok, 'sk-sahte-DEGER-123\n'); fs.chmodSync(tok, 0o644);
  const env = { ...process.env, COBAN_SECRETS: 'file', COBAN_SECRETS_DIR: sdir };
  const cs = await runDoctor({ configPath: cfg, sock: path.join(d, 'none'), env });
  const backend = cs.find((c) => c.name === 'sır arka ucu');
  assert.equal(backend?.status, 'ok');
  assert.equal(backend?.msg, `file (${sdir})`);
  const t = cs.find((c) => c.name === 'telegram token');
  assert.equal(t?.status, 'fail');
  assert.match(t!.msg, /izin yanlış/);
  const out = formatDoctor(cs) + JSON.stringify(cs);
  assert.ok(!out.includes('sk-sahte-DEGER-123'), 'value leaked');
  assert.match(out, /install -m 0400/);

  fs.chmodSync(tok, 0o400);
  const ok = (await runDoctor({ configPath: cfg, sock: path.join(d, 'none'), env })).find((c) => c.name === 'telegram token');
  assert.equal(ok?.status, 'ok');
  assert.equal(ok?.msg, 'var');
  fs.unlinkSync(tok);
  const no = (await runDoctor({ configPath: cfg, sock: path.join(d, 'none'), env })).find((c) => c.name === 'telegram token');
  assert.equal(no?.status, 'warn');
  assert.match(no!.msg, /^yok/);
});
