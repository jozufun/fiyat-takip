'use strict';
// SİTE KURALLARI: robotun neyi nasıl tanıyacağı burada. Yeni kampanya ya da kart yazısı
// eklemek gerektiğinde sadece bu dosya değişir.

module.exports = {
  // Sayfa yazısındaki fiyatlar: "499,00 TL", "499, 00 TL", "₺499,00"
  PRICE_TEXT_RE: /(\d{1,3}(?:\.\d{3})*,\s*\d{2})\s*(?:₺|TL)|₺\s*(\d{1,3}(?:\.\d{3})*,\s*\d{2})/g,

  // Kart / üye fiyatı: "Rossmann Card ile 329,90 TL" (araya satır sonu girse de okur).
  // Migros Money gibi kuralları, sayfada gerçek örneğini görmeden eklemiyoruz (yanlış okuma riski).
  CARD_RE: /(?:rossmann\s*card|watsons\s*card)\D{0,15}?(\d{1,3}(?:\.\d{3})*,\s*\d{2})\s*(?:₺|TL)/i,

  // Kart yazısı var ama fiyatı okunamazsa ipucu vermek için aranan marka yazıları
  KART_MARKALARI: /(rossmann\s*card|watsons\s*card)/i,

  // Sitenin robotu engellediğini gösteren yazılar
  BLOCK_WORDS: ['access denied', 'just a moment', 'captcha', 'erişim engellendi', 'forbidden', 'are you a robot', 'unusual traffic'],

  // Kampanya kalıpları (küçük harfe çevrilmiş metinde aranır)
  CAMPAIGN_PATTERNS: [
    /\d+\s*al\s*\d+\s*öde/g,
    /çok al az öde/g,
    /\d+\.\s*ürüne?\s*%\s?\d+(?:\s*indirim)?/g,
    /sepette\s*(?:ekstra\s*)?(?:%\s?\d+|\d+\s*tl)\s*indirim/g,
    /\d+\s*tl\s*indirim/g
  ],

  // Okunamayan siteler: robot bunlara hiç girmez, "engelli" diye işaretler
  SKIP_SITES: {
    watsons: 'Watsons şimdilik GitHub adresinden okunamıyor (site engelliyor)'
  }
};
