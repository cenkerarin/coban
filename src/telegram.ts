// Phone bridge: coban's approvals and events go to the people in config `telegram.users`, each in their own private
// Telegram chat, all with equal rights; buttons and commands from those chats come back.
// Runs in the hub's process (cli.ts starts it after hub.listen()). Outbound: the hub's events trigger a sync that sends
// each open gate, pending plan and waiting permission prompt once to every user; when one decides, the others' copies
// are edited to say who did. Inbound: everything goes through hub.handle('user', …) but only for the methods in
// PHONE_ALLOWED (never rule_add/rule_rm/agent_token, never "always": those widen permissions and stay at the Mac).
// Only a private chat whose id is the sender's own and is in the list is listened to. Answers to a command go to who
// asked; what concerns everyone goes to all. Every text sent is redacted and cut at 1500 chars (a gate at 4000, a
// message to the user at 12000), then rendered as HTML (src/tgformat.ts: bold title, folded rest, split over 4000).
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redact } from './redact.ts';
import { readSecret, secretBackend, secretsDir, setupHint, whyText, type Exec } from './secrets.ts';
import { cutText, pollLoop, TgApi, TgConflict, type TgButton, type TgFile, type TgUpdate, type TgUpload } from './telegram-api.ts';
import { mimeOf, readSendFile, type SendFile } from './tgfile.ts';
import { docOf, esc, NOTIFY_MAX, PARSE_ERR, renderTg, unquoteAgent, type TgDoc } from './tgformat.ts';
import { sourceLoop, type SourceRun } from './update-source.ts';
import { SourceAlarm } from './source-alarm.ts';
import { planSummary } from './plan.ts';
import { runLine } from './gate.ts';
import { geceCevap, geceIs } from './gece.ts';
import { DEGISTI, hepsiIz, LISTE_MAX, maddeAdi, retroAyrinti, retroListe, retroMesajlar, retroMesajlarYaz, retroTek, SINIRLAR, telefondan, YALNIZ_MAC, type Bekleyen, type RetroGorunum, type RetroMesaj } from './retro.ts';
import { renderCost } from './usage.ts';
import { STATE_DIR, TG_AD_RE, TG_ROL_RE, telegramSource, telegramUsers, type Config, type TelegramUser } from './config.ts';
import { isPermission, type Prompt } from './prompt.ts';
import type { HistoryEntry } from './history.ts';

export const PHONE_ALLOWED = new Set(['gate_decide', 'approve', 'approve_option', 'plan_approve', 'plan_reject', 'post', 'read', 'agents', 'cost', 'kill', 'gates', 'approvals', 'plan_show', 'retro_karar', 'retro_simdi', 'gece_durum', 'gece_simdi', 'gece_dur', 'gece_ac']);

export function phoneAllowed(method: string, p: any): boolean {
  if (!PHONE_ALLOWED.has(method)) return false;
  if (method === 'approve') return p?.choice === 'yes' || p?.choice === 'no';
  if (method === 'approve_option') return Number.isInteger(p?.index) && p.index >= 0 && typeof p?.key === 'string';
  return true;
}

type BridgePlan = { seq: number; title: string; nodes: any[]; warnings?: string[]; from?: string; sahip?: string };
export type BridgeHub = EventEmitter & {
  approvals(): { id: string; profile: string; title: string; prompt: Prompt | null }[];
  handle(caller: string, method: string, p: any): Promise<unknown>;
  gates: { list(): GateView[] };
  plan?: BridgePlan;
  orchestratorId: string;
  planlar?: ReadonlyMap<string, BridgePlan>;   // every pending plan, one per side (hub.ts); absent = only `plan`
  orchestratorOf?(ad: string): { id: string; kapali: boolean; kendi?: boolean; hata?: string };   // whose messages go where: a person's own orchestrator, or the main one
  // Whose work a person's phone shows and acts on (absent = everyone's); telefon: handle(), held to that.
  telefonGorur?(ad: string, sahip?: string): boolean;
  telefonGorurIs?(ad: string, id: string): boolean;
  telefon?(ad: string, method: string, p: any): Promise<unknown>;
  list?(): { id: string; role: string; status: string; task?: string }[];
  record?(e: HistoryEntry): void;
  cfg?: Config;   // re-read on the hub's 'config' event: users added or removed take effect without a restart
  retroBekleyen?(): RetroView[];   // weekly review proposals waiting for a decision (src/retro.ts)
  retroBul?(hafta: string, n: number): Bekleyen | undefined;                      // one of them, decided or not
  retroIz?(x: Bekleyen): string;                                                  // digest of what approving it would write
  retroTelefonAni?(x: { hafta: string; ts: number }): number | undefined;         // when it may be shown; undefined = each on its own, at once
  telefonYonetici?(ad: string): boolean;                                          // a manager (absent = everyone is)
};
// A retro proposal as the phone shows it. kural/config are only shown (decided at the Mac: they widen permissions or
// touch gatePolicy); talimat/skill get buttons.
type RetroView = { hafta: string; n: number; tur: string; baslik: string; gerekce: string; icerik: string; ad?: string; anahtar?: string; cwd?: string; profile?: string; ts?: number };
const RETRO_MAC = new Set<string>(YALNIZ_MAC);
// source: updates from an external command (config telegram.source, src/update-source.ts) instead of getUpdates.
// conflictWaits: pollLoop's waits between 409s (tests shorten them; default CONFLICT_WAITS).
// fileDir: where files the users send are kept (default fileDir()).
export type BridgeCfg = { users: TelegramUser[]; notifyDelay: number; source?: { cmd: string[]; maxAgeSec: number }; conflictWaits?: readonly number[]; fileDir?: string };
// A gate as the phone shows it: class badge, the exact command, and (approvers set) who may decide.
type GateView = { seq: number; from: string; title: string; detail: string; cls?: string; run?: string[]; owner?: string; approvers?: string[] };
type Api = Pick<TgApi, 'send' | 'edit' | 'answer' | 'getUpdates'> & Partial<Pick<TgApi, 'fetchFile' | 'sendPhoto' | 'sendDocument' | 'sendMediaGroup'>>;

// Photos and documents from the users: kept under <fileDir>/<ad>/<date>-<update id>.<ext> (dir 700, file 600),
// removed after FILE_KEEP_DAYS. Only images, PDFs and text, up to FILE_MAX bytes (Telegram's getFile limit).
export const FILE_MAX = 20 * 1024 * 1024;
export const FILE_KEEP_DAYS = 30;
export const fileDir = () => process.env.COBAN_TG_DOSYA || path.join(STATE_DIR, 'telegram-dosya');
const FILE_TYPES = /^(image\/|text\/|application\/(pdf|json|xml)$)/i;
const FILE_EXTS = /^(jpe?g|png|gif|webp|heic|bmp|tiff?|svg|pdf|txt|md|csv|tsv|log|json|xml|ya?ml|html?)$/i;
const extOf = (s?: string) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(s ?? ''); return m ? m[1].toLowerCase() : ''; };
// Photos always pass; a document by its mime type, else by its name's extension.
const fileOk = (f: TgFile) => f.kind === 'photo' || (f.mime ? FILE_TYPES.test(f.mime) : FILE_EXTS.test(extOf(f.name)));
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);   // 20261224-153012

// Removes files older than `days` under dir/<ad>/ (and a <ad> dir left empty). Never throws.
export function pruneFiles(dir: string, now: number, days = FILE_KEEP_DAYS): number {
  let n = 0;
  let ads: string[];
  try { ads = fs.readdirSync(dir); } catch { return 0; }
  for (const ad of ads) {
    const sub = path.join(dir, ad);
    try {
      if (!fs.lstatSync(sub).isDirectory()) continue;
      for (const f of fs.readdirSync(sub)) {
        const p = path.join(sub, f);
        try { const st = fs.lstatSync(p); if (st.isFile() && now - st.mtimeMs > days * 86_400_000) { fs.unlinkSync(p); n++; } } catch {}
      }
      if (!fs.readdirSync(sub).length) fs.rmdirSync(sub);
    } catch {}
  }
  return n;
}
type Group = Map<number, number>;                 // chat id → telegram message id: one notice, one copy per user
type Outcome = boolean | null | 'timeout';        // approved / rejected · no longer valid · timed out

const MAX_OUT = 1500;
type Sent = { text: string; plain: string; html: boolean };
const STALE = 'artık geçerli değil';
const keyHash = (k: string) => createHash('sha1').update(k).digest('hex').slice(0, 8);
const GATE_MAX = 4000;                            // a gate's text: its command must never be cut (Telegram takes 4096)
const clip = (s: string, max = MAX_OUT) => (s.length > max ? cutText(s, max - 1) + '…' : s);
const HELP = 'Komutlar: /durum · /maliyet · /oku <id> · /onaylar · /dur <id> · /temizle (orkestratörün hafızasını sıfırlar) · /gece [simdi|dur|ac] (gece vardiyası; yalnız yönetici) · /retro [simdi] (haftalık öneriler; yalnız yönetici)\n/ ile başlamayan mesaj orkestratöre gider.';
// /temizle: the orchestrator's CLI gets one '/clear' (the hub types a user's slash command as is), after a button press.
const CLEAR_ASK = 'Orkestratörün hafızası (bu konuşma) sıfırlanacak; Trello, memory ve raporlar kalır. Emin misin?';
const BASKASI = 'bu senin işin değil';
const CLEAR_TTL = 5 * 60_000;                     // an unanswered question expires
const CLEAR_OK = new Set(['idle', 'blocked']);    // working → never; starting/limited/error/exited → not either
const verb = (ok: boolean) => (ok ? 'onayladı' : 'reddetti');
// Telegram says the chat is gone for good (bot blocked, account deleted, chat not found): warn the others once.
const PERMANENT = /\b403\b|chat not found|user is deactivated/i;

// Turkish case suffix after an apostrophe, by vowel harmony: ek('w1', 'i') → "w1'i", ek('bob', 'e') → "bob'a".
// A final digit is read as its word (1 = bir, 2 = iki …). Good enough for agent ids and user names.
const DIGITS = ['sıfır', 'bir', 'iki', 'üç', 'dört', 'beş', 'altı', 'yedi', 'sekiz', 'dokuz'];
const HARMONY_I: Record<string, string> = { a: 'ı', ı: 'ı', e: 'i', i: 'i', o: 'u', u: 'u', ö: 'ü', ü: 'ü' };
export function ek(word: string, kind: 'i' | 'e'): string {
  const spoken = word.toLocaleLowerCase('tr').replace(/\d$/, (d) => DIGITS[Number(d)]);
  const v = (spoken.match(/[aeıioöuü]/g) ?? ['e']).at(-1)!;
  const buf = /[aeıioöuü]$/.test(spoken) ? 'y' : '';
  return `${word}'${buf}${kind === 'e' ? ('aıou'.includes(v) ? 'a' : 'e') : HARMONY_I[v]}`;
}

export class Bridge extends EventEmitter {
  private hub: BridgeHub;
  private cfg: BridgeCfg;
  private api: Api;
  private now: () => number;
  private sent = new Set<string>();                 // g:<seq>, p:<seq>, m:<msg id>, l:<agent>, d:<agent>
  private sentPrompts = new Map<string, number>();  // a:<agent>:<key> → last time it was on screen
  private firstSeen = new Map<string, number>();    // a:<agent>:<key> → first time it was seen (notifyDelay)
  private texts = new Map<string, Sent>();          // "<chat>:<message id>" → the text sent (to append the decision)
  private gateMsg = new Map<number, Group>();       // gate seq → its copies
  private planMsg = new Map<number, Group>();
  private retroMsg = new Map<string, Group>();      // r:<hafta>:<n> → its copies
  private retroList?: RetroMesaj[];                 // the weekly lists on the phones (kept on disk: retroMesajlar)
  private retroSonra = new Map<number, number>();   // chat → no new try before this (its last send failed)
  private retroSira: Promise<void> = Promise.resolve();   // their edits, one after the other
  private approvalMsg = new Map<string, Group>();   // a:<agent>:<hash of prompt key> → its copies
  // Decided from the phone (g:<seq>, p:<seq>, a:<agent>:<hash>) → by whom. Set before the hub is called, so a second
  // press of the same thing — the other user at the same moment — is answered "no longer valid — <who> approved".
  private decided = new Map<string, { ad: string; ok: boolean }>();
  private clearAsk = new Map<string, { chatId: number; at: number }>();   // /temizle questions waiting for a press
  private clearSeq = 0;
  private unknownChats = new Set<number>();         // strangers already reported to the users
  private unreachable = new Set<number>();          // users whose chat refused a message for good (warned once)
  private status = new Map<string, string>();
  private idleSince = new Map<string, number>();
  private running?: Promise<void>;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt = Infinity;
  private unsubs: (() => void)[] = [];
  // Intake (getUpdates or the source): paused by pauseIntake, then going again by itself or on resumeIntake.
  private intake?: { pause(): void; resume(): void };
  private resumeTimer?: ReturnType<typeof setTimeout>;
  private seenIds = new Set<number>();              // update ids handed on (poll restarted after a pause may repeat some)
  private prunedAt = 0;                             // last pruneFiles (at most hourly)
  /** Last time a listed user wrote or pressed a button (ms; 0 = never). */
  lastUserActivityAt = 0;

  constructor(hub: BridgeHub, cfg: BridgeCfg, api: Api, now: () => number = Date.now) {
    super();
    this.hub = hub;
    this.cfg = { ...cfg, users: [...cfg.users] };
    this.api = api;
    this.now = now;
  }

  get users(): readonly TelegramUser[] { return this.cfg.users; }

  // A new users list (config reloaded). Someone new is told they're in; a removed user hears nothing more.
  setUsers(users: TelegramUser[]) {
    const old = new Set(this.cfg.users.map((u) => u.chatId));
    this.cfg.users = [...users];
    for (const u of users) {
      if (old.has(u.chatId)) continue;
      const others = users.filter((x) => x.chatId !== u.chatId).map((x) => x.ad);
      void this.sendTo(u, `Çoban'a bağlandın (${u.ad}).${others.length && !users.some((x) => x.orchestrator) ? ` ${others.join(', ')} ile aynı yetkilerin var.` : ''}\n${HELP}`);
    }
  }

  // Listen to the hub and take updates (getUpdates, or the external source) until `signal` aborts. Never throws:
  // Telegram or the source being away only delays messages. Another getUpdates listener on the bot (409) ends it for
  // good once it outlasts pollLoop's retry window (CONFLICT_WAITS, ~2.5 min; a single 409 is retried silently): the
  // bridge detaches from the hub and emits 'conflict'. A source's problems are emitted as 'sourceError', and
  // 'sourceHealthy' once it works again after one.
  start(signal: AbortSignal) {
    this.attach();
    this.kick();
    signal.addEventListener('abort', () => { this.detach(); if (this.resumeTimer) clearTimeout(this.resumeTimer); }, { once: true });
    const src = this.cfg.source;
    if (src) {
      const run: SourceRun = sourceLoop(src.cmd, (u) => this.onUpdate(u), signal, {
        maxAgeSec: src.maxAgeSec,
        now: this.now,
        onStale: (u, age) => this.onStale(u, age),
        onError: (e) => this.emit('sourceError', e),
        onHealthy: () => this.emit('sourceHealthy'),
      });
      this.intake = run;
      return;
    }
    // getUpdates: a pause aborts the poll; the next one starts where Telegram kept the unconfirmed updates (no
    // skipBacklog then: what came meanwhile is wanted). Ids already handed on are dropped.
    let ctl: AbortController | null = null;
    const poll = (skipBacklog: boolean) => {
      ctl = new AbortController();
      const sig = AbortSignal.any([signal, ctl.signal]);
      void pollLoop(this.api, (u) => this.onPolled(u), sig, undefined, (e, n) => {
        if (e instanceof TgConflict) { this.detach(); this.emit('conflict', e); }
        else if (n === 1) this.emit('down', e);
      }, { skipBacklog, ...(this.cfg.conflictWaits ? { conflictWaits: this.cfg.conflictWaits } : {}) });
    };
    this.intake = {
      pause: () => { ctl?.abort(); ctl = null; },
      resume: () => { if (!ctl && !signal.aborted) poll(false); },
    };
    poll(true);
  }

  private onPolled(u: TgUpdate) {
    if (this.seenIds.has(u.id)) return;
    this.seenIds.add(u.id);
    if (this.seenIds.size > 2000) this.seenIds.delete(this.seenIds.values().next().value!);
    return this.onUpdate(u);
  }

  // Stops taking updates (none is lost: the unacked ones stay at the source / Telegram); goes on by itself after `ms`.
  pauseIntake(ms: number) {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.intake?.pause();
    this.resumeTimer = setTimeout(() => this.resumeIntake(), Math.max(0, ms));
    this.resumeTimer.unref?.();
  }

  resumeIntake() {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
    this.intake?.resume();
  }

  // A message too old to act on (the source held it while coban was away): its sender, if a listed user, is told.
  // A button on a message from before this start is no longer valid (its gate/plan numbers may now mean another).
  private async onStale(u: TgUpdate, ageSec: number) {
    if (u.callback) return this.reply(u.callback.id, STALE);
    const user = this.who(u);
    if (!user) return;
    await this.sendTo(user, `⏳ ${Math.max(1, Math.floor(ageSec / 60))} dk önceki mesajın işlenmedi; gerekiyorsa yeniden yaz.`);
  }

  attach() {
    void this.retroTazele();   // decided at the computer while the bridge was away
    const on = (ev: string, fn: (...a: any[]) => void) => { this.hub.on(ev, fn); this.unsubs.push(() => this.hub.off(ev, fn)); };
    on('change', () => this.kick());
    on('config', () => { if (this.hub.cfg) this.setUsers(telegramUsers(this.hub.cfg)); });
    on('plan', (e: any) => {
      if (e?.kind === 'approved' || e?.kind === 'rejected') {
        for (const seq of [...this.planMsg.keys()]) if ((e.seq === undefined || e.seq === seq) && !this.decided.has(`p:${seq}`)) void this.close(this.planMsg, seq, e.kind === 'approved');
      }
      this.kick();
    });
    on('retro', (e: any) => {
      const k = `r:${e?.hafta}:${e?.n}`;
      if (e?.kind === 'karar' && this.retroMsg.has(k) && !this.decided.has(k)) void this.close(this.retroMsg, k, e.karar === 'evet');
      void this.retroTazele();
      this.kick();
    });
    on('gate', (e: any) => {
      if (this.gateMsg.has(e?.seq) && !this.decided.has(`g:${e.seq}`)) {
        if (e.kind === 'yes' || e.kind === 'no') void this.close(this.gateMsg, e.seq, e.kind === 'yes');
        else if (e.kind === 'timeout') void this.close(this.gateMsg, e.seq, 'timeout');
        else if (e.kind === 'withdrawn') void this.close(this.gateMsg, e.seq, null);
      }
      this.kick();
    });
    on('stuck', (e: any) => { void this.say(`⏳ ${e?.id} ${e?.minutes} dakikadır ilerlemiyor — takılmış olabilir`, undefined, this.gorenler(String(e?.id))); });
    on('notify', (m: any) => {
      if (!m || m.from === 'user' || this.sent.has(`m:${m.id}`)) return;
      // to "user" = everyone; to "user:<ad>" = that person only (a name nobody has: nobody)
      let to: TelegramUser[] = Array.isArray(m.kime) ? this.cfg.users.filter((x) => m.kime.includes(x.ad)) : this.cfg.users;
      const kim = m.adina ? `${m.adina} (orkestratöründen)` : m.from;   // a person's message, sent through their orchestrator
      if (typeof m.to === 'string' && m.to.startsWith('user:')) {
        const u = this.cfg.users.find((x) => x.ad === m.to.slice(5));
        if (!u) return;
        to = [u];
      }
      this.sent.add(`m:${m.id}`);
      // the title is coban's (who wrote); the sender's text is the body, escaped, with the small markup (src/tgformat.ts)
      if (Array.isArray(m.files) && m.files.length) {   // `coban post user --file`: the files, the caption under the first
        const cap = m.from === 'coban' ? String(m.caption ?? '') : unquoteAgent(String(m.caption ?? ''));
        void (async () => { for (const u of to) await this.sendFiles(u, m.files, redact(`💬 ${kim}${cap ? `\n${cap}` : ''}`)); })();
        return;
      }
      const body = m.from === 'user' || m.from === 'coban' ? String(m.text ?? '') : unquoteAgent(String(m.text ?? ''));
      void this.say({ title: `💬 ${kim}`, body, markup: true }, undefined, to, NOTIFY_MAX);
    });
  }

  detach() {
    for (const f of this.unsubs.splice(0)) f();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = Infinity;
  }

  // Serialized: rapid events collapse into one more pass, never two sends of the same thing.
  kick() {
    if (this.running) { this.again = true; return; }
    this.running = (async () => {
      do { this.again = false; try { await this.sync(); } catch {} } while (this.again);
      this.running = undefined;
    })();
  }

  async flush() { while (this.running) await this.running; }

  private wakeAt(t: number) {
    if (t >= this.timerAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = t;
    this.timer = setTimeout(() => { this.timer = undefined; this.timerAt = Infinity; this.kick(); }, Math.max(0, t - this.now()) + 50);
    this.timer.unref?.();
  }

  private gorur(u: TelegramUser, sahip?: string): boolean { return this.hub.telefonGorur?.(u.ad, sahip) ?? true; }
  // The people whose phones hear about this agent's work.
  private gorenler(id: string): TelegramUser[] { return this.cfg.users.filter((u) => this.hub.telefonGorurIs?.(u.ad, id) ?? true); }
  private planlar(): BridgePlan[] { return this.hub.planlar ? [...this.hub.planlar.values()] : this.hub.plan ? [this.hub.plan] : []; }

  private async sync() {
    const now = this.now();
    const delay = Math.max(0, this.cfg.notifyDelay) * 1000;
    let next = Infinity;
    for (const g of this.hub.gates.list()) {
      const k = `g:${g.seq}`;
      if (this.sent.has(k)) continue;
      this.sent.add(k);
      const ids = await this.sendGate(g);
      if (!ids.size) this.sent.delete(k); else this.gateMsg.set(g.seq, ids);
    }
    const planlar = this.planlar();
    for (const seq of [...this.planMsg.keys()]) if (!planlar.some((pl) => pl.seq === seq) && !this.decided.has(`p:${seq}`)) void this.close(this.planMsg, seq, null);
    for (const pl of planlar) {
      if (this.sent.has(`p:${pl.seq}`)) continue;
      this.sent.add(`p:${pl.seq}`);
      const ids = await this.sendPlan(pl, this.cfg.users.filter((u) => this.gorur(u, pl.sahip))); if (!ids.size) this.sent.delete(`p:${pl.seq}`); else this.planMsg.set(pl.seq, ids);
    }
    // the weekly review: one message for all in the morning (retro.oto), or each on its own as it comes
    const retro = this.hub.retroBekleyen?.() ?? [], gorulen = (u?: TelegramUser) => new Set(this.retroListeleri().filter((m) => !u || m.chatId === u.chatId).flatMap((m) => m.gorulen));
    const zamani: string[] = [];
    for (const r of retro) {
      const k = `r:${r.hafta}:${r.n}`;
      if (this.sent.has(k)) continue;
      const an = this.hub.retroTelefonAni?.({ hafta: r.hafta, ts: r.ts ?? 0 });
      if (an !== undefined) {
        if (an <= now) zamani.push(maddeAdi(r)); else next = Math.min(next, an);
        continue;
      }
      if (gorulen().has(maddeAdi(r))) continue;
      this.sent.add(k);
      const ids = await this.sendRetro(r, this.cfg.users.filter((u) => this.gorur(u)));
      if (!ids.size) this.sent.delete(k); else this.retroMsg.set(k, ids);
    }
    for (const u of zamani.length ? [...this.cfg.users] : []) {   // per person: one who asked for it earlier (/retro) has it already
      const var_ = gorulen(u), sonra = this.retroSonra.get(u.chatId) ?? 0;
      if (!this.yonetici(u) || this.unreachable.has(u.chatId) || zamani.every((k) => var_.has(k))) continue;
      if (sonra <= now && await this.sendRetroListe(u) !== null) { this.retroSonra.delete(u.chatId); continue; }
      if (sonra <= now) this.retroSonra.set(u.chatId, now + 60_000);
      next = Math.min(next, this.retroSonra.get(u.chatId)!);
    }
    const live = new Set<string>(), liveD = new Set<string>();
    for (const a of this.hub.approvals()) {
      if (!a.prompt) continue;
      const k = `a:${a.id}:${a.prompt.key}`, dk = `a:${a.id}:${keyHash(a.prompt.key)}`;
      live.add(k);
      liveD.add(dk);
      if (this.sentPrompts.has(k)) { this.sentPrompts.set(k, now); continue; }
      const first = this.firstSeen.get(k) ?? now;
      this.firstSeen.set(k, first);
      if (now - first < delay) { next = Math.min(next, first + delay); continue; }
      this.sentPrompts.set(k, now);
      const ids = await this.sendApproval(a, this.gorenler(a.id));
      if (!ids.size) this.sentPrompts.delete(k); else this.approvalMsg.set(dk, ids);
    }
    for (const k of this.firstSeen.keys()) if (!live.has(k)) this.firstSeen.delete(k);
    for (const dk of [...this.approvalMsg.keys()]) if (!liveD.has(dk) && !this.decided.has(dk)) void this.close(this.approvalMsg, dk, null);
    // a question answered and gone for a while may come back as a new one (same command asked again later)
    for (const [k, t] of this.sentPrompts) if (!live.has(k) && now - t > 60_000) this.sentPrompts.delete(k);
    for (const a of this.hub.list?.() ?? []) {
      const prev = this.status.get(a.id);
      this.status.set(a.id, a.status);
      if (a.status === 'limited') {
        if (!this.sent.has(`l:${a.id}`)) { this.sent.add(`l:${a.id}`); void this.say(`⛽ ${a.id} kullanım limitine takıldı`, undefined, this.gorenler(a.id)); }
      } else this.sent.delete(`l:${a.id}`);
      if (a.role !== 'worker') continue;
      if (a.status === 'working') { this.idleSince.delete(a.id); this.sent.delete(`d:${a.id}`); continue; }
      if (a.status !== 'idle') { this.idleSince.delete(a.id); continue; }
      if (prev === 'working') this.idleSince.set(a.id, now);
      const since = this.idleSince.get(a.id);
      if (since === undefined || this.sent.has(`d:${a.id}`)) continue;
      if (now - since < delay) { next = Math.min(next, since + delay); continue; }
      this.sent.add(`d:${a.id}`);
      this.idleSince.delete(a.id);
      void this.say(`✔ ${a.id} bitti${a.task ? `: ${a.task}` : ''}`, undefined, this.gorenler(a.id));
    }
    if (next < Infinity) this.wakeAt(next);
  }

  // Buttons go only to users who may decide (approvers absent: everyone, as before). The gate's owner, if not one of
  // them, gets the same text without buttons and who is awaited; anyone else hears nothing unless they asked (/onaylar:
  // `to` given). The command is shown in full (a gate's run is ≤ 3500 chars); only the detail is cut to fit.
  private async sendGate(g: GateView, to?: TelegramUser[]): Promise<Group> {
    const badge = g.cls && g.cls !== 'normal' ? ` [${g.cls}]` : '';
    // the command (<pre>) before anything the requester wrote: a title can't reach it (say, a PEM start redaction masks
    // to the end: each part is redacted on its own); the requester's detail is folded.
    const pre = g.run?.length ? runLine(g.run) : undefined;
    const title = `⛔ gate #${g.seq} · ${g.from}${badge}`;
    const room = Math.min(1000, GATE_MAX - title.length - (pre?.length ?? 0) - g.title.length - 200);
    const detail = g.detail.trim() && room > 0 ? cutText(g.detail.trim(), room) : undefined;
    const doc = (extra = ''): TgDoc => ({ title, ...(pre ? { preLabel: 'Çalışacak komut:', pre } : {}), body: g.title + extra, ...(detail ? { detail } : {}) });
    const buttons = [[{ text: '✅ Onayla', data: `g:${g.seq}:yes` }, { text: '❌ Reddet', data: `g:${g.seq}:no` }]];
    if (!g.approvers) return this.say(doc(), buttons, to, GATE_MAX);
    const rolOf = (u: TelegramUser) => (typeof u.rol === 'string' && TG_ROL_RE.test(u.rol) ? u.rol : undefined);
    const may = (u: TelegramUser) => { const r = rolOf(u); return !!r && g.approvers!.includes(r); };
    const names = this.cfg.users.filter(may).map((u) => u.ad);
    const wait = `\n${names.length ? names.join(', ') : 'onaylayabilen kimse yok;'} onayı bekleniyor`;
    const ids: Group = new Map();
    for (const u of [...(to ?? this.cfg.users)]) {
      if (!may(u) && !to && u.ad !== g.owner) continue;
      const id = may(u) ? await this.sendTo(u, doc(), buttons, true, GATE_MAX) : await this.sendTo(u, doc(wait), undefined, true, GATE_MAX);
      if (id !== null) ids.set(u.chatId, id);
    }
    return ids;
  }

  // The raw proposal, everything that would be applied.
  private retroDoc(r: RetroView): TgDoc {
    const ek = r.tur === 'skill' && r.ad ? ` [${r.ad}]` : r.tur === 'config' && r.anahtar ? ` [${r.anahtar}]` : '';
    const mac = RETRO_MAC.has(r.tur);
    // the same fields the TUI's confirm box shows for an outside retro_karar (hub describeRequest): cwd/profil too
    const yer = [r.cwd ? `cwd: ${r.cwd}` : '', r.profile ? `profil: ${r.profile}` : ''].filter(Boolean).join(' · ');
    const body = `${r.tur}${ek}: ${r.baslik}${yer ? `\n${yer}` : ''}\n${r.gerekce}\n\n${r.icerik}${mac ? `\n\n(${r.tur} önerisi yalnız Mac'ten: coban retro karar ${r.n} evet|hayir)` : ''}`;
    return { title: `🔁 retro önerisi #${r.n} (${r.hafta})`, body };
  }

  private sendRetro(r: RetroView, to?: TelegramUser[]) {
    const { doc, buttons } = this.retroTekli((this.hub.retroBul?.(r.hafta, r.n) ?? r) as Bekleyen);   // as it is on disk now: what iz is made from
    return this.say(doc, buttons, to);
  }
  private retroTekli(x: Bekleyen) { return retroTek({ ad: maddeAdi(x), x, iz: this.hub.retroIz?.(x) }, this.retroDoc(x), MAX_OUT); }
  private retroAyrintiGonder(u: TelegramUser, x: Bekleyen) {
    const { doc, buttons } = retroAyrinti({ ad: maddeAdi(x), x, iz: this.hub.retroIz?.(x) }, NOTIFY_MAX);
    return this.sendTo(u, doc, buttons, true, NOTIFY_MAX);
  }

  // ── the weekly list: one message with every pending proposal, rewritten from the files after each decision ──
  private yonetici(u: TelegramUser): boolean { return this.gorur(u) && (this.hub.telefonYonetici?.(u.ad) ?? true); }
  // Who may open and decide one proposal: with retro.oto the managers, without it everyone who gets its message.
  private retroKarisir(u: TelegramUser, hafta: string): boolean { return this.hub.retroTelefonAni?.({ hafta, ts: 0 }) === undefined ? this.gorur(u) : this.yonetici(u); }
  private retroListeleri(): RetroMesaj[] { return (this.retroList ??= retroMesajlar()); }
  private retroYaz() { try { retroMesajlarYaz(this.retroListeleri()); } catch (e) { this.emit('sendError', e); } }   // in memory it still holds
  private retroMaddeler(m: Pick<RetroMesaj, 'maddeler'>) {
    return m.maddeler.map((ad) => { const i = ad.indexOf(':'); const x = this.hub.retroBul?.(ad.slice(0, i), Number(ad.slice(i + 1))); return { ad, x, iz: x && this.hub.retroIz?.(x) }; });
  }
  private retroGorunum(m: Pick<RetroMesaj, 'maddeler' | 'gorulen' | 'sinir'>): RetroGorunum {
    return retroListe(this.retroMaddeler(m), m.gorulen.length - m.maddeler.length, m.sinir);
  }
  // The longest cut of the texts with which the list is one message.
  private retroSigan(m: Pick<RetroMesaj, 'maddeler' | 'gorulen'>): number | undefined { return SINIRLAR.find((sinir) => this.retroGorunum({ ...m, sinir }).parca === 1); }

  // The newest ones, as many as fit in one Telegram message (it is edited later: never split). false: nothing pending;
  // null: could not be sent.
  private async sendRetroListe(u: TelegramUser): Promise<boolean | null> {
    const gorulen = (this.hub.retroBekleyen?.() ?? []).map(maddeAdi);
    if (!gorulen.length) return false;
    let m = { maddeler: gorulen.slice(-LISTE_MAX), gorulen, sinir: SINIRLAR[0] };
    for (;; m = { ...m, maddeler: m.maddeler.slice(1) }) {   // all of them with their texts cut shorter, before leaving one out
      const sinir = this.retroSigan(m);
      if (sinir !== undefined || m.maddeler.length === 1) { m.sinir = sinir ?? SINIRLAR.at(-1)!; break; }
    }
    const g = this.retroGorunum(m);
    const id = await this.sendTo(u, g.doc, g.buttons, true, NOTIFY_MAX);
    if (id === null) return null;
    this.retroList = [...this.retroListeleri(), { chatId: u.chatId, id, ...m, iz: g.iz }].slice(-40);
    this.retroYaz();
    await this.retroTazele();   // decided while it was on its way
    return true;
  }

  // Every list on a phone that no longer says what the files say is rewritten.
  private retroTazele(): Promise<void> {
    return (this.retroSira = this.retroSira.then(async () => {
      let degisti = false;
      for (const m of this.retroListeleri()) {
        const u = this.cfg.users.find((x) => x.chatId === m.chatId);
        if (!u || this.retroGorunum(m).iz === m.iz) continue;
        const sinir = this.retroSigan(m) ?? SINIRLAR.at(-1)!, g = this.retroGorunum({ ...m, sinir });
        const duzelt = async (doc: TgDoc, buttons: TgButton[][]) => {
          const [c] = renderTg(doc);
          try { await this.api.edit(m.chatId, m.id, c.html, true, true, buttons); }
          catch (e: any) { if (!PARSE_ERR.test(String(e?.message ?? e))) throw e; await this.api.edit(m.chatId, m.id, c.plain, true, false, buttons); }
        };
        try {
          if (g.parca === 1) await duzelt(g.doc, g.buttons);
          else {   // it no longer fits in one message: all of it again below, the old one only points there
            const id = await this.sendTo(u, g.doc, g.buttons, true, NOTIFY_MAX);
            if (id === null) continue;
            const eski = m.id;
            m.id = id;
            try { await this.api.edit(m.chatId, eski, '⏹ liste değişti; güncel hali aşağıda', true); } catch (e) { this.emit('sendError', e); }
          }
        } catch (e: any) { if (!/not modified|message to edit not found/i.test(String(e?.message ?? e))) { this.emit('sendError', e); continue; } }   // tried again at the next change
        m.sinir = sinir;
        m.iz = g.iz;
        degisti = true;
      }
      if (degisti) this.retroYaz();
    }).catch(() => {}));
  }

  // A press on a list: R:<hafta>:<n>:ok|no:<iz>, R:<hafta>:<n>:ay, or R:hepsi:<iz> (every proposal of that very message
  // whose whole text it shows and the phone may decide); D:<hafta>:<n>:ok|no:<iz> under one proposal in full. iz is the
  // digest of what was shown: anything else now is not applied but shown again.
  private async onRetro(user: TelegramUser, cb: NonNullable<TgUpdate['callback']>, parts: string[]) {
    const tekli = parts[0] === 'D';
    if (!(tekli ? this.retroKarisir(user, parts[1]) : this.yonetici(user))) return this.reply(cb.id, 'haftalık değerlendirme yalnız yöneticinin');
    const hepsi = !tekli && parts[1] === 'hepsi', is = hepsi ? 'ok' : parts[3], iz = hepsi ? parts[2] : parts[4];
    if (is !== 'ok' && is !== 'no' && (is !== 'ay' || tekli)) return this.reply(cb.id, 'bilinmeyen buton');
    const m = this.retroListeleri().find((x) => x.chatId === user.chatId && x.id === cb.messageId);
    if (!tekli && !m) return this.reply(cb.id, `${STALE}; güncel liste için /retro`);
    const ad = `${parts[1]}:${parts[2]}`, maddeler = this.retroMaddeler(tekli ? { maddeler: [ad] } : m!);
    const g = m && !tekli ? this.retroGorunum(m) : undefined, onayli = new Set(g?.hepsi.map((y) => y.ad));   // approvable from the list: shown word for word
    const secilen = hepsi ? maddeler.filter((y) => onayli.has(y.ad)) : maddeler.filter((y) => y.ad === ad), ilk = secilen[0]?.x;
    if (is === 'ay') {
      if (!ilk) return this.reply(cb.id, STALE);
      await this.reply(cb.id, `${maddeler.findIndex((y) => y.ad === ad) + 1}. önerinin tamamı`);
      await this.retroAyrintiGonder(user, ilk);
      return;
    }
    if (!hepsi && ilk && !ilk.karar) {
      if (RETRO_MAC.has(ilk.tur) || !telefondan(ilk)) return this.reply(cb.id, 'bu öneri yalnız bilgisayardan onaylanır ya da reddedilir');
      if (iz !== secilen[0].iz) {
        await this.reply(cb.id, `⚠️ ${DEGISTI}; güncel hali gösteriliyor`);
        if (tekli) { await this.edit(user.chatId, cb.messageId, '⏹ öneri değişti; güncel hali aşağıda'); await this.retroAyrintiGonder(user, ilk); }
        return this.retroTazele();
      }
      if (tekli && is === 'ok' && !retroAyrinti({ ad, x: ilk, iz }, NOTIFY_MAX).buttons) return this.reply(cb.id, 'metin telefonda birebir gösterilemiyor; yalnız bilgisayardan');
      if (!tekli && is === 'ok' && !onayli.has(ad)) return this.reply(cb.id, 'metin burada kesik; onaylamak için önce Ayrıntı\'yı aç');
    }
    // the phone must be showing the list as it is now (its last edit may have failed)
    if ((hepsi && iz !== hepsiIz(secilen)) || (g && is === 'ok' && (hepsi || !ilk?.karar) && ilk && g.iz !== m!.iz)) { await this.reply(cb.id, '⚠️ liste değişmiş; karar uygulanmadı, güncel hali gösteriliyor'); return this.retroTazele(); }
    const ok = is === 'ok', hata: string[] = [];
    let n = 0, once: { ad: string; ok: boolean } | undefined;
    for (const { ad, x, iz } of secilen) {
      const dk = `r:${ad}`;
      if (!x || x.karar || this.decided.has(dk)) { once ??= this.decided.get(dk); continue; }
      this.remember(dk, { ad: user.ad, ok });   // claimed before the hub is asked, like decide()
      try { await this.call('retro_karar', { hafta: x.hafta, n: x.n, karar: ok ? 'evet' : 'hayir', iz, by: `telegram:${user.ad}` }, user); n++; await this.close(this.retroMsg, dk, ok, user); }
      catch (e: any) { this.decided.delete(dk); hata.push(`${maddeler.findIndex((y) => y.ad === ad) + 1}: ${e?.message ?? e}`); }
    }
    await this.reply(cb.id, hata.length ? `⚠️ ${n ? `${n} öneri onaylandı; ` : ''}${hata.join(' · ')}` : !n ? `${STALE}${once ? ` — ${once.ad} ${verb(once.ok)}` : ''}` : hepsi ? `✅ ${n} öneri onaylandı` : ok ? '✅ onaylandı' : '❌ reddedildi');
    if (tekli && !hata.length) await this.edit(user.chatId, cb.messageId, n ? this.tail(ok, user, user.chatId) : `⏹ ${STALE}`);
    await this.retroTazele();
  }

  private sendPlan(pl: BridgePlan, to?: TelegramUser[]) {
    let sum: string;
    try { sum = planSummary(pl as any, pl.warnings ?? []); } catch { sum = pl.title; }
    return this.say({ title: `📋 plan onay bekliyor${pl.from ? ` (${pl.from})` : ''}`, body: sum }, [[{ text: '✅ Onayla', data: `p:${pl.seq}:ok` }, { text: '❌ Reddet', data: `p:${pl.seq}:no` }]], to);
  }

  private sendApproval(a: { id: string; title: string; prompt: Prompt | null }, to?: TelegramUser[]) {
    const p = a.prompt!;
    const h = keyHash(p.key);
    // the question stays in sight: a long prompt body is folded instead of pushing it below the fold
    const body = p.body.join('\n').replace(/\n{2,}/g, '\n').trim();
    const long = body.split('\n').length > 8;
    // a CLI's own choice dialog (no permission question): its own options, never a yes/no guess onto them
    const perm = isPermission(p);
    const txt: TgDoc = { title: perm ? `🔐 ${a.id} (${a.title}) izin istiyor` : `❓ ${a.id} (${a.title}) seçim bekliyor`, body: [p.title, long ? '' : body, p.question].filter((x) => x.trim()).join('\n'), ...(long ? { detail: body } : {}) };
    const yes = p.options.findIndex((o) => /^(yes|evet|trust|allow|approve|continue|proceed|accept|run|izin ver|İzin ver|devam)\b/i.test(o.label) && !/always|auto mode|bypass|yes,? and/i.test(o.label));
    const no = p.options.findIndex((o) => /^(no|hayır|Hayır|back|cancel|deny|reject|iptal|İptal)\b/i.test(o.label));
    const buttons: TgButton[][] = p.kind === 'yn' || (perm && (yes >= 0 || no >= 0))
      ? [[{ text: '✅ Evet', data: `a:${a.id}:${h}:yes` }, { text: '❌ Hayır', data: `a:${a.id}:${h}:no` }]]
      : [p.options.map((o, i) => ({ text: cutText(clip(o.label), 60), data: `a:${a.id}:${h}:${i}` })).filter((_, i) => !/always|auto mode|bypass|yes,? and/i.test(p.options[i].label))];
    return this.say(txt, buttons, to);
  }

  // To every user (or `to`), one after the other; one chat failing never stops the rest. Returns the copies sent.
  private async say(text: string | TgDoc, buttons?: TgButton[][], to: readonly TelegramUser[] = this.cfg.users, max = MAX_OUT): Promise<Group> {
    const ids: Group = new Map();
    for (const u of [...to]) { const id = await this.sendTo(u, text, buttons, true, max); if (id !== null) ids.set(u.chatId, id); }
    return ids;
  }

  // Everything that goes to a phone passes here: redacted, cut, failures swallowed (null). A chat refusing for good
  // is reported to the others once (until it takes a message again); the report itself never triggers another.
  // Sent as HTML, one message or (over Telegram's limit) several with the buttons on the last, whose id is returned.
  // Telegram refusing the HTML (400 can't parse entities) gets the same message as plain text: nothing is lost.
  // Files the hub checked (src/tgfile.ts), each read again right before it goes (readSendFile). Photos: one → sendPhoto,
  // more → one album; documents likewise; the caption goes with the first send. A failure tells that person in one
  // line (the file's base name, never its path).
  async sendFiles(u: TelegramUser, files: readonly SendFile[], caption: string): Promise<boolean> {
    try {
      const { sendPhoto, sendDocument, sendMediaGroup } = this.api;
      if (!sendPhoto || !sendDocument || !sendMediaGroup) throw new Error('telegram: dosya gönderme yok');
      const deny = [secretsDir()];
      const load = (f: SendFile): TgUpload => ({ name: f.name, data: readSendFile(f, deny), mime: mimeOf(f.name) });
      let cap: string | undefined = caption;
      for (const kind of ['photo', 'document'] as const) {
        const some = files.filter((f) => f.kind === kind);
        if (!some.length) continue;
        const ups = some.map(load);
        if (ups.length === 1) await (kind === 'photo' ? sendPhoto : sendDocument).call(this.api, u.chatId, ups[0], cap);
        else await sendMediaGroup.call(this.api, u.chatId, kind, ups, cap);
        cap = undefined;
      }
      this.unreachable.delete(u.chatId);
      return true;
    } catch (e: any) {
      this.emit('sendError', e);
      const why = String(e?.message ?? e).split('\n')[0].slice(0, 200);
      await this.sendTo(u, `⚠️ dosya gönderilemedi: ${why}`, undefined, false);
      return false;
    }
  }

  async sendTo(u: TelegramUser, text: string | TgDoc, buttons?: TgButton[][], warn = true, max = MAX_OUT): Promise<number | null> {
    const d = docOf(text);
    const doc: TgDoc = { ...d, title: redact(d.title) };
    for (const k of ['pre', 'body', 'detail'] as const) if (d[k] !== undefined) doc[k] = redact(d[k]!);
    try {
      const chunks = renderTg(doc, { max });
      let id = 0, last: Sent = { text: '', plain: '', html: true };
      for (const [i, c] of chunks.entries()) {
        const b = i === chunks.length - 1 ? buttons : undefined;
        try { id = await this.api.send(u.chatId, c.html, b, true); last = { text: c.html, plain: c.plain, html: true }; }
        catch (e: any) {
          if (!PARSE_ERR.test(String(e?.message ?? e))) throw e;
          id = await this.api.send(u.chatId, c.plain, b); last = { text: c.plain, plain: c.plain, html: false };
        }
      }
      this.unreachable.delete(u.chatId);
      this.texts.set(`${u.chatId}:${id}`, last);
      if (this.texts.size > 300 * Math.max(1, this.cfg.users.length)) this.texts.delete(this.texts.keys().next().value!);
      return id;
    } catch (e: any) {
      this.emit('sendError', e);
      if (warn && PERMANENT.test(String(e?.message ?? e)) && !this.unreachable.has(u.chatId)) {
        this.unreachable.add(u.chatId);
        const note = `⚠️ ${ek(u.ad, 'e')} ulaşılamıyor (bot engellenmiş ya da sohbet kapanmış); bildirimler ona gitmiyor`;
        for (const o of [...this.cfg.users]) if (o.chatId !== u.chatId) await this.sendTo(o, note, undefined, false);
      }
      return null;
    }
  }

  private hhmm() { return new Date(this.now()).toTimeString().slice(0, 5); }

  // Appends the outcome to one message and removes its buttons; a message already closed is left alone.
  private async edit(chatId: number, messageId: number, tail: string) {
    const k = `${chatId}:${messageId}`;
    const orig = this.texts.get(k);
    if (orig === undefined) return;
    this.texts.delete(k);
    try {
      if (!orig.html) return await this.api.edit(chatId, messageId, `${orig.plain}\n— ${tail}`, true);
      try { await this.api.edit(chatId, messageId, `${orig.text}\n— ${esc(tail)}`, true, true); }
      catch (e: any) { if (PARSE_ERR.test(String(e?.message ?? e))) await this.api.edit(chatId, messageId, `${orig.plain}\n— ${tail}`, true); }
    } catch {}
  }

  // A notice is over: every copy says how. `by` = the user who decided from the phone (absent = the Mac).
  private async close<K>(map: Map<K, Group>, key: K, ok: Outcome, by?: TelegramUser) {
    const ids = map.get(key);
    if (!ids) return;
    map.delete(key);
    for (const [chatId, id] of ids) await this.edit(chatId, id, this.tail(ok, by, chatId));
  }

  private tail(ok: Outcome, by: TelegramUser | undefined, chatId: number): string {
    if (ok === 'timeout') return '⌛ zaman aşımı';
    if (ok === null) return `⏹ ${STALE}`;
    if (!by) return `${ok ? '✅ onaylandı' : '❌ reddedildi'} (Mac) ${this.hhmm()}`;
    if (by.chatId === chatId) return `${ok ? '✅ onaylandı' : '❌ reddedildi'} (telefon) ${this.hhmm()}`;
    return `${ok ? '✅' : '❌'} ${by.ad} ${verb(ok)} ${this.hhmm()}`;
  }

  private remember(dk: string, d: { ad: string; ok: boolean }) {
    this.decided.set(dk, d);
    if (this.decided.size > 500) this.decided.delete(this.decided.keys().next().value!);
  }

  private async reply(callbackId: string, text: string) {
    try { await this.api.answer(callbackId, clip(redact(text))); } catch {}
  }

  // The phone's only way into the hub.
  // user: who asks; the hub then serves only what is theirs.
  async call(method: string, p: any = {}, user?: TelegramUser): Promise<any> {
    if (!phoneAllowed(method, p)) throw new Error(`${method}: telefondan izin verilmiyor`);
    if (user && this.hub.telefon) return this.hub.telefon(user.ad, method, p);
    return this.hub.handle('user', method, p);
  }

  // Who wrote: a listed user in their own private chat, or nobody.
  private who(u: TgUpdate): TelegramUser | undefined {
    if (u.chatType !== 'private' || u.fromId !== u.chatId) return undefined;
    return this.cfg.users.find((x) => x.chatId === u.chatId);
  }

  async onUpdate(u: TgUpdate): Promise<void> {
    if (u.text === undefined && !u.callback && !u.file) return;
    const user = this.who(u);
    if (!user) {
      this.emit('rejected', { chatId: u.chatId, kind: u.callback ? 'callback' : 'message' });
      try { this.hub.record?.({ ts: this.now(), kind: 'event', id: 'telegram_rejected', text: `telegram_rejected: chat ${u.chatId} (${u.chatType ?? '?'}, ${u.callback ? 'buton' : 'mesaj'})` }); } catch {}
      if (!this.unknownChats.has(u.chatId)) {
        this.unknownChats.add(u.chatId);
        if (this.unknownChats.size > 1000) this.unknownChats.delete(this.unknownChats.values().next().value!);
        await this.say(`⚠️ tanımadığım biri bota yazdı (sohbet ${u.chatId}), yok saydım`);
      }
      return;
    }
    this.lastUserActivityAt = this.now();
    if (u.callback) return this.onButton(user, u.callback);
    if (u.file) return this.onFile(user, u, u.file);
    return this.onText(user, u.text!);
  }

  private async onButton(user: TelegramUser, cb: NonNullable<TgUpdate['callback']>) {
    const parts = cb.data.split(':');
    const by = `telegram:${user.ad}`;
    const stale = async (dk: string) => {
      const d = this.decided.get(dk);
      if (d) return this.reply(cb.id, `${STALE} — ${d.ad} ${verb(d.ok)}`);   // that decision edits (or edited) this copy
      await this.reply(cb.id, STALE);
      await this.edit(user.chatId, cb.messageId, `⏹ ${STALE}`);
    };
    // Claim the decision before awaiting the hub, so a simultaneous press elsewhere finds it taken.
    const decide = async <K>(dk: string, map: Map<K, Group>, key: K, ok: boolean, run: () => Promise<unknown>) => {
      this.remember(dk, { ad: user.ad, ok });
      try { await run(); } catch (e) { this.decided.delete(dk); throw e; }
      await this.reply(cb.id, ok ? '✅ onaylandı' : '❌ reddedildi');
      await this.close(map, key, ok, user);
      await this.edit(user.chatId, cb.messageId, this.tail(ok, user, user.chatId));   // a copy outside the group (older /onaylar)
    };
    try {
      if (parts[0] === 'g' && parts.length === 3 && (parts[2] === 'yes' || parts[2] === 'no')) {
        const seq = Number(parts[1]), dk = `g:${seq}`;
        if (this.decided.has(dk) || !this.hub.gates.list().some((g) => g.seq === seq)) return stale(dk);
        return await decide(dk, this.gateMsg, seq, parts[2] === 'yes', () => this.call('gate_decide', { seq, decision: parts[2], by }));
      }
      if (parts[0] === 'p' && parts.length === 3 && (parts[2] === 'ok' || parts[2] === 'no')) {
        const seq = Number(parts[1]), dk = `p:${seq}`, pl = this.planlar().find((x) => x.seq === seq);
        if (this.decided.has(dk) || !pl) return stale(dk);
        if (!this.gorur(user, pl.sahip)) return this.reply(cb.id, BASKASI);   // an older copy, sent before the work was split
        return await decide(dk, this.planMsg, seq, parts[2] === 'ok', () => this.call(parts[2] === 'ok' ? 'plan_approve' : 'plan_reject', { seq, by }, user));
      }
      if (parts[0] === 'r' && (parts.length === 4 || parts.length === 5) && (parts[3] === 'ok' || parts[3] === 'no' || parts[3] === 'ay')) {
        const hafta = parts[1], n = Number(parts[2]), dk = `r:${hafta}:${n}`;
        const r = this.hub.retroBekleyen?.().find((x) => x.hafta === hafta && x.n === n);
        if (this.decided.has(dk) || !r) return stale(dk);
        if (!this.gorur(user)) return this.reply(cb.id, BASKASI);
        if (!this.retroKarisir(user, hafta)) return this.reply(cb.id, 'haftalık değerlendirme yalnız yöneticinin');   // sent before retro.oto was on
        if (RETRO_MAC.has(r.tur)) return this.reply(cb.id, `${r.tur} önerisi yalnız Mac'ten`);
        const x = (this.hub.retroBul?.(hafta, n) ?? r) as Bekleyen, iz = this.hub.retroIz?.(x);
        if (x.karar) return stale(dk);
        if (parts[3] === 'ay') { await this.reply(cb.id, `#${n} önerisinin tamamı`); await this.retroAyrintiGonder(user, x); return; }
        if (!telefondan(x)) return this.reply(cb.id, 'bu öneri yalnız bilgisayardan onaylanır ya da reddedilir');
        if (!iz || parts[4] !== iz) {   // changed since, or a button from before they carried the digest
          await this.reply(cb.id, parts[4] ? `⚠️ ${DEGISTI}; güncel hali gösteriliyor` : '⚠️ bu mesaj eski; karar uygulanmadı, önerinin tamamı gösteriliyor');
          await this.edit(user.chatId, cb.messageId, '⏹ güncel hali aşağıda');
          await this.retroAyrintiGonder(user, x);
          return;
        }
        if (parts[3] === 'ok' && !this.retroTekli(x).onayli) return this.reply(cb.id, 'metin burada tam görünmüyor; onaylamak için önce Ayrıntı\'yı aç');
        return await decide(dk, this.retroMsg, dk, parts[3] === 'ok', () => this.call('retro_karar', { hafta, n, karar: parts[3] === 'ok' ? 'evet' : 'hayir', iz, by }, user));
      }
      if (parts[0] === 'R' || parts[0] === 'D') return await this.onRetro(user, cb, parts);
      if (parts[0] === 'a' && parts.length >= 4) {
        const choice = parts.at(-1)!, hash = parts.at(-2)!, id = parts.slice(1, -2).join(':');
        const dk = `a:${id}:${hash}`;
        const index = Number(choice);
        const p = this.hub.approvals().find((a) => a.id === id)?.prompt;
        if (this.decided.has(dk) || !p || keyHash(p.key) !== hash) return stale(dk);
        if (!this.gorenler(id).some((x) => x.chatId === user.chatId)) return this.reply(cb.id, BASKASI);
        if (choice !== 'yes' && choice !== 'no') {
          if (!Number.isInteger(index) || index < 0 || index >= p.options.length || /always|auto mode|bypass|yes,? and/i.test(p.options[index].label)) return this.reply(cb.id, 'Bu seçenek telefondan verilemez.');
          return await decide(dk, this.approvalMsg, dk, true, () => this.call('approve_option', { id, index, key: p.key, by }, user));
        }
        return await decide(dk, this.approvalMsg, dk, choice === 'yes', () => this.call('approve', { id, choice, key: p.key, by }, user));
      }
      if (parts[0] === 'c' && parts.length === 3 && (parts[2] === 'ok' || parts[2] === 'no')) return await this.onClear(user, cb, parts[1], parts[2] === 'ok');
      return this.reply(cb.id, 'bilinmeyen buton');
    } catch (e: any) {
      return this.reply(cb.id, `⚠️ ${e?.message ?? e}`);
    }
  }

  // The orchestrator a user's messages go to. kapali: their own one isn't open (the hub keeps what is posted to it, and
  // opens it when they write).
  private orchOf(user: TelegramUser): { id: string; kapali: boolean; kendi?: boolean; hata?: string } { return this.hub.orchestratorOf?.(user.ad) ?? { id: this.hub.orchestratorId, kapali: false }; }

  // What became of a message posted while it was closed (asked after the post).
  private kapaliNot(user: TelegramUser): string {
    const o = this.orchOf(user);
    return o.kapali ? `saklandı: orkestratörün açılamadı${o.hata ? ` (${o.hata})` : ''}; açılınca iletilecek` : 'saklandı: orkestratörün kapalıydı, açıyorum; açılınca iletilecek';
  }

  // That orchestrator's status, or undefined (none open / not listed).
  private async orchStatus(orch: string): Promise<string | undefined> {
    if (!orch) return undefined;
    const all = this.hub.list ? this.hub.list() : ((await this.call('agents')).agents ?? []);
    return all.find((a: any) => a.id === orch)?.status;
  }

  // Why the orchestrator can't be cleared now, or undefined if it can.
  private async clearBlocker(user: TelegramUser): Promise<string | undefined> {
    const o = this.orchOf(user);
    if (o.kapali) return 'kendi orkestratörün açık değil';   // never the main one's memory instead
    if (!o.id) return 'orkestratör açık değil';
    const st = await this.orchStatus(o.id);
    if (st === 'working') return 'orkestratör şu an çalışıyor, bitince dene';
    if (!st || !CLEAR_OK.has(st)) return `orkestratör temizlenemez (durum: ${st ?? 'bilinmiyor'})`;
    return undefined;
  }

  private async askClear(user: TelegramUser) {
    const no = await this.clearBlocker(user);
    if (no) { await this.sendTo(user, `⚠️ ${no}`); return; }
    const k = String(++this.clearSeq);
    this.clearAsk.set(k, { chatId: user.chatId, at: this.now() });
    for (const [x, q] of this.clearAsk) if (this.now() - q.at > CLEAR_TTL) this.clearAsk.delete(x);
    await this.sendTo(user, CLEAR_ASK, [[{ text: '🧹 Evet, temizle', data: `c:${k}:ok` }, { text: '✖ Vazgeç', data: `c:${k}:no` }]]);
  }

  // A press on a /temizle question: only its asker, only once, only before it expires; the status is checked again.
  private async onClear(user: TelegramUser, cb: NonNullable<TgUpdate['callback']>, k: string, ok: boolean) {
    const q = this.clearAsk.get(k);
    if (!q || q.chatId !== user.chatId || this.now() - q.at > CLEAR_TTL) {
      await this.reply(cb.id, STALE);
      await this.edit(user.chatId, cb.messageId, `⏹ ${STALE}`);
      return;
    }
    this.clearAsk.delete(k);
    if (!ok) { await this.reply(cb.id, 'vazgeçildi'); await this.edit(user.chatId, cb.messageId, '✖ vazgeçildi'); return; }
    const no = await this.clearBlocker(user);
    if (no) { await this.reply(cb.id, no); await this.edit(user.chatId, cb.messageId, `⚠️ ${no}; temizlenmedi`); return; }
    const { id: orch, kapali } = this.orchOf(user);   // again: it may have closed during the check
    if (kapali) { await this.reply(cb.id, 'kendi orkestratörün açık değil'); return; }
    await this.call('post', { to: orch, text: '/clear' });
    try { this.hub.record?.({ ts: this.now(), kind: 'event', id: 'telegram_temizle', text: `telegram_temizle: ${orch} /clear — telegram:${user.ad}`, by: `telegram:${user.ad}` }); } catch {}
    await this.reply(cb.id, '✓ temizlendi');
    await this.edit(user.chatId, cb.messageId, `✓ ${user.ad} onayladı ${this.hhmm()}`);
    await this.sendTo(user, '✓ orkestratör temizlendi');
  }

  // A photo or document: saved for the orchestrator, then posted as "[ad] <caption> (görsel|dosya: <path>)".
  private async onFile(user: TelegramUser, u: TgUpdate, f: TgFile) {
    const answer = (s: string) => this.sendTo(user, s);
    const { id: orch, kapali, kendi } = this.orchOf(user);
    if (!orch) { await answer('orkestratör açık değil; dosya iletilmedi — Çoban ekranında orkestratörü başlat (Enter)'); return; }
    if (!fileOk(f)) { await answer('⚠️ bu dosya türü alınmıyor (yalnız görsel, PDF, metin)'); return; }
    if ((f.size ?? 0) > FILE_MAX) { await answer(`⚠️ dosya çok büyük (en çok ${FILE_MAX / 1024 / 1024} MB)`); return; }
    if (!this.api.fetchFile) { await answer('⚠️ dosya alınamıyor'); return; }
    try {
      const { path: tgPath, data } = await this.api.fetchFile(f.fileId, FILE_MAX);
      const base = path.resolve(this.cfg.fileDir ?? fileDir());
      const dir = path.join(base, user.ad);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(base, 0o700); fs.chmodSync(dir, 0o700); } catch {}
      const ext = extOf(f.name) || extOf(tgPath) || (f.kind === 'photo' ? 'jpg' : 'bin');
      const file = path.join(dir, `${stamp(this.now())}-${u.id}.${ext}`);
      fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
      if (this.now() - this.prunedAt > 3_600_000) { this.prunedAt = this.now(); pruneFiles(base, this.now()); }
      const image = f.kind === 'photo' || /^image\//i.test(f.mime ?? '');
      const caption = (u.caption ?? '').trim();
      await this.call('post', { to: orch, text: `[${user.ad}] ${caption ? caption + ' ' : ''}(${image ? 'görsel' : 'dosya'}: ${file}${kendi ? ` · almak için: coban dosya ${path.basename(file)}` : ''})` });
      await answer(`📎 ${image ? 'görsel' : 'dosya'} ${kapali ? this.kapaliNot(user) : 'orkestratöre iletildi'}`);
    } catch (e: any) {
      await answer(`⚠️ dosya alınamadı: ${e?.message ?? e}`);
    }
  }

  private async onText(user: TelegramUser, raw: string) {
    const text = raw.trim();
    if (!text) return;
    const answer = (s: string) => this.sendTo(user, s);
    try {
      if (!text.startsWith('/')) {
        const { id: orch, kapali } = this.orchOf(user);
        if (!orch) { await answer('orkestratör açık değil; mesaj iletilmedi — Çoban ekranında orkestratörü başlat (Enter)'); return; }
        // The prefix is always the real sender's; a "[name]" inside the text is only text.
        await this.call('post', { to: orch, text: `[${user.ad}] ${text}` });
        await answer(`📨 ${kapali ? this.kapaliNot(user) : 'orkestratöre iletildi'}`);
        return;
      }
      const [head, ...args] = text.split(/\s+/);
      const cmd = head.replace(/@\w+$/, '').toLowerCase();
      switch (cmd) {
        case '/durum': {
          const r = await this.call('agents', {}, user);
          const lines = (r.agents ?? []).map((a: any) => `${a.role === 'orchestrator' ? '★ ' : ''}${a.id} · ${a.profile} · ${a.status}${a.stuckMin ? ` (takıldı ${a.stuckMin}dk)` : ''}${a.task ? ` — ${a.task}` : ''}`);
          for (const q of r.queued ?? []) lines.push(`⧗ ${q.id} · ${q.profile} · kuyrukta (${(q.after ?? []).join(',')})`);
          await answer(lines.length ? lines.join('\n') : 'açık agent yok');
          return;
        }
        case '/maliyet': {
          const r = await this.call('cost', {}, user);
          let s: string;
          try { s = renderCost(r); } catch { s = JSON.stringify(r); }
          await answer(s);
          return;
        }
        case '/oku': {
          if (!args[0]) { await answer('kullanım: /oku <id>'); return; }
          const r = await this.call('read', { id: args[0], lines: 30 }, user);
          await answer(`📄 ${r.id} (${r.status})\n${r.screen}`);
          return;
        }
        case '/onaylar': {
          const [ap, gs] = await Promise.all([this.call('approvals', {}, user), this.call('gates', {}, user)]);
          const items = (ap.approvals ?? []).filter((a: any) => a.prompt);
          const gates = gs.gates ?? [];
          const planlar = this.planlar().filter((x) => this.gorur(user, x.sahip));
          let retro = this.gorur(user) ? this.hub.retroBekleyen?.() ?? [] : [];
          const liste = retro.some((r) => this.hub.retroTelefonAni?.({ hafta: r.hafta, ts: r.ts ?? 0 }) !== undefined);   // retro.oto: one list, for the managers
          if (liste && !this.yonetici(user)) retro = [];
          if (!items.length && !gates.length && !planlar.length && !retro.length) { await answer('bekleyen onay yok'); return; }
          // the asker's fresh copy joins that notice's copies: a decision edits it like the others
          const join = <K>(map: Map<K, Group>, key: K, ids: Group) => { for (const [c, id] of ids) { const g = map.get(key) ?? new Map(); g.set(c, id); map.set(key, g); } };
          for (const g of gates) join(this.gateMsg, g.seq, await this.sendGate(g, [user]));
          for (const pl of planlar) join(this.planMsg, pl.seq, await this.sendPlan(pl, [user]));
          if (liste && retro.length) await this.sendRetroListe(user);
          else for (const r of retro) join(this.retroMsg, `r:${r.hafta}:${r.n}`, await this.sendRetro(r, [user]));
          for (const a of items) join(this.approvalMsg, `a:${a.id}:${keyHash(a.prompt.key)}`, await this.sendApproval(a, [user]));
          return;
        }
        case '/dur': {
          if (!args[0]) { await answer('kullanım: /dur <id>'); return; }
          const kime = this.gorenler(args[0]);
          await this.call('kill', { id: args[0], by: `telegram:${user.ad}` }, user);
          await this.say(`🛑 ${user.ad} ${ek(args[0], 'i')} durdurdu`, undefined, kime);
          return;
        }
        case '/gece': {
          const is = geceIs(args[0]);
          if (!is || args.length > 1) { await answer('kullanım: /gece [simdi|dur|ac]'); return; }
          const r = await this.call(`gece_${is}`, { by: `telegram:${user.ad}` }, user);
          await answer(`🌙 ${geceCevap(is, r)}`);
          return;
        }
        case '/retro': {
          if (!this.yonetici(user)) { await answer('⚠️ haftalık değerlendirme yalnız yöneticinin'); return; }
          if (!args.length) { if (await this.sendRetroListe(user) === false) await answer('bekleyen öneri yok (yeni değerlendirme için: /retro simdi)'); return; }
          if (args.length > 1 || geceIs(args[0]) !== 'simdi') { await answer('kullanım: /retro [simdi]'); return; }
          const r = await this.call('retro_simdi', { by: `telegram:${user.ad}` }, user);
          await answer(`🔁 haftalık değerlendirme ${r.sirada ? 'sırada: orkestratör boşalınca başlar' : 'başladı'} (${r.hafta}); öneriler hazır olunca gelir. Hiçbiri onayın olmadan uygulanmaz.`);
          return;
        }
        case '/temizle': case '/clear': await this.askClear(user); return;
        case '/start': case '/yardim': case '/yardım': case '/help': await answer(HELP); return;
        default: await answer(`bilinmeyen komut: ${cmd}\n${HELP}`);
      }
    } catch (e: any) {
      await answer(`⚠️ ${e?.message ?? e}`);
    }
  }
}

// ── wiring (cli.ts) ──────────────────────────────────────────────
export const SECRET_NAME = 'coban/telegram-bot';
/** @deprecated old name, kept as an alias of SECRET_NAME */
export const KEYCHAIN_SERVICE = SECRET_NAME;
export type { Exec };

// The bot token from the secret backend (Keychain on macOS, permission-checked file elsewhere, or env); null when
// it isn't there. Never logged, never written anywhere.
export async function readToken(exec?: Exec, env?: NodeJS.ProcessEnv): Promise<string | null> {
  return (await readSecret(SECRET_NAME, { exec, env })).value;
}

// "<backend>: <name>[; reason]" and the command that stores the token, for the feed / CLI line (never the value).
function tokenProblem(why: 'missing' | 'perms' | 'invalid-name', env: NodeJS.ProcessEnv = process.env) {
  const backend = secretBackend(env);
  const where = `${backend}: ${SECRET_NAME}${why === 'missing' ? '' : `; ${whyText(why)}`}`;
  return { where, setup: setupHint(SECRET_NAME, backend, secretsDir(env)) };
}

type Deps = { exec?: Exec; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; signal?: AbortSignal; conflictWaits?: readonly number[] };
// bridge/notifier: the hub's (hub.ts); startTelegram sets bridge while it runs, so notices without a desktop go to it.
type StartHub = BridgeHub & { post(from: string, to: string, text: string): unknown; bridge?: { readonly users: readonly TelegramUser[]; sendTo(u: TelegramUser, text: string | TgDoc): Promise<unknown> } | null; notifier?: (title: string, text: string) => void };

// Starts the bridge when the config has at least one user and the Keychain has the token; else null. Without a
// `telegram` block it does nothing at all (no Keychain read, no network). Problems become one line in the feed.
export async function startTelegram(hub: StartHub, cfg: Config, deps: Deps = {}): Promise<Bridge | null> {
  if (!cfg.telegram) return null;
  const feed = (t: string) => { try { hub.post('coban', 'user', t); } catch {} };
  if (cfg.telegram.enabled === false) { feed('telegram: bu makinede kapalı (config telegram.enabled=false)'); return null; }
  const users = telegramUsers(cfg);
  if (!users.length) { feed('telegram: sohbet bağlı değil — bota bir mesaj at, sonra `coban telegram link`'); return null; }
  const r = await readSecret(SECRET_NAME, { exec: deps.exec, env: deps.env });
  if (r.value === null) { const p = tokenProblem(r.why, deps.env); feed(`telegram: bot token'ı yok (${p.where}); kurulum: ${p.setup}`); return null; }
  const token = r.value;
  let source: ReturnType<typeof telegramSource>;
  try { source = telegramSource(cfg); } catch (e: any) { feed(`telegram: ${e.message}`); return null; }
  const b = new Bridge(hub, { users, notifyDelay: cfg.notifyDelay ?? 20, ...(source ? { source } : {}), ...(deps.conflictWaits ? { conflictWaits: deps.conflictWaits } : {}) }, new TgApi(token, deps.fetchImpl ?? fetch));
  let warned = false;
  b.on('down', (e: Error) => { if (!warned) { warned = true; feed(`telegram'a ulaşılamıyor, arka planda tekrar deneniyor (${e.message})`); } });
  // a failing source restarts again and again: one notice, a summary at most every 10 min, one line when fixed
  const alarm = new SourceAlarm(feed);
  b.on('sourceError', (e: Error) => alarm.error(e.message));
  b.on('sourceHealthy', () => alarm.healthy());
  b.on('conflict', () => {
    const t = 'telegram: bot başka bir yerde dinleniyor (409) — köprü kapatıldı; öteki Çoban\'ı kapatıp yeniden başlat';
    feed(t);
    try { hub.notifier?.('coban', t); } catch {}   // sending still works (only getUpdates conflicts): a headless hub tells the first user
    if (hub.bridge === b) hub.bridge = null;
  });
  const signal = deps.signal ?? new AbortController().signal;
  hub.bridge = b;
  signal.addEventListener('abort', () => { alarm.close(); if (hub.bridge === b) hub.bridge = null; }, { once: true });
  b.start(signal);
  return b;
}

// `coban telegram link/unlink`: the config's users are read and written through io (tests pass a fake one).
export type UsersIo = { ask: (q: string) => Promise<boolean>; out: (s: string) => void; users: () => TelegramUser[]; save: (users: TelegramUser[]) => void };

// `coban telegram link [--ad <ad>] [--rol <rol>]`: finds the private chat that last wrote to the bot and, on a yes, adds
// it to the users as <ad> (the first one without --ad is "sahip"). A chat already in the list given another --ad is
// renamed. --rol is written on the user (their jobs' COBAN_ROL); coban does not interpret it.
export async function linkTelegram(io: UsersIo, deps: Deps = {}, o: { ad?: string; rol?: string } = {}): Promise<number> {
  if (o.ad !== undefined && !TG_AD_RE.test(o.ad)) { io.out(`geçersiz ad: ${JSON.stringify(o.ad)} (küçük harf, rakam ve -; en fazla 20 karakter)`); return 1; }
  if (o.rol !== undefined && !TG_ROL_RE.test(o.rol)) { io.out(`geçersiz rol: ${JSON.stringify(o.rol)} (küçük harf, rakam ve -; en fazla 20 karakter)`); return 1; }
  const r = await readSecret(SECRET_NAME, { exec: deps.exec, env: deps.env });
  if (r.value === null) { const p = tokenProblem(r.why, deps.env); io.out(`Bot token'ı yok (${p.where}). Önce @BotFather ile bot oluştur, token'ı kaydet:\n  ${p.setup}\nsonra bota bir mesaj at ve bu komutu tekrar çalıştır.`); return 1; }
  const token = r.value;
  let ups: TgUpdate[];
  try { ups = await new TgApi(token, deps.fetchImpl ?? fetch).getUpdates(0, 0); }
  catch (e: any) { io.out(`Telegram'a sorulamadı: ${e.message}${/409/.test(e.message) ? ' (coban açıkken bot zaten dinleniyor; önce arayüzü kapat)' : ''}`); return 1; }
  const last = [...ups].reverse().find((u) => u.chatId && u.text !== undefined);
  if (!last) { io.out('Bota gelen mesaj yok. Telegram\'da bota bir mesaj at (ör. /start), sonra tekrar çalıştır.'); return 1; }
  if (last.chatType !== 'private' || last.fromId !== last.chatId) { io.out(`Son mesaj bir grup ya da kanaldan (sohbet ${last.chatId}); yalnız kişinin bota kendi yazdığı özel sohbet bağlanır.`); return 1; }
  const users = io.users().map((u) => ({ ...u }));
  const mine = users.find((u) => u.chatId === last.chatId);
  const preview = redact(last.text ?? '').replace(/\s+/g, ' ').slice(0, 60);
  io.out(`Son mesaj: "${preview}" · sohbet: ${last.chatId}`);
  const ad = o.ad ?? (mine ? mine.ad : users.length ? undefined : 'sahip');
  if (!ad) { io.out('Bağlı kullanıcı var; yenisi için ad ver: coban telegram link --ad <ad>'); return 1; }
  if (mine && mine.ad === ad) {
    if (o.rol === undefined || mine.rol === o.rol) { io.out(`zaten bağlı: ${ad}${mine.rol ? ` (rol ${mine.rol})` : ''}`); return 0; }
    if (!(await io.ask(`"${ad}" kullanıcısının rolü ${mine.rol ? `"${mine.rol}" → ` : ''}"${o.rol}" olsun mu? (y/n) `))) { io.out('vazgeçildi'); return 1; }
    mine.rol = o.rol;
    io.save(users);
    io.out(`rol yazıldı: ${ad} → ${o.rol}. Açık bir coban config'i yeniden okuyunca geçerli olur.`);
    return 0;
  }
  if (users.some((u) => u.ad === ad)) { io.out(`"${ad}" adı başka bir sohbette; önce: coban telegram unlink ${ad}`); return 1; }
  const q = mine
    ? `Bu sohbet (${mine.ad}) "${ad}" olarak yeniden adlandırılsın mı? (y/n) `
    : `Bu sohbet "${ad}" olarak coban'a bağlansın mı? Diğer kullanıcılarla aynı yetkiyle onay verebilir. (y/n) `;
  if (!(await io.ask(q))) { io.out('vazgeçildi'); return 1; }
  if (mine) { mine.ad = ad; if (o.rol !== undefined) mine.rol = o.rol; }
  else users.push({ ad, chatId: last.chatId, ...(o.rol !== undefined ? { rol: o.rol } : {}) });
  io.save(users);
  io.out(`${mine ? 'yeniden adlandırıldı' : 'bağlandı'}: ${ad} (sohbet …${String(last.chatId).slice(-4)}). Açık bir coban config'i yeniden okuyunca geçerli olur; Telegram hesabında iki adımlı doğrulama açık olsun.`);
  return 0;
}

// `coban telegram unlink <ad>`: removes a user, on a yes.
export async function unlinkTelegram(io: UsersIo, ad: string): Promise<number> {
  const users = io.users();
  if (!users.some((u) => u.ad === ad)) { io.out(`bağlı değil: ${ad}${users.length ? ` (bağlılar: ${users.map((u) => u.ad).join(', ')})` : ''}`); return 1; }
  if (!(await io.ask(`"${ad}" telefon köprüsünden çıkarılsın mı? (y/n) `))) { io.out('vazgeçildi'); return 1; }
  io.save(users.filter((u) => u.ad !== ad));
  io.out(`çıkarıldı: ${ad}`);
  return 0;
}

// `coban telegram list`: names and the last 4 digits of each chat id.
export function telegramList(users: TelegramUser[]): string {
  return users.length ? users.map((u) => `${u.ad} · …${String(u.chatId).slice(-4)}`).join('\n') : 'bağlı kullanıcı yok (coban telegram link)';
}
