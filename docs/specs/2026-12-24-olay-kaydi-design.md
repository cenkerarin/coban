# Çoban: yapılandırılmış olay kaydı, haftalık değerlendirme ve eval seti — tasarım

Durum: taslak (2026-12-24) · yalnız tasarım, kod yok · "kendini geliştiren orkestra" araştırmasına veri biriktirmek için (Trello Tavan kartı RcTlmwr4)

## 1. Amaç ve neden

Bugün Çoban'ın kalıcı izi `~/.coban/history.jsonl`'dır (`src/history.ts`): TUI akışının satırları, mesajlar ve işçi başına tek bir `cost` kaydı. Bu kayıt **insan okusun diye** yazılmıştır: metin serbest Türkçe (`gate #3 onaylandı: …`), alanlar olaya göre değişir, 5 MB'ta `.1`'e döner ve ikinci dönüşte eskisi silinir, metin 2000 karakterde kırpılır. Şu sorulara buradan güvenilir cevap çıkmaz:

- Bir görev (plan düğümü) kaç dakika sürdü, kaç verify denemesi aldı, kaç kez devredildi, sonunda bitti mi, öldürüldü mü?
- Bir gate ne kadar bekledi, kim karar verdi?
- Hangi görevin PR'ı birleşti, hangisi sonradan geri alındı?

Bu iş bittiğinde Çoban her görevin yaşam döngüsünü **makinenin okuyacağı, sürümlü, kalıcı** bir olay günlüğüne yazar; haftada bir `coban retro` bu günlükten bir özet çıkarıp orkestratöre kural/skill önerileri hazırlatır, kullanıcı onaylar; `coban eval cikar` geçmişten ~30 görevlik tekrar oynatılabilir bir set çıkarır. Çoban genel/MIT kalır: Tavan'a özel analiz Çoban'a girmez, Çoban yalnız **kayıt + export arayüzü** sağlar.

## 2. Hedefler, hedef dışı, anti-hedefler

**Hedefler**
- H1: Her görev için tek bir kimlik (`is`) ve bu kimliğe bağlı olaylar: başladı, plan düğümü, verify denemeleri, gate/izin kararları, devirler, maliyet, sonuç.
- H2: Her alanın tek, belirli bir kaynağı var (§6 tablosu); tahmin edilen/türetilen alan yok, türetme okuma tarafında.
- H3: Sonradan bilgi ekleme (PR, merge, revert) **ek olay** ile yapılır; geçmiş satır asla yeniden yazılmaz.
- H4: Şema sürümlü (`v`), okuyucu bilmediği alanı ve olay türünü yok sayar.
- H5: `coban retro`: haftalık özet → orkestratör önerileri → kullanıcı onayı → onaylanan öneri belirli bir yere yazılır, onay da kayda geçer.
- H6: `coban eval cikar`: geçmişten seçilmiş ~30 görev, tekrar oynatmaya yetecek bilgiyle (görev metni, başlangıç commit'i, verify komutu, beklenen sonuç).
- H7: `coban olay export`: kararlı JSONL çıktısı; dış analiz (Tavan araştırması dahil) yalnız bunu okur.

**Hedef dışı:** tekrar oynatma koşucusunun kendisi (`coban eval oynat` — ayrı spec), otomatik kural uygulama, uzak sunucuya gönderim, web paneli, Tavan'a özel metrik/rapor, LLM ile görev sınıflandırma.

**Anti-hedefler (çalışsa da başarısızlık sayılır)**
- Olay kaydına bir sırrın (token, API anahtarı, Keychain değeri, `.env` içeriği) ya da Çoban'ı kullanan projenin son kullanıcı verisinin (ör. Piyan kullanıcılarının e-posta/telefon/ödeme bilgisi) girmesi.
- Kaydın hub'ı yavaşlatması veya hata vermesi (history gibi: yazılamazsa sessizce geçilir).
- Bir kullanıcının (`sahip`) başka bir kullanıcının görev metnini `retro`/`export`/`eval` ile görmesi (runAs işçisi ve telefondan istekler dahil).
- Retro önerisinin onaysız uygulanması; telefondan izin genişletme (`rules`) onayı (telefon köprüsü ve çoklu kullanıcı spec'lerinin anti-hedefi aynen geçerli).

## 3. Kısıtlar

- `history.jsonl` davranışı değişmez: TUI, `coban history`, `coban export`, `loadGateSeq` onu okumaya devam eder.
- Sırlar ve kişisel veri: `src/redact.ts` desenleri + kırpma; ekran içeriği, mesaj gövdeleri, gate `detail`'i ve `run` komutu olay kaydına **hiç** girmez (gate'ten yalnız `runSha`, history'deki gibi).
- Tek süreç yazar (hub). CLI yalnız okur; sonradan ekleme (PR/merge) de hub soketi üzerinden yapılır (`olay_ekle` yöntemi), böylece sıra ve izinler tek yerde.
- Çoklu kullanıcı spec'i (`docs/specs/2026-12-03-coklu-kullanici-design.md`) geçerli: `sahip` = `--for`/plan `for`, `by` = `telegram:<ad>` | `mac` | `policy:<rol>` | agent id.
- Node yerleşik modülleri dışında bağımlılık yok.

## 4. Yaklaşımlar

- **A) `history.jsonl`'ı genişletmek** (`HistoryEntry`'ye yeni alanlar + yeni `kind`'lar). Az kod; ama history'nin 5 MB döndürmesi veriyi siler, `text` insan için yazılmış Türkçe, TUI'nin akışı yeni gürültüyle dolar, `MAX_TEXT` kırpması ve "her şey isteğe bağlı alan" yapısı şemayı bulanıklaştırır. Elendi.
- **B) Ayrı, sürümlü JSONL olay günlüğü (seçildi).** `history` insan akışı olarak kalır; olay günlüğü hub'daki **aynı noktalardan** (`record` çağrılarının yanından) ayrı bir `olay(...)` çağrısıyla yazılır. Döndürme silmez, aylık dosyaya geçer. Kod biraz daha fazla; iki kayıt birbirine `ts` + `id` + (gate için) `gate` ile bağlanabilir.
- **C) history'den sonradan türetmek** (ayrıştırıcı). Kod yazmadan geçmişe dönük veri verir ama görev metni, başlangıç commit'i, verify deneme sayısı, bekleme süresi history'de yok; serbest metni ayrıştırmak kırılgan. Yalnız bir kerelik "geçmişi içe al" aracı olarak düşünülebilir (§12 açık karar K6).

## 5. Tasarım: olay günlüğü

### 5.1 Dosya yeri, döndürme, izinler
- Yer: `STATE_DIR/olay/YYYY-MM.jsonl` (UTC ayı; varsayılan `~/.coban/olay/2026-12.jsonl`). `COBAN_OLAY_DIR` ortam değişkeni testler için dizini değiştirir (`COBAN_HISTORY` gibi).
- Döndürme: ay değişince yeni dosya; **silme yok**. Ay dosyası 50 MB'ı geçerse `YYYY-MM.N.jsonl` (N=2,3…) ile devam. Saklama süresi config: `olay.saklaAy` (varsayılan yok = sonsuz); varsa hub açılışında daha eski ay dosyaları silinir (history'ye `olay: N ay dosyası silindi` yazılır).
- İzinler: dizin `0700`, dosyalar `0600` (history ile aynı kullanıcı; runAs işçileri dosyayı doğrudan okuyamaz, yalnız soketten süzülmüş görür).
- Kapatma: config `olay.kapali: true` → hiç yazılmaz (genel araç; isteyen açmaz).

### 5.2 Satır biçimi (şema v1)
Her satır bir JSON nesnesi:
```json
{ "v": 1, "ts": 1766570000000, "t": "gorev.basladi", "is": "01JFZ…", "id": "ui-1", "sahip": "selin", "by": "mac", … }
```
- `v`: şema sürümü (tam sayı). Geriye uyumlu ekleme (yeni isteğe bağlı alan, yeni `t`) sürümü **artırmaz**; alan anlamı/türü değişirse artar. Okuyucu `v` büyükse uyarır, bilinen alanları okur.
- `ts`: ms, olayın gerçekleştiği an (kaynağın kendi zamanı varsa o: ör. `finalizeCost`'ta `row.endedAt`).
- `t`: olay türü (§5.4).
- `is`: görev kimliği (§5.3). Görevle ilgisi olmayan olaylarda (plan önerisi, retro) yok.
- `id`: olayın ilgili olduğu agent id'si (history'deki `id` ile aynı anlam).
- `sahip`, `rol`, `by`: history ile aynı anlam ve aynı kaynak (`Hub.record`'daki türetme, §6).
- Satır üst sınırı 8 KB; aşan satırda serbest metin alanları (`gorev.metin`, `ozet`) kısaltılır, sayılar korunur.

### 5.3 Görev kimliği (`is`) ve zincir
Agent id'leri yeniden kullanılır (`newId`, öldürülmüş adla yeniden spawn), bu yüzden bağlayıcı anahtar ayrı:
- `is`: zaman sıralı rastgele kimlik (ULID benzeri: 48 bit ms + 80 bit rastgele, Crockford base32), **işçi spawn edildiğinde** (`Hub.spawn`, `role: 'worker'`) ya da **kuyruğa alındığında** (`Hub.enqueue`) üretilir ve `Job`'a/`Queued`'a (`src/orch.ts`) konur. Kuyruktan başlayan iş aynı `is`'i taşır.
- Devir (`Hub.takeover`): yeni işçi **aynı `is`'i** devralır; `devir` olayı `onceki`/`sonraki` agent id'lerini taşır. Böylece "bir görev" = bir `is`, içinde 1..n işçi.
- Plan: `Hub.approvePlan` her plan için `plan` kimliği (`p-<planSeq>`; `PendingPlan.seq` kullanılır) verir; düğümden doğan görevin `gorev.basladi` olayı `plan` ve `dugum` (= `PlanNode.id`) taşır. `planOf` (bugün yalnız başlık) yanına `planIdOf` eklenir.
- Orkestratör ve manuel agent'lar görev değildir: `is` almazlar; onların olayları (`gate`, `onay`) `is` olmadan, `id` ile yazılır.

### 5.4 Olay türleri
| `t` | Ne zaman | Önemli alanlar |
|---|---|---|
| `gorev.kuyruk` | `enqueue` | `after[]`, `profil?`, `gorev` (§7.2) |
| `gorev.basladi` | işçi `spawn` | `profil`, `model`, `hesap`, `cmd` (yalnız ikili adı: `claude`/`codex`…), `cwd` (§7.3), `dal?`, `worktree` (bool), `basSha?`, `verify?`, `plan?`, `dugum?`, `gorev` |
| `plan.onerildi` | `setPlan` | `plan`, `baslik`, `dugumler[]` (her biri `{id, profil, after, for?, verify?, dosyaSayisi}` — görev metni yok), `uyarilar` (sayı) |
| `plan.karar` | `approvePlan` / `rejectPlan` | `plan`, `karar` (`onay`/`red`), `beklemeMs`, `baslayan[]`, `kuyruk[]`, `basarisiz` (sayı) |
| `verify` | `Hub.verify` sonucu (`runVerify` döndüğünde) | `deneme`, `max`, `sonuc` (`gecti`/`kaldi`/`vazgecti`/`sure-doldu`: süre aşımı, `kod` yok), `kod`, `ms` |
| `gate.acildi` | `requestGate` | `gate`, `cls`, `runSha?`, `onaylayanlar?`, `oto` (bool) |
| `gate.karar` | `requestGate` (otomatik) / `decideGate` / zaman aşımı | `gate`, `karar` (`evet`/`hayir`/`zamanasimi`), `by`, `beklemeMs` (= karar − `Gate.at`) |
| `gate.red` | `decideGate` yetkisiz karar, `claimGate` reddi | `gate`, `neden` (`ClaimRefusal` veya `yetki`) |
| `gate.sonuc` | `reportGate` / `startGateRun` bitişi | `gate`, `ok`, `ms?`, `geriAlVar` (bool; geri alma metni yazılmaz) |
| `onay` | işçi izin sorusu cevaplandı: `answer`/`answerOption` (insan) ve `autoApprove` (kural) | `soru` (`Prompt.key`'in sha256'sı, ilk 16 hane), `secim` (`evet`/`hayir`/seçenek sırası), `by` (`mac`/`telegram:<ad>`/`kural:<n>`), `beklemeMs` (blocked'a geçişten cevaba) |
| `limit` | agent `status` → `limited` (`spawn` içindeki `status` dinleyicisi) | `profil`, `resetAt?` |
| `devir` | `handoff` / `takeover` / `resume` sonucu (bugünkü `emit('handoff')` noktaları) | `neden` (`limit`/`crash`/`resume`), `onceki`, `sonraki?`, `oncekiProfil`, `sonrakiProfil?`, `sonuc` (`devredildi`/`hesapyok`/`bekliyor`/`basarisiz`), `bekleUntil?`, `denenen[]` |
| `maliyet` | `finalizeCost` | `CostEvent`'in tüm alanları aynen (`profile, model, role, status, ms, in, out, cacheWrite, cacheRead, usd?, plan?`) |
| `gorev.bitti` | işçinin görev sonucu belli olduğunda (§5.5) | `sonuc`, `ms` (taskStart'tan), `verifySon?`, `commitSayisi?`, `sonSha?` |
| `pr` | sonradan ekleme (§5.6) | `url`, `no?`, `dal`, `durum` (`acik`/`birlesti`/`kapandi`), `mergeSha?` |
| `geri_alindi` | sonradan ekleme (§5.6) | `sha` (revert commit'i), `hedefSha`, `kaynak` (`elle`/`tara`) |
| `birlesti` | hub'ın `merge` yöntemi (`mergeWorktree`) başarılı | `dal`, `sha`, `test` (`gecti`/`atlandi`) |
| `retro.oneri` / `retro.karar` | §8 | `hafta`, `oneri` id'leri, `karar`, `hedef` |

Mesajlar (`post`) olay kaydına **girmez** (gövde gizlilik riski; sayıları retro için yeterli değil). Yerine `gorev.bitti` görevin aldığı/gönderdiği mesaj **sayılarını** taşır (`msgIn`, `msgOut`; kaynak `Hub.post` sayaçları).

### 5.5 Sonuç (`gorev.bitti.sonuc`)
Görev başına tek `gorev.bitti` yazılır (devirle biten ara işçiler için değil, zincirin sonu için). Değerler ve kaynakları:
- `bitti`: işçi `doneSeen`'e girdi (`markFinished`) ve sonra kendisi kapandı (`exited`, `CLEAN_EXIT`) ya da hub'ın kendi kapatması (otomatik kaldırma) — yazım anı kapanış.
- `bitti_sayildi`: `kill(..., { done: true })` (`coban kill --done`); `verify geçmeden bitti sayıldı` notu varsa `verifySon` bunu gösterir.
- `oldurildu`: `kill` bitmemiş işte (`killed.add`), `force` dahil.
- `coktu`: `exited` + temiz olmayan çıkış kodu + `doneSeen` yok ve devir yapılmadı (`handoff('crash')` `none()` döndü).
- `devredilemedi`: limit/çökme sonrası devir yapılamadı ve iş bekletilmedi (`handoff` `fail` yolları); `bekliyor` durumundaki iş henüz bitmemiştir, olay yazılmaz.
- `oturum_bitti`: hub kapanırken (`shutdown`) hâlâ açık olan görev; `session.json`'a taşınan iş sonraki oturumda aynı `is` ile sürerse (K4) bu değer yerine olay hiç yazılmaz.

`ms`: `taskStart` (devirde ilk işçinin `startedAt`'ı korunur) → sonuç anı. `commitSayisi`/`sonSha`: `startHead` ile `gitHead` farkı (`src/orch.ts`), yalnız git içindeyse.

### 5.6 Sonradan ekleme: PR, merge, revert
Geçmiş satır değişmez; yeni olay `is` ile bağlanır.
1. **Hub içinden, otomatik:** `merge` yöntemi başarılıysa `birlesti` (dal + birleşme commit'i). `job.branch` → `is` eşlemesi `Job`'dan.
2. **Elle / orkestratörden:** `coban olay pr <agent-id|is> --url <url> [--durum acik|birlesti|kapandi] [--merge-sha <sha>]` ve `coban olay geri-al <is> --sha <sha>`. Soket yöntemi `olay_ekle` (PRIVILEGED: kullanıcı veya orkestratör; işçi kendi `is`'i için yalnız `pr --durum acik` ekleyebilir). Orkestratör ön sözüne bir satır: "PR açtırdığında `coban olay pr <id> --url …` yaz."
3. **Tarama:** `coban olay tara [--repo <dizin>] [--gun 30]`: olay günlüğündeki `dal`/`basSha` bilgisiyle repo'da `git log --merges --first-parent <ana dal>` ve `git log --grep '^This reverts commit'` okur; eşleşen ve henüz kayıtlı olmayan `birlesti`/`geri_alindi` olaylarını `kaynak: 'tara'` ile ekler. `gh` varsa ve `--gh` verildiyse `gh pr list --state all --json number,url,headRefName,state,mergeCommit` ile `pr` olayları. Ağ çağrısı yalnız `--gh` ile; varsayılan yalnız yerel git. Aynı bilgi iki kez eklenmez (`is`+`t`+`sha`/`url` tekilliği okurken de kontrol edilir).

`retro` ve `eval cikar` çalışmadan önce son 14 gün için `tara`'yı (yerel) otomatik çalıştırır.

## 6. Alan → kaynak tablosu

| Alan | Olay | Kaynak (fonksiyon / veri) |
|---|---|---|
| `is` | tümü (görev) | yeni `newIs()`; `Hub.spawn`/`Hub.enqueue`'da üretilir, `Job.is`/`Queued.is`'te taşınır; `takeover` yeni işçinin `Job`'una kopyalar |
| `id` | tümü | `Agent.id` (`Hub.newId`) |
| `sahip` | tümü | `Hub.record`'daki türetme aynen: `e.sahip ?? agent.owner ?? to(user:<ad>)`; gate'te `Gate.owner` (`gateOwnerOf`) |
| `rol` | tümü | `Hub.roles.get(agent)` / `Gate.rol` (`roleOf(cfg, owner)`) |
| `by` | `plan.karar`, `gate.karar`, `onay`, kill | `Hub.handle`'daki `by` (`telegram:<ad>`/`mac`/caller); otomatik gate'te `policy:<rol>`; kural onayında `kural:<n>` (`autoApprove`'daki `i+1`) |
| `profil`, `hesap` | `gorev.basladi` | `Hub.profile(Hub.hesap(for, profile))` → `Profile.id`; `hesap` = `Profile` config dizini adı (`configDir`, `src/usage.ts`), yol değil yalnız son bileşen |
| `model` | `gorev.basladi` | `Agent.model` (`spawn`'daki `model` hesabı) |
| `cmd` | `gorev.basladi` | `Profile.cmd`'nin ilk kelimesi (`path.basename`) |
| `gorev` | `gorev.basladi`, `gorev.kuyruk` | `spawn` girdisi `o.task` (WORKER_PREAMBLE **eklenmeden önce**), §7.2 ile işlenmiş |
| `plan`, `dugum` | `gorev.basladi` | `approvePlan`'daki `PendingPlan.seq` + `PlanNode.id`; `planIdOf` haritası |
| `basSha`, `dal`, `worktree` | `gorev.basladi` | `gitStart(cwd)` (`startHead`), `addWorktree` sonucu, `Job.branch` |
| `verify`, `deneme`, `max`, `sonuc`, `kod`, `ms` | `verify` | `Hub.verify`: `job.verify`, `job.verifyTries`, `cfg.verifyTries ?? 3`, `runVerify` → `{code}`; `ms` çağrı öncesi/sonrası saat |
| `gate`, `cls`, `runSha`, `onaylayanlar` | `gate.*` | `requestGate`: `seq`, `cls`, `runSha(run)`, `rule.approvers` |
| `beklemeMs` (gate) | `gate.karar` | `Gate.decidedAt - Gate.at` (`Gates.decide`, `src/gate.ts`) |
| zaman aşımı | `gate.karar` | `Gates.wait`'in karar vermeden dönmesi (`gateDecisionLine`'daki 'zaman aşımı' durumu) |
| `soru`, `secim`, `beklemeMs` (onay) | `onay` | `answer`/`answerOption`: `parsePrompt(...).key`, `choice`/`index`; blocked başlangıcı: `status` dinleyicisinde `blocked` anı (yeni `blockedAt` haritası) |
| `resetAt` | `limit` | `usage()` → `AccountUsage.limitResetAt` (varsa) |
| `neden`, `onceki`, `sonraki`, `denenen`, `bekleUntil` | `devir` | `handoff`(`reason`, `chain.tried`, `first[1]`) ve `takeover`(`b.id`, `target.profileId`); bugünkü `emit('handoff', …)` çağrılarının yanına |
| maliyet alanları | `maliyet` | `finalizeCost` → `buildCost` → `CostEvent` (history'deki `cost` kaydıyla birebir aynı sayılar) |
| `sonuc`, `ms`, `commitSayisi`, `sonSha`, `msgIn/Out` | `gorev.bitti` | §5.5; `taskStart`, `doneSeen`, `killed`, `kill` `opts`, `exitCode`, `startHead`+`gitHead`, `Hub.post` sayaçları |
| `pr`, `birlesti`, `geri_alindi` alanları | sonradan | `Hub.handle` `merge` (`mergeWorktree` dönüşü), `olay_ekle` soket yöntemi, `coban olay tara` (git log / gh) |

**Doğrulama kuralı (uygulamada test):** §5.4'teki her alan bu tabloda bir satırla eşleşir; tabloda kaynağı olmayan alan yazılmaz.

## 7. Gizlilik

### 7.1 Asla girmeyenler
Ekran içeriği (`screenText`, devir ekranı, devir notu), mesaj gövdeleri, gate `title`/`detail`/`run`, `gate-report` özeti ve geri alma metni, izin sorusunun metni (`Prompt.text`; yalnız anahtarının özeti), ortam değişkenleri, token'lar, mutlak ev dizini yolları.

### 7.2 Görev metni
Görev metni eval için gereklidir ama en riskli alandır. Config `olay.gorevMetni`:
- `"kirp"` (varsayılan): `redact()` → kontrol karakterleri temizlenir → ilk 500 karakter + `…`. Ayrıca `gorevSha` (tam metnin sha256'sı) yazılır.
- `"tam"`: `redact()` uygulanmış tam metin **olay satırına değil**, `STATE_DIR/olay/metin/<gorevSha>.txt` (0600) dosyasına; satırda yalnız `gorevSha` + kırpılmış ilk 200 karakter. Eval seti tam metni buradan alır. Silmek kolay: dizin silinince satırlar bozulmaz.
- `"yok"`: yalnız `gorevSha` ve uzunluk.
- Ek maskeleme: config `olay.maske: string[]` (regex kaynakları, `ruleRegex` ile aynı güvenli derleme, `safeTest` sınırlarıyla) — proje kendi kişisel veri desenlerini ekler (e-posta, telefon, TCKN). Çoban'ın varsayılan listesine genel e-posta ve telefon deseni eklenir (yalnız olay kaydında; `redact.ts`'in Telegram davranışı değişmez).
- Görev metnine kullanıcı verisi yapıştırılmaması kullanıcının sorumluluğudur; Çoban yalnız desen maskeler. Bu, belgeye ve `coban olay` yardımına yazılır.

### 7.3 Yollar
`cwd` ev dizini `~` ile kısaltılır ve yalnız repo kökünden göreli biçimde de tutulur (`repo`: repo kök dizininin adı, `alt`: göreli yol). Mutlak yol yazılmaz.

### 7.4 İki (N) kullanıcı
- Her görev olayı `sahip` taşır (yoksa sahip = config'teki varsayılan rol/Mac kullanıcısı; alan yazılmaz).
- `coban olay export`, `retro`, `eval cikar` **varsayılan olarak tüm sahipleri** yalnız Mac başındaki kullanıcıya gösterir; `--sahip <ad>` süzer. Soket üzerinden runAs işçisi veya telefon `olay` okursa yalnız kendi `sahip`'inin satırlarını alır (`coban history`'deki süzgecin aynısı).
- Config `olay.haric: string[]` — bu sahiplerin görev metni hiç yazılmaz (`gorevMetni: "yok"` gibi davranılır), sayılar yine yazılır. Ör. bir ortak kendi isteklerinin metninin araştırma verisine girmesini istemezse.
- Eval setine bir sahibin görevi yalnız `--sahip` ile açıkça istenirse ya da sahip yoksa girer (varsayılan: yalnız sahipsiz görevler + `--sahip` ile listelenenler).

## 8. Haftalık değerlendirme: `coban retro`

### 8.1 Akış
1. `coban retro [--hafta 2026-W52] [--sahip <ad>]` (Mac) — ya da config `retro.oto: true` + `retro.gun: "pzt"` ile hub haftada bir, o günün gecesinde kendisi başlatır (README: Kendiliğinden haftalık retro). Öneriler yine tek tek onaylanır.
2. Çoban olay günlüğünden **saf** bir özet çıkarır (`retroOzet(olaylar, aralik)`): görev sayısı ve sonuç dağılımı, ortalama/en uzun süre, verify deneme dağılımı ve en çok kalan verify komutları, devir sayısı ve nedenleri, gate bekleme süreleri (medyan/en uzun, sınıfa göre), elle cevaplanan izin soruları (aynı `soru` özeti kaç kez → kural adayı), maliyet (profil/model başına), birleşen/geri alınan PR sayısı. Görev metinleri özete **girmez**; yalnız sorunlu görevlerin `is` + ilk 80 karakteri (kırpılmış metinden) listelenir.
3. Özet orkestratöre bir görev olarak gider (`post orch`), sabit bir talimatla: "Bu özete bakarak en fazla 5 öneri yap; her biri `{tur, baslik, ozet, gerekce, icerik, kanit: is[]}` JSON'u; `tur` ∈ `kural` (izin kuralı), `talimat` (orkestratör notu), `skill` (skill dosyası), `config` (ör. `verifyTries`). Sonucu `coban retro oner <dosya.json>` ile gönder."
4. `retro oner`: Çoban öneriyi doğrular (şema, boyut ≤ 4 KB/öneri, `kural` için `ruleRegex` derlenebilirliği), `STATE_DIR/retro/2026-W52.json`'a yazar, olay günlüğüne `retro.oneri` ekler ve plan onayı gibi TUI'de (ve telefonda, `kural`/`config` hariç) gösterir.
5. Kullanıcı her öneriyi tek tek **onaylar / reddeder / düzenleyip onaylar** (`coban retro karar <n> evet|hayir`). `retro.karar` olayı `by` ile yazılır.

### 8.2 Onaylananlar nereye yazılır
| `tur` | Hedef | Not |
|---|---|---|
| `kural` | config `rules` (`saveRules`) | Yalnız Mac'ten (telefondan `rule_add` yasağı gibi). Kural metni onaylanan haliyle, `kaynak: "retro:2026-W52#n"` notuyla. |
| `talimat` | `STATE_DIR/orkestra-notlari.md` (sona ek, tarih + kaynak başlığıyla) | `ORCH_PROMPT` sonuna "Kullanıcının onayladığı notlar" bölümü olarak eklenir (yeni orkestratör açılışında); dosya 8 KB'ı aşarsa retro "notları sadeleştir" önerisi üretir. |
| `skill` | config `retro.skillDizini` (varsayılan yok) altında `<ad>/SKILL.md` | Dizin tanımlı değilse öneri yalnız `STATE_DIR/retro/skill-<ad>.md` olarak kalır, kullanıcı elle taşır. Çoban hangi skill sistemini kullandığınızı varsaymaz. |
| `config` | yalnız bir izin listesi: `verifyTries`, `notifyDelay`, `gatePolicy` önerisi metin olarak | Çoban config'i otomatik değiştirmez (`gatePolicy` güvenlik alanı); onaylanan öneri "uygulanacak değişiklik" olarak `retro/<hafta>.json`'da kalır ve kullanıcıya komut gösterilir. |

Reddedilen öneriler de saklanır: sonraki haftanın özetine "geçen hafta reddedilenler" girer (aynı öneri tekrar etmesin).

### 8.3 Çoban'da olmayan
Retro'nun özet çıkarması geneldir; "hangi önerinin işe yaradığı" analizi (öneri öncesi/sonrası metrik) araştırma tarafında `export` ile yapılır. `retro.karar` olayları bu analiz için yeterli bağlamı taşır (hafta, öneri türü, onay anı).

## 9. Eval seti: `coban eval cikar`

### 9.1 Seçim
`coban eval cikar [--n 30] [--gun 60] [--sahip <ad>…] [--out <dizin>]`:
1. Aday: `gorev.basladi` + `gorev.bitti` olan, `basSha` bilinen (git içinde), görev metni `tam` ya da `kirp` iken 500 karakteri aşmamış (kırpılmamış) görevler. Devir zinciri tek görev sayılır.
2. Etiket (beklenen sonuç): `iyi` = `bitti` + verify geçti (varsa) + (PR biliniyorsa birleşti ve 14 gün içinde geri alınmadı); `kotu` = `oldurildu`/`coktu`/`vazgecti` veya geri alındı; geri kalanı `belirsiz` (sete alınmaz, `--belirsiz` ile alınır).
3. Katmanlı örnekleme (deterministik, `--tohum` ile): sonuç etiketine, verify'ın olup olmamasına, süre dilimine (<10 dk, 10–60 dk, >60 dk) ve repo'ya göre dengeli; varsayılan oran %70 `iyi` / %30 `kotu`. Aynı `gorevSha`'lı tekrarlardan biri alınır.
4. Hariç: `olay.haric` sahipleri, `--sahip` ile istenmemiş sahipler, `gorevMetni: "yok"` ile yazılmış görevler, maske uygulanmış (`‹gizli›` içeren) görev metinleri (gizli veri vardıysa görev muhtemelen oynatılamaz; `--maskeli` ile alınır).

### 9.2 Çıktı (kararlı arayüz)
`<out>/manifest.json` (`{ v: 1, olusturma, kaynakAralik, tohum, n, filtreler }`) ve `<out>/gorevler.jsonl`, satır başına:
```json
{ "is": "01JF…", "repo": "coban", "basSha": "be9653f…", "dal": "coban/ui-1", "gorev": "…", "verify": "npm test",
  "plan": { "baslik": "…", "dugum": "ui-1", "after": [] }, "profil": "h2", "model": "claude-…",
  "beklenen": { "etiket": "iyi", "sonuc": "bitti", "verifyDeneme": 1, "pr": { "durum": "birlesti" } },
  "olcum": { "ms": 1260000, "usd": 1.82, "token": 812345, "devir": 0, "gateBeklemeMs": 0, "elleOnay": 2 } }
```
Tekrar oynatma için gereken: `repo` + `basSha` (checkout), `gorev`, `verify` (başarı ölçütü), `olcum` (karşılaştırma tabanı). Repo'nun kendisi kopyalanmaz; oynatıcı yerel klonu kullanır. Çoban oynatıcıyı bu spec'te yazmaz (§2 hedef dışı) ama biçimi buna göre sabitler. (Sonradan eklendi: `coban eval oynat`, README "Eval oynatma"; satıra isteğe bağlı `alt` — repo içi klasör — girdi.)

## 10. Export arayüzü

`coban olay export [--from 2026-12-01] [--to …] [--sahip <ad>] [--tur gorev.*,gate.*] [--gorev-metni yok|kirp]` → stdout'a JSONL, satırlar §5.2 biçiminde, `v` korunur. `--ozet` ile görev başına tek satır (olaylar `is` ile katlanmış: `basladi`…`bitti`, `verifyDeneme`, `devir`, `gate[]`, `maliyet`, `pr`). Bu katlama fonksiyonu (`gorevKatla`) `retro` ve `eval` ile ortaktır. Tavan araştırması dahil her dış analiz yalnız bu çıktıyı okur; Çoban'a özel analiz kodu eklenmez.

## 11. Test ve kabul

- Birim (`test/olay.test.ts`): `appendOlay` ay dosyası seçimi ve 50 MB bölme; `0600`; yazma hatası sessiz; 8 KB satır sınırı; `readOlay` bozuk satırı atlar, büyük `v`'yi uyarır; `newIs` sıralı ve tekil.
- Gizlilik: `sk-…`/JWT/PEM içeren görev metni `‹gizli›`; `olay.maske` e-posta deseni; `gorevMetni: yok|kirp|tam` üç biçim; `olay.haric` sahibi; ekran/gate detail/run/mesaj gövdesi hiçbir olayda yok (tüm olay türleri üzerinde "yasak alan" testi).
- Hub entegrasyon (sahte agent, `test/olay-hub.test.ts`): spawn → verify kaldı → verify geçti → çıkış ⇒ `basladi`, 2 × `verify`, `maliyet`, `gorev.bitti{sonuc:'bitti'}` aynı `is`; limit → devir ⇒ yeni işçi aynı `is`, `devir{sonuc:'devredildi'}`, tek `gorev.bitti`; `kill --done` / `kill --force`; gate aç-bekle-karar ⇒ `beklemeMs`; otomatik gate `by: policy:<rol>`; `autoApprove` ⇒ `onay{by:'kural:1'}`; plan onay ⇒ `plan`/`dugum` alanları; runAs işçisi `olay` okuyunca yalnız kendi sahibi.
- Alan kaynağı testi: §5.4 şeması (`OLAY_ALANLARI` sabiti) ile §6 tablosunun karşılığı olan sabit (`OLAY_KAYNAK`) arasında her alanın eşleştiğini kontrol eden test.
- `tara`: geçici git repo'da merge + revert ⇒ `birlesti` + `geri_alindi`, ikinci çalıştırmada tekrar eklenmez.
- `retroOzet` ve `gorevKatla` saf fonksiyon testleri; `retro oner` geçersiz JSON/derlenmeyen regex reddi; `kural` onayı telefondan reddedilir.
- `eval cikar`: sabit tohumla deterministik; etiket kuralları; hariç tutmalar.
- **Kabul:** bir hafta gerçek kullanımdan sonra `coban olay export --ozet` her görev için başlangıç/bitiş/sonuç/maliyet/verify deneme sayısını gösterir; `coban retro` en az bir öneri üretir, onaylanan `talimat` `orkestra-notlari.md`'ye yazılır ve yeni orkestratör onu görür; `coban eval cikar --n 30` 30 satırlık, hiçbirinde `‹gizli›` olmayan bir set üretir.

## 12. Kararlar (Cenker, 2026-12-24)

- **K1:** Görev metni varsayılanı `kirp` (500 karakter); `tam` yalnız açıkça açılır.
- **K2:** Saklama varsayılanı 12 ay; daha eski aylık dosyalar döndürmede silinir (`olay.saklamaAy`, varsayılan 12).
- **K3:** İkinci kullanıcının (`for` sahibi) görevleri eval setine varsayılan olarak **girer**; dışlamak için `olay.haric` / `--sahip` kullanılır. `olay.haric` baştan boş.
- **K4:** `session.json` ile sonraki oturuma taşınan iş aynı `is`'i sürdürür (Pending'e `is` eklenir).
- **K5:** `coban olay tara --gh` varsayılan **açık** (`gh` yoksa ya da ağ hatasında sessizce yalnız git taraması).
- **K6:** Mevcut `history.jsonl`'dan bir kerelik içe aktarma yapılır (`v:0` satırları, eksik alanlarla).
- **K7:** Kullanıcı emin değil → varsayılan korunur: `retro.skillDizini` tanımsız, `skill` önerileri yalnız `STATE_DIR/retro/skill-<ad>.md` olarak kalır. Sonra açılabilir.
- **K8:** İşçi kendi PR'ını `olay pr --durum acik` ile kaydedebilir (yalnız kendi `is`'i için).

## 13. Claude'un kararları (bu belgede)

Ayrı JSONL (history genişletilmez); aylık dosya, silme yok; `is` görev kimliği devirde korunur; sonradan bilgi yalnız ek olayla; mesaj gövdesi/ekran/gate detayı hiç yazılmaz; retro önerisi tek tek onaylanır, `kural` yalnız Mac'ten; eval etiketi PR birleşme + 14 gün geri alınmama ile; export tek dış arayüz.

## 14. Uygulama aşamaları

1. **Olay çekirdeği** — yeni `src/olay.ts`: `OlayV1` tipleri, `OLAY_ALANLARI`, `olayDir()`, `appendOlay(e)`, `readOlay({from,to,sahip})`, `newIs()`, `gorevMetni(task, cfg)` (`redact` + `olay.maske` + kırpma + `gorevSha`). `src/config.ts`: `olay` ve `retro` alanları + doğrulama. Testler: `test/olay.test.ts`.
2. **Hub bağlantısı** — `src/orch.ts`: `Job.is`, `Queued.is`. `src/hub.ts`: `olay()` yardımcı (sahip/rol türetmesi `record` ile ortak bir `tagOf(e)`'ye çıkarılır); çağrılar `spawn`, `enqueue`, `setPlan`, `approvePlan`, `rejectPlan`, `verify`, `requestGate`, `decideGate`, `claimGate`, `reportGate`, `startGateRun`, `answer`, `answerOption`, `autoApprove`, `status` dinleyicisi (`limited`, `blocked` anı → `blockedAt`), `handoff`, `takeover`, `resume`, `finalizeCost`, `kill`, çıkış yolu, `shutdown`, `merge`; `planIdOf` haritası; `Hub.post` sayaçları. Testler: `test/olay-hub.test.ts`.
3. **CLI ve sonradan ekleme** — `src/cli.ts`: `coban olay export|pr|geri-al|tara`; hub soket yöntemi `olay_ekle` (`PRIVILEGED`, işçi istisnası) ve `olay` (okuma, sahip süzgeci). Yeni `src/olay-tara.ts`: `taraGit(repo, olaylar)`, isteğe bağlı `taraGh`. `src/olay.ts`: `gorevKatla(olaylar)`. Orkestratör ön sözü (`ORCH_PROMPT`): `coban olay pr` satırı.
4. **Retro** — yeni `src/retro.ts`: `retroOzet(olaylar, aralik)`, `retroTalimat(ozet)`, `oneriDogrula(json)`, `uygula(oneri)` (`saveRules`, `orkestra-notlari.md`, skill dizini). `src/cli.ts`: `coban retro [oner|karar|liste]`; `src/hub.ts`: bekleyen retro önerisi (plan gibi) + TUI/telefon gösterimi (`src/tui.ts`, `src/telegram.ts` — `kural`/`config` telefonda yalnız görüntülenir); `ORCH_PROMPT`'a `orkestra-notlari.md` eki.
5. **Eval** — yeni `src/eval.ts`: `adaylar(katlanmis)`, `etiketle(g)`, `ornekle(adaylar, n, tohum)`, `yazEval(out, secilen)`; `src/cli.ts`: `coban eval cikar`. README'ye "Olay kaydı, retro, eval" bölümü ve gizlilik notu.
