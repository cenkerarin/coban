// `coban token set|ls|rm`: the long-lived Claude token (`claude setup-token`) of each profile, kept in the secret
// backend as claude-token-<profile>. The value is read from stdin (or a prompt that does not echo) and goes straight to
// the backend: never into argv, a log line or the screen. `ls` only says whether one is there and how old it is.
import type { Profile } from './config.ts';
import { claudeTokenName, isClaudeCmd, deleteSecret, hasSecret, secretBackend, secretsDir, secretWrittenAt, writeSecret, type ExecIn, type Exec } from './secrets.ts';

export type TokenIo = {
  inAgent: boolean;
  profiles: Profile[];
  out: (line: string) => void;
  err: (line: string) => void;
  readValue?: () => Promise<string>;   // tests; default: stdin
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  execIn?: ExecIn;
  now?: number;
};

const USAGE = 'kullanım: coban token set <profil> | ls | rm <profil>';

export async function tokenCmd(pos: string[], io: TokenIo): Promise<number> {
  const [sub, id] = pos;
  const env = io.env ?? process.env;
  const o = { env, exec: io.exec };
  if (sub === 'ls') {
    const ps = io.profiles.filter(isClaudeCmd);
    if (!ps.length) { io.out('Claude profili yok'); return 0; }
    const now = io.now ?? Date.now();
    for (const p of ps) {
      const name = claudeTokenName(p.id);
      if (!name) { io.out(`${p.id}  — (profil adı sır adı olamaz)`); continue; }
      if (!(await hasSecret(name, o))) { io.out(`${p.id}  yok`); continue; }
      const at = await secretWrittenAt(name, o);
      io.out(`${p.id}  var${at === null ? '' : ` · ${Math.max(0, Math.floor((now - at) / 86_400_000))} gün önce kuruldu`}`);
    }
    return 0;
  }
  if (sub !== 'set' && sub !== 'rm') { io.err(USAGE); return 2; }
  // Which account an agent runs as is the user's choice: never from inside an agent.
  if (io.inAgent) { io.err(`coban: token ${sub} yalnız kullanıcıdan (agent içinden değil)`); return 1; }
  if (!id) { io.err(USAGE); return 2; }
  const p = io.profiles.find((x) => x.id === id);
  if (!p) { io.err(`coban: profil yok: ${id}`); return 1; }
  if (!isClaudeCmd(p)) { io.err(`coban: ${id} bir Claude profili değil`); return 1; }
  const name = claudeTokenName(id);
  if (!name) { io.err(`coban: "${id}" sır adı olamaz (küçük harf, rakam, . _ -)`); return 1; }
  const backend = secretBackend(env);
  if (sub === 'rm') {
    if (await deleteSecret(name, o)) { io.out(`${id}: kalıcı token silindi`); return 0; }
    io.err(`coban: ${id} için silinecek token yok (${backend})`);
    return 1;
  }
  if (backend === 'env') { io.err(`coban: env arka ucuna yazılamaz; ortamına kendin koy: COBAN_SECRET_${name.replace(/[/.-]/g, '_').toUpperCase()}`); return 1; }
  let value = '';
  try { value = (await (io.readValue ?? readStdinValue)()).trim(); } catch { io.err('coban: token okunamadı'); return 1; }
  if (!value) { io.err('coban: boş token; `claude setup-token` çıktısını yapıştır ya da borula'); return 1; }
  if (!value.startsWith('sk-ant-')) io.err('uyarı: token sk-ant- ile başlamıyor; yine de yazılıyor');
  const r = await writeSecret(name, value, { env, exec: io.exec, execIn: io.execIn });
  value = '';
  if (r.ok) {
    io.out(`${id}: kalıcı token kaydedildi (${backend}${backend === 'file' ? `: ${secretsDir(env)}` : ''}). Yeni açılan ${id} agent'ları bunu kullanır.`);
    return 0;
  }
  io.err(r.why === 'invalid-value' ? 'coban: token biçimi beklenmedik (tek satır, boşluksuz olmalı)' : `coban: token yazılamadı (${backend})`);
  return 1;
}

// The value from a pipe, or from the terminal without echo (one line).
async function readStdinValue(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let s = '';
    for await (const c of stdin) { s += c; if (s.length > 16_384) throw new Error('fazla uzun'); }
    return s;
  }
  process.stderr.write('Token (claude setup-token çıktısı; ekranda görünmez): ');
  return new Promise((resolve, reject) => {
    let s = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err?: Error) => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', on); process.stderr.write('\n'); err ? reject(err) : resolve(s); };
    const on = (d: string) => {
      for (const ch of d) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003' || ch === '\u0004') return done(new Error('iptal'));
        if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1);
        else s += ch;
      }
    };
    stdin.on('data', on);
  });
}
