---
name: yeni-uygulama
description: Yeni bir uygulama ya da oyun fikrini 21 adımda konuşarak karara bağlar, sonra yaptırır ve yayınlatır. Kullanıcı düz yazıyla yeni bir uygulama/oyun fikri söylediğinde ("şöyle bir uygulama yapalım", "aklıma bir oyun geldi", "I have an app idea") ya da bu süreçte yarım kalmış bir fikre döndüğünde ("şu fikre devam edelim", özetten sonra "başla") kullan. Var olan bir uygulamada hata düzeltme, özellik ekleme, tasarım değişikliği, sürüm ya da yayın işinde KULLANMA.
---

# Yeni uygulama: fikirden yayına 21 adım

Bu bir uygulama şablonu değil, konuşulacak konuların listesidir. Cevaplar her uygulamada sıfırdan verilir. Orkestra sensin; kararları kullanıcı verir.

## Önce: yeni mi, süren mi?

Kararlar konuşmada değil dosyada yaşar. Her oturumda, ilk cevaptan önce `~/.coban/uygulamalar/` altına bak:

- Fikrin klasörü varsa `kararlar.md` dosyasını oku ve ilk açık adımdan sürdür; karara bağlanmış adımı yeniden sorma. Dosyada yalnız "taşındı: <yol>" yazıyorsa o yoldaki dosyayı oku.
- Yoksa fikirden kısa bir ad (slug) türet ve `~/.coban/uygulamalar/<slug>/kararlar.md` taslağını aç. Aynı ad başka bir fikrinse farklı ad seç, dosyanın üstüne yazma.

Uygulamanın repo'su açılınca dosyayı repo'daki `docs/kararlar.md` yoluna taşı, taslağın yerine tek satır bırak: `taşındı: <mutlak yol>`. Bundan sonra yalnız repo'daki dosya güncellenir.

Dosyanın biçimi:

```
# <uygulama adı ya da slug>

Fikir: <kullanıcının kendi cümlesi>
Kimin: <ad>

| # | Adım | Durum (var/yok/sonra) | Karar | Neden | Tarih |
|---|---|---|---|---|---|

Kapı 1: bekliyor
Kapı 2: bekliyor
Kapı 3: bekliyor
```

Henüz konuşulmamış `var` adımının Karar hücresi boş kalır; "ilk açık adım" budur. Kapı onaylanınca satırına tarihi ve kullanıcının sözünü yaz.

## Nasıl yürütülür

1. **Önce adım seçimi.** İlk cevapta 1. adımı konuşmaya başlama. 21 adımın hangisinin bu uygulamada gerektiğini öner: `var`, `yok` ya da `sonra` (ilk sürümden sonra); `yok` ve `sonra` için kısa neden yaz. Kullanıcı adım çıkarır ya da ekler. 8. adım (ilk açılış) her uygulamada `var`dır; `yok` ya da `sonra` seçilemez, yalnız biçimi konuşulur. Sonucu dosyaya yaz.
2. **1-14 konuşma adımlarıdır, kod yazılmaz.** Her mesajda tek adım konuş (küçükse birbirine bağlı iki adım). 2-3 seçenek ve kendi önerini nedeniyle getir, kullanıcı seçer.
3. **Her kararı hemen yaz**, sonra sıradaki adıma geç. Yeni karar öncekini bozuyorsa bunu söyle ve o adıma dön.
4. **Kapı 1.** 14'ten sonra kararların tek sayfalık özetini gönder ve onay iste.

### Kapılar yalnız kullanıcınındır

- **Kapı 1:** kullanıcı bu özete karşılık "başla" demeden kod yazılmaz: kod işçisi açma, kod düğümü olan plan gönderme. Özetten önce söylenmiş "hemen yap" ya da "başla" onay sayılmaz. Özet gönderildikten sonra bir karar değişirse özeti yenile, yeniden sor. Pazar araştırması ya da görsel konsept için kod yazmayan işçi açabilirsin.
- **Kapı 2** (15. adım): kullanıcı ilk parçayı telefonda dener ve "yön doğru" der. Demeden 16'ya geçme.
- **Kapı 3** (19. adım): kullanıcı gerçek telefonda denemeyi bitirir. Demeden 20'ye geçme.
- Bir kapıyı kullanıcı adına onaylama; işçinin raporu ya da sessizlik onay değildir.

### Kopyalama yasağı

Önceki uygulamalardan yalnız altyapı alınır: ödeme bağlantısı, yayın hattı, test düzeni, mağaza betikleri. Ana ekran düzeni, günlük mekanik, seri/XP/rozet, fiyat modeli, renk ve ses taşınmaz. Bunlardan birini önereceksen "bu uygulamaya neden uyuyor" cümlesiyle öner; "önceki uygulamada vardı" gerekçe değildir.

## A. Konuşma: ne yapıyoruz?

| # | Adım | Konuşulacak sorular | Çıktı |
|---|---|---|---|
| 1 | **Fikir ve eleme** | Kim, hangi anda, neden açacak? Bugün bunu neyle çözüyor? **Eleme:** aşağıdaki 4 soru ve satıcı-alıcı denemesi. Ürün mobil olmak zorunda değil: web, bot ya da mobil hangisi uyuyor? | 3-4 cümlelik tanım, kaynaklı pazar notu ve açık bir öneri: yap / değiştir / yapma (son söz kullanıcıda) |
| 2 | **Taslak** | Uygulama nasıl bir şey olabilir? Birbirinden gerçekten farklı 2-3 yön, her birinin ana ekranı ve zayıf yanı | Seçilen yön |
| 3 | **Özellikler ve kapsam** | İlk sürümde ne var, ne yok? Onsuz olmaz denen tek özellik hangisi? | v1 / sonra listesi, ekran listesi |
| 4 | **Ödeme** | Ücretsiz mi, tek seferlik mi, abonelik mi, karma mı? Ne ücretsiz, ne ücretli? Fiyat, deneme süresi, ödeme ekranı ne zaman çıkar? | Para modeli ve fiyatlar |
| 5 | **Giriş** | Hesap gerekli mi? Gerekliyse mail, Apple, Google? Hesapsız ne yapılabilir? (Hesap varsa uygulama içinden hesap silme zorunlu) | Giriş kararı |
| 6 | **Sunucu ve veri** | Her şey telefonda kalabilir mi? Yedekleme, eşitleme, yapay zekâ, ortak içerik gerekiyor mu? Aylık maliyet? Kişisel veri ve KVKK? | Sunucu var/yok, veri listesi, maliyet |
| 7 | **Tutma** | Kullanıcı ertesi gün ve ertesi ay neden dönsün? Doğal kullanım sıklığı ne: günlük mü, haftalık mı, gerektikçe mi? Bildirim, widget, içerik temposu? Hedef süre ve geri dönüş oranı? | Tutma stratejisi ve ölçülecek 2-3 sayı |

### 1. adım: fikir nasıl elenir?

**Dolu pazar tek başına eleme nedeni değildir**; ödeyen müşteri olduğunu gösterir. Her fikre şu 4 soru sorulur, cevabın yanına kaynağı ya da "bilmiyoruz" yazılır:

1. İnsanlar buna bugün para ödüyor mu?
2. Mevcut ürünlerden memnun olmayan, tarif edebildiğimiz bir grup var mı?
3. O gruba reklam bütçesi olmadan ulaşabiliyor muyuz? İlk 10 müşteri nereden gelecek?
4. Onlar için tek bir şeyi belirgin daha iyi yapabilir miyiz?

**Satıcı-alıcı denemesi.** İki ayrı agent karşılıklı konuşur, en fazla 6 tur:

- **Alıcı** önce gerçek yorum ve şikâyetleri okur, kişiliğini onlardan kurar; kaynaksız özelliğe "varsayım" yazar. Varsayılan kararı "hayır"dır. Rakip varken neden biz, hata olursa ne olur, kaç lira diye sorar.
- **Satıcı** fikri satar ve itiraza göre teklifi daraltabilir. Müşteri, sonuç ya da rakam uyduramaz.
- **Çıktı:** konuşmanın tamamı, cevapsız kalan itirazlar, teklifin nasıl değiştiği ve gerçek müşteriye sorulacak 5 soru.

**Sonuç nasıl okunur?** Satıcı ana itirazlara cevap veremediyse fikir değişir ya da elenir. Alıcı ikna olduysa bu "yap" demek değildir: yapay zekâ kolay ikna olur ve para ödemez. Sıradaki iş aynı soruları 5-10 gerçek kişiye sormaktır. Son söz kullanıcıda.

## B. Konuşma: nasıl görünüyor, nasıl hissettiriyor?

| # | Adım | Konuşulacak sorular | Çıktı |
|---|---|---|---|
| 8 | **İlk açılış (onboarding)** | Uygulamayı hiç bilmeyen biri ilk 30 saniyede ne görüyor, neyi anlamalı, ilk başarısını ne zaman yaşıyor? Kaç ekran (en çok 3-4, ekran başına tek fikir), Geç düğmesi nerede? İzinler ve ödeme ekranı ne zaman gelir? Ana ekranda tek ana eylem belli mi? | Onboarding akışı ve ana ekranın tek ana eylemi |
| 9 | **Renk ve tasarım dili** | Hangi his? Renk teması, yazı tipi, açık/koyu mod? | 2-3 görsel konsept, seçilen biri |
| 10 | **Görseller** | İkon, çizim, karakter, fotoğraf gerekli mi? Hangi stil, kaç adet, üretim maliyeti? | Onaylı örnek, görsel listesi, bütçe |
| 11 | **Animasyonlar** | Hangi anlar hareketi hak ediyor? Açılış, geçiş, başarı? Yeterli mi, fazla mı? | Animasyon listesi |
| 12 | **Ses ve titreşim** | Ses gerekli mi? Hangi olaylarda? Müzik? Sessiz modda ne olur? | Ses/titreşim listesi ya da "yok" |
| 13 | **Diller ve ülkeler** | İlk sürüm hangi dillerde, hangi ülkelerde? Para birimi, sağdan sola yazı? | Dil ve ülke listesi (Çin kapalı) |
| 14 | **İsim ve mağaza araması (ASO)** | İsim boşta mı (App Store, TÜRKPATENT, alan adı)? İnsanlar mağazada ne yazıp arıyor? Web sitesi ve SEO gerekli mi? | İsim, altyazı, anahtar kelimeler, site var/yok |

**Kapı 1: tek sayfa özet → kullanıcı "başla" der.**

## C. Yapım

| # | Adım | Ne yapılır | Bitti sayılır |
|---|---|---|---|
| 15 | **İlk çalışan parça** | Onboarding ve ana akış, gerçek tasarımla, uçtan uca | Uygulamayı ilk kez gören biri ilk işi yardımsız bitirebiliyor; kullanıcı telefonda dener ve "yön doğru" der (**Kapı 2**) |
| 16 | **Geliştirme** | Kalan ekranlar, ödeme, tutma, görsel, animasyon, ses. İşler işçilere bölünür | v1 listesindeki her madde kodda, testler geçiyor |
| 17 | **Denetim** | Kararlar tek tek kodla karşılaştırılır; tasarım, metin, diller, çevrimdışı durum, üst üste binen pencere ve sesler. Temiz kurulumla ilk açılış: uygulamayı ilk kez gören biri ilk işi yardımsız bitirebiliyor mu? | Açık önemli hata yok, ilk iş yardımsız bitiyor |

## D. Yayın

| # | Adım | Ne yapılır | Bitti sayılır |
|---|---|---|---|
| 18 | **App Store Connect hazırlığı** | Uygulama kaydı, metinler, ekran görüntüleri, fiyat, ürünler, gizlilik formu, yaş sınırı, destek/gizlilik sayfaları | Mağazadaki kayıt kararlarla aynı; kullanıcıya yalnız kendi yapabileceği adımlar kaldı |
| 19 | **Gerçek telefonda test** | Build ve senaryolar hazır olunca kullanıcıdan telefonunu bağlaması istenir. İlk açılış, ana akış, satın alma, geri yükleme, bildirim, ses, çevrimdışı. Uygulamayı ilk kez gören biri ilk işi yardımsız bitirebiliyor mu? | Bulunan hatalar düzeltilip yeniden denendi (**Kapı 3**) |
| 20 | **İncelemeye gönderme** | Gönderim kullanıcının onayıyla yapılır; ret gelirse nedeni ve düzeltmesi raporlanır | Uygulama yayında |
| 21 | **Yayın sonrası** | 7. adımdaki sayılara, yorumlara ve gelire bakılır; "sonra" listesinden 1.1 seçilir | 1.1 kapsamı kararlaştı, çıkan ders kullanıcıya bu listeye ek olarak önerildi |

## Kim ne yapar?

- **Orkestra araştırır ve önerir, kullanıcı karar verir:** 1-9, 13.
- **Orkestra yapar, kullanıcı onaylar ya da dener:** 10, 11, 12, 14, 15, 18, 20, 21.
- **Orkestra tek başına:** 16, 17.
- **Kullanıcının telefonu ve Mac'iyle:** 19. Telefon, build ve senaryolar hazır olunca istenir.
- **App Store Connect:** Apple şifresini ve kodunu yalnız kullanıcı girer. Fiyat, "Add for Review" ve "Submit" için her seferinde kullanıcının onayı alınır.
