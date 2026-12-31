import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { appendProfile, CONFIG_PATH, geceAyar, loadConfig, nextAccount, ruleRegex, saveRules, SOCK, type ApprovalRule } from './config.ts';
import { repoMap, snippets } from './context.ts';
import { allUsage, fmtAge, fmtEta, fmtTokens, pctLabel, renderCost, shownPct5h, type AccountUsage } from './usage.ts';
import { readHistory } from './history.ts';
import { gateDecisionLine, gateOpenedLine } from './gate.ts';

const HELP = `coban — çok hesaplı agent orkestratörü

  coban [--cwd dizin]                 arayüzü aç (orkestratörü graf alanındaki + ile seç)

Agent'ların içinden (veya başka bir terminalden):
  coban agents                        agent listesi ve durumları
  coban spawn <profil> "<görev>" [--name ad] [--cwd dizin] [--ctx yer]...
                                      --ctx: "dosya:10-80" | "dosya#sembol1,sembol2" | "dosya"
                                      ilgili kodu satır numaralı olarak görevin içine ekler (send/post'ta da var)
        [--after id1,id2]             kuyruğa al: bu agent'lar bitince (idle/exited, doğrulaması geçmiş) başlar
        [--worktree[=dal]]            ayrı git worktree'si (<repo>-<id>, dal coban/<id>) açıp işçiyi orada başlatır
        [--verify "<komut>"]          işçi durunca komutu cwd'sinde koşar; başarısızsa çıktının sonunu ona geri gönderir
        [--verify-timeout <sn>]       bu işin doğrulama süresi sınırı (varsayılan: config verifyTimeout, yoksa 1200)
        [--for <ad>]                  iş o Telegram kullanıcısının: yalnız izinli hesaplarında açılır; profil verilmezse
                                      (coban spawn --for <ad> "<görev>" ya da profil yerine auto) en az harcamış izinli hesap
  coban plan <plan.json | ->          görev grafiğini kullanıcı onayına sunar (- = stdin; tek bekleyen plan, yenisi eskisinin yerine)
                                      {"title":"…","nodes":[{"id","profile","task","after":[id],"files":[yol],"worktree":true|"dal","verify":"…","cwd":"dizin","ctx":[yer],"for":"ad"}]}
                                      ctx görevin içine eklenir (--ctx gibi); files: aynı dosyayı sırasız yazan iki düğüm için uyarı
  coban plan --show                   bekleyen planın tek satırlık özeti
  coban plan --approve | --reject     (yalnız kullanıcı) bekleyen planı başlat / sil — arayüzde: ^b p / ^b P
  coban gate "<başlık>" [--detail-file f] [--timeout sn] [--class c] [--run-json '<argv>'] [--json]
                                      kullanıcıdan onay ister ve bekler (geri alınamaz adımlar için; yayın betikleri gibi araçlar kullanır)
                                      çıkış: evet 0 · hayır 1 · zaman aşımı 2 — onayı YALNIZ kullanıcı verir (orkestratör veremez)
                                      --class: config gateClasses'tan biri (gatePolicy kimin onaylayacağını söyler)
                                      --run-json: onaylanacak komutun argv'si, JSON dizisi; birebir gösterilir
                                      --json: {seq, decision, by, run?}
  coban gates                         bekleyen gate'ler
  coban gate-approve <seq> [yes|no]   (yalnız kullanıcı) gate'e karar ver (varsayılan yes) — arayüzde: ^b g
  coban gate-report <seq> --ok|--fail --summary "<özet>" [--undo "<geri alma>"] [--ms n]
                                      claim edilmiş gate'in sonucunu bir kez bildirir (ana soketten; tek satır, redakte)
  coban idle [--json]                 boşta mı: nedenler (isci:<id> kuyruk:<n> izin:<n> gate:<seq> plan:<seq> yurutme:<seq>), sessizlik
                                      çıkış: boşta 0 · meşgul 1 · ulaşılamadı 2
  coban quiesce --for <sn> --min-quiet <sn> [--notice "<metin>"] [--notify-role <rol>]... [--json]
                                      (yalnız kullanıcı) boştaysa ve en az --min-quiet sn sessizse güncelleme alımını --for sn
                                      (30–900) duraklatır; notice o rollere (yoksa defaultRole) gider · çıkış: tamam 0 · meşgul 1 · hata 2
  coban resume                        (yalnız kullanıcı) duraklatılan alımı sürdürür
  coban map [alt-dizin]               repo haritası: dosyalar, satır sayıları, semboller:satır
  coban send <id> "<mesaj>"           (post ile aynı)
  coban post <id|user|all> "<mesaj>"  all = ortak kutu (herkes görür)
  coban post user:<ad> "<mesaj>"      yalnız o kişiye (arayüz + onun Telegram'ı); user = herkes
  coban post user:<ad> --dosya <dosya-adı> [--caption "…"]  (kişinin kendi orkestratörü) o kişinin Telegram'dan yolladığı dosyayı başka birine iletir
  coban post user[:ad] --file <yol> [--caption "…"]  (yalnız orkestratör) görsel/belge gönderir; --file tekrarlanabilir (≤10)
  coban post ... --as <ad>            agent'sız bir betikten: 'anon' yerine bu adla görünür (ör. --as brifing; ya da COBAN_FROM=<ad>);
                                      agent içinden yok sayılır (kimlik token'dır)
                                      Telegram'da: '## Başlık' satırı → kalın başlık; '--- ayrıntı' satırından sonrası → açılır
                                      alıntı (yoksa 12 satırdan fazlası kendiliğinden katlanır); başka her şey düz metin (HTML işlemez)
  coban wait [id...] [--timeout sn]   biri durunca / mesaj gelince döner
  coban read <id> [--lines n] [--scrollback] [--raw]
  coban approvals                     izin bekleyen agent'lar ve soruları
  coban approve <id> [yes|always|no]  izni yanıtla (varsayılan yes)
  coban rule add "<regex>" [--cwd dizin] [--profile id]
                                      kalıcı onay kuralı: izin metni regex ile TAM eşleşirse otomatik "yes"
                                      (metin: coban approvals'taki başlık ve tüm satırlar " · " ile birleşik; varsayılan kural yok)
  coban rule list | coban rule rm <no>
  coban key <id> <tuş...>             enter esc up down tab 1 2 y ...
  coban merge <id> [--no-test] [--rm]  işçinin worktree dalını bulunduğun dala birleştir (çakışma/test hatasında geri alır; --rm: worktree'yi sil)
  coban kill <id> [--done|--force] [--rm-worktree]
                                     bitmemiş işe kuyrukta (--after) bağlı iş varsa reddedilir; --done: iş bitti say, bağımlılar
                                     başlar (önceden kapatılmış id'yi de kurtarır); --force: bitmedi, bağımlılar bekler
                                     --rm-worktree: işçinin worktree'sini de sil (değişiklik varsa silmez; dal kalır)
  coban inbox                         özel mesajlar + ortak kutudaki yeniler
  coban board [--limit n]             ortak kutunun son notları
  coban usage                         hesap kullanımı (5s % + haftalık %, sunucu verisinden; taze değilse '?' ya da '~%NN?' + yaşı), en az harcayan başta
  coban cost [--json]                 oturum maliyeti: agent başına token (config'te "prices" varsa $), hesap/plan toplamı
  coban log [--limit n]
  coban history [--limit n]           kalıcı oturum geçmişi (olaylar + mesajlar, ~/.coban/history.jsonl)
  coban export [--out dosya.md]         geçmişi Markdown rapora çevirir (zaman çizelgesi, işçi tablosu, kararlar)
  coban olay export [--from 2026-12-01] [--to …] [--sahip ad] [--tur gorev.*,gate.*] [--gorev-metni yok|kirp] [--ozet]
                                      yapılandırılmış olay kaydı (~/.coban/olay/) stdout'a JSONL; --ozet: görev başına tek satır
                                      (görev metni kayda redakte/kırpılmış girer; görev metnine kullanıcı verisi yapıştırmayın)
  coban olay pr <id|is> --url <url> [--durum acik|birlesti|kapandi] [--merge-sha sha] [--no n] [--dal d]
                                      görevin PR'ını kaydeder (işçi yalnız kendi işi için, --durum acik)
  coban olay geri-al <id|is> --sha <revert-sha> [--hedef <sha>]   görevin işi geri alındı
  coban olay tara [--repo dizin] [--gun 30] [--no-gh]
                                      repo'nun git geçmişinden görev dallarının birleşme/geri almalarını, gh varsa PR'larını ekler
  coban olay ice-aktar                (yalnız kullanıcı) history.jsonl'ı bir kez olay kaydına aktarır (v:0: maliyet ve gate satırları)
  coban retro [--hafta 2026-W52] [--sahip ad]
                                      (yalnız kullanıcı) haftalık özet (varsayılan geçen hafta; önce son 14 günü yerel git'te tarar)
                                      orkestratöre öneri talimatıyla gider; görev metinleri özete girmez
                                      kendiliğinden: config "retro": { "oto": true, "gun": "paz" } (haftada bir, o günün gecesi)
  coban retro oner <dosya.json | -> [--hafta h]   (orkestratör) en fazla 5 öneri: [{tur,baslik,ozet,gerekce,icerik,kanit}]
  coban retro liste [--hafta h]       bekleyen (ya da o haftanın) öneriler
  coban retro karar <n> evet|hayir [--hafta h] [--icerik "<düzenlenmiş>"]
                                      (yalnız kullanıcı) öneriyi uygula / reddet: kural → rules (yalnız Mac), talimat →
                                      ~/.coban/orkestra-notlari.md (yeni orkestratör okur), skill → ~/.coban/retro/skill-<ad>.md,
                                      config → yalnız gösterilir, elle uygulanır
  coban gece                          gece vardiyası (config "gece"): açık mı, sonraki saat, son gece ne oldu
  coban gece simdi | dur | ac         (yalnız kullanıcı) hemen başlat | durdur | yeniden aç; dur/ac kalıcıdır
  coban eval cikar [--n 30] [--gun 60] [--sahip ad,ad] [--out dizin] [--tohum 1] [--belirsiz] [--maskeli]
                                      (yalnız kullanıcı) olay kaydından tekrar oynatılabilir görev seti: manifest.json + gorevler.jsonl
                                      (varsayılan ~/.coban/eval/<zaman>/, 0600); bitmiş, basSha'lı, metni tam görevler, %70 iyi / %30 kötü;
                                      tüm sahipler dahil, olay.haric hariç, --sahip: yalnız sahipsizler + bunlar; ‹gizli›'li metin --maskeli ile
  coban eval oynat <set|son> --aday <dosya> [--repo dizin,dizin] [--tekrar 1] [--en-cok-gorev 5] [--en-cok-token N] [--hazirla "npm ci"]
                                      (yalnız kullanıcı) seti iki kolda koşar: A bugünkü notlar, B notlar + aday kural dosyası; görev başına
                                      ayrı, remote'suz, kimliksiz tek kullanımlık klon, sonra görevin verify'ı. Önce tahmin gösterip onay ister.
                                      Yalnız Linux'ta ve bir terminalden. Ayrıca --profil, --model, --yalniz-aday, --notlar <dosya>, --sure-dk 60,
                                      --en-cok-kosu 40, --en-cok-dk 480, --hazirla-ag, --arac, --isci "<komut>" --ag … (README: Eval oynatma)
  coban account add                   yeni Claude hesabı ekle: giriş yaptırır, profili config'e yazar (arayüz kapalıyken)
  coban dosya <dosya-adı>            (kişinin kendi orkestratörü / runAs işçisi) o kişinin Telegram'dan gönderdiği dosyayı geçici dizine kopyalar, yolunu basar
  coban telegram link [--ad ad] [--rol rol]  (yalnız kullanıcı) bota son yazan özel sohbeti telefon köprüsüne ekler; aynı sohbet başka --ad ile yeniden adlandırılır; --rol işlerinin COBAN_ROL'u (README: Telefon)
  coban telegram unlink <ad>            (yalnız kullanıcı) kişiyi köprüden çıkarır
  coban telegram list                   bağlı kişiler (ad · sohbetin son 4 hanesi)
  coban token set <profil>              (yalnız kullanıcı) \`claude setup-token\` çıktısını stdin'den (ya da gizli istemle) alıp
                                      sır arka ucuna yazar (claude-token-<profil>); o profil CLAUDE_CODE_OAUTH_TOKEN ile açılır
  coban token ls                        Claude profilleri: kalıcı token var/yok ve yaşı (değer hiç basılmaz)
  coban token rm <profil>               (yalnız kullanıcı) kalıcı tokenı siler; profil yine /login ile açılır
  coban doctor [--json]                 ortam kontrolü: Node, config, profil komutları, Claude girişi, soket, git (hata varsa çıkış 1)

spawn/approve/key/kill/rule agent dışından (bu terminalden) çalıştırılınca coban penceresinde onay ister: y onayla, n reddet.
Her komut --json ile ham çıktı verir.`;

// Inside an agent's environment (coban sets COBAN_TOKEN/COBAN_AGENT there): never edit rules offline from here.
const inAgent = () => 'COBAN_TOKEN' in process.env || 'COBAN_AGENT' in process.env;

// The hub knows callers by token only: an agent's own COBAN_TOKEN. A human's terminal has none; its privileged
// requests (spawn/approve/key/kill/rule) wait for a "y" in the coban window.
const token = () => process.env.COBAN_TOKEN ?? '';
const NEEDS_CONFIRM = new Set(['spawn', 'approve', 'key', 'kill', 'merge', 'rule_add', 'rule_rm', 'plan_set', 'plan_approve', 'plan_reject', 'gate_decide', 'olay_ekle', 'olay_ice_aktar', 'retro_baslat', 'retro_oner', 'retro_karar', 'gece_simdi', 'gece_dur', 'gece_ac']);

function call(method: string, params: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const s = net.connect(SOCK);
    let buf = '';
    s.setEncoding('utf8');   // the reply may arrive in several chunks: decode across them, never per chunk
    // `caller` is ignored by this hub (identity = token); it only keeps an older coban still running mid-upgrade working.
    if (!token() && NEEDS_CONFIRM.has(method) && process.stderr.isTTY) console.error('coban: arayüzde onay bekleniyor (y onayla · n reddet)…');
    s.on('connect', () => s.write(JSON.stringify({ token: token(), caller: process.env.COBAN_AGENT || 'user', method, params }) + '\n'));
    s.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const res = JSON.parse(buf.slice(0, i));
      s.end();
      res.ok ? resolve(res.result) : reject(new Error(res.error));
    });
    s.on('error', (e: any) => reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error('coban çalışmıyor (önce `coban` ile arayüzü aç)') : e));
  });
}

const BOOL_FLAGS = ['scrollback', 'raw', 'json', 'worktree', 'rm-worktree', 'no-test', 'rm', 'show', 'approve', 'reject', 'done', 'force', 'ok', 'fail', 'ozet', 'no-gh', 'belirsiz', 'maskeli', 'yalniz-aday'];

function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  const ctx: string[] = []; // --ctx may repeat
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (k === 'ctx') { const val = v ?? argv[++i]; if (val) ctx.push(val); continue; }
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && !BOOL_FLAGS.includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags, ctx };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags, ctx } = parse(rest);
  const num = (v: unknown) => (v === undefined || v === true ? undefined : Number(v));

  if (cmd === 'account') {
    if (pos[0] !== 'add') { console.log('kullanım: coban account add'); process.exit(1); }
    const cfg = loadConfig();
    const { profile, dir } = nextAccount(cfg);
    fs.mkdirSync(dir, { recursive: true });
    console.log(`Yeni hesap: ${profile.id} (${dir})\nClaude açılıyor: tarayıcıdan giriş yap, sonra /exit yaz.\n`);
    const r = spawnSync('claude', [], { stdio: 'inherit', env: { ...process.env, CLAUDE_CONFIG_DIR: dir } });
    if (r.error) { console.error('claude bulunamadı: önce Claude Code kur (https://claude.com/claude-code)'); process.exit(1); }
    if (!fs.readdirSync(dir).length) { console.error('Giriş yapılmamış görünüyor, profil eklenmedi. Tekrar dene: coban account add'); process.exit(1); }
    appendProfile(profile);
    console.log(`\n${profile.id} eklendi (${CONFIG_PATH}). Arayüzü yeniden aç: coban`);
    return;
  }

  if (cmd === 'telegram') {
    const sub = pos[0];
    if (sub !== 'link' && sub !== 'unlink' && sub !== 'list') { console.error('kullanım: coban telegram link [--ad <ad>] [--rol <rol>] | unlink <ad> | list'); process.exit(2); }
    // Linking decides who may approve gates and permissions from a phone: never from inside an agent.
    if (sub !== 'list' && inAgent()) { console.error(`coban: telegram ${sub} yalnız kullanıcıdan (agent içinden değil)`); process.exit(1); }
    const { linkTelegram, unlinkTelegram, telegramList } = await import('./telegram.ts');
    const { saveTelegramUsers, telegramUsers } = await import('./config.ts');
    loadConfig();   // creates the config file on a first run, so saveTelegramUsers has something to update
    if (sub === 'list') { console.log(telegramList(telegramUsers(loadConfig()))); return; }
    const { createInterface } = await import('node:readline/promises');
    const ask = async (q: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^(y|e|evet|yes)$/i.test((await rl.question(q)).trim()); } finally { rl.close(); }
    };
    const io = { ask, out: (s: string) => console.log(s), users: () => telegramUsers(loadConfig()), save: saveTelegramUsers };
    if (sub === 'unlink') {
      if (!pos[1]) { console.error('kullanım: coban telegram unlink <ad>'); process.exit(2); }
      process.exit(await unlinkTelegram(io, pos[1]));
    }
    if (flags.ad === true || flags.rol === true) { console.error('kullanım: coban telegram link [--ad <ad>] [--rol <rol>]'); process.exit(2); }
    process.exit(await linkTelegram(io, {}, { ad: flags.ad as string | undefined, rol: flags.rol as string | undefined }));
  }

  if (cmd === 'token') {
    const { tokenCmd } = await import('./token-cmd.ts');
    process.exit(await tokenCmd(pos, { inAgent: inAgent(), profiles: loadConfig().profiles, out: (l) => console.log(l), err: (l) => console.error(l) }));
  }

  if (cmd === 'doctor') {
    const { runDoctor, formatDoctor, doctorFailed } = await import('./doctor.ts');
    const checks = await runDoctor();
    console.log(flags.json ? JSON.stringify(checks) : formatDoctor(checks));
    process.exit(doctorFailed(checks) ? 1 : 0);
  }

  if (!cmd || cmd === '--cwd') {
    if (cmd === '--cwd') process.chdir(rest[0]);
    const { Hub } = await import('./hub.ts');
    const { Tui } = await import('./tui.ts');
    try { await call('agents', {}); console.error('coban zaten açık (soket: ' + SOCK + ')'); process.exit(1); } catch {}
    const hub = new Hub(loadConfig());
    hub.watchConfig();   // profile/model edits in config.json apply to the next spawn, no restart needed
    const tui = new Tui(hub);
    hub.size = tui.paneSize;
    hub.listen();
    // Phone bridge (Telegram): only when config.json has a `telegram` block; never blocks or breaks the TUI.
    const tgStop = new AbortController();
    import('./telegram.ts').then(({ startTelegram }) => startTelegram(hub, hub.cfg, { signal: tgStop.signal })).catch(() => {});
    tui.start();
    const quit = () => { tgStop.abort(); tui.stop(); hub.shutdown(); process.exit(0); };
    process.on('SIGTERM', quit);
    process.on('SIGHUP', quit);
    process.on('uncaughtException', (e) => { tui.stop(); hub.shutdown(); console.error(e); process.exit(1); });
    return;
  }

  // Output is plain one-liners on purpose: it lands in the calling agent's context. --json gives the raw result.
  const json = !!flags.json;
  const print = (r: unknown, text: () => string) => console.log(json ? JSON.stringify(r) : text());
  const short = (m?: string) => (m ? m.replace(/^claude-/, '') : '');
  const one = (s: string) => s.replace(/\s+/g, ' ').trim();
  const usageTag = (u: any) => `tok=${fmtTokens(u.tokens)}` + (u.remainPct === undefined ? '' : ` kalan=${u.exact ? '' : '~'}%${Math.round(u.remainPct * 100)}${u.exact ? '' : '?'}${u.etaMs === null ? '' : ' ' + fmtEta(u.etaMs)}`);
  const agentLine = (a: any) =>
    [a.id, `${a.profile}${a.model ? '/' + short(a.model) : ''}`, a.role === 'orchestrator' ? '★' : a.role === 'manual' ? 'manuel' : '', a.status + (a.stuckMin ? ` (takıldı ${a.stuckMin}dk)` : ''),
      a.for ? `@${a.for}` : '', a.unreadMessages ? `✉${a.unreadMessages}` : '', a.usage ? usageTag(a.usage) : '', a.verify ? `doğrulama:${a.verify}` : '', a.boardUnread ? `▤${a.boardUnread}` : '', a.cwd ? `cwd=${a.cwd}` : '', a.task ? `"${a.task}"` : '']
      .filter(Boolean).join('  ');

  switch (cmd) {
    case 'agents': {
      const r = await call('agents', {});
      const baska = (a: any, durum: string) => `${a.id}  ${durum}  @${a.for}  ${a.repo}`;   // another person's work: no more than this
      const queuedLine = (j: any) => j.repo !== undefined ? baska(j, 'kuyrukta') : [j.id, j.profile, `kuyrukta (bekliyor: ${j.after.join(', ')})`, j.task ? `"${j.task}"` : ''].filter(Boolean).join('  ');
      return print(r, () => [...r.agents.map((a: any) => (a.repo !== undefined ? baska(a, a.status) : agentLine(a))), ...(r.queued ?? []).map(queuedLine), 'profiller: ' + r.profiles.map((p: any) => `${p.id}${p.model ? '/' + short(p.model) : ''}`).join(' ')].join('\n'));
    }
    case 'spawn': {
      const cwd = typeof flags.cwd === 'string' ? flags.cwd : process.cwd();
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const after = str(flags.after)?.split(',').map((x) => x.trim()).filter(Boolean);
      // --for without a profile (one positional, or "auto"): the hub picks that user's least spent allowed account
      const owner = str(flags.for);
      const auto = !!owner && (pos.length === 1 || pos[0] === 'auto');
      const r = await call('spawn', {
        profile: auto ? undefined : pos[0], task: pos.slice(auto && pos[0] !== 'auto' ? 0 : 1).join(' ') + snippets(ctx, cwd), name: flags.name, cwd: typeof flags.cwd === 'string' ? flags.cwd : process.cwd(),
        after, worktree: flags.worktree, verify: str(flags.verify), ...(flags['verify-timeout'] !== undefined ? { verifyTimeout: Number(str(flags['verify-timeout']) || NaN) } : {}), ...(owner ? { for: owner } : {}),
      });
      return print(r, () => r.queued ? `kuyrukta: ${r.id} (bekliyor: ${after!.join(', ')})` : `açıldı: ${r.id}${r.worktree ? `  worktree=${r.worktree} dal=${r.branch}` : ''}`);
    }
    case 'send': case 'post': {
      const as = typeof flags.as === 'string' ? flags.as : process.env.COBAN_FROM || undefined;
      // --file may repeat (≤ 10): absolute paths, checked by the hub (orchestrator only, only to user / user:<ad>)
      const files: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a.startsWith('--file=')) files.push(a.slice('--file='.length));
        else if (a === '--file') { const v = rest[++i]; if (!v || v.startsWith('--')) { console.error('kullanım: coban post user[:ad] --file <yol> [--file <yol>]... [--caption "…"]'); process.exit(2); } files.push(v); }
      }
      if (files.length) {
        const r = await call('post', { to: pos[0], text: typeof flags.caption === 'string' ? flags.caption : pos.slice(1).join(' '), files: files.map((f) => path.resolve(f)) });
        return print(r, () => `gönderildi → ${pos[0]} (${files.length} dosya)`);
      }
      if (flags.dosya !== undefined) {   // a file the person sent on Telegram, by name
        if (typeof flags.dosya !== 'string') { console.error('kullanım: coban post user:<ad> --dosya <dosya-adı> [--caption "…"]'); process.exit(2); }
        const r = await call('post', { to: pos[0], text: typeof flags.caption === 'string' ? flags.caption : pos.slice(1).join(' '), dosya: flags.dosya });
        return print(r, () => `gönderildi → ${pos[0]} (${flags.dosya})`);
      }
      const r = await call('post', { to: pos[0], text: pos.slice(1).join(' ') + snippets(ctx, process.cwd()), ...(as ? { as } : {}) });
      return print(r, () => (r.bekliyor ? `${pos[0]} şu an kapalı; mesaj saklandı, açılınca iletilecek` : `gönderildi → ${pos[0]}`));
    }
    case 'wait': {
      const r = await call('wait', { ids: pos, timeout: num(flags.timeout) });
      return print(r, () => {
        if (r.timeout) return 'zaman aşımı · ' + r.agents.map((a: any) => `${a.id}:${a.status}`).join(' ');
        const out: string[] = [];
        if (r.settled.length) out.push('durdu: ' + r.settled.map((a: any) => `${a.id} ${a.status}`).join(', '));
        if (r.removed.length) out.push('artık yok: ' + r.removed.join(', '));
        for (const m of r.messages) out.push(`✉ ${m.from}: ${m.text}`);
        for (const m of r.board ?? []) out.push(`[ortak] ${m.from}: ${m.text}`);
        return out.join('\n');
      });
    }
    case 'read': {
      const r = await call('read', { id: pos[0], lines: num(flags.lines), scrollback: !!flags.scrollback, raw: !!flags.raw });
      return print(r, () => `[${r.id} · ${r.status}]\n${r.screen}`);
    }
    case 'key': { const r = await call('key', { id: pos[0], keys: pos.slice(1) }); return print(r, () => 'tamam'); }
    case 'approvals': {
      const r = await call('approvals', {});
      return print(r, () => r.approvals.length ? r.approvals.map((x: any) => {
        const p = x.prompt;
        if (!p) return `${x.id}  ${x.profile}  soru okunamadı — coban read ${x.id}`;
        const opts = p.options.map((o: any, i: number) => `${i + 1}) ${o.label}`).join('  ');
        // The first line is exactly the text rules match (p.text); a prompt rules can't see whole is marked.
        return [`${x.id}  ${x.profile}  ${p.text || p.title}${p.complete ? '' : '  (tam okunamadı: kural uygulanmaz)'}`, `  ? ${p.question}${opts ? '  ' + opts : ''}`].join('\n');
      }).join('\n') : '(izin bekleyen yok)');
    }
    case 'approve': {
      const r = await call('approve', { id: pos[0], choice: pos[1] ?? 'yes' });
      return print(r, () => `${pos[0]}: "${r.picked}" seçildi`);
    }
    case 'rule': {
      const sub = pos[0];
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      // Edit through the running coban (it keeps the rules in memory); with it closed, edit the config file.
      const viaHub = async (method: string, params: object, offline: () => any) => {
        try { return await call(method, params); }
        catch (e: any) { if (!/çalışmıyor/.test(e.message)) throw e; return offline(); }
      };
      // Rules widen permissions: never from an agent, not even through the offline config edit below.
      if ((sub === 'add' || sub === 'rm') && inAgent()) { console.error('coban: kural ekleme/silme yalnız kullanıcıdan (agent içinden değil)'); process.exit(1); }
      if (sub === 'add') {
        if (!pos[1]) { console.error('kullanım: coban rule add "<regex>" [--cwd dizin] [--profile id]'); process.exit(1); }
        const rule: ApprovalRule = { match: pos[1], ...(str(flags.cwd) ? { cwd: str(flags.cwd) } : {}), ...(str(flags.profile) ? { profile: str(flags.profile) } : {}) };
        ruleRegex(rule.match);
        const r = await viaHub('rule_add', rule, () => {
          const rules = [...(loadConfig().rules ?? []), rule];
          saveRules(rules);
          return { n: rules.length };
        });
        return print(r, () => `kural #${r.n} eklendi`);
      }
      if (sub === 'rm') {
        const r = await viaHub('rule_rm', { n: pos[1] }, () => {
          const rules = loadConfig().rules ?? [];
          const i = Number(pos[1]) - 1;
          if (!Number.isInteger(i) || i < 0 || i >= rules.length) throw new Error(`böyle bir kural yok: ${pos[1]}`);
          const [removed] = rules.splice(i, 1);
          saveRules(rules);
          return { removed };
        });
        return print(r, () => `kural silindi: ${r.removed.match}`);
      }
      if (sub === 'list' || sub === undefined) {
        const r = await viaHub('rules', {}, () => ({ rules: loadConfig().rules ?? [] }));
        return print(r, () => r.rules.length
          ? r.rules.map((x: ApprovalRule, i: number) => `${i + 1}  /${x.match}/${x.cwd ? `  cwd=${x.cwd}` : ''}${x.profile ? `  profil=${x.profile}` : ''}`).join('\n')
          : '(kural yok)');
      }
      console.error('kullanım: coban rule add|list|rm'); process.exit(1);
    }
    case 'kill': {
      if (flags.done && flags.force) { console.error('--done ile --force birlikte verilemez'); process.exit(1); }
      const r = await call('kill', { id: pos[0], removeWorktree: !!flags['rm-worktree'], ...(flags.done ? { done: true } : {}), ...(flags.force ? { force: true } : {}) });
      return print(r, () => `kapatıldı: ${pos[0]}${r.note ? ' · ' + r.note : ''}`);
    }
    case 'merge': {
      const r = await call('merge', { id: pos[0], cwd: process.cwd(), test: !flags['no-test'], remove: !!flags.rm });
      return print(r, () => r.summary);
    }
    case 'inbox': {
      const r = await call('inbox', {});
      const lines = [...r.messages.map((m: any) => `✉ ${m.from}: ${m.text}`), ...r.board.map((m: any) => `[ortak] ${m.from}: ${m.text}`)];
      return print(r, () => (lines.length ? lines.join('\n') : '(yeni mesaj yok)'));
    }
    case 'board': {
      const r = await call('board', { limit: num(flags.limit) });
      return print(r, () => (r.board.length ? r.board.map((m: any) => `${new Date(m.ts).toTimeString().slice(0, 5)} ${m.from}: ${m.text}`).join('\n') : '(ortak kutu boş)'));
    }
    case 'log': {
      const r = await call('log', { limit: num(flags.limit) });
      return print(r, () => r.messages.map((m: any) => `${new Date(m.ts).toTimeString().slice(0, 5)} ${m.from}→${m.to}: ${one(m.text)}`).join('\n'));
    }
    case 'history': {
      // Reads the file directly, so it works without a running coban too.
      const limit = num(flags.limit) ?? 50;
      const r = await call('history', { limit }).catch(() => ({ history: readHistory(limit) }));
      const hhmm = (ts: number) => { const d = new Date(ts); return `${d.toISOString().slice(5, 10)} ${d.toTimeString().slice(0, 5)}`; };
      return print(r, () => (r.history.length ? r.history.map((e: any) => e.kind === 'msg'
        ? `${hhmm(e.ts)} ${e.id}→${e.to}: ${one(e.text)}`
        : `${hhmm(e.ts)} ${e.id}: ${one(e.text)}${e.detail ? ' — ' + one(e.detail) : ''}`).join('\n') : '(geçmiş boş)'));
    }
    case 'export': {
      const { exportReport } = await import('./export.ts');
      const md = exportReport();
      if (typeof flags.out === 'string') { fs.writeFileSync(flags.out, md); console.log(`rapor yazıldı: ${flags.out}`); } else process.stdout.write(md);
      return;
    }
    case 'olay': return olayCmd(pos, flags, print);
    case 'retro': return retroCmd(pos, flags, print);
    case 'gece': return geceCmd(pos, print);
    case 'eval': return evalCmd(pos, flags, print);
    case 'usage': {
      // Works without a running coban too (then 'limited' is unknown → false).
      const r = await call('usage', {}).catch(() => ({ usage: allUsage(loadConfig()) }));
      const tok = fmtTokens;
      const hm = (t: number) => new Date(t).toTimeString().slice(0, 5);
      const day = (t: number) => (t - Date.now() < 20 * 3600_000 ? hm(t) : new Date(t).toLocaleDateString('tr-TR', { weekday: 'short' }) + ' ' + hm(t));
      const lim = (u: AccountUsage) => !u.limited ? '' : `LİMİTLİ${u.limitKind ? ` (${u.limitKind}${u.limitResetAt ? ', açılır ' + day(u.limitResetAt) : ''})` : ''}`;
      // Not from fresh server numbers: never a bare %. Say how old the server data is and what the guess rests on.
      const unknownWhy = (u: AccountUsage) => [
        u.srvAt ? `sunucu verisi ${fmtAge(Date.now() - u.srvAt)} önce` : 'sunucu verisi yok',
        u.srvErr ? `son deneme: ${u.srvErr}` : '',
        shownPct5h(u) === null ? `${tok(u.used5h)} token, plan limiti bilinmiyor` : `tahmin ${tok(u.used5h)}/${tok(u.limit5h)} (${u.limitSrc === 'kalibre' ? 'kalibre' : 'config'})`,
      ].filter(Boolean).join('; ');
      const line = (u: AccountUsage) => u.codex
        ? [u.profileId, `5s ${pctLabel(u)}`, u.resetAt ? `sıfırlanma ${day(u.resetAt)}` : 'sıfırlanma -',
          `kredi ${u.codex.credits === null ? '?' : u.codex.credits.toLocaleString('tr-TR')}`,
          u.srvAt ? `${fmtAge(Math.max(0, Date.now() - u.srvAt))} önce` : 'yaş bilinmiyor'].join('  ')
        : !u.limit5h
        ? [u.profileId, 'bilinmiyor', lim(u)].filter(Boolean).join('  ')
        : [u.profileId,
          u.src === 'sunucu' ? `5s ${pctLabel(u)}` : `5s ${pctLabel(u)} (${unknownWhy(u)})`,
          u.resetAt ? `reset ${hm(u.resetAt)}` : 'reset -',
          u.pct7d !== null && u.pct7d !== undefined ? `hafta ${Math.round(u.pct7d * 100)}%${u.resetAt7d ? ` (reset ${day(u.resetAt7d)})` : ''}` : 'hafta ?',
          `7g ${tok(u.used7d)} token`, lim(u)].filter(Boolean).join('  ');
      return print(r, () => r.usage.map(line).join('\n'));
    }
    case 'cost': {
      const r = await call('cost', {});
      return print(r, () => renderCost(r));
    }
    case 'plan': {
      if (flags.show) {
        const r = await call('plan_show', {});
        return print(r, () => (r.plan ? `PLAN: ${r.plan.summary} · öneren ${r.plan.from} · onay bekliyor` : '(bekleyen plan yok)'));
      }
      if (flags.approve || flags.reject) {
        const r = await call(flags.approve ? 'plan_approve' : 'plan_reject', {});
        return print(r, () => (flags.approve ? `plan onaylandı: ${r.title} · başladı: ${r.started.join(', ') || '-'}${r.queued.length ? ' · kuyrukta: ' + r.queued.join(', ') : ''}${r.failed.length ? ' · başlatılamadı: ' + r.failed.join('; ') : ''}` : `plan reddedildi: ${r.title}`));
      }
      if (!pos[0]) { console.error('kullanım: coban plan <plan.json | -> | --show | --approve | --reject'); process.exit(1); }
      let plan: any;
      try { plan = JSON.parse(fs.readFileSync(pos[0] === '-' ? 0 : pos[0], 'utf8')); }
      catch (e: any) { throw new Error(`plan okunamadı (${pos[0] === '-' ? 'stdin' : pos[0]}): ${e.message}`); }
      const cwd = process.cwd();
      // ctx works like spawn --ctx: the code goes into the task text here, so the hub only ever sees plain tasks
      for (const n of Array.isArray(plan?.nodes) ? plan.nodes : []) {
        if (!n || typeof n !== 'object' || !Array.isArray(n.ctx) || !n.ctx.every((s: unknown) => typeof s === 'string')) continue;
        const at = typeof n.cwd === 'string' && n.cwd.trim() ? path.resolve(cwd, n.cwd.trim().replace(/^~(?=\/|$)/, os.homedir())) : cwd;
        if (typeof n.task === 'string' && n.task.trim()) n.task += snippets(n.ctx, at);
        delete n.ctx;
      }
      const r = await call('plan_set', plan && typeof plan === 'object' && !Array.isArray(plan) ? { ...plan, cwd } : plan);
      return print(r, () => [`plan gönderildi: ${r.title} · ${r.n} iş — kullanıcının onayı bekleniyor (coban wait)${r.replaced !== undefined ? ` · önceki plan ("${r.replaced}") yerine` : ''}`,
        ...r.warnings.map((w: string) => `⚠ ${w}`)].join('\n'));
    }
    case 'gate': {
      const title = pos.join(' ').trim();
      if (!title) { console.error('kullanım: coban gate "<başlık>" [--detail-file f] [--timeout sn] [--class c] [--run-json \'<argv>\'] [--json]'); process.exit(64); }
      const df = typeof flags['detail-file'] === 'string' ? flags['detail-file'] : undefined;
      const detail = df ? fs.readFileSync(df === '-' ? 0 : df, 'utf8') : '';
      const limit = num(flags.timeout);   // none: wait until the human decides
      const cls = typeof flags.class === 'string' ? flags.class : undefined;
      let run: unknown;
      if (typeof flags['run-json'] === 'string') {
        try { run = JSON.parse(flags['run-json']); } catch { console.error('coban gate: --run-json geçerli bir JSON dizisi değil'); process.exit(64); }
        if (!Array.isArray(run) || !run.every((a) => typeof a === 'string')) { console.error('coban gate: --run-json bir string dizisi olmalı'); process.exit(64); }
      } else if (flags['run-json'] !== undefined) { console.error('coban gate: --run-json değer ister'); process.exit(64); }
      const opened = await call('gate_request', { title, detail, ...(cls ? { class: cls } : {}), ...(run ? { run } : {}) });
      const seq = opened.seq;
      if (process.stderr.isTTY) console.error(gateOpenedLine(opened));
      const end = limit === undefined ? Infinity : Date.now() + Math.max(0, limit) * 1000;
      let decision = opened.decision ?? 'pending', by: string | undefined = opened.by;
      const withdraw = () => call('gate_cancel', { seq }).catch(() => {});
      process.once('SIGINT', () => { void withdraw().then(() => process.exit(130)); });
      // A yes on a gate coban runs itself (gateRun: a runAs owner's command) comes with the execution: gate_wait's
      // `run` is then { pending: true } while it runs and { code, out } after (otherwise it is the argv). Wait for it.
      let result: { pending?: true; code?: number | null; out?: string } | undefined;
      let ask = opened.decision === 'yes' && !!run;   // an automatic yes: ask once whether coban runs it
      while (decision === 'pending' || (decision === 'yes' && result?.pending) || ask) {
        ask = false;
        const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        const w = await call('gate_wait', { seq, timeout: Math.min(left, 300), full: true });
        decision = w.decision; by = w.by ?? by;
        if (w.run && !Array.isArray(w.run)) result = w.run;
        if (Date.now() >= end) break;
      }
      if (decision === 'pending') await withdraw();   // nobody waits on it any more: a later yes must not count
      const ran = !result ? '' : result.pending ? '\nyürütülüyor (sonuç henüz yok)' : `\nçalıştırıldı: ${result.code === null ? 'öldürüldü/başlatılamadı' : `çıkış ${result.code}`}${result.out ? `\n${result.out.trimEnd()}` : ''}`;
      print({ seq, decision, ...(by ? { by } : {}), ...(run ? { run } : {}), ...(result ? { result } : {}) }, () => `${gateDecisionLine(seq, decision, by)}${ran}`);
      process.exit(decision === 'yes' ? 0 : decision === 'no' ? 1 : 2);
    }
    case 'gates': {
      const r = await call('gates', {});
      return print(r, () => r.gates.length ? r.gates.map((g: any) => `#${g.seq}  ${g.from}  ${g.cls && g.cls !== 'normal' ? `[${g.cls}] ` : ''}${one(g.title)}${g.detail ? `  (detay ${g.detail.split('\n').length} satır)` : ''}`).join('\n') : '(bekleyen gate yok)');
    }
    case 'gate-approve': {
      const seq = Number(pos[0]);
      if (!Number.isInteger(seq)) { console.error('kullanım: coban gate-approve <seq> [yes|no]'); process.exit(64); }
      const r = await call('gate_decide', { seq, decision: pos[1] ?? 'yes' });
      return print(r, () => `gate #${seq}: ${(pos[1] ?? 'yes') === 'yes' ? 'onaylandı' : 'reddedildi'}`);
    }
    case 'gate-report': {
      const seq = Number(pos[0]);
      const use = 'kullanım: coban gate-report <seq> --ok|--fail --summary "<özet>" [--undo "<geri alma>"] [--ms n]';
      if (!Number.isInteger(seq) || !!flags.ok === !!flags.fail || typeof flags.summary !== 'string') { console.error(use); process.exit(64); }
      if (flags.undo !== undefined && typeof flags.undo !== 'string') { console.error(use); process.exit(64); }
      const ms = flags.ms === undefined ? undefined : Number(flags.ms);
      if (ms !== undefined && !(Number.isFinite(ms) && ms >= 0)) { console.error('coban gate-report: --ms negatif olmayan bir sayı olmalı'); process.exit(64); }
      const r = await call('gate_report', { seq, ok: !!flags.ok, summary: flags.summary, ...(typeof flags.undo === 'string' ? { undo: flags.undo } : {}), ...(ms !== undefined ? { ms } : {}) });
      return print(r, () => `gate #${seq}: sonuç bildirildi`);
    }
    case 'dosya': {
      const name = pos[0] ?? '';
      if (!name || path.basename(name) !== name) { console.error('kullanım: coban dosya <dosya-adı>'); process.exit(2); }
      const r = await call('dosya', { ad: name });
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-dosya-')), name);   // 0700, this user's
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'), { mode: 0o600, flag: 'wx' });
      return print({ path: file }, () => file);
    }
    case 'idle': {
      let r: any;
      try { r = await call('idle', {}); } catch (e: any) { console.error('coban: ' + e.message); process.exit(2); }
      print(r, () => `${r.idle ? 'boşta' : `meşgul: ${r.reasons.join(' ')}`} · sessiz ${Math.round(r.quietMs / 1000)} sn · kaynak ${r.source.kind}${r.source.up ? '' : ' (kapalı)'}${r.source.paused ? ' (duraklatıldı)' : ''}`);
      process.exit(r.idle ? 0 : 1);
    }
    case 'quiesce': {
      const use = 'kullanım: coban quiesce --for <sn> --min-quiet <sn> [--notice "<metin>"] [--notify-role <rol>]... [--json]';
      const sec = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
      const forS = sec(flags.for), minS = sec(flags['min-quiet']);
      if (!Number.isFinite(forS) || !Number.isFinite(minS) || (flags.notice !== undefined && typeof flags.notice !== 'string')) { console.error(use); process.exit(2); }
      const roles: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a.startsWith('--notify-role=')) roles.push(a.slice('--notify-role='.length));
        else if (a === '--notify-role') { const v = rest[++i]; if (!v || v.startsWith('--')) { console.error(use); process.exit(2); } roles.push(v); }
      }
      let r: any;
      try {
        r = await call('quiesce', { forMs: Math.round(forS * 1000), minQuietMs: Math.round(minS * 1000), ...(typeof flags.notice === 'string' ? { notice: flags.notice } : {}), ...(roles.length ? { notifyRoles: roles } : {}) });
      } catch (e: any) { console.error('coban: ' + e.message); process.exit(2); }
      print(r, () => r.ok ? `alım ${Math.round(forS)} sn duraklatıldı` : `meşgul: ${r.status.reasons.join(' ') || `sessizlik ${Math.round(r.status.quietMs / 1000)} sn < ${Math.round(minS)} sn`}`);
      process.exit(r.ok ? 0 : 1);
    }
    case 'resume': { const r = await call('resume', {}); return print(r, () => 'alım sürüyor'); }
    case 'map': console.log(repoMap(process.cwd(), pos[0] ?? '')); return;
    case 'help': case '-h': case '--help': console.log(HELP); return;
    default: console.error(HELP); process.exit(2);
  }
}

const NO_HUB = /coban çalışmıyor/;

// Added-later events: through the hub (olay_ekle); only from the user's terminal with no hub running, straight to the log.
async function olayEkle(olaylar: object[]): Promise<{ eklendi: number; atlandi: number }> {
  try { return await call('olay_ekle', { olaylar }); } catch (e: any) {
    if (inAgent() || !NO_HUB.test(e.message)) throw e;
    const { appendOlay, readOlay, sonradanHazirla } = await import('./olay.ts');
    const cfg = loadConfig();
    const { hazir, atlandi } = sonradanHazirla(olaylar, readOlay({ uyar: () => {} }), { by: 'mac' });
    let eklendi = 0;
    for (const x of hazir) if (appendOlay(x, { cfg })) eklendi++;
    return { eklendi, atlandi };
  }
}

// `coban retro …` (§8). Like olay: through the hub when it runs (one writer, its permission checks, the TUI/phone see
// the proposals at once); from the user's terminal with no hub running, straight to the files.
async function retroCmd(pos: string[], flags: Record<string, string | true>, print: (r: unknown, text: () => string) => void) {
  const R = await import('./retro.ts');
  const { appendOlay, readOlay } = await import('./olay.ts');
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const hafta = str(flags.hafta);
  if (hafta) R.haftaAralik(hafta);
  const viaHub = async <T>(method: string, p: object, offline: () => T): Promise<T> => {
    try { return await call(method, p); } catch (e: any) {
      if (inAgent() || !NO_HUB.test(e.message)) throw e;
      return offline();
    }
  };
  const olay = (e: any) => { appendOlay(e, { cfg: loadConfig() }); };
  switch (pos[0]) {
    case undefined: {
      if (inAgent()) { console.error('coban retro yalnız kullanıcıdan (agent içinden değil)'); process.exit(1); }
      try {   // §5.6: the last 14 days scanned first (local git only); a problem here never stops the review
        const { taraGit } = await import('./olay-tara.ts');
        const yeni = taraGit(process.cwd(), readOlay({ uyar: () => {} }), { gun: 14 });
        if (yeni.length) await olayEkle(yeni);
      } catch {}
      const h = hafta ?? R.gecenHafta();
      const r = await viaHub('retro_baslat', { hafta: h, ...(str(flags.sahip) ? { sahip: flags.sahip } : {}) }, () => {
        const ar = R.haftaAralik(h);
        const ozet = R.retroOzet(readOlay({ from: ar.from, to: ar.to, sahip: str(flags.sahip), uyar: () => {} }), { ...ar, hafta: h }, { reddedilen: R.reddedilenler(R.oncekiHafta(h)) });
        return { hafta: h, ozet, gonderildi: false, talimat: R.retroTalimat(ozet, { hafta: h, notlarBayt: R.notlarBayt() }) };
      });
      return print(r, () => [R.ozetMetin(r.ozet), r.gonderildi ? '→ orkestratöre gönderildi; önerileri gelince: coban retro liste'
        : (r as any).talimat ? `\n(coban açık değil) orkestratöre verilecek talimat:\n${(r as any).talimat}` : '(orkestratör açık değil; özet gönderilmedi)'].join('\n'));
    }
    case 'oner': {
      if (!pos[1]) { console.error('kullanım: coban retro oner <dosya.json | -> [--hafta 2026-W52]'); process.exit(2); }
      let json: unknown;
      try { json = JSON.parse(fs.readFileSync(pos[1] === '-' ? 0 : pos[1], 'utf8')); }
      catch (e: any) { throw new Error(`öneriler okunamadı (${pos[1] === '-' ? 'stdin' : pos[1]}): ${e.message}`); }
      const liste = Array.isArray(json) ? json : (json as any)?.oneriler;
      const h = hafta ?? (json && typeof json === 'object' && !Array.isArray(json) ? str((json as any).hafta) : undefined);
      if (!(Array.isArray(liste) && !liste.length)) R.oneriDogrula(liste);   // a broken file fails here, before the hub (or the TUI's confirm box) sees it; [] = the review is done, no proposals
      const r = await viaHub('retro_oner', { ...(h ? { hafta: h } : {}), oneriler: liste }, () => R.retroOner(liste, { hafta: h, by: 'user', olay }));
      return print(r, () => !r.eklenen.length ? `retro ${r.hafta}: öneri yok, değerlendirme bitti` : `retro ${r.hafta}: ${r.eklenen.length} öneri kullanıcı onayını bekliyor (#${r.eklenen.join(', #')})${r.silinen ? ` · önceki ${r.silinen} bekleyen öneri yerine` : ''}`);
    }
    case 'liste': {
      const r = await viaHub<{ hafta?: string; oneriler: any[] }>('retro_liste', hafta ? { hafta } : {}, () =>
        (hafta ? { hafta, oneriler: R.retroOku(hafta)?.oneriler ?? [] } : { oneriler: R.bekleyenler() }));
      return print(r, () => (r.oneriler.length
        ? r.oneriler.map((x) => `${x.hafta ?? r.hafta ?? ''} ${R.oneriSatir(x)}\n    ${String(x.gerekce).split('\n')[0]}\n    ${String(x.icerik).split('\n').slice(0, 3).join('\n    ')}`.trim()).join('\n')
        : '(bekleyen retro önerisi yok)'));
    }
    case 'karar': {
      const n = Number(pos[1]), karar = pos[2];
      if (!Number.isSafeInteger(n) || (karar !== 'evet' && karar !== 'hayir')) { console.error('kullanım: coban retro karar <n> evet|hayir [--hafta 2026-W52] [--icerik "<düzenlenmiş>"]'); process.exit(2); }
      if (inAgent()) { console.error('coban retro karar yalnız kullanıcıdan (agent içinden değil)'); process.exit(1); }
      const icerik = str(flags.icerik);
      const r = await viaHub('retro_karar', { n, karar, ...(hafta ? { hafta } : {}), ...(icerik !== undefined ? { icerik } : {}) },
        () => R.retroKarar({ hafta, n, karar, by: 'mac', ...(icerik !== undefined ? { icerik } : {}) }, { cfg: loadConfig(), olay }));
      return print(r, () => `${r.hafta} ${R.oneriSatir(r.oneri)}${r.uygulama ? ` → ${r.uygulama.hedef}${r.uygulama.komut ? `\n${r.uygulama.komut}` : ''}` : ''}`);
    }
    default: console.error('kullanım: coban retro [--hafta h] | oner <dosya> | liste | karar <n> evet|hayir (coban help)'); process.exit(2);
  }
}

// `coban gece …`: through the hub; from the user's terminal with no hub running, dur / ac / the status straight on the file.
async function geceCmd(pos: string[], print: (r: unknown, text: () => string) => void) {
  const G = await import('./gece.ts');
  const is = pos.length > 1 ? undefined : G.geceIs(pos[0]);
  if (!is) { console.error('kullanım: coban gece [simdi|dur|ac]'); process.exit(2); }
  if (is !== 'durum' && inAgent()) { console.error(`coban gece ${is} yalnız kullanıcıdan (agent içinden değil)`); process.exit(1); }
  let r: any;
  try { r = await call(`gece_${is}`, {}); } catch (e: any) {
    if (inAgent() || is === 'simdi' || !NO_HUB.test(e.message)) throw e;
    let st = G.geceDurumOku();
    if (is !== 'durum') G.geceDurumYaz(st = G.geceDurAc(st, is === 'dur', Date.now()));
    const cfg = loadConfig();
    r = G.geceGorunum(st, cfg, geceAyar(cfg), Date.now());
  }
  return print(r, () => G.geceCevap(is, r));
}

// `coban olay …` (docs/specs/2026-12-24-olay-kaydi-design.md §5.6, §10). Reading: inside an agent always through the
// hub (it narrows to the caller's owner); from the user's terminal straight from the log, hub or not. Writing: through
// the hub (olay_ekle: one writer, its permission checks); only from the user's terminal with no hub running, straight
// to the log.
async function olayCmd(pos: string[], flags: Record<string, string | true>, print: (r: unknown, text: () => string) => void) {
  const { gorevKatla, GOREV_KIRP, historyIceAktar, readOlay } = await import('./olay.ts');
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const oku = async (q: { from?: string; to?: string; sahip?: string }): Promise<any[]> =>
    inAgent() ? (await call('olay', q)).olaylar : readOlay({ ...q, uyar: (m) => console.error(m) });
  const ekle = olayEkle;
  const sonuc = (r: { eklendi: number; atlandi: number }) => `eklendi: ${r.eklendi}${r.atlandi ? ` · zaten kayıtlı: ${r.atlandi}` : ''}`;
  const ref = pos[1] ?? process.env.COBAN_AGENT;
  switch (pos[0]) {
    case 'export': {
      const tur = str(flags.tur)?.split(',').map((x) => x.trim()).filter(Boolean) ?? [];
      const turUyar = (t: string) => !tur.length || tur.some((p) => (p.endsWith('*') ? t.startsWith(p.slice(0, -1)) : t === p));
      const metin = str(flags['gorev-metni']);
      if (metin !== undefined && metin !== 'yok' && metin !== 'kirp') { console.error('--gorev-metni yok|kirp'); process.exit(2); }
      let rows = (await oku({ from: str(flags.from), to: str(flags.to), sahip: str(flags.sahip) })).filter((e) => turUyar(String(e.t)));
      if (metin) rows = rows.map((e) => {
        if (typeof e.gorev !== 'string') return e;
        if (metin === 'yok') { const { gorev: _, ...rest } = e; return rest; }
        const cp = Array.from(e.gorev as string);
        return cp.length > GOREV_KIRP ? { ...e, gorev: cp.slice(0, GOREV_KIRP).join('') + '…' } : e;
      });
      const out = flags.ozet ? gorevKatla(rows) : rows;
      for (const r of out) process.stdout.write(JSON.stringify(r) + '\n');
      return;
    }
    case 'pr': {
      if (!ref || typeof flags.url !== 'string') { console.error('kullanım: coban olay pr <id|is> --url <url> [--durum acik|birlesti|kapandi] [--merge-sha sha] [--no n] [--dal d]'); process.exit(2); }
      const no = flags.no === undefined ? undefined : Number(flags.no);
      const r = await ekle([{ t: 'pr', ...(/^[0-9A-Z]{26}$/.test(ref) ? { is: ref } : { id: ref }), url: flags.url, durum: str(flags.durum) ?? 'acik',
        ...(str(flags['merge-sha']) ? { mergeSha: flags['merge-sha'] } : {}), ...(no !== undefined ? { no } : {}), ...(str(flags.dal) ? { dal: flags.dal } : {}) }]);
      return print(r, () => sonuc(r));
    }
    case 'geri-al': {
      if (!pos[1] || typeof flags.sha !== 'string') { console.error('kullanım: coban olay geri-al <id|is> --sha <revert-sha> [--hedef <sha>]'); process.exit(2); }
      const r = await ekle([{ t: 'geri_alindi', ...(/^[0-9A-Z]{26}$/.test(pos[1]) ? { is: pos[1] } : { id: pos[1] }), sha: flags.sha, ...(str(flags.hedef) ? { hedefSha: flags.hedef } : {}) }]);
      return print(r, () => sonuc(r));
    }
    case 'tara': {
      const { taraGh, taraGit } = await import('./olay-tara.ts');
      const repo = path.resolve(str(flags.repo) ?? process.cwd());
      const gun = flags.gun === undefined ? 30 : Number(flags.gun);
      if (!(Number.isFinite(gun) && gun > 0)) { console.error('--gun pozitif bir sayı olmalı'); process.exit(2); }
      const mevcut = await oku({});
      const git = taraGit(repo, mevcut, { gun });
      const gh = flags['no-gh'] ? [] : taraGh(repo, [...mevcut, ...git as any[]], { gun });   // K5: on by default, silent without gh
      const hepsi = [...git, ...gh];
      const r = hepsi.length ? await ekle(hepsi) : { eklendi: 0, atlandi: 0 };
      return print({ ...r, git: git.length, gh: gh.length }, () => (hepsi.length ? sonuc(r) : 'yeni olay yok'));
    }
    case 'ice-aktar': {
      let r: { eklendi: number; okunan: number };
      try { r = await call('olay_ice_aktar', {}); } catch (e: any) {
        if (inAgent() || !NO_HUB.test(e.message)) throw e;
        r = historyIceAktar({ cfg: loadConfig() });
      }
      return print(r, () => `history: ${r.okunan} satır okundu, ${r.eklendi} olay eklendi (v:0)`);
    }
    default: console.error('kullanım: coban olay export|pr|geri-al|tara|ice-aktar (coban help)'); process.exit(2);
  }
}

// `coban eval cikar` (§9). User only: the set carries task texts. Scans the last 14 days of the local git first
// (§5.6, like retro), then reads the log straight from disk.
async function evalCmd(pos: string[], flags: Record<string, string | true>, print: (r: unknown, text: () => string) => void) {
  if (pos[0] !== 'cikar' && pos[0] !== 'oynat') {
    console.error('kullanım: coban eval cikar [--n 30] [--gun 60] [--sahip ad,ad] [--out dizin] [--tohum 1] [--belirsiz] [--maskeli]\n         coban eval oynat <set|son> --aday <dosya> …');
    process.exit(2);
  }
  if (inAgent()) { console.error('coban eval yalnız kullanıcıdan (agent içinden değil)'); process.exit(1); }
  if (pos[0] === 'oynat') {
    const { kullaniciDegil, oynatCli } = await import('./oynat.ts');
    const red = kullaniciDegil();
    if (red) { console.error(red); process.exit(1); }
    return oynatCli(pos.slice(1), flags, loadConfig(), print);
  }
  const E = await import('./eval.ts');
  const { gorevKatla, readOlay } = await import('./olay.ts');
  const sayi = (k: string, d: number, min: number) => {
    const v = flags[k] === undefined ? d : Number(flags[k]);
    if (!Number.isSafeInteger(v) || v < min) { console.error(`--${k} en az ${min} olan bir tam sayı olmalı`); process.exit(2); }
    return v;
  };
  const n = sayi('n', 30, 1), gun = sayi('gun', 60, 1), tohum = sayi('tohum', 1, 0);
  const sahip = typeof flags.sahip === 'string' ? flags.sahip.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
  const cfg = loadConfig();
  if (!(await E.haricRepoSor(cfg))) { console.error('iptal: set çıkarılmadı'); process.exit(1); }
  try {
    const { taraGit } = await import('./olay-tara.ts');
    const yeni = taraGit(process.cwd(), readOlay({ uyar: () => {} }), { gun: 14 });
    if (yeni.length) await olayEkle(yeni);
  } catch {}
  const now = Date.now(), from = now - gun * 86_400_000;
  const olaylar = readOlay({ from, to: now, uyar: (m) => console.error(m) });
  const { adaylar: ham, dislanan } = E.adaylar(gorevKatla(olaylar), { cfg, olaylar, ...(sahip ? { sahip } : {}), maskeli: !!flags.maskeli });
  const cwdler = olaylar.flatMap((e) => (e.t === 'gorev.basladi' && typeof e.cwd === 'string' ? [e.cwd] : []));
  const { adaylar, ...elenen } = await E.repoEle(ham, [...new Set([process.cwd(), ...cwdler])], cfg);
  dislanan.repo += elenen.repo; dislanan.repoBilinmiyor += elenen.repoBilinmiyor;
  const secilen = E.ornekle(adaylar, n, tohum, { belirsiz: !!flags.belirsiz });
  const iso = new Date(now).toISOString();
  const out = path.resolve(typeof flags.out === 'string' ? flags.out : path.join(E.evalDir(), iso.slice(0, 16).replace(/[-:]/g, '').replace('T', '-')));
  const sayim = (e: string) => adaylar.filter((a) => a.etiket === e).length;
  const r = { ...E.yazEval(out, secilen, { olusturma: iso, kaynakAralik: { from: new Date(from).toISOString(), to: iso }, tohum,
    filtreler: { gun, ...(sahip ? { sahip } : {}), belirsiz: !!flags.belirsiz, maskeli: !!flags.maskeli, haric: E.haricSayisi(cfg), dislanan,
      aday: { iyi: sayim('iyi'), kotu: sayim('kotu'), belirsiz: sayim('belirsiz') } } }), dislanan };
  return print(r, () => `eval seti: ${r.n} görev → ${r.out}${r.n < n ? ` (istenen ${n}; yeterli aday yok)` : ''}\n` +
    `aday: ${adaylar.length} (iyi ${sayim('iyi')} · kotu ${sayim('kotu')} · belirsiz ${sayim('belirsiz')}) · dışlanan: ` +
    (Object.entries(dislanan).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'yok'));
}

main().catch((e) => { console.error('coban: ' + e.message); process.exit(1); });

