// Phone bridge: coban's approvals and events go to one Telegram chat; buttons and commands from that chat come back.
// Runs in the hub's process (cli.ts starts it after hub.listen()). Outbound: the hub's events trigger a sync that sends
// each open gate, pending plan and waiting permission prompt once. Inbound: everything goes through hub.handle('user', …)
// but only for the methods in PHONE_ALLOWED (never rule_add/rule_rm/agent_token, never "always": those widen
// permissions and stay at the Mac). Only cfg.chatId is listened to. Every text sent is redacted and cut at 1500 chars.
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { redact } from './redact.ts';
import { execFile } from 'node:child_process';
import { pollLoop, TgApi, type TgButton, type TgUpdate } from './telegram-api.ts';
import { planSummary } from './plan.ts';
import { renderCost } from './usage.ts';
import type { Prompt } from './prompt.ts';
import type { HistoryEntry } from './history.ts';
import type { Config } from './config.ts';

export const PHONE_ALLOWED = new Set(['gate_decide', 'approve', 'approve_option', 'plan_approve', 'plan_reject', 'post', 'read', 'agents', 'cost', 'kill', 'gates', 'approvals', 'plan_show']);

export function phoneAllowed(method: string, p: any): boolean {
  if (!PHONE_ALLOWED.has(method)) return false;
  if (method === 'approve') return p?.choice === 'yes' || p?.choice === 'no';
  if (method === 'approve_option') return Number.isInteger(p?.index) && p.index >= 0 && typeof p?.key === 'string';
  return true;
}

export type BridgeHub = EventEmitter & {
  approvals(): { id: string; profile: string; title: string; prompt: Prompt | null }[];
  handle(caller: string, method: string, p: any): Promise<unknown>;
  gates: { list(): { seq: number; from: string; title: string; detail: string }[] };
  plan?: { seq: number; title: string; nodes: any[]; warnings?: string[]; from?: string };
  orchestratorId: string;
  list?(): { id: string; role: string; status: string; task?: string }[];
  record?(e: HistoryEntry): void;
};
export type BridgeCfg = { chatId: number; notifyDelay: number };
type Api = Pick<TgApi, 'send' | 'edit' | 'answer' | 'getUpdates'>;

const MAX_OUT = 1500;
const STALE = 'artık geçerli değil';
const keyHash = (k: string) => createHash('sha1').update(k).digest('hex').slice(0, 8);
const clip = (s: string) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT - 1) + '…' : s);
const HELP = 'Komutlar: /durum · /maliyet · /oku <id> · /onaylar · /dur <id>\n/ ile başlamayan mesaj orkestratöre gider.';

export class Bridge extends EventEmitter {
  private hub: BridgeHub;
  private cfg: BridgeCfg;
  private api: Api;
  private now: () => number;
  private sent = new Set<string>();                 // g:<seq>, p:<seq>, m:<msg id>, l:<agent>, d:<agent>
  private sentPrompts = new Map<string, number>();  // a:<agent>:<key> → last time it was on screen
  private firstSeen = new Map<string, number>();    // a:<agent>:<key> → first time it was seen (notifyDelay)
  private texts = new Map<number, string>();        // telegram message id → the text sent (to append the decision)
  private gateMsg = new Map<number, number>();      // gate seq → telegram message id
  private planMsg = new Map<number, number>();
  private approvalMsg = new Map<string, number>();
  private decidedHere = new Set<number>();          // gate seqs decided from the phone
  private planDecidedHere = new Set<number>();
  private approvalDecidedHere = new Set<string>();
  private status = new Map<string, string>();
  private idleSince = new Map<string, number>();
  private running?: Promise<void>;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt = Infinity;
  private unsubs: (() => void)[] = [];

  constructor(hub: BridgeHub, cfg: BridgeCfg, api: Api, now: () => number = Date.now) {
    super();
    this.hub = hub;
    this.cfg = cfg;
    this.api = api;
    this.now = now;
  }

  // Listen to the hub and poll Telegram until `signal` aborts. Never throws: Telegram being away only delays messages.
  start(signal: AbortSignal) {
    this.attach();
    this.kick();
    signal.addEventListener('abort', () => this.detach(), { once: true });
    void pollLoop(this.api, (u) => this.onUpdate(u), signal, undefined, (e, n) => { if (n === 1) this.emit('down', e); }, { skipBacklog: true });
  }

  attach() {
    const on = (ev: string, fn: (...a: any[]) => void) => { this.hub.on(ev, fn); this.unsubs.push(() => this.hub.off(ev, fn)); };
    on('change', () => this.kick());
    on('plan', (e: any) => {
      if (e?.kind === 'approved' || e?.kind === 'rejected') {
        for (const [seq, id] of this.planMsg) if (!this.planDecidedHere.has(seq)) { void this.mark(id, e.kind === 'approved', ' (Mac)'); this.planMsg.delete(seq); }
      }
      this.kick();
    });
    on('gate', (e: any) => {
      if (this.gateMsg.has(e?.seq)) {
        const id = this.gateMsg.get(e.seq)!;
        if (e.kind === 'yes' || e.kind === 'no') { if (!this.decidedHere.has(e.seq)) void this.mark(id, e.kind === 'yes', ' (Mac)'); }
        else if (e.kind === 'timeout') void this.mark(id, 'timeout');
        else if (e.kind === 'withdrawn') void this.mark(id, null);
      }
      this.kick();
    });
    on('stuck', (e: any) => { void this.say(`⏳ ${e?.id} ${e?.minutes} dakikadır ilerlemiyor — takılmış olabilir`); });
    on('notify', (m: any) => {
      if (!m || m.from === 'user' || this.sent.has(`m:${m.id}`)) return;
      this.sent.add(`m:${m.id}`);
      void this.say(`💬 ${m.from}: ${m.text}`);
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

  private async sync() {
    const now = this.now();
    const delay = Math.max(0, this.cfg.notifyDelay) * 1000;
    let next = Infinity;
    for (const g of this.hub.gates.list()) {
      const k = `g:${g.seq}`;
      if (this.sent.has(k)) continue;
      this.sent.add(k);
      const id = await this.sendGate(g);
      if (id === null) this.sent.delete(k); else this.gateMsg.set(g.seq, id);
    }
    const pl = this.hub.plan;
    for (const [seq, id] of this.planMsg) if ((!pl || pl.seq !== seq) && !this.planDecidedHere.has(seq)) { this.planMsg.delete(seq); void this.mark(id, null); }
    if (pl && !this.sent.has(`p:${pl.seq}`)) {
      this.sent.add(`p:${pl.seq}`);
      const id = await this.sendPlan(pl); if (id === null) this.sent.delete(`p:${pl.seq}`); else this.planMsg.set(pl.seq, id);
    }
    const live = new Set<string>();
    for (const a of this.hub.approvals()) {
      if (!a.prompt) continue;
      const k = `a:${a.id}:${a.prompt.key}`;
      live.add(k);
      if (this.sentPrompts.has(k)) { this.sentPrompts.set(k, now); continue; }
      const first = this.firstSeen.get(k) ?? now;
      this.firstSeen.set(k, first);
      if (now - first < delay) { next = Math.min(next, first + delay); continue; }
      this.sentPrompts.set(k, now);
      if ((await this.sendApproval(a)) === null) this.sentPrompts.delete(k);
      else { const sent = this.sentPromptId; if (sent !== undefined) this.approvalMsg.set(k, sent); }
    }
    for (const k of this.firstSeen.keys()) if (!live.has(k)) this.firstSeen.delete(k);
    for (const [k, id] of this.approvalMsg) if (!live.has(k) && !this.approvalDecidedHere.has(k)) { this.approvalMsg.delete(k); void this.mark(id, null); }
    // a question answered and gone for a while may come back as a new one (same command asked again later)
    for (const [k, t] of this.sentPrompts) if (!live.has(k) && now - t > 60_000) this.sentPrompts.delete(k);
    for (const a of this.hub.list?.() ?? []) {
      const prev = this.status.get(a.id);
      this.status.set(a.id, a.status);
      if (a.status === 'limited') {
        if (!this.sent.has(`l:${a.id}`)) { this.sent.add(`l:${a.id}`); void this.say(`⛽ ${a.id} kullanım limitine takıldı`); }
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
      void this.say(`✔ ${a.id} bitti${a.task ? `: ${a.task}` : ''}`);
    }
    if (next < Infinity) this.wakeAt(next);
  }

  private sendGate(g: { seq: number; from: string; title: string; detail: string }) {
    const detail = g.detail.trim() ? `\n\n${g.detail.trim().slice(0, 1000)}` : '';
    return this.say(`⛔ gate #${g.seq} · ${g.from}\n${g.title}${detail}`, [[{ text: '✅ Onayla', data: `g:${g.seq}:yes` }, { text: '❌ Reddet', data: `g:${g.seq}:no` }]]);
  }

  private sendPlan(pl: NonNullable<BridgeHub['plan']>) {
    let sum: string;
    try { sum = planSummary(pl as any, pl.warnings ?? []); } catch { sum = pl.title; }
    return this.say(`📋 plan onay bekliyor${pl.from ? ` (${pl.from})` : ''}\n${sum}`, [[{ text: '✅ Onayla', data: `p:${pl.seq}:ok` }, { text: '❌ Reddet', data: `p:${pl.seq}:no` }]]);
  }

  private sentPromptId?: number;
  private async sendApproval(a: { id: string; title: string; prompt: Prompt | null }) {
    const p = a.prompt!;
    const h = keyHash(p.key);
    const txt = `🔐 ${a.id} (${a.title}) izin istiyor\n${p.title}\n${p.body.join('\n')}\n${p.question}`.replace(/\n{2,}/g, '\n');
    const yes = p.options.findIndex((o) => /^(yes|evet|trust|allow|approve|continue|proceed|accept|run|izin ver|İzin ver|devam)\b/i.test(o.label) && !/always|auto mode|bypass|yes,? and/i.test(o.label));
    const no = p.options.findIndex((o) => /^(no|hayır|Hayır|back|cancel|deny|reject|iptal|İptal)\b/i.test(o.label));
    const buttons: TgButton[][] = p.kind === 'yn' || yes >= 0 || no >= 0
      ? [[{ text: '✅ Evet', data: `a:${a.id}:${h}:yes` }, { text: '❌ Hayır', data: `a:${a.id}:${h}:no` }]]
      : [p.options.map((o, i) => ({ text: clip(o.label).slice(0, 60), data: `a:${a.id}:${h}:${i}` })).filter((_, i) => !/always|auto mode|bypass|yes,? and/i.test(p.options[i].label))];
    const id = await this.say(txt, buttons); this.sentPromptId = id ?? undefined; return id;
  }

  // Everything that goes to the phone passes here: redacted, cut, failures swallowed (null).
  private async say(text: string, buttons?: TgButton[][]): Promise<number | null> {
    const t = clip(redact(text));
    try {
      const id = await this.api.send(this.cfg.chatId, t, buttons);
      this.texts.set(id, t);
      if (this.texts.size > 300) this.texts.delete(this.texts.keys().next().value!);
      return id;
    } catch (e) {
      this.emit('sendError', e);
      return null;
    }
  }

  private hhmm() { return new Date(this.now()).toTimeString().slice(0, 5); }

  private async mark(messageId: number, ok: boolean | null | 'timeout', note = '') {
    const orig = this.texts.get(messageId);
    if (orig === undefined) return;
    this.texts.delete(messageId);
    for (const [k, v] of this.gateMsg) if (v === messageId) this.gateMsg.delete(k);
    for (const [k, v] of this.planMsg) if (v === messageId) this.planMsg.delete(k);
    for (const [k, v] of this.approvalMsg) if (v === messageId) this.approvalMsg.delete(k);
    for (const seq of this.decidedHere) if (!this.gateMsg.has(seq)) this.decidedHere.delete(seq);
    for (const seq of this.planDecidedHere) if (!this.planMsg.has(seq)) this.planDecidedHere.delete(seq);
    for (const key of this.approvalDecidedHere) if (!this.approvalMsg.has(key)) this.approvalDecidedHere.delete(key);
    const tail = ok === 'timeout' ? '⌛ zaman aşımı' : ok === null ? `⏹ ${STALE}` : `${ok ? '✅ onaylandı' : '❌ reddedildi'}${note} ${this.hhmm()}`;
    try { await this.api.edit(this.cfg.chatId, messageId, `${orig}\n— ${tail}`, true); } catch {}
  }

  private async reply(callbackId: string, text: string) {
    try { await this.api.answer(callbackId, clip(redact(text))); } catch {}
  }

  // The phone's only way into the hub.
  async call(method: string, p: any = {}): Promise<any> {
    if (!phoneAllowed(method, p)) throw new Error(`${method}: telefondan izin verilmiyor`);
    return this.hub.handle('user', method, p);
  }

  async onUpdate(u: TgUpdate): Promise<void> {
    if (u.text === undefined && !u.callback) return;
    if (u.chatId !== this.cfg.chatId) {
      this.emit('rejected', { chatId: u.chatId, kind: u.callback ? 'callback' : 'message' });
      try { this.hub.record?.({ ts: this.now(), kind: 'event', id: 'telegram_rejected', text: `telegram_rejected: chat ${u.chatId} (${u.callback ? 'buton' : 'mesaj'})` }); } catch {}
      return;
    }
    if (u.callback) return this.onButton(u.callback);
    return this.onText(u.text!);
  }

  private async onButton(cb: NonNullable<TgUpdate['callback']>) {
    const parts = cb.data.split(':');
    const stale = async () => { await this.reply(cb.id, STALE); await this.mark(cb.messageId, null); };
    const done = async (ok: boolean) => { await this.reply(cb.id, ok ? '✅ onaylandı' : '❌ reddedildi'); await this.mark(cb.messageId, ok, ' (telefon)'); };
    try {
      if (parts[0] === 'g' && parts.length === 3 && (parts[2] === 'yes' || parts[2] === 'no')) {
        const seq = Number(parts[1]);
        if (!this.hub.gates.list().some((g) => g.seq === seq)) return stale();
        this.decidedHere.add(seq);
        await this.call('gate_decide', { seq, decision: parts[2] });
        return done(parts[2] === 'yes');
      }
      if (parts[0] === 'p' && parts.length === 3 && (parts[2] === 'ok' || parts[2] === 'no')) {
        const seq = Number(parts[1]);
        if (this.hub.plan?.seq !== seq) return stale();
        this.planDecidedHere.add(seq);
        await this.call(parts[2] === 'ok' ? 'plan_approve' : 'plan_reject', { seq });
        return done(parts[2] === 'ok');
      }
      if (parts[0] === 'a' && parts.length >= 4) {
        const choice = parts.at(-1)!, hash = parts.at(-2)!, id = parts.slice(1, -2).join(':');
        const index = Number(choice);
        const p = this.hub.approvals().find((a) => a.id === id)?.prompt;
        if (!p || keyHash(p.key) !== hash) return stale();
        this.approvalDecidedHere.add(`a:${id}:${p.key}`);
        if (choice !== 'yes' && choice !== 'no') {
          if (!Number.isInteger(index) || index < 0 || index >= p.options.length || /always|auto mode|bypass|yes,? and/i.test(p.options[index].label)) return this.reply(cb.id, 'Bu seçenek telefondan verilemez.');
          await this.call('approve_option', { id, index, key: p.key }); return done(true);
        }
        await this.call('approve', { id, choice, key: p.key });
        return done(choice === 'yes');
      }
      return this.reply(cb.id, 'bilinmeyen buton');
    } catch (e: any) {
      return this.reply(cb.id, `⚠️ ${e?.message ?? e}`);
    }
  }

  private async onText(raw: string) {
    const text = raw.trim();
    if (!text) return;
    try {
      if (!text.startsWith('/')) {
        const orch = this.hub.orchestratorId;
        if (!orch) { await this.say('orkestratör açık değil; mesaj iletilmedi (Mac\'te orkestratörü başlat)'); return; }
        await this.call('post', { to: orch, text });
        await this.say('📨 orkestratöre iletildi');
        return;
      }
      const [head, ...args] = text.split(/\s+/);
      const cmd = head.replace(/@\w+$/, '').toLowerCase();
      switch (cmd) {
        case '/durum': {
          const r = await this.call('agents');
          const lines = (r.agents ?? []).map((a: any) => `${a.role === 'orchestrator' ? '★ ' : ''}${a.id} · ${a.profile} · ${a.status}${a.stuckMin ? ` (takıldı ${a.stuckMin}dk)` : ''}${a.task ? ` — ${a.task}` : ''}`);
          for (const q of r.queued ?? []) lines.push(`⧗ ${q.id} · ${q.profile} · kuyrukta (${(q.after ?? []).join(',')})`);
          await this.say(lines.length ? lines.join('\n') : 'açık agent yok');
          return;
        }
        case '/maliyet': {
          const r = await this.call('cost');
          let s: string;
          try { s = renderCost(r); } catch { s = JSON.stringify(r); }
          await this.say(s);
          return;
        }
        case '/oku': {
          if (!args[0]) { await this.say('kullanım: /oku <id>'); return; }
          const r = await this.call('read', { id: args[0], lines: 30 });
          await this.say(`📄 ${r.id} (${r.status})\n${r.screen}`);
          return;
        }
        case '/onaylar': {
          const [ap, gs] = await Promise.all([this.call('approvals'), this.call('gates')]);
          const items = (ap.approvals ?? []).filter((a: any) => a.prompt);
          const gates = gs.gates ?? [];
          const pl = this.hub.plan;
          if (!items.length && !gates.length && !pl) { await this.say('bekleyen onay yok'); return; }
          for (const g of gates) { const id = await this.sendGate(g); if (id !== null) this.gateMsg.set(g.seq, id); }
          if (pl) { const id = await this.sendPlan(pl); if (id !== null) this.planMsg.set(pl.seq, id); }
          for (const a of items) {
            const id = await this.sendApproval(a);
            if (id !== null && a.prompt) this.approvalMsg.set(`a:${a.id}:${a.prompt.key}`, id);
          }
          return;
        }
        case '/dur': {
          if (!args[0]) { await this.say('kullanım: /dur <id>'); return; }
          await this.call('kill', { id: args[0] });
          await this.say(`🛑 ${args[0]} durduruldu`);
          return;
        }
        case '/start': case '/yardim': case '/yardım': case '/help': await this.say(HELP); return;
        default: await this.say(`bilinmeyen komut: ${cmd}\n${HELP}`);
      }
    } catch (e: any) {
      await this.say(`⚠️ ${e?.message ?? e}`);
    }
  }
}

// ── wiring (cli.ts) ──────────────────────────────────────────────
export const KEYCHAIN_SERVICE = 'coban/telegram-bot';
export type Exec = (cmd: string, args: string[]) => Promise<string>;
const defaultExec: Exec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 10_000 }, (e, stdout) => (e ? reject(e) : resolve(String(stdout))));
});

// The bot token, read from the login Keychain; null when it isn't there. Never logged, never written anywhere.
export async function readToken(exec: Exec = defaultExec): Promise<string | null> {
  try {
    const t = (await exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'])).trim();
    return t || null;
  } catch { return null; }
}

const SETUP = `security add-generic-password -s ${KEYCHAIN_SERVICE} -a coban -w`;

type Deps = { exec?: Exec; fetchImpl?: typeof fetch; signal?: AbortSignal };
type StartHub = BridgeHub & { post(from: string, to: string, text: string): unknown };

// Starts the bridge when the config has telegram.chatId and the Keychain has the token; else null. Without a
// `telegram` block it does nothing at all (no Keychain read, no network). Problems become one line in the feed.
export async function startTelegram(hub: StartHub, cfg: Config, deps: Deps = {}): Promise<Bridge | null> {
  const tg = cfg.telegram;
  if (!tg) return null;
  const feed = (t: string) => { try { hub.post('coban', 'user', t); } catch {} };
  if (typeof tg.chatId !== 'number' || !Number.isFinite(tg.chatId)) { feed('telegram: sohbet bağlı değil — bota bir mesaj at, sonra `coban telegram link`'); return null; }
  const token = await readToken(deps.exec);
  if (!token) { feed(`telegram: Keychain'de bot token'ı yok (${KEYCHAIN_SERVICE}); kurulum: ${SETUP}`); return null; }
  const b = new Bridge(hub, { chatId: tg.chatId, notifyDelay: cfg.notifyDelay ?? 20 }, new TgApi(token, deps.fetchImpl ?? fetch));
  let warned = false;
  b.on('down', (e: Error) => { if (!warned) { warned = true; feed(`telegram'a ulaşılamıyor, arka planda tekrar deneniyor (${e.message})`); } });
  b.start(deps.signal ?? new AbortController().signal);
  return b;
}

// `coban telegram link`: finds the chat that last wrote to the bot and, on a yes, saves its id as telegram.chatId.
export async function linkTelegram(io: { ask: (q: string) => Promise<boolean>; out: (s: string) => void; save: (chatId: number) => void }, deps: Deps = {}): Promise<number> {
  const token = await readToken(deps.exec);
  if (!token) { io.out(`Keychain'de bot token'ı yok. Önce @BotFather ile bot oluştur, token'ı kaydet:\n  ${SETUP}\nsonra bota bir mesaj at ve bu komutu tekrar çalıştır.`); return 1; }
  let ups: TgUpdate[];
  try { ups = await new TgApi(token, deps.fetchImpl ?? fetch).getUpdates(0, 0); }
  catch (e: any) { io.out(`Telegram'a sorulamadı: ${e.message}${/409/.test(e.message) ? ' (coban açıkken bot zaten dinleniyor; önce arayüzü kapat)' : ''}`); return 1; }
  const last = [...ups].reverse().find((u) => u.chatId && u.text !== undefined);
  if (!last) { io.out('Bota gelen mesaj yok. Telegram\'da bota bir mesaj at (ör. /start), sonra tekrar çalıştır.'); return 1; }
  const preview = redact(last.text ?? '').replace(/\s+/g, ' ').slice(0, 60);
  io.out(`Son mesaj: "${preview}" · sohbet: ${last.chatId}`);
  if (!(await io.ask('Bu sohbet coban\'a bağlansın mı? Yalnız bu sohbetten gelen komutlar işlenir. (y/n) '))) { io.out('vazgeçildi'); return 1; }
  io.save(last.chatId);
  io.out(`bağlandı: telegram.chatId = ${last.chatId}. coban'ı yeniden aç; Telegram hesabında iki adımlı doğrulama açık olsun.`);
  return 0;
}
