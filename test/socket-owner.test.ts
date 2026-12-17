// A hub that never took the socket must not delete it: on 2026-12-17 an in-process test hub, run from a worker whose
// COBAN_SOCK was the live one, unlinked the running coban's socket in shutdown().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbs-'));
const sock = path.join(dir, 'c.sock');
Object.assign(process.env, { COBAN_SOCK: sock, COBAN_HISTORY: path.join(dir, 'h.jsonl'), COBAN_SESSION: path.join(dir, 's.json'), COBAN_NO_USAGE_FETCH: '1' });
const { Hub } = await import('../src/hub.ts');   // after the env: SOCK is read at import
const until = async (f: () => boolean) => { for (let i = 0; i < 50 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(f()); };

test('shutdown of a hub that never listened leaves the live socket alone', async () => {
  const live = net.createServer();
  await new Promise<void>((r) => live.listen(sock, r));
  try {
    new Hub({ profiles: [] } as any).shutdown();
    assert.ok(fs.existsSync(sock), 'live socket still there');
  } finally { await new Promise<void>((r) => live.close(() => r())); }
});

test('shutdown of the hub that owns the socket removes it', async () => {
  const h = new Hub({ profiles: [] } as any);
  h.listen();
  await until(() => fs.existsSync(sock));
  h.shutdown();
  await until(() => !fs.existsSync(sock));
});
