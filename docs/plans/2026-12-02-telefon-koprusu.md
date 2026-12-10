# Çoban Telefon Köprüsü (Telegram) Uygulama Planı

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Hedef:** Çoban'ın onay ve olay bildirimlerini Telegram'a göndermek. Telefondan butonla onay vermeyi, görev yazmayı ve durum sormayı sağlamak.

**Mimari:** Köprü hub ile aynı süreçte çalışır. `startTelegram(hub, cfg, deps)` fonksiyonu `hub.listen()` çağrısından sonra başlatılır.
- **Giden yön:** Köprü hub olaylarını dinler (`change`, `stuck`, `plan`, `notify`) ve gönderilmiş olayları hatırlar. Böylece aynı olay telefona bir kez gider.
- **Gelen yön:** Komutlar ve buton cevapları `hub.handle('user', method, p)` ile işlenir. Ancak yalnızca izin listesindeki yöntemler çağrılabilir.
- **Telegram:** Long-polling kullanılır, Mac'te dışarıya port açılmaz.

**Teknoloji:** Çoban'ın mevcut araç zinciri (Node + TS tip silme, `node --test`). Bağımlılık eklenmez. HTTP için global `fetch`, token için Keychain'e `security` komutu.

**Spec:** `~/coban/docs/specs/2026-12-02-telefon-koprusu-design.md`

**Ön koşul:** Gate RPC'leri (`gates`, `gate_decide`, `gate_request`) main'de olmalı. Bunlar tavan planının Task 0'ında geliyor, `feat-gate` dalı.

## Genel Kısıtlar
- Özellik isteğe bağlıdır. `cfg.telegram` yoksa hiçbir ağ çağrısı yapılmaz.
- Token yalnızca Keychain'de tutulur (`coban/telegram-bot`). Config'e, loglara ya da history'ye yazılmaz.
- Yalnızca `cfg.telegram.chatId` ile eşleşen sohbet işlenir. Diğer sohbetler yok sayılır ve history'ye `telegram_rejected` olarak yazılır.
- Telefondan çağrılabilecek yöntemlerin izin listesi şudur: `gate_decide`, `approve` (yalnızca `yes` ya da `no`), `plan_approve`, `plan_reject`, `post`, `read`, `agents`, `cost`, `kill`, `gates`, `approvals`, `plan_show`. Listede olmayan her yöntem reddedilir. `rule_add`, `rule_rm` ve `agent_token` hiçbir zaman çağrılamaz.
- Telefona giden her metin önce `redact()`'tan geçer, sonra 1.500 karakterde kesilir.
- Bildirimler mevcut `notifyDelay` eşiğine uyar. Aynı olay (aynı soru anahtarı, aynı gate seq ya da aynı plan seq) yalnızca bir kez gönderilir.
- Bot mesajları Türkçedir.

## İnceleme Odağı
1. **Bayat buton:** Soru değiştikten ya da zaten cevaplandıktan sonra basılan buton yanlış soruyu cevaplamamalı. Kullanıcıya "artık geçerli değil" denmeli. Test: B2 `stale approval button rejected`.
2. **Yabancı sohbet:** Başka bir chatId'den gelen `/dur gate` ya da buton callback'i hiçbir şey yapmamalı. Test: B2 `foreign chat ignored`.
3. **Telegram kesintisi:** Ağ hatasında köprü çökmemeli, TUI etkilenmemeli. Bekleme süresi her hatada artmalı (en fazla 60 sn), bağlantı gelince akış devam etmeli. Test: B1 `backoff on network error then recovers`.
4. **Sır sızıntısı:** İşçinin ekranında görünen bir API anahtarı ya da JWT telefona gitmemeli. Test: B2 `screen text redacted before send`.
5. **Mesaj yağmuru:** Hızlı arka arkaya gelen 'change' olayları aynı soruyu tekrar tekrar göndermemeli. Test: B2 `same prompt sent once`.

---

### Task B1: Telegram istemcisi (`src/telegram-api.ts`)

**Dosyalar:** Oluştur: `src/telegram-api.ts`, `test/telegram-api.test.ts`

**Arayüzler:**
- Üretir: `class TgApi { constructor(token: string, fetchImpl = fetch) }`. Yöntemler:
  - `getUpdates(offset: number, timeoutSec = 50): Promise<TgUpdate[]>`
  - `send(chatId: number, text: string, buttons?: TgButton[][]): Promise<number>` (mesaj id'sini döner)
  - `edit(chatId: number, messageId: number, text: string): Promise<void>`
  - `answer(callbackId: string, text?: string): Promise<void>`
- Tipler:
  - `TgButton = { text: string; data: string }`. Telegram `callback_data` en fazla 64 bayt alır, uzun `data` hata verir.
  - `TgUpdate = { id: number; chatId: number; text?: string; callback?: { id: string; data: string; messageId: number } }`
- Üretir: `pollLoop(api, onUpdate, signal, sleep = setTimeout-promise)`. Başarılı `getUpdates` sonrası offset `lastId + 1` olur. Hatada bekleme süresi `min(60, 2^n)` saniyedir, ilk başarıda sıfırlanır.

- [ ] **Adım 1: Başarısız testler.** Sahte fetch kullanılır.
  - `send builds inline keyboard`: gövdede `reply_markup.inline_keyboard[0][0].callback_data === 'g:7:yes'` olmalı.
  - `callback_data over 64 bytes throws`.
  - `getUpdates maps message and callback_query`.
  - `backoff on network error then recovers`: üç hata, sonra başarı. Bekleme süreleri `[1,2,4]` olmalı ve `onUpdate` çağrılmalı.
  - `token never in thrown error`: 401 hatasının mesajında token geçmemeli.
- [ ] **Adım 2:** `COBAN_FROM_SRC=1 node --test test/telegram-api.test.ts` çalıştır, FAIL beklenir.
- [ ] **Adım 3:** Uygula.
- [ ] **Adım 4:** Aynı komut, PASS beklenir.
- [ ] **Adım 5:** Commit: `feat: minimal Telegram Bot API client with long-poll backoff`

---

### Task B2: Köprü çekirdeği (`src/telegram.ts`) + redaksiyon (`src/redact.ts`)

**Dosyalar:** Oluştur: `src/telegram.ts`, `src/redact.ts`, `test/telegram.test.ts`

**Arayüzler:**
- Tüketir:
  - `TgApi`, `pollLoop` (B1).
  - Hub: `approvals()` (kayıtlarda `prompt.key` var), `handle(caller, method, p)`, olaylar (`change`, `stuck`, `plan`, `notify`).
  - Gate RPC'leri: `gates`, `gate_decide`.
- Üretir:
  - `redact(text: string): string`. `eyJ…\.…\.…` biçimli JWT'leri, PEM bloklarını, `sk-…`, `ghp_…`, `xox[bp]-…` öneklerini ve 40 karakterden uzun base64 dizilerini `‹gizli›` ile değiştirir.
  - `class Bridge { constructor(hub, cfg: {chatId: number; notifyDelay: number}, api: TgApi, now = Date.now); start(signal); onUpdate(u: TgUpdate) }`
- Callback verisi biçimleri. Ayırıcı `:` karakteridir, bu yüzden soru anahtarı gönderilmeden önce kısa bir hash'e çevrilir:
  - `g:<seq>:yes|no`: gate kararı.
  - `a:<agentId>:<keyHash8>:yes|no`: izin sorusu. `keyHash8`, sha1(prompt.key) değerinin ilk 8 karakteridir. Gelen hash mevcut sorununkiyle eşleşmezse istek reddedilir: "artık geçerli değil".
  - `p:<seq>:ok|no`: plan kararı.
- Karar sonrası `edit` ile mesajın sonuna `— ✅ onaylandı HH:MM` ya da `— ❌ reddedildi HH:MM` eklenir.
- Komutlar:
  - `/durum` → `agents`
  - `/maliyet` → `cost`
  - `/oku <id>` → `read` (lines 30)
  - `/onaylar` → `approvals` + `gates`
  - `/dur <id>` → `kill`
  - `/` ile başlamayan metin → `post` (to: `cfg.orchestrator`) ve "📨 orkestratöre iletildi" cevabı.

- [ ] **Adım 1: Başarısız testler.** Sahte hub kullanılır: `EventEmitter` ve kayıt tutan bir `handle`.
  - `gate opened → one message with two buttons`
  - `same prompt sent once`: 10 kez `change` olayı tetiklenir, `send` bir kez çağrılmalı.
  - `blocked under notifyDelay not sent`
  - `stale approval button rejected`: soru anahtarı değişmişken buton basılır. `handle('user','approve',…)` çağrılmamalı ve `answer` metni `/geçerli değil/` olmalı.
  - `approve always never sent from phone`: `a:…:always` verisi gelirse reddedilir.
  - `foreign chat ignored`: `handle` çağrılmamalı ve `rejected` olayı yayılmalı.
  - `disallowed method blocked`: kontrol bir helper üzerinden yapılır. `rule_add` çağrısı izin listesi tarafından reddedilmeli.
  - `screen text redacted before send`: soru metninde `ghp_ABC…` ve bir JWT olsun. Gönderilen metinde ikisi de olmamalı.
  - `free text goes to orchestrator`
  - `decision edits message`
- [ ] **Adım 2:** FAIL.
- [ ] **Adım 3:** Uygula.
- [ ] **Adım 4:** PASS.
- [ ] **Adım 5:** Commit: `feat: Telegram bridge (notifications, approve buttons, commands)`

---

### Task B3: Bağlantı, ayarlar, `coban telegram link`, belgeler

**Dosyalar:** Değiştir: `src/config.ts` (`telegram?: { chatId?: number }` tipi), `src/cli.ts` (`hub.listen()` sonrasına başlatma eklenir, ayrıca `telegram link` alt komutu), `README.md`. Oluştur: `test/telegram-wire.test.ts`.

**Arayüzler:**
- Üretir:
  - `startTelegram(hub, cfg, exec = execFile): Promise<Bridge | null>`. Token Keychain'den `security find-generic-password -s coban/telegram-bot -w` ile okunur. Token ya da `cfg.telegram` yoksa fonksiyon `null` döner ve feed'e bir kez bilgi satırı düşer.
  - `coban telegram link`: Token ile `getUpdates` çağrılır. Bot'a son mesajı atan sohbetin id'si gösterilir, kullanıcı onaylarsa (y/n) `config.json`'a `telegram.chatId` olarak yazılır. Ajanın içinden çalıştırılırsa reddedilir (`inAgent()`).

- [ ] **Adım 1: Başarısız testler**
  - `no config → no network`: sahte fetch hiç çağrılmamalı.
  - `missing keychain token → null + one feed line`.
  - `link refuses inside agent`: `COBAN_TOKEN` tanımlıyken hata verilmeli.
- [ ] **Adım 2:** FAIL.
- [ ] **Adım 3:** Uygula. README'ye kurulum bölümü eklenir: BotFather → `security add-generic-password -s coban/telegram-bot -a coban -w` → `coban telegram link` → Telegram 2FA uyarısı.
- [ ] **Adım 4:** `COBAN_FROM_SRC=1 npm test && npm run typecheck` çalıştır, PASS beklenir.
- [ ] **Adım 5:** Commit: `feat: wire Telegram bridge, coban telegram link, docs`
- [ ] **Adım 6: Kullanıcıyla duman testi.** Kullanıcı yoksa atlanır ve atlandığı not edilir. Bot'a `/durum` yazılır ve agent listesi gelmeli. Test amaçlı bir `coban gate "deneme"` açılır, telefona butonlu mesaj gelmeli, ✅'e basılınca gate kapanmalı.
