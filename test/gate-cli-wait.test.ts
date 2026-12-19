// `coban gate` waits for the decision and, on a gate coban runs itself (gateRun), for the execution's result; it prints
// both. A stand-in coban on a temporary socket answers gate_request / gate_wait in a scripted order.
import './isolate.ts';   // child processes never reach the real secret store
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-gatecli-'));
const servers: net.Server[] = [];
after(() => { for (const s of servers) s.close(); });

// A fake coban: gate_request → `opened`; each gate_wait → the next of `waits` (the last one repeats).
const fake = async (name: string, opened: object, waits: object[]) => {
  const sock = path.join(tmp, `${name}.sock`);
  const calls: { method: string; params: any }[] = [];
  const srv = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const { method, params } = JSON.parse(buf.slice(0, i));
      calls.push({ method, params });
      const n = calls.filter((x) => x.method === 'gate_wait').length;
      const result = method === 'gate_request' ? opened : method === 'gate_wait' ? waits[Math.min(n, waits.length) - 1] : { ok: false };
      c.end(JSON.stringify({ ok: true, result }) + '\n');
    });
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(sock, r));
  return { sock, calls };
};
const gate = (sock: string, ...args: string[]) => new Promise<{ code: number; out: string }>((resolve) =>
  execFile(path.join(ROOT, 'bin', 'coban'), ['gate', ...args], { env: { ...process.env, COBAN_SOCK: sock, COBAN_FROM_SRC: '1', COBAN_TOKEN: 't', COBAN_AGENT: 'w1' } },
    (err, stdout) => resolve({ code: err ? (err as any).code : 0, out: stdout })));

test('coban gate: karar bekler, yürütme sürerken yeniden bekler, sonucu basar', async () => {
  const f = await fake('a', { seq: 7 }, [
    { decision: 'pending' },
    { decision: 'yes', by: 'telegram:alice', run: { pending: true } },
    { decision: 'yes', by: 'telegram:alice', run: { code: 0, out: 'tamam\n' } },
  ]);
  const r = await gate(f.sock, 'deploy', '--class', 'prod', '--run-json', '["pr-merge","a/b","1"]', '--json');
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { seq: 7, decision: 'yes', by: 'telegram:alice', run: ['pr-merge', 'a/b', '1'], result: { code: 0, out: 'tamam\n' } });
  const waits = f.calls.filter((c) => c.method === 'gate_wait');
  assert.equal(waits.length, 3);
  for (const w of waits) assert.deepEqual([w.params.seq, w.params.full], [7, true]);

  const t = await gate((await fake('b', { seq: 8 }, [{ decision: 'yes', by: 'telegram:alice', run: { code: 2, out: 'hata\n' } }])).sock, 'deploy', '--run-json', '["x"]');
  assert.equal(t.code, 0);
  assert.equal(t.out, 'gate #8: onaylandı\nçalıştırıldı: çıkış 2\nhata\n');
});

test('coban gate: otomatik onayda yürütme sonucunu sorar; komutsuz ya da argv dönen gate bugünkü gibi', async () => {
  const f = await fake('c', { seq: 9, decision: 'yes', by: 'policy:admin' }, [{ decision: 'yes', by: 'policy:admin', run: { code: null, out: '' } }]);
  const r = await gate(f.sock, 'deploy', '--run-json', '["y"]', '--json');
  assert.deepEqual(JSON.parse(r.out), { seq: 9, decision: 'yes', by: 'policy:admin', run: ['y'], result: { code: null, out: '' } });

  // a gate coban doesn't run: gate_wait full gives the argv back; nothing more to wait for
  const g = await fake('d', { seq: 3 }, [{ decision: 'yes', by: 'mac', run: ['z'] }]);
  const s = await gate(g.sock, 'deploy', '--run-json', '["z"]', '--json');
  assert.deepEqual(JSON.parse(s.out), { seq: 3, decision: 'yes', by: 'mac', run: ['z'] });
  assert.equal(g.calls.filter((c) => c.method === 'gate_wait').length, 1);

  const n = await fake('e', { seq: 4 }, [{ decision: 'no', by: 'mac' }]);
  const q = await gate(n.sock, 'x');
  assert.deepEqual([q.code, q.out], [1, 'gate #4: reddedildi\n']);
});
