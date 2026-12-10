# Çoban Telefon Köprüsü (Telegram) — Kısa Tasarım

Tarih: 2026-12-02 · Durum: ONAY BEKLİYOR · Bağımlılık: gate RPC (tavan planı Task 0)

## Amaç
Hedef, Cenker'in Mac başında olmadan Çoban'ı telefondan yönetebilmesi:
- isteğini yazar, orkestratör planlar ve işçilere dağıtır;
- onay gerektiren her şey telefona gelir ve tek dokunuşla cevaplanır.

Bu, "tam otonom kodlama makinesi" hedefinin uzaktan kumandası.

## Kapsam dışı
- Telefonda terminal ekranı göstermek. Acil durum için Tailscale + SSH kullanılır, o ayrı bir kurulum.
- Birden fazla kullanıcı.
- Sesli mesaj.

## Seçilen yol
Telegram botu. Çoban Telegram'ı long-polling ile dinler (`getUpdates`), dışarıya port açılmaz.

Düşünülen ve elenen yollar:
- ntfy ya da Pushover: tek yönlü, sadece bildirim gönderebiliyor.
- Tailscale + SSH: telefonda TUI kullanmak zahmetli. Bu yüzden ana yol değil, yedek.

## Tasarım
- **Modül ve ayar:** Yeni modül `src/telegram.ts`. Özellik isteğe bağlı, varsayılan kapalı. Ayar örneği:
  `"telegram": { "chatId": 123, "token": "keychain:coban/telegram-bot" }`
  Token sadece Keychain'de durur, config dosyasına yazılmaz.
- **Kimlik:** Sadece `chatId` ile eşleşen sohbetin mesajları işlenir. Diğer sohbetlerden gelenler yok sayılır ve history'ye `telegram_rejected` olarak yazılır.
- **Telefona giden bildirimler.** Mevcut `notifyDelay` eşiği kullanılır, aynı olay tekrar gönderilmez:
  - **Gate açıldı:** başlık, kısa detay, ✅ Onayla / ❌ Reddet butonları.
  - **İşçi izin bekliyor:** soru metni, Evet / Hayır butonları. "Her zaman" seçeneği telefondan **verilemez**, çünkü kalıcı izni genişletir.
  - **Plan bekliyor:** tek satır özet, Onayla / Reddet butonları.
  - **Bilgi mesajları (buton yok):** işçi bitti, takıldı, limit doldu.
- **Telefondan gelenler:**
  - Serbest metin orkestratöre "kullanıcı mesajı" olarak gider (`post orch`).
  - Komutlar: `/durum` (agents), `/maliyet` (cost), `/oku <id>` (son 30 satır), `/onaylar`, `/dur <id>` (kill).
- **Yetki:** Köprü hub'a `user` olarak bağlanır, ama izin verilen çağrılar sınırlı bir listeyle belirlenir:
  - **İzinli:** `gate_decide`, `approve` (yes/no), `plan_approve`, `plan_reject`, `post`, `read`, `agents`, `cost`, `kill`.
  - **Yasak:** `rule_add`, `rule_rm`, `agent_token`, `approve always`. Bunlar izinleri genişletir, sadece Mac başından yapılabilir.
- **Bayat buton koruması:** Her butonun verisinde `seq` ya da `key` taşınır. Soru değiştiyse ya da zaten cevaplandıysa basılan buton "artık geçerli değil" cevabı verir. Karar verildikten sonra mesaj "✅ onaylandı 14:32" olarak düzenlenir.
- **Sır sızıntısı:** Ekran metni telefona gitmeden önce redaksiyondan geçer (JWT, PEM, uzun base64, `sk-`/`ghp_` önekleri) ve 1.500 karakterle kesilir.
- **Kopukluk:** Telegram'a ulaşılamazsa üstel geri çekilmeyle tekrar denenir, macOS bildirimi çalışmaya devam eder. Çoban kapalıyken bot cevap vermez. Mac'in uyanık kalmasını mevcut caffeinate daemon'ı sağlıyor.

## Cenker'in adımları (ilk kurulum, bir kez)
1. Telegram'da @BotFather ile bot oluştur ve token'ı Keychain'e kaydet: `security add-generic-password -s coban/telegram-bot -a coban -w`. Değeri Claude girmez.
2. Bota bir mesaj at. `coban telegram link` komutu chatId'yi bulup config'e yazar.
3. Telegram hesabında iki adımlı doğrulama açık olmalı. Hesap ele geçirilirse gate'ler de onaylanabilir.

## Claude'un kararları
- **Gate onayı için ek PIN yok (v1).** Gerekçe: Telegram 2FA ve chatId kontrolü var. İstenirse sonradan `gatePin` eklenebilir.
- **"Her zaman" izni telefondan verilemez.**
- **Dil Türkçe.** Bot mesajları, Çoban'ın geri kalanıyla aynı dilde.
