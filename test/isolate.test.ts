// No test reaches the real secret store (macOS Keychain): a test coban with a `telegram` block once read the real bot
// token and long-polled the real bot, and the live hub's bridge got 409. See test/isolate.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fakeProfile, startCoban, until } from './helpers.ts';
import { readSecret, secretBackend } from '../src/secrets.ts';
import { startTelegram } from '../src/telegram.ts';

test('test ortamı: arka uç env, COBAN_SECRET_* yok; readSecret keychain\'e gitmez', async () => {
  assert.equal(process.env.COBAN_SECRETS, 'env');
  assert.equal(secretBackend(), 'env');
  assert.deepEqual(Object.keys(process.env).filter((k) => k.startsWith('COBAN_SECRET_')), []);
  const calls: string[] = [];
  const exec = async (cmd: string) => { calls.push(cmd); return 'GERCEK'; };
  assert.deepEqual(await readSecret('coban/telegram-bot', { exec }), { value: null, why: 'missing' });
  assert.deepEqual(calls, [], 'no `security` call');
});

class FeedHub extends EventEmitter {
  posts: string[] = [];
  bridge: any = null;
  agents = new Map(); approvals() { return []; } list() { return []; }
  post(_f: string, _t: string, text: string) { this.posts.push(text); }
}

test('kullanıcı/chatId yoksa köprü sır okumaz, getUpdates yapmaz', async () => {
  for (const telegram of [{}, { users: [] }, { enabled: true }]) {
    const hub = new FeedHub();
    const reads: string[] = [], urls: string[] = [];
    const exec = async (cmd: string) => { reads.push(cmd); return 'x'; };
    const fetchImpl = (async (u: string) => { urls.push(String(u)); return new Response('{"ok":true,"result":[]}'); }) as unknown as typeof fetch;
    const r = await startTelegram(hub as any, { orchestrator: 'o', profiles: [], telegram } as any, { exec, env: { COBAN_SECRETS: 'keychain' }, fetchImpl });
    assert.equal(r, null);
    assert.deepEqual(reads, [], `no secret read for ${JSON.stringify(telegram)}`);
    assert.deepEqual(urls, [], 'no network');
    assert.match(hub.posts.join('\n'), /sohbet bağlı değil/);
  }
});

test('telegram kullanıcılı test coban\'ı gerçek token\'ı bulamaz: köprü açılmaz', async () => {
  const c = await startCoban(160, 40, [fakeProfile()], { telegram: { users: [{ ad: 'a', chatId: 1 }] } });
  try {
    assert.equal(c.env.COBAN_SECRETS, 'env');
    assert.ok(!Object.keys(c.env).some((k) => k.startsWith('COBAN_SECRET_')));
    let log = '';
    await until(async () => /token'ı yok/.test(log = await c.cli('', 'log')), 8000);
    assert.match(log, /token'ı yok \(env: coban\/telegram-bot\)/);
  } finally { await c.stop(); }
});
