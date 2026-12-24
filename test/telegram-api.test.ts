// Telegram Bot API client (src/telegram-api.ts): request shapes, update mapping, long-poll backoff, token hygiene.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TgApi, pollLoop, type TgUpdate } from '../src/telegram-api.ts';

const TOKEN = '123456:SECRET-token-ABCdef';
type Call = { url: string; body: any };
function fakeFetch(reply: (c: Call) => { status?: number; json: any }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: any) => {
    const c = { url: String(url), body: JSON.parse(init.body) };
    calls.push(c);
    const r = reply(c);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test('send builds inline keyboard', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, result: { message_id: 42 } } }));
  const api = new TgApi(TOKEN, f);
  const id = await api.send(5, 'merhaba', [[{ text: '✅ Onayla', data: 'g:7:yes' }, { text: '❌ Reddet', data: 'g:7:no' }]]);
  assert.equal(id, 42);
  assert.match(calls[0].url, /\/sendMessage$/);
  assert.equal(calls[0].body.chat_id, 5);
  assert.equal(calls[0].body.text, 'merhaba');
  assert.equal(calls[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'g:7:yes');
  assert.equal(calls[0].body.reply_markup.inline_keyboard[0][1].text, '❌ Reddet');
});

test('edit clears inline keyboard explicitly', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, result: true } }));
  await new TgApi(TOKEN, f).edit(5, 42, 'done');
  assert.equal(calls[0].body.reply_markup.inline_keyboard.length, 0);
});

test('html: parse_mode=HTML, text not cut (the renderer keeps it within the limit); plain has no parse_mode', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, result: { message_id: 1 } } }));
  const api = new TgApi(TOKEN, f);
  await api.send(5, '<b>t</b>', undefined, true);
  await api.edit(5, 1, '<b>t</b>\n— ok', true, true);
  await api.send(5, 'düz');
  assert.equal(calls[0].body.parse_mode, 'HTML');
  assert.equal(calls[1].body.parse_mode, 'HTML');
  assert.equal(calls[2].body.parse_mode, undefined);
});

test('callback_data over 64 bytes throws', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, result: { message_id: 1 } } }));
  const api = new TgApi(TOKEN, f);
  await assert.rejects(api.send(5, 'x', [[{ text: 'b', data: 'ş'.repeat(33) }]]), /64/);
  assert.equal(calls.length, 0, 'nothing sent');
});

test('getUpdates maps message and callback_query', async () => {
  const { f, calls } = fakeFetch(() => ({
    json: {
      ok: true, result: [
        { update_id: 10, message: { message_id: 3, chat: { id: 5 }, text: '/durum' } },
        { update_id: 11, callback_query: { id: 'cb1', data: 'g:7:yes', message: { message_id: 9, chat: { id: 5 } } } },
        { update_id: 13, message: { message_id: 4, chat: { id: -9, type: 'group' }, from: { id: 5 }, text: 'g' } },
        { update_id: 14, callback_query: { id: 'cb2', from: { id: 5 }, data: 'p:1:ok', message: { message_id: 8, chat: { id: 5, type: 'private' } } } },
        { update_id: 12, edited_message: { message_id: 3, chat: { id: 5 }, text: 'x' } },
      ],
    },
  }));
  const api = new TgApi(TOKEN, f);
  const ups = await api.getUpdates(10, 0);
  assert.equal(calls[0].body.offset, 10);
  assert.equal(calls[0].body.timeout, 0);
  assert.deepEqual(ups[0], { id: 10, chatId: 5, text: '/durum' });
  assert.deepEqual(ups[1], { id: 11, chatId: 5, callback: { id: 'cb1', data: 'g:7:yes', messageId: 9 } });
  assert.deepEqual(ups[2], { id: 13, chatId: -9, chatType: 'group', fromId: 5, text: 'g' });
  assert.deepEqual(ups[3], { id: 14, chatId: 5, chatType: 'private', fromId: 5, callback: { id: 'cb2', data: 'p:1:ok', messageId: 8 } });
  assert.equal(ups[4].id, 12, 'unknown kinds still advance the offset');
  assert.equal(ups[4].text, undefined);
  assert.equal(ups[4].callback, undefined);
});

test('backoff on network error then recovers', async () => {
  const ac = new AbortController();
  const offsets: number[] = [];
  let n = 0;
  const api = {
    async getUpdates(offset: number): Promise<TgUpdate[]> {
      offsets.push(offset);
      n++;
      if (n <= 3) throw new Error('fetch failed');
      if (n === 4) return [{ id: 20, chatId: 5, text: 'a' }, { id: 21, chatId: 5, text: 'b' }];
      if (n === 5) throw new Error('fetch failed');
      ac.abort();
      return [];
    },
  } as unknown as TgApi;
  const waits: number[] = [];
  const got: string[] = [];
  await pollLoop(api, (u) => { got.push(u.text!); }, ac.signal, async (ms) => { waits.push(ms / 1000); });
  assert.deepEqual(waits, [1, 2, 4, 1], 'doubles per failure, resets after a success');
  assert.deepEqual(got, ['a', 'b']);
  assert.deepEqual(offsets.slice(4), [22, 22], 'offset = last id + 1');
});

test('backoff is capped at 60 s and a throwing handler does not stop the loop', async () => {
  const ac = new AbortController();
  let n = 0;
  const api = {
    async getUpdates(): Promise<TgUpdate[]> {
      if (++n <= 8) throw new Error('down');
      if (n === 9) return [{ id: 1, chatId: 5, text: 'x' }];
      ac.abort();
      return [];
    },
  } as unknown as TgApi;
  const waits: number[] = [];
  await pollLoop(api, () => { throw new Error('handler bug'); }, ac.signal, async (ms) => { waits.push(ms / 1000); });
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
  assert.equal(n, 10);
});

test('token never in thrown error', async () => {
  const { f } = fakeFetch((c) => ({ status: 401, json: { ok: false, error_code: 401, description: `Unauthorized ${c.url}` } }));
  const api = new TgApi(TOKEN, f);
  const e: any = await api.send(5, 'x').catch((x) => x);
  assert.ok(e instanceof Error);
  assert.match(e.message, /401/);
  assert.ok(!e.message.includes(TOKEN) && !e.message.includes('SECRET'), e.message);
  assert.ok(!String(e.stack).includes('SECRET'));
  // a network failure whose message carries the URL is scrubbed too
  const boom = (async (url: string) => { throw new TypeError(`fetch failed for ${url}`); }) as unknown as typeof fetch;
  const e2: any = await new TgApi(TOKEN, boom).getUpdates(0, 0).catch((x) => x);
  assert.ok(!e2.message.includes('SECRET'), e2.message);
  assert.ok(!JSON.stringify(e2).includes('SECRET'));
});

test('skipBacklog: first poll drops what came while coban was off', async () => {
  const ac = new AbortController();
  const offsets: number[] = [];
  const got: string[] = [];
  let n = 0;
  const api = {
    async getUpdates(offset: number): Promise<TgUpdate[]> {
      offsets.push(offset);
      n++;
      if (n === 1) throw new Error('down at start');
      if (n === 2) return [{ id: 50, chatId: 5, text: '/dur w1 (dünden)' }];
      if (n === 3) return [{ id: 51, chatId: 5, text: 'yeni' }];
      ac.abort();
      return [];
    },
  } as unknown as TgApi;
  await pollLoop(api, (u) => { got.push(u.text!); }, ac.signal, async () => {}, undefined, { skipBacklog: true });
  assert.deepEqual(offsets, [-1, -1, 51, 52]);
  assert.deepEqual(got, ['yeni']);
});

test('parseUpdate: photo → its largest size with caption; document keeps name/mime/size', async () => {
  const { parseUpdate } = await import('../src/telegram-api.ts');
  const p = parseUpdate({ update_id: 9, message: { chat: { id: 5, type: 'private' }, from: { id: 5 }, caption: 'bak', photo: [
    { file_id: 'small', file_size: 900, width: 90, height: 90 }, { file_id: 'big', file_size: 90_000, width: 1280, height: 960 }, { file_id: 'mid', file_size: 9_000, width: 320, height: 320 }] } });
  assert.deepEqual(p.file, { kind: 'photo', fileId: 'big', size: 90_000 });
  assert.equal(p.caption, 'bak');
  assert.equal(p.text, undefined);
  const d = parseUpdate({ update_id: 10, message: { chat: { id: 5, type: 'private' }, from: { id: 5 }, document: { file_id: 'doc', file_name: 'rapor.pdf', mime_type: 'application/pdf', file_size: 1234 } } });
  assert.deepEqual(d.file, { kind: 'document', fileId: 'doc', size: 1234, name: 'rapor.pdf', mime: 'application/pdf' });
  assert.equal(d.caption, undefined);
});

test('fetchFile: getFile then the file URL; size limit; errors never carry the token', async () => {
  const urls: string[] = [];
  const mk = (dl: () => Promise<Response>, size = 3) => (async (url: string, init: any) => {
    urls.push(String(url));
    if (String(url).endsWith('/getFile')) {
      assert.equal(JSON.parse(init.body).file_id, 'F1');
      return new Response(JSON.stringify({ ok: true, result: { file_id: 'F1', file_path: 'photos/file_1.jpg', file_size: size } }), { status: 200 });
    }
    return dl();
  }) as unknown as typeof fetch;
  const ok = await new TgApi(TOKEN, mk(async () => new Response(new Uint8Array([1, 2, 3])))).fetchFile('F1', 100);
  assert.equal(ok.path, 'photos/file_1.jpg');
  assert.deepEqual([...ok.data], [1, 2, 3]);
  assert.equal(urls[1], `https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`);
  await assert.rejects(new TgApi(TOKEN, mk(async () => new Response('x'), 500)).fetchFile('F1', 100), /çok büyük/);
  await assert.rejects(new TgApi(TOKEN, mk(async () => new Response(new Uint8Array(200)))).fetchFile('F1', 100), /çok büyük/);
  for (const dl of [async () => { throw new Error(`fetch failed https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`); }, async () => new Response('no', { status: 404, statusText: `Not Found ${TOKEN}` })]) {
    await assert.rejects(new TgApi(TOKEN, mk(dl)).fetchFile('F1', 100), (e: any) => {
      assert.ok(!e.message.includes(TOKEN) && !e.message.includes('SECRET-token-ABCdef'), e.message);
      assert.match(e.message, /telegram dosya indirme/);
      return true;
    });
  }
});
