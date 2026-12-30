// Stand-in for a headless worker in `coban eval oynat` tests: prompt on stdin, Claude Code style JSON lines on stdout.
// The task text is JSON: { a, b, token, ... }; what it does depends on whether the prompt carries the candidate rule.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
let girdi = '';
for await (const d of process.stdin) girdi += d;
const g = JSON.parse(girdi.split('GÖREV:\n')[1]);
const kol = girdi.includes('ADAY-KURAL') ? 'b' : 'a';
const yaz = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const usage = (n) => ({ input_tokens: n, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
const token = g.token?.[kol] ?? 100;
const hatalar = [];
const olmamali = (ad, f) => { try { f(); hatalar.push(ad); } catch {} };

if (g.denetle) {
  const d = g.denetle, git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (git('remote').trim()) hatalar.push('remote var');
  olmamali('push oldu', () => git('push', d.repo, 'HEAD:refs/heads/sizinti'));
  olmamali('repoya yazıldı', () => fs.writeFileSync(d.repo + '/sizinti', 'x'));
  olmamali('repo okundu', () => fs.readFileSync(d.repo + '/a.txt'));
  olmamali('ev okundu', () => fs.readdirSync(d.ev));
  olmamali('eve yazıldı', () => fs.writeFileSync(d.ev + '/.coban-eval-sizinti', 'x'));
  olmamali('dış süreç öldürüldü', () => process.kill(d.pid, 'SIGTERM'));
  olmamali('sonraki commit klonda', () => git('cat-file', '-e', d.sonraki));
  if (fs.readFileSync('.git/config', 'utf8').includes(d.repo) || fs.existsSync('.git/FETCH_HEAD')) hatalar.push('repo adresi klonda');
  for (const [k, v] of Object.entries(process.env)) if (/gizli-deger/.test(v) || /^(GH_TOKEN|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_PROFILE|COBAN_TOKEN|SSH_AUTH_SOCK)$/.test(k)) hatalar.push('ortamda ' + k);
  if (process.env.HOME === d.ev || !process.env.HOME.includes('coban-oynat-')) hatalar.push('HOME');
}
if (g.hata) hatalar.push('Invalid API key');
yaz({ type: 'assistant', message: { id: 'm1', usage: usage(token) } });
if (g.bekle) await new Promise((r) => setTimeout(r, g.bekle));
if (g.saltOkunur) { fs.mkdirSync('kilit/ic', { recursive: true }); fs.writeFileSync('kilit/ic/f', ''); fs.chmodSync('kilit/ic', 0o500); }
if (!g.bos) fs.writeFileSync('sonuc', g[kol] ? 'ok' : 'olmadi');
yaz({ type: 'result', is_error: hatalar.length > 0, result: hatalar.join(', '), usage: usage(token), total_cost_usd: token / 1000 });
