// Wiring of the phone bridge: startTelegram (config + Keychain token) and `coban telegram link`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { startTelegram, Bridge } from '../src/telegram.ts';
import { ROOT } from './helpers.ts';
const BIN = path.join(ROOT, 'bin', 'coban');

class WireHub extends EventEmitter {
  posts: [string, string, string][] = [];
  gates = { list: () => [] };
  orchestratorId = '';
  approvals() { return []; }
  async handle() { return {}; }
  post(from: string, to: string, text: string) { this.posts.push([from, to, text]); }
}
const spyFetch = () => {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(String(url));
    await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, urls };
};
const base = { orchestrator: 'h1', profiles: [] };

test('no config → no network', async () => {
  const hub = new WireHub();
  const { f, urls } = spyFetch();
  let execs = 0;
  const exec = async () => { execs++; return 'x:y'; };
  assert.equal(await startTelegram(hub as any, base as any, { exec, fetchImpl: f }), null);
  assert.equal(urls.length, 0);
  assert.equal(execs, 0, 'Keychain not even asked');
  assert.equal(hub.posts.length, 0, 'feature off: silent');
  // telegram block without a chat id: no network either, one hint to run `coban telegram link`
  assert.equal(await startTelegram(hub as any, { ...base, telegram: {} } as any, { exec, fetchImpl: f }), null);
  assert.equal(urls.length, 0);
  assert.equal(hub.posts.length, 1);
  assert.match(hub.posts[0][2], /coban telegram link/);
});

test('missing keychain token → null + one feed line', async () => {
  const hub = new WireHub();
  const { f, urls } = spyFetch();
  const exec = async () => { throw Object.assign(new Error('security: item not found'), { code: 44 }); };
  assert.equal(await startTelegram(hub as any, { ...base, telegram: { chatId: 5 } } as any, { exec, fetchImpl: f }), null);
  assert.equal(urls.length, 0);
  assert.equal(hub.posts.length, 1);
  assert.deepEqual(hub.posts[0].slice(0, 2), ['coban', 'user']);
  assert.match(hub.posts[0][2], /Keychain|coban\/telegram-bot/);
});

test('token in Keychain + chat id → bridge polls; token only in the request URL', async () => {
  const hub = new WireHub();
  const { f, urls } = spyFetch();
  const ac = new AbortController();
  const args: string[][] = [];
  const exec = async (cmd: string, a: string[]) => { args.push([cmd, ...a]); return '999:SECRETtokenVALUE\n'; };
  const b = await startTelegram(hub as any, { ...base, telegram: { chatId: 5 } } as any, { exec, fetchImpl: f, signal: ac.signal });
  assert.ok(b instanceof Bridge);
  assert.deepEqual(args[0], ['security', 'find-generic-password', '-s', 'coban/telegram-bot', '-w']);
  await new Promise((r) => setTimeout(r, 40));
  ac.abort();
  assert.ok(urls.length >= 1);
  assert.match(urls[0], /\/bot999:SECRETtokenVALUE\/getUpdates$/);
  assert.ok(!JSON.stringify(hub.posts).includes('SECRET'));
});

test('link refuses inside agent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-tg-'));
  const r = await new Promise<{ code: number; err: string }>((res) => {
    execFile(BIN, ['telegram', 'link'], { env: { ...process.env, COBAN_FROM_SRC: '1', COBAN_CONFIG: path.join(dir, 'config.json'), COBAN_TOKEN: 'abc' } }, (e, _o, err) => res({ code: (e as any)?.code ?? 0, err }));
  });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /agent içinden değil/);
  assert.ok(!fs.existsSync(path.join(dir, 'config.json')), 'config untouched');
});
