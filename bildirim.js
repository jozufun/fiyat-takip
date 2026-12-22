// Gönderilmemiş olayları tek bildirimde toplayıp kayıtlı telefonlara yollar.
// TEST=1 ise yalnızca deneme bildirimi gönderir, olaylara dokunmaz.
const webpush = require('web-push');
const { createClient } = require('@supabase/supabase-js');

const TUR = {
  fiyat_dustu: 'fiyat düştü', kart_fiyati_dustu: 'kart fiyatı düştü',
  kart_fiyati_belirdi: 'kart fiyatı çıktı', yeni_kampanya: 'yeni kampanya', stoga_girdi: 'stoğa girdi'
};

function ileti(olaylar) {
  const satirlar = olaylar.map(function (o) {
    const k = o.kaynak || {};
    const ad = (k.urun && k.urun.ad) || 'Ürün';
    const yeni = /fiyat/.test(o.tur) && o.yeni_deger ? ' (' + String(o.yeni_deger).replace('.', ',') + ' TL)' : '';
    return ad.slice(0, 40) + ' · ' + (k.site || '') + ': ' + (TUR[o.tur] || o.tur) + yeni;
  });
  const fazla = satirlar.length - 4;
  return {
    baslik: olaylar.length === 1 ? 'Yeni fırsat' : olaylar.length + ' yeni fırsat',
    govde: satirlar.slice(0, 4).join('\n') + (fazla > 0 ? '\nve ' + fazla + ' tane daha' : '')
  };
}

async function main() {
  const db = createClient(new URL(process.env.SUPABASE_URL.trim()).origin, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
  webpush.setVapidDetails('https://github.com/jozufun/fiyat-takip',
    process.env.VAPID_PUBLIC_KEY.trim(), process.env.VAPID_PRIVATE_KEY.trim());
  const test = process.env.TEST === '1';

  let olaylar = [];
  if (!test) {
    const r = await db.from('fiyat_olaylar')
      .select('id, tur, yeni_deger, kaynak:fiyat_kaynaklar(site, urun:fiyat_urunler(ad))').eq('bildirildi', false);
    if (r.error) throw new Error('Olaylar okunamadı: ' + r.error.message);
    olaylar = r.data;
    if (!olaylar.length) return console.log('Bildirilecek yeni olay yok.');
  }

  const c = await db.from('fiyat_bildirim_cihazlari').select('*');
  if (c.error) throw new Error('Cihazlar okunamadı: ' + c.error.message);
  if (!c.data.length) {
    console.log('Kayıtlı telefon yok.');
    if (test) process.exitCode = 1;
    return;
  }

  const govde = JSON.stringify(test ? { baslik: 'Fiyat Takip', govde: 'Deneme bildirimi çalışıyor ✓' } : ileti(olaylar));
  let giden = 0;
  for (const x of c.data) {
    try {
      await webpush.sendNotification({ endpoint: x.endpoint, keys: { p256dh: x.p256dh, auth: x.auth } }, govde, { TTL: 86400, urgency: 'high' });
      giden++;
      console.log(x.cihaz_adi + ': gönderildi');
    } catch (e) {
      // Depo herkese açık: adres (endpoint) yazdırılmaz
      console.log(x.cihaz_adi + ': gönderilemedi (' + (e.statusCode || e.message) + ')');
      if (e.statusCode === 404 || e.statusCode === 410) await db.from('fiyat_bildirim_cihazlari').delete().eq('id', x.id);
    }
  }
  if (!giden) { process.exitCode = 1; return; }
  if (!test) {
    const u = await db.from('fiyat_olaylar').update({ bildirildi: true }).in('id', olaylar.map(function (o) { return o.id; }));
    if (u.error) throw new Error('Olaylar işaretlenemedi: ' + u.error.message);
  }
}

main().catch(function (e) { console.error(e.message); process.exit(1); });
