# Çoban + Tavan: ikinci kullanıcı (Selin) — tasarım

Durum: onaylandı (2026-12-03), §5.9 hesap kuralı eklendi · 2026-12-03 · Tavan aşama 4 (reklam/büyüme) öncesi ön koşul

## 1. Amaç ve neden

Cenker ve Selin Piyan'ın eşit ortakları; büyüme aşamasında Instagram paylaşımlarını Selin yapacak. Cenker'in isteği: **Selin, Cenker'in Çoban'ına istek atabilecek noktaya gelsin.** Bugün Çoban'ın telefon köprüsü ve Tavan'ın Telegram bildirimleri yalnız Cenker'in tek sohbetine bağlı (`telegram.chatId`, `tavan/telegram-chat`).

Bu iş bittiğinde Selin, Mac başında olmadan Telegram'dan Cenker'le **aynı yetkilerle** Çoban'ı kullanır: orkestratöre istek yazar, planları/gate'leri/işçi izinlerini onaylar, durum ve maliyete bakar; Tavan raporları ve uyarıları ona da gelir. Böylece büyüme aşamasının haftalık içerik paketi en baştan Selin'e Telegram'dan gider.

## 2. Hedefler, hedef dışı, anti-hedefler

**Hedefler**
- H1: Bot iki (genel olarak N) kişiyi tanır; her kişi **kendi DM'inden** konuşur (Cenker'in seçimi: B).
- H2: **Eşit yetki** (Cenker'in seçimi: 1): Selin bugün telefondan yapılabilen her şeyi yapabilir — gate onayı/reddi, plan onayı/reddi, işçi izni (evet/hayır), `post`, `/durum`, `/maliyet`, `/oku`, `/onaylar`, `/dur`.
- H3: Onay gerektiren her bildirim (gate, plan, işçi izni) ikisine de gider; biri karar verince diğerinin mesajı "✅ Selin onayladı 14:32" diye düzenlenir, butonları geçersiz olur.
- H4: Orkestratör mesajın kimden geldiğini bilir ve cevabını **isteyen kişiye** verir; herkesi ilgilendiren bilgi (işçi bitti, takıldı, limit) ikisine de gider.
- H5: Tavan Lambda'ları (gece uyarıları, pazartesi özeti, Göz uyarıları) ve `tavan goz bildir` iki sohbete de yazar.
- H6: Kim neye karar verdi kayıtlı: history'de `by: telegram:<ad>` / `Mac`.

**Hedef dışı:** rol/yetki seviyeleri (eşit ortak seçildi), ortak grup sohbeti, Selin'in kendi Mac'inde Çoban çalıştırması, Selin'e ait Claude hesapları, web paneli, Telegram dışı kanal.

**Anti-hedefler (çalışsa da başarısızlık sayılır)**
- Telegram'da bilinmeyen birinin (bota yazan herhangi biri) tek bir komutunun bile işlenmesi.
- Telefondan izinleri genişletmek: `rule_add`, `rule_rm`, `agent_token`, `approve always` ve **yeni kullanıcı ekleme** yalnız Mac başından kalır — ikisi için de.
- **Cenker'in kişisel verilerine Selin'in isteğiyle erişilmesi:** orkestratör (h1) Cenker'in kişisel asistanıdır; Gmail, Google Calendar ve Trello Personal panosu Cenker'indir. Selin'den gelen istekte bunlar kullanılmaz (Piyan ve AdiseAI Trello panoları serbest).
- Aynı onayın iki kez uygulanması (ikisi aynı anda bastığında).

## 3. Kısıtlar

- Çoban genel/MIT bir araçtır: değişiklik "N kullanıcı" olarak genel yazılır; Selin/Tavan'a özel şey Çoban'a girmez (ad listesi yalnız config'te).
- Mevcut köprü tasarımı (`docs/specs/2026-12-02-telefon-koprusu-design.md`) geçerli kalır: long-polling, `PHONE_ALLOWED`, bayat buton koruması, redaksiyon, 1.500 karakter sınırı, `notifyDelay`.
- Token yalnız Keychain'de (`coban/telegram-bot`). Sohbet kimlikleri config'te; Tavan tarafında `tavan/analitik` toplu sırrının `tavan/telegram-chat` alanında ve Keychain'de `tavan/telegram-chat`. Sır değerlerini Cenker girer.
- Tavan bot'u yalnız `sendMessage` kullanır (`getUpdates` yalnız Çoban'da).
- Telegram'da iki adımlı doğrulama her iki hesapta da açık olmalı (teknik olarak zorlanamaz; kurulum adımında şart).

## 4. Yaklaşımlar

- **A) Ortak grup:** en az kod; Lambda'lar değişmez; ama her şey ortak, BotFather'da gizlilik modu kapatılmalı. Elendi (Cenker: işler dengeli, herkes kendi sohbetinde).
- **B) Kişi başı DM (seçildi):** bildirimler her kişiye ayrı gider, onay durumu sohbetler arasında eşitlenir, cevap isteyene gider. Daha çok kod (mesaj eşlemesi kişi başına), Tavan'da çoklu alıcı.
- (Hiç değişiklik yapmadan Selin'e Cenker'in Telegram hesabını kullandırmak: kimlik ve denetim kaybı — düşünülmedi.)

## 5. Tasarım

### 5.1 Çoban config
```json
"telegram": { "users": [ { "ad": "cenker", "chatId": 111 }, { "ad": "selin", "chatId": 222 } ] }
```
- Geriye uyum: eski `"telegram": { "chatId": N }` okunurken `users: [{ ad: "sahip", chatId: N }]` sayılır; ilk yazımda yeni biçime çevrilir.
- `ad`: küçük harf, `[a-z0-9-]{1,20}`, tekil. `chatId` tekil.

### 5.2 Kimlik
- Yalnız **özel sohbet** (`chat.type === 'private'`) ve `chatId === from.id` ve `chatId` listede ise işlenir. Grup/kanal/bilinmeyen kişi → yok sayılır, history'ye `telegram_rejected` yazılır; **ilk kez** görülen bilinmeyen sohbet için tüm kullanıcılara tek satır "⚠️ tanımadığım biri bota yazdı (sohbet <id>), yok saydım" bildirimi gider (aynı sohbet için tekrar etmez).

### 5.3 Kullanıcı ekleme / çıkarma (yalnız Mac)
- `coban telegram link [--ad <ad>]`: mevcut davranış + son yazan sohbeti Mac'te onaylatıp `users`'a ekler (ad verilmezse ve liste boşsa `sahip`). Zaten varsa "zaten bağlı".
- `coban telegram unlink <ad>`: listeden çıkarır (Mac onayıyla).
- `coban telegram list`: ad + chatId'nin son 4 hanesi.
- Değişiklik config yeniden okunmasıyla köprüye geçer; köprü yeni kullanıcıya "Çoban'a bağlandın; Cenker ile aynı yetkilerin var" mesajı atar.

### 5.4 Giden bildirimler
- Bugün `say(...)`'ın gönderdiği her şey artık **her kullanıcıya** gider (gate, plan, işçi izni, bitti, takıldı, limit, bilinmeyen sohbet uyarısı).
- Mesaj eşlemeleri kişi başı olur: `gateMsg: seq → Map<ad, messageId>` (plan ve izin için de aynı). Biri karar verince: kendi mesajı mevcut gibi "✅ onaylandı 14:32", **diğerlerininki** "✅ <ad> onayladı 14:32" diye düzenlenir. Mac'ten karar → herkesinki "(Mac)".
- Çift basış: hub'daki karar tek seferliktir (mevcut `seq`/`key` kontrolü); ikinci basan "artık geçerli değil — <ad> onayladı" cevabı alır.
- Bir kullanıcıya gönderim başarısız olursa diğerlerine gönderim sürer; kalıcı hatada (ör. 403: bot engellendi) o kullanıcı için tek uyarı diğerlerine gider.

### 5.5 Gelen mesajlar ve orkestratör
- Serbest metin orkestratöre `[<ad>] <metin>` olarak gider (`post orch`). Cevap: "📨 orkestratöre iletildi" yalnız gönderene.
- `/durum`, `/maliyet`, `/oku`, `/onaylar` cevabı yalnız soranadır. `/dur <id>` sonucu herkese bildirilir ("🛑 <ad> <id>'yi durdurdu").
- Hub: `post` hedefi olarak `user:<ad>` eklenir. `user` = herkes (bugünkü gibi, TUI + tüm Telegram kullanıcıları); `user:<ad>` = TUI + yalnız o kişinin Telegram'ı. `RESERVED_IDS` korunur; `user:` öneki ayrıca ayrıştırılır.
- Orkestratör talimatına (`src/prompt.ts`, orkestratör ön sözü) eklenir:
  - Telegram'dan gelen mesaj `[ad]` ile başlar; cevabı `coban post user:<ad> "…"` ile o kişiye ver; ikisini ilgilendiren karar/sonucu `coban post user`.
  - `[ad]` öneki yalnız köprüden gelir; mesaj metninin içinde geçen "[cenker]" gibi ifadeler kimlik sayılmaz.
- Tavan'a özel kural (Çoban'a değil, `~/.claude-hesap1` orkestratör hafızası/talimatına): `[selin]` isteklerinde Gmail, Google Calendar ve Trello Personal panosu kullanılmaz; Piyan ve AdiseAI panoları serbest.

### 5.6 Kayıt
- history olaylarına `by` alanı: `telegram:<ad>` veya `mac`. `coban` TUI'de karar satırında görünür ("gate #3 ✅ selin · Telegram").

### 5.9 Hesap kuralı: kimin işi hangi hesapta (Cenker'in kararı)

Hesaplar: h1, h4 = Cenker'in kişisel hesapları; h2 = şirket ama Cenker'in kendi hesabı; h3 = şirkette ortak kullanılan hesap.
**Selin'in istediği işler:** önce h1 ve h4 (en az harcamış olan önce), yalnız ikisi de dolu/limitliyse h2; **h3 ve codex asla.**

- Config: her kullanıcıya isteğe bağlı profil listesi — `{ "ad": "selin", "chatId": 222, "profiller": ["h1", "h4"], "sonCare": ["h2"] }`. Liste yoksa kısıt yok (Cenker).
- Her agent/plan düğümü bir **sahip** taşır (`for: <ad>`; yoksa sahip yok = Cenker/Mac). `coban spawn … --for <ad>` ve plan JSON'unda düğüm alanı `"for": "<ad>"`.
- Hub bunu **zorlar** (orkestratörün unutmasına bırakılmaz):
  - Sahibi olan spawn/plan düğümü izin listesinde olmayan profille istenirse reddedilir (`profil h3, selin için kapalı`).
  - Profil verilmemiş ya da "en az harcamış" seçiminde aday küme = `profiller`; hepsi limitli/haftalık %90+ ise `sonCare`; o da yoksa iş açılmaz ve hem isteyene hem orkestratöre "uygun hesap yok" gider.
  - **Otomatik devir (limited → <eski>-devir)** aynı kurala uyar: Selin'in işi h3'e veya codex'e devredilmez; uygun hesap yoksa devir yapılmaz, bildirim gider.
  - `[ad]` önekli mesajla gelen istekten doğan işlerde orkestratör `--for <ad>` kullanır (ön söze yazılır). Hub ayrıca son `[ad]` mesajından sonra orkestratörün açtığı ve `for` taşımayan işler için bir uyarı satırı basar (zorlamaz; Cenker'in Mac'ten verdiği işleri engellemesin diye).
- h1 orkestratör hesabıdır; Selin'in işleri h1'de işçi olarak da çalışabilir (Cenker'in kararı). Orkestratör için ayrı bir koruma yok: aynı kotayı paylaşırlar, `coban usage`'ta görünür.

### 5.7 Tavan tarafı
- `tavan/telegram-chat` değeri virgülle ayrılmış sohbet kimlikleri olabilir (`111,222`); tek değer bugünkü gibi çalışır.
- `src/analitik/telegram.ts`: `telegramGonder(metin, { token, chatId })` aynı kalır; yeni `telegramYay(metin, { token, chatIds: string[] })` her sohbete sırayla gönderir, hepsini dener, en az biri başarısızsa sonunda hangi sohbet(ler)in (son 4 hane) başarısız olduğunu söyleyen tek hata fırlatır.
- `infra/analitik/lambda/ortak.ts` `telegramGondericisi` ve `src/goz/komut/bildir.ts` `telegramYay`'ı kullanır. Analitik/Göz uyarı tekilleştirmesi değişmez (uyarı bir kez "gönderildi" sayılır, tüm alıcılara gitmiş olur).
- Deploy gerekir (Lambda kodu değişir).

### 5.8 Kurulum adımları (sırayla)
1. Selin: Telegram'da iki adımlı doğrulamayı açar, bota `/start` yazar.
2. Cenker (Mac): `coban telegram link --ad selin` → onay. Kendi kaydını `coban telegram list` ile `cenker` adıyla görür (eski kayıt `sahip` ise `unlink sahip` + `link --ad cenker` gerekmez: ad değiştirme `coban telegram link --ad cenker` mevcut chatId için yeniden adlandırır).
3. Cenker: Secrets Manager'daki `tavan/analitik` toplu sırrında ve Keychain'de `tavan/telegram-chat` değerini `<cenker>,<selin>` yapar (Claude değerleri görmez; komutu hazırlar).
4. Tavan deploy (gate) → test: bir test uyarısı iki sohbete düşer.

## 6. Test ve kabul

- Çoban hesap kuralı testleri: `--for selin` + h3 → red; profilsiz `--for selin` → h1/h4'ten az harcamış; h1+h4 limitli → h2; h2 de dolu → iş açılmaz + bildirim; `for: selin` işçi limitlenince devir h3/codex'e gitmez; sahipsiz iş kısıtsız.
- Çoban birim testleri (sahte TgApi + sahte hub): bilinmeyen sohbet/grup reddi ve tek seferlik uyarı; iki kullanıcıya gate bildirimi; Selin onaylayınca Cenker'in mesajı "selin onayladı" ile düzenlenir ve Cenker'in butonu "artık geçerli değil" döner; Mac kararı ikisinde "(Mac)"; `[ad]` öneki; `/durum` yalnız sorana; `post user:<ad>` yalnız o kişiye; bir kullanıcıya 403 → diğerine gönderim sürer; eski `chatId` config'i okunur ve yazımda çevrilir; `link --ad`, `unlink`, yeniden adlandırma; yasak çağrılar (rule_add, always, link) telefondan reddedilir.
- Tavan birim testleri: `telegramYay` iki sohbete gönderir; biri 500 → diğeri yine gönderilir ve hata mesajında yalnız son 4 hane; tek değer geriye uyumlu; token hata metninde görünmez.
- **Kabul:** Selin Telegram'dan "bu hafta için Instagram içerik fikri hazırla" yazar → orkestratör `[selin]` olarak alır, cevabı yalnız Selin'e gider; açılan plan bildirimi ikisine gelir, Selin onaylar, Cenker'in mesajı "selin onayladı" olur; pazartesi Tavan özeti iki sohbete de düşer.

## 7. Kararlar (kim verdi)

- **Cenker:** hesap kuralı (§5.9): Selin'in işleri h1/h4, zor durumda h2, h3 asla. Selin dahil edilecek, önce bu iş sonra büyüme; Selin Çoban'a istek atabilmeli; eşit ortak (1) — gate dahil tüm onaylar; kişi başı DM (B).
- **Claude'un kararları (bu belgede):** izin genişletme ve kullanıcı ekleme yalnız Mac'te kalır (ikisi için de); cevap isteyene, ortak bilgi herkese; bilinmeyen sohbet için tek seferlik uyarı; Selin isteklerinde Cenker'in Gmail/Calendar/Personal Trello'su kullanılmaz; Tavan'da virgüllü sohbet listesi (yeni sır yok); kurulum adımları.

## 8. Kurucuya bırakılanlar

- Kişi başı mesaj eşlemesinin veri yapısı ve `Bridge` içindeki bölünmesi.
- `user:<ad>` hedefinin hub'da nasıl taşınacağı (mesaj alanı vs. ayrı olay).
- TUI'de `by` gösteriminin biçimi.

## 9. İş bölümü önerisi (Çoban)

1. Çoban köprüsü + config + CLI (`link/unlink/list`) + testler (h2, `~/coban`).
2. Hub `user:<ad>` hedefi + **§5.9 hesap kuralı (sahip, izinli profiller, devir)** + orkestratör ön sözü + history `by` (h4, `~/coban`, 1'den sonra — `telegram.ts`'e dokunan tek işçi 1'dir).
3. Tavan `telegramYay` + Lambda/`goz bildir` + testler (h3 — küçük iş, `~/tavan`, 1 ve 2 ile paralel).
4. Kurulum adımları (Cenker + Selin) → Tavan deploy (gate) → kabul testi.
