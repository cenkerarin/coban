// The only way out of the replayer's cage (src/kafes.ts): an HTTP proxy on 127.0.0.1 that connects to the hosts
// allowed at that moment and to nothing else. TLS passes through untouched; host names are resolved here.
import http from 'node:http';
import net from 'node:net';

export type Vekil = { port: number; izin: (yerler: string[]) => void; reddedilen: Set<string>; kapat: () => void };

const yer = (host: string, port: string | number) => `${host.replace(/^\[|\]$/g, '').toLowerCase()}:${port}`;
// "host" (port 443) or "host:port"
export function yerCoz(s: string): string {
  const m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(s.trim());
  if (!m) throw new Error(`geçersiz ağ adresi: ${JSON.stringify(s)} (alan adı ya da alan:port)`);
  return yer(m[1], m[2] ?? 443);
}

export function vekilAc(): Promise<Vekil> {
  let izinli = new Set<string>();
  const acik = new Set<net.Socket>(), reddedilen = new Set<string>();
  const tut = (s: net.Socket) => { acik.add(s); s.on('close', () => acik.delete(s)); s.on('error', () => s.destroy()); };
  const gecer = (y: string) => { if (izinli.has(y)) return true; if (reddedilen.size < 50) reddedilen.add(y); return false; };
  const srv = http.createServer((q, r) => {   // plain http:// (a local model gateway)
    let u: URL;
    try { u = new URL(q.url ?? ''); } catch { r.writeHead(400).end(); return; }
    if (u.protocol !== 'http:' || !gecer(yer(u.hostname, u.port || 80))) { r.writeHead(403).end('coban eval: bu adrese ağ kapalı\n'); return; }
    const { 'proxy-connection': _p, 'proxy-authorization': _a, ...headers } = q.headers;
    const ust = http.request(u, { method: q.method, headers: { ...headers, host: u.host }, agent: false }, (c) => { r.writeHead(c.statusCode ?? 502, c.headers); c.pipe(r); });
    ust.on('socket', tut).on('error', () => { if (r.headersSent) r.destroy(); else r.writeHead(502).end(); });
    r.on('close', () => ust.destroy());
    q.pipe(ust);
  });
  srv.on('connection', tut);
  srv.on('connect', (q, s: net.Socket, bas) => {
    const m = /^(.+):(\d+)$/.exec(q.url ?? '');
    if (!m || !gecer(yer(m[1], m[2]))) { s.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const ust = net.connect(Number(m[2]), m[1].replace(/^\[|\]$/g, ''), () => { s.write('HTTP/1.1 200 Connection Established\r\n\r\n'); ust.write(bas); ust.pipe(s); s.pipe(ust); });
    tut(ust);
    ust.on('close', () => s.destroy()); s.on('close', () => ust.destroy());
  });
  return new Promise((ok, ret) => {
    srv.on('error', ret);
    srv.listen(0, '127.0.0.1', () => ok({ port: (srv.address() as net.AddressInfo).port, reddedilen,
      izin: (y) => { izinli = new Set(y); for (const s of acik) s.destroy(); },   // a new phase starts without old connections
      kapat: () => { for (const s of acik) s.destroy(); srv.close(); } }));
  });
}
