// Heartbeat file (hub.ts): written atomically right after listen() and then once a minute; shutdown stops it.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-kalp-'));
// Never touch a real coban: own socket, session, heartbeat (set before hub.ts is loaded).
process.env.COBAN_SOCK = path.join(dir, 'coban.sock');
process.env.COBAN_SESSION = path.join(dir, 'session.json');
process.env.COBAN_HISTORY = path.join(dir, 'history.jsonl');
process.env.COBAN_HEARTBEAT = path.join(dir, 'kalp');
process.env.COBAN_NO_USAGE_FETCH = '1';
const { Hub, HEARTBEAT_FILE } = await import('../src/hub.ts');

test('HEARTBEAT_FILE follows COBAN_HEARTBEAT', () => {
  assert.equal(HEARTBEAT_FILE, path.join(dir, 'kalp'));
});

test("kalp dosyası listen'da yazılır, sonra dakikada bir", () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const hub = new Hub({ orchestrator: 'o', profiles: [] });
  try {
    hub.listen();
    const read = () => fs.readFileSync(HEARTBEAT_FILE, 'utf8');
    const first = read();
    assert.match(first, /^\d{13}\n$/);
    assert.equal(fs.statSync(HEARTBEAT_FILE).mode & 0o777, 0o600);
    fs.writeFileSync(HEARTBEAT_FILE, 'eski\n');
    mock.timers.tick(59_000);
    assert.equal(read(), 'eski\n', 'not before a minute');
    mock.timers.tick(1_000);
    assert.match(read(), /^\d{13}\n$/);
    assert.ok(Math.abs(Number(read().trim()) - Date.now()) < 5000);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('kalp')), ['kalp'], 'no temp file left');
    hub.shutdown();
    fs.writeFileSync(HEARTBEAT_FILE, 'sonra\n');
    mock.timers.tick(180_000);
    assert.equal(read(), 'sonra\n', 'no writes after shutdown');
    assert.ok(fs.existsSync(HEARTBEAT_FILE), 'shutdown keeps the file');
  } finally { mock.timers.reset(); }
});

test('kalp yazılamazsa hub ayakta', { skip: process.getuid?.() === 0 }, () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const ro = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-kalp-ro-'));
  fs.chmodSync(ro, 0o500);
  const hub = new Hub({ orchestrator: 'o', profiles: [] });
  hub.heartbeatFile = path.join(ro, 'kalp');
  try {
    assert.doesNotThrow(() => hub.listen());
    assert.doesNotThrow(() => mock.timers.tick(120_000));
    assert.ok(!fs.existsSync(path.join(ro, 'kalp')));
  } finally { hub.shutdown(); mock.timers.reset(); fs.chmodSync(ro, 0o700); }
});
