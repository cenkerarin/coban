// Minimal Telegram Bot API client for the phone bridge (src/telegram.ts): long-polling only (no webhook, no open port),
// messages (plain or parse_mode=HTML, see src/tgformat.ts) with inline buttons. The token lives in the request URL and nowhere else: every error coban
// raises from here is scrubbed of it, and a network error's original object (whose cause may carry the URL) is dropped.

export type TgButton = { text: string; data: string };
// chatType/fromId: the chat's kind ('private', 'group', …) and the sender's user id; the bridge only takes a private
// chat whose id is the sender's own.
// file: a photo (its largest size), a video (video notes too) or a document sent by the user; caption is the text under it.
export type TgFile = { kind: 'photo' | 'video' | 'document'; fileId: string; size?: number; name?: string; mime?: string };
export type TgUpdate = { id: number; chatId: number; chatType?: string; fromId?: number; text?: string; caption?: string; file?: TgFile; callback?: { id: string; data: string; messageId: number } };

const MAX_DATA = 64;          // Telegram's callback_data limit, in bytes
const MAX_TEXT = 4096;        // Telegram's message limit, in characters
const MAX_CAPTION = 1024;     // a photo/document caption
export const MAX_PHOTO = 10 * 1024 * 1024;
export const MAX_DOCUMENT = 50 * 1024 * 1024;
const UPLOAD_TIMEOUT = 180_000;

// A file to upload: its bytes, the name Telegram shows, and its type (application/octet-stream when not given).
export type TgUpload = { name: string; data: Uint8Array; mime?: string };
function checkUpload(kind: 'photo' | 'document', f: TgUpload) {
  const max = kind === 'photo' ? MAX_PHOTO : MAX_DOCUMENT;
  if (!f.data.length) throw new Error(`telegram: ${f.name.slice(0, 80)} boş`);
  if (f.data.length > max) throw new Error(`telegram: ${f.name.slice(0, 80)} çok büyük (${kind === 'photo' ? 'foto ≤ 10 MB' : 'belge ≤ 50 MB'})`);
}
const blobOf = (f: TgUpload) => new Blob([f.data as Uint8Array<ArrayBuffer>], { type: f.mime ?? 'application/octet-stream' });

const who = (chat: any, from: any) => ({
  ...(typeof chat?.type === 'string' ? { chatType: chat.type } : {}),
  ...(Number.isSafeInteger(from?.id) ? { fromId: Number(from.id) } : {}),
});

// The file in a message: the largest photo size (by bytes, else pixels), the video or video note, or the document (an
// animation comes as one too, an mp4).
function fileOf(m: any): TgFile | undefined {
  const size = (x: any) => (Number.isSafeInteger(x?.file_size) && x.file_size >= 0 ? { size: Number(x.file_size) } : {});
  if (Array.isArray(m.photo) && m.photo.length) {
    const ps = m.photo.filter((p: any) => typeof p?.file_id === 'string');
    const area = (p: any) => Number(p.width ?? 0) * Number(p.height ?? 0);
    const best = ps.reduce((a: any, p: any) => (a === undefined || Number(p.file_size ?? 0) > Number(a.file_size ?? 0) || (Number(p.file_size ?? 0) === Number(a.file_size ?? 0) && area(p) > area(a)) ? p : a), undefined);
    return best ? { kind: 'photo', fileId: best.file_id, ...size(best) } : undefined;
  }
  const v = m.video ?? m.video_note;
  const d = v ?? m.document;
  if (typeof d?.file_id !== 'string') return undefined;
  return { kind: v ? 'video' : 'document', fileId: d.file_id, ...size(d), ...(typeof d.file_name === 'string' ? { name: d.file_name } : {}), ...(typeof d.mime_type === 'string' ? { mime: d.mime_type } : {}) };
}

// One raw Telegram Update (as getUpdates returns it, or an external source prints it) → TgUpdate.
export function parseUpdate(u: any): TgUpdate {
  if (u.callback_query) {
    const cq = u.callback_query;
    return { id: u.update_id, chatId: Number(cq.message?.chat?.id ?? 0), ...who(cq.message?.chat, cq.from), callback: { id: String(cq.id), data: String(cq.data ?? ''), messageId: Number(cq.message?.message_id ?? 0) } };
  }
  if (u.message) {
    const m = u.message;
    const file = fileOf(m);
    return { id: u.update_id, chatId: Number(m.chat?.id ?? 0), ...who(m.chat, m.from), ...(typeof m.text === 'string' ? { text: m.text } : {}),
      ...(file ? { file, ...(typeof m.caption === 'string' ? { caption: m.caption } : {}) } : {}) };
  }
  return { id: u.update_id, chatId: 0 };   // a kind we don't handle: still returned so the offset moves past it
}

// getUpdates answered 409: another process (another coban) is long-polling the same bot. Telegram serves one listener
// per bot, so the bridge stops instead of fighting it. The message is scrubbed of the token like every other error.
export class TgConflict extends Error {}

// The first `max` UTF-16 units of s, never ending in half of a surrogate pair: an emoji (💤) cut in two would go out
// as a lone surrogate, which Telegram shows as '�'.
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

export class TgApi {
  private token: string;
  private fetchImpl: typeof fetch;

  constructor(token: string, fetchImpl: typeof fetch = fetch) {
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  private scrub(s: string): string {
    let out = s.split(this.token).join('‹token›');
    const secret = this.token.split(':')[1];
    if (secret && secret.length >= 8) out = out.split(secret).join('‹token›');
    return out;
  }

  // body: JSON, or multipart/form-data (a FormData: fetch sets the content-type with its boundary) for uploads.
  private async call<T>(method: string, body: object | FormData, timeoutMs = 30_000, signal?: AbortSignal): Promise<T> {
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    let res: Response;
    let data: any;
    try {
      res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, body instanceof FormData
        ? { method: 'POST', body, signal: sig }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: sig });
      data = await res.json().catch(() => null);
    } catch (e: any) {
      throw new Error(this.scrub(`telegram ${method}: ağ hatası (${e?.name === 'TimeoutError' ? 'zaman aşımı' : String(e?.message ?? e)})`));
    }
    if (!res.ok || !data?.ok) {
      const code = data?.error_code ?? res.status;
      if (method === 'getUpdates' && Number(code) === 409) throw new TgConflict(this.scrub(`telegram ${method}: 409 ${String(data?.description ?? res.statusText ?? '')}`.trim()));
      throw new Error(this.scrub(`telegram ${method}: ${data?.error_code ?? res.status} ${String(data?.description ?? res.statusText ?? '')}`.trim()));
    }
    return data.result as T;
  }

  async getUpdates(offset: number, timeoutSec = 50, signal?: AbortSignal): Promise<TgUpdate[]> {
    const raw = await this.call<any[]>('getUpdates', { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] }, (timeoutSec + 15) * 1000, signal);
    return (Array.isArray(raw) ? raw : []).map(parseUpdate);
  }

  // html: text is parse_mode=HTML, already within the limit with its tags closed (src/tgformat.ts): never cut here.
  async send(chatId: number, text: string, buttons?: TgButton[][], html = false): Promise<number> {
    for (const row of buttons ?? []) for (const b of row) {
      if (Buffer.byteLength(b.data, 'utf8') > MAX_DATA) throw new Error(`telegram: buton verisi ${MAX_DATA} baytı aşıyor`);
    }
    const body: any = { chat_id: chatId, text: html ? text : cutText(text, MAX_TEXT), link_preview_options: { is_disabled: true }, ...(html ? { parse_mode: 'HTML' } : {}) };
    if (buttons?.length) body.reply_markup = { inline_keyboard: buttons.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) };
    const m = await this.call<{ message_id: number }>('sendMessage', body);
    return m.message_id;
  }

  // Replaces the text and, since no reply_markup is given, removes the buttons.
  async edit(chatId: number, messageId: number, text: string, clearButtons = true, html = false): Promise<void> {
    await this.call('editMessageText', { chat_id: chatId, message_id: messageId, text: html ? text : cutText(text, MAX_TEXT), link_preview_options: { is_disabled: true }, ...(html ? { parse_mode: 'HTML' } : {}), ...(clearButtons ? { reply_markup: { inline_keyboard: [] } } : {}) });
  }

  // A user's file: getFile, then its bytes from the file URL (which holds the token: errors are scrubbed, the URL is
  // never shown). path: Telegram's file_path (e.g. photos/file_3.jpg). More than maxBytes is refused, as declared or
  // as read.
  async fetchFile(fileId: string, maxBytes: number, timeoutMs = 60_000): Promise<{ path: string; data: Buffer }> {
    const f = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if (typeof f?.file_path !== 'string' || !f.file_path) throw new Error('telegram getFile: dosya yolu yok (dosya 20 MB üstü olabilir)');
    if (Number(f.file_size ?? 0) > maxBytes) throw new Error(`telegram getFile: dosya çok büyük (${f.file_size} bayt)`);
    let res: Response;
    let data: Buffer;
    try {
      res = await this.fetchImpl(`https://api.telegram.org/file/bot${this.token}/${f.file_path}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText ?? ''}`.trim());
      if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw new Error('dosya çok büyük');
      data = Buffer.from(await res.arrayBuffer());
    } catch (e: any) {
      throw new Error(this.scrub(`telegram dosya indirme: ${e?.name === 'TimeoutError' ? 'zaman aşımı' : String(e?.message ?? e)}`));
    }
    if (data.length > maxBytes) throw new Error(`telegram dosya indirme: dosya çok büyük (${data.length} bayt)`);
    return { path: f.file_path, data };
  }

  // Uploads (multipart/form-data, Node's own FormData/Blob). A photo is shown inline (≤ 10 MB), a document as a file
  // (≤ 50 MB); 2–10 of one kind go as one album (sendMediaGroup, caption on the first). Sizes are checked before
  // anything is sent. caption: plain text, cut to Telegram's 1024.
  async sendPhoto(chatId: number, file: TgUpload, caption?: string): Promise<number> {
    return this.sendOne('sendPhoto', 'photo', chatId, file, caption);
  }

  async sendDocument(chatId: number, file: TgUpload, caption?: string): Promise<number> {
    return this.sendOne('sendDocument', 'document', chatId, file, caption);
  }

  async sendMediaGroup(chatId: number, kind: 'photo' | 'document', files: TgUpload[], caption?: string): Promise<number> {
    if (files.length < 2 || files.length > 10) throw new Error(`telegram sendMediaGroup: 2–10 dosya olmalı (${files.length})`);
    for (const f of files) checkUpload(kind, f);
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('media', JSON.stringify(files.map((_, i) => ({ type: kind, media: `attach://f${i}`, ...(i === 0 && caption ? { caption: cutText(caption, MAX_CAPTION) } : {}) }))));
    files.forEach((f, i) => form.set(`f${i}`, blobOf(f), f.name));
    const m = await this.call<{ message_id: number }[]>('sendMediaGroup', form, UPLOAD_TIMEOUT);
    return Number(m?.[0]?.message_id ?? 0);
  }

  private async sendOne(method: string, field: 'photo' | 'document', chatId: number, file: TgUpload, caption?: string): Promise<number> {
    checkUpload(field, file);
    const form = new FormData();
    form.set('chat_id', String(chatId));
    if (caption) form.set('caption', cutText(caption, MAX_CAPTION));
    form.set(field, blobOf(file), file.name);
    const m = await this.call<{ message_id: number }>(method, form, UPLOAD_TIMEOUT);
    return m.message_id;
  }

  async answer(callbackId: string, text?: string): Promise<void> {
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, ...(text ? { text: cutText(text, 200) } : {}) });
  }
}

// Waits after the 1st, 2nd… 409 in a row (2 min 40 s in all) before the bridge gives up on getUpdates.
export const CONFLICT_WAITS: readonly number[] = [5_000, 15_000, 45_000, 95_000];

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

// Long-poll until `signal` aborts. After a successful getUpdates the offset is the last id + 1 (Telegram then forgets
// what came before). A TgConflict (409: another listener on this bot) is not final at once: Telegram also answers 409
// once when this client's previous long-poll hasn't closed yet. It waits conflictWaits[k] ms after the k-th 409 in a
// row and tries again, silently; a successful getUpdates resets the count. Only a 409 after the last wait ends the
// loop, and only then is onError told (once). On any other failure it waits min(60, 2^n) s (n = failures in a row - 1) and tries again; never throws.
// skipBacklog: the first successful poll only moves the offset past what is queued (sent while coban was off: a
// yesterday's "/dur w1" must not run now) and hands nothing to onUpdate.
export async function pollLoop(
  api: Pick<TgApi, 'getUpdates'>,
  onUpdate: (u: TgUpdate) => unknown,
  signal: AbortSignal,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = delay,
  onError?: (e: Error, fails: number) => void,
  opts: { skipBacklog?: boolean; conflictWaits?: readonly number[] } = {},
): Promise<void> {
  const waits = opts.conflictWaits ?? CONFLICT_WAITS;
  let offset = 0;
  let fails = 0;
  let conflicts = 0;
  let skip = !!opts.skipBacklog;
  while (!signal.aborted) {
    let ups: TgUpdate[];
    try {
      ups = skip ? await api.getUpdates(-1, 0, signal) : await api.getUpdates(offset, 50, signal);
    } catch (e: any) {
      if (signal.aborted) break;
      if (e instanceof TgConflict) {
        if (conflicts < waits.length) { await sleep(waits[conflicts++], signal); continue; }
        try { onError?.(e, fails + 1); } catch {}
        break;
      }
      fails++;
      try { onError?.(e, fails); } catch {}
      await sleep(Math.min(60, 2 ** (fails - 1)) * 1000, signal);
      continue;
    }
    fails = 0;
    conflicts = 0;
    if (skip) {
      skip = false;
      for (const u of ups) offset = Math.max(offset, u.id + 1);
      continue;
    }
    for (const u of ups) {
      offset = Math.max(offset, u.id + 1);
      try { await onUpdate(u); } catch {}
    }
  }
}
