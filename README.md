# Spor Takip (Bağımsız GitHub Pages PWA)

Strong tarzı, tamamen tarayıcı içi (`localStorage`) çalışan bağımsız antrenman takip uygulaması.

## GitHub Pages'e Yükleme (2 Dakika)

1. GitHub'da yeni bir repo oluştur (ör. `spor-takip`, Public veya Pro hesapta Private).
2. Bu klasörün **içindeki tüm dosyaları** (`index.html`, `app.js`, `manifest.json`, `sw.js`, `icon.svg`, `.nojekyll`) reponun kök dizinine yükle.
3. Repo **Settings → Pages → Build and deployment → Source: Deploy from a branch → Branch: `main` / `/ (root)` → Save**.
4. 1 dakika içinde `https://<kullanici>.github.io/<repo-adi>/` adresinden açılır.
5. Telefonda açıp **Ana Ekrana Ekle (Add to Home Screen)** diyerek uygulama gibi kullanabilirsin.

## Markdown ile Program İçe Aktarma

**Programlarım** bölümündeki **MD İçe Aktar** butonundan AI promptunu kopyalayıp herhangi bir yapay zekâya program hazırlatabilir, ardından çıktıyı yapıştırıp veya `.md` dosyası yükleyip tek tıkla içeri aktarabilirsin.

## Veri Yedekleme

Veriler cihazın `localStorage`'ında saklanır (sunucu veya hesap gerektirmez). Üst bardaki **Yedek** menüsünden istediğin zaman JSON yedeğini indirebilir veya yeni telefonda **Geri Yükle** ile aktarabilirsin.
