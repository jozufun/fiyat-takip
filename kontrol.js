'use strict';
// FİYAT ROBOTU: takip edilen linkleri gezer, fiyat/stok/kampanyayı okur, Supabase'e yazar.
const fs = require('fs');
const { chromium } = require('playwright');
const { createClient } = require('@supabase/supabase-js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const { PRICE_TEXT_RE, CARD_RE, MONEY_RE, MONEY_YAZISI, KART_MARKALARI, BLOCK_WORDS, CAMPAIGN_PATTERNS, SKIP_SITES } = require('./kurallar');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('SUPABASE_URL veya SUPABASE_SECRET_KEY bulunamadi (GitHub Secrets).');
  process.exit(1);
}
const db = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

// ---------- yardımcılar ----------
function kisalt(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > (n || 200) ? s.slice(0, n || 200) : s;
}

function bekle(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

function parsePrice(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function num(x) {
  return x === null || x === undefined ? null : Number(x);
}

function temizUrl(u) {
  try {
    const x = new URL(u);
    x.searchParams.delete('srsltid');
    return x.toString();
  } catch (e) {
    return u;
  }
}

function temizAd(s) {
  return String(s || '').replace(/\s*[-|–]\s*(Gratis|Watsons|Migros|Rossmann)[^-|–]*$/i, '').trim();
}

// Migros sepet fiyatı: "50 TL SEPETTE 159,95 TL" ya da kuruşsuz "50 TL SEPETTE 390 TL" (gerçek sayfadan alındı). Küçük harfli metinde aranır.
const SEPET_RE = /(\d+)\s*tl\s*sepette\s*(\d[\d.]*(?:,\s*\d{2})?)\s*(?:₺|tl)/;

// Görsel adresini tam adrese çevirir; klasör adresi, logo, yükleniyor resmi gibi bozukları eler
function gorselAdresi(src, sayfaUrl) {
  const s = String(src || '').trim();
  if (!s || s.startsWith('data:')) return null;
  try {
    const u = new URL(s, sayfaUrl || undefined);
    if (!/^https?:$/.test(u.protocol) || u.pathname.endsWith('/')) return null;
    if (/logo|placeholder|no-?image|\.gif$|\.svg$/i.test(u.pathname)) return null;
    return u.href;
  } catch (e) {
    return null;
  }
}

function ldGorseller(scripts) {
  const out = [];
  function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if ([].concat(o['@type']).includes('Product')) {
      [].concat(o.image || []).forEach(function (g) { out.push(typeof g === 'string' ? g : g && (g.url || g.contentUrl)); });
    }
    Object.values(o).forEach(walk);
  }
  for (const s of scripts || []) {
    try { walk(JSON.parse(s)); } catch (e) { /* bozuk JSON, gec */ }
  }
  return out;
}

// Sırayla dener: og, twitter, gizli ürün bilgisi, sayfadaki asıl ürün resmi
function gorselSec(d) {
  const sade = function (x) { return String(x || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('tr-TR'); };
  const adlar = [d.h1, d.ogTitle].map(sade).filter(Boolean);
  const resimler = (d.imgs || []).filter(function (i) {
    // ürün adıyla aynı açıklamalı resim; Şok'ta açıklama "product", adres /product-assets/
    return adlar.includes(sade(i.alt)) || (i.alt === 'product' && i.src.includes('/product-assets/'));
  }).map(function (i) { return i.src; });
  for (const aday of [d.ogImage, d.twImage].concat(ldGorseller(d.ld), resimler)) {
    const g = gorselAdresi(aday, d.url);
    if (g) return g;
  }
  return null;
}

function ldBilgi(scripts) {
  const prices = [];
  const avail = [];
  function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (o.price !== undefined && (o['@type'] === 'Offer' || o.priceCurrency || o.availability)) prices.push(o.price);
    if (o.lowPrice !== undefined) prices.push(o.lowPrice);
    if (o.availability !== undefined) avail.push(String(o.availability));
    Object.values(o).forEach(walk);
  }
  for (const s of scripts) {
    try { walk(JSON.parse(s)); } catch (e) { /* bozuk JSON, gec */ }
  }
  return { prices: prices, avail: avail };
}

function metindenFiyatlar(text) {
  const out = [];
  for (const m of text.matchAll(PRICE_TEXT_RE)) {
    const p = parsePrice((m[1] || m[2]).replace(/\s+/g, ''));
    if (p && !out.includes(p)) out.push(p);
    if (out.length >= 6) break;
  }
  return out;
}

function kampanyaBul(text) {
  const low = text.toLocaleLowerCase('tr-TR');
  const out = [];
  for (const re of CAMPAIGN_PATTERNS) {
    for (const m of low.matchAll(re)) {
      const t = m[0].replace(/\s+/g, ' ').trim();
      if (!out.includes(t)) out.push(t);
    }
  }
  return out.slice(0, 3).join(' | ') || null;
}

function stokDurumu(avail, regionLow) {
  const a = avail.join(' ').toLowerCase();
  if (regionLow.includes('gelince haber ver') || regionLow.includes('bu ürün stokta yoktur')) return false;
  if (a.includes('outofstock') || a.includes('soldout')) return false;
  if (a.includes('instock') || regionLow.includes('sepete ekle')) return true;
  if (regionLow.includes('tükendi') || regionLow.includes('stokta yok')) return false;
  return null;
}

// Tarayıcının içinde çalışır
function readPage() {
  const meta = function (sel) {
    const el = document.querySelector(sel);
    return el ? (el.content || el.getAttribute('content') || '') : '';
  };
  const h1El = document.querySelector('h1');
  return {
    ogTitle: meta('meta[property="og:title"]'),
    ogImage: meta('meta[property="og:image"]'),
    twImage: meta('meta[name="twitter:image"]'),
    url: location.href,
    imgs: Array.from(document.querySelectorAll('img[alt]')).slice(0, 80).map(function (i) {
      return { alt: i.getAttribute('alt') || '', src: i.getAttribute('data-src') || i.currentSrc || i.getAttribute('src') || '' };
    }),
    metaPrice: meta('meta[property="product:price:amount"]') || meta('meta[property="og:price:amount"]') || meta('meta[itemprop="price"]'),
    ld: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map(function (s) { return s.textContent; }),
    h1: h1El ? h1El.innerText.trim() : '',
    pageTitle: document.title || '',
    body: document.body ? document.body.innerText : ''
  };
}

// Sayfadan okunanları tek bir sonuca çevirir (tarayıcıdan bağımsız, test edilebilir)
function sonucuCikar(d, status) {
  const lowHead = (d.pageTitle + ' ' + d.body.slice(0, 3000)).toLocaleLowerCase('tr-TR');
  const blokKelime = BLOCK_WORDS.filter(function (w) { return lowHead.includes(w); });
  if (status === 403 || status === 429 || blokKelime.length) {
    return { durum: 'engelli', hata: 'Site engelledi (HTTP ' + status + (blokKelime.length ? ', ' + blokKelime[0] : '') + ')' };
  }
  let region = d.body.slice(0, 4000);
  if (d.h1) {
    const i = d.body.indexOf(d.h1);
    if (i >= 0) region = d.body.slice(i, i + 2500);
  }
  const regionLow = region.toLocaleLowerCase('tr-TR');
  // Asıl ürünün bölgesi: başlıktan ilk "Sepete Ekle"ye kadar (altındaki öneri ürünleri karışmasın)
  const sepeteIdx = regionLow.indexOf('sepete ekle');
  const anaBolge = sepeteIdx >= 0 ? region.slice(0, sepeteIdx) : region.slice(0, 800);
  let kampanyaBolge = sepeteIdx >= 0 ? region.slice(0, sepeteIdx + 300) : region.slice(0, 800);
  // Dermoeczanem "Ürüne Özel Kampanyalar" kutusu başka markaların kampanyalarını da gösteriyor; sayma
  const ozelIdx = kampanyaBolge.toLocaleLowerCase('tr-TR').indexOf('ürüne özel kampanyalar');
  if (ozelIdx >= 0) kampanyaBolge = kampanyaBolge.slice(0, ozelIdx);
  const anaLow = anaBolge.toLocaleLowerCase('tr-TR');
  const ld = ldBilgi(d.ld);

  let fiyat = null;
  for (const p of ld.prices) {
    const n = parsePrice(p);
    if (n) { fiyat = n; break; }
  }
  if (!fiyat) fiyat = parsePrice(d.metaPrice);
  if (!fiyat) {
    let t = metindenFiyatlar(anaBolge);
    if (!t.length) t = metindenFiyatlar(region);
    fiyat = t.length ? t[0] : null;
  }

  let kart = null;
  let ipucu = null;
  // Migros Money: normal fiyat ve Money fiyatı birlikte yazılıyor; gizli bilgideki fiyat Money fiyatı olabilir
  const mm = MONEY_RE.exec(anaLow);
  if (mm) {
    const normal = parsePrice(mm[1].replace(/\s+/g, ''));
    const money = parsePrice(mm[2].replace(/\s+/g, ''));
    if (normal && money && money < normal) { fiyat = normal; kart = money; }
  }
  if (kart === null) {
    const km = CARD_RE.exec(anaBolge);
    if (km) kart = parsePrice(km[1].replace(/\s+/g, ''));
  }
  // Sepet fiyatı: kart fiyatı alanına yazılır (düşükse), şartı kampanya olarak gösterilir
  let sepetYazi = null;
  const sm = SEPET_RE.exec(anaLow);
  if (sm) {
    const sepetHam = sm[2].replace(/\s+/g, '');
    const sepet = parsePrice(sepetHam.replace(/\./g, '')); // nokta burada binlik ayracı
    if (sepet && fiyat && sepet < fiyat) {
      if (kart === null || sepet < kart) kart = sepet;
      sepetYazi = sm[1] + ' TL sepette ' + sepetHam + ' TL';
    }
  }
  if (kart && fiyat && kart >= fiyat) kart = null;
  if (kart === null) {
    const km2 = KART_MARKALARI.exec(anaBolge);
    const km3 = MONEY_YAZISI.exec(anaLow);
    const eslesme = km2 || km3;
    if (eslesme) {
      const a = Math.max(0, eslesme.index - 20);
      ipucu = 'kart/Money yazısı var ama fiyatı okunamadı: «' + anaBolge.slice(a, eslesme.index + 90).replace(/\n/g, '⏎').replace(/\s+/g, ' ') + '»';
    }
  }

  const stokta = stokDurumu(ld.avail, regionLow);
  const kampanya = [sepetYazi, kampanyaBul(kampanyaBolge)].filter(Boolean).join(' | ') || null;
  const ad = temizAd(d.ogTitle || d.h1 || d.pageTitle);
  const gorsel = gorselSec(d);

  if (fiyat === null && stokta !== false) {
    return { durum: 'hata', hata: 'Fiyat bulunamadı (HTTP ' + status + ')' };
  }
  return {
    durum: stokta === false ? 'stokta_yok' : 'ok',
    fiyat: fiyat, kart: kart, stokta: stokta, kampanya: kampanya, ad: ad, gorsel: gorsel, ipucu: ipucu
  };
}

// Önceki durum ile yeniyi karşılaştırıp olayları üretir (saf fonksiyon)
function olaylariBul(onceki, yeni) {
  const hicOkunmamis = onceki.fiyat === null && onceki.stokta === null;
  if (hicOkunmamis) return [];
  const olaylar = [];
  const sat = yeni.stokta !== false;

  const of = num(onceki.fiyat);
  if (of !== null && yeni.fiyat !== null && yeni.fiyat < of - 0.004 && sat) {
    olaylar.push({ tur: 'fiyat_dustu', eski: of, yeni: yeni.fiyat });
  }
  const ok = num(onceki.kart_fiyati);
  if (yeni.kart !== null && sat) {
    if (ok !== null && yeni.kart < ok - 0.004) olaylar.push({ tur: 'kart_fiyati_dustu', eski: ok, yeni: yeni.kart });
    else if (ok === null) olaylar.push({ tur: 'kart_fiyati_belirdi', eski: null, yeni: yeni.kart });
  }
  const onceK = onceki.kampanya || null;
  if (yeni.kampanya && yeni.kampanya !== onceK) {
    olaylar.push({ tur: 'yeni_kampanya', eski: onceK, yeni: yeni.kampanya });
  }
  if (onceki.stokta === false && yeni.stokta === true) {
    olaylar.push({ tur: 'stoga_girdi', eski: 'stokta yok', yeni: 'stokta' });
  }
  return olaylar;
}

// ---------- okuma ----------
async function oku(context, url) {
  const page = await context.newPage();
  try {
    const resp = await page.goto(temizUrl(url), { waitUntil: 'domcontentloaded', timeout: 45000 });
    const status = resp ? resp.status() : 0;
    await page.waitForTimeout(8000);
    const d = await page.evaluate(readPage);
    return sonucuCikar(d, status);
  } finally {
    await page.close().catch(function () {});
  }
}

async function okuDene(context, url) {
  let sonHata = null;
  for (let i = 0; i < 2; i++) {
    try {
      return await oku(context, url);
    } catch (e) {
      sonHata = e;
      await bekle(3000);
    }
  }
  return { durum: 'hata', hata: kisalt('Sayfa açılamadı: ' + (sonHata && sonHata.message ? sonHata.message.split('\n')[0] : 'bilinmeyen hata'), 160) };
}

// ---------- veritabanı ----------
async function dbKontrol(sonuc, mesaj) {
  if (sonuc && sonuc.error) throw new Error(mesaj + ': ' + sonuc.error.message);
}

async function isle(src, s, satirlar, sayac) {
  const simdi = new Date().toISOString();
  const urunAdi = src.urun && src.urun.ad ? src.urun.ad : '(adsız ürün)';
  const etiket = src.site + ' / ' + urunAdi;

  if (s.durum === 'engelli' || s.durum === 'hata') {
    await dbKontrol(await db.from('fiyat_kaynaklar').update({
      durum: s.durum, hata_mesaji: s.hata, son_kontrol: simdi,
      hata_sayisi: (src.hata_sayisi || 0) + 1
    }).eq('id', src.id), 'Kaynak güncellenemedi');
    satirlar.push('- ⚠️ ' + etiket + ': ' + s.hata);
    sayac.sorunlu++;
    return;
  }

  const onceki = {
    fiyat: src.fiyat === undefined ? null : src.fiyat,
    kart_fiyati: src.kart_fiyati === undefined ? null : src.kart_fiyati,
    stokta: src.stokta === undefined ? null : src.stokta,
    kampanya: src.kampanya === undefined ? null : src.kampanya
  };
  const olaylar = olaylariBul(onceki, s);

  if (s.fiyat !== null || s.stokta !== null) {
    await dbKontrol(await db.from('fiyat_gecmisi').insert({
      kaynak_id: src.id, fiyat: s.fiyat, kart_fiyati: s.kart, stokta: s.stokta, kampanya: s.kampanya
    }), 'Geçmiş yazılamadı');
  }
  await dbKontrol(await db.from('fiyat_kaynaklar').update({
    durum: s.durum,
    fiyat: s.fiyat !== null ? s.fiyat : onceki.fiyat,
    kart_fiyati: s.kart,
    stokta: s.stokta,
    kampanya: s.kampanya,
    son_kontrol: simdi,
    hata_mesaji: null,
    hata_sayisi: 0
  }).eq('id', src.id), 'Kaynak güncellenemedi');

  if (olaylar.length) {
    await dbKontrol(await db.from('fiyat_olaylar').insert(olaylar.map(function (o) {
      return {
        kaynak_id: src.id, tur: o.tur,
        eski_deger: o.eski === null ? null : String(o.eski),
        yeni_deger: o.yeni === null ? null : String(o.yeni)
      };
    })), 'Olay yazılamadı');
  }

  // Ürünün görseli boşsa doldur; ad "Okunuyor..." ise sayfadan al
  if (src.urun) {
    const guncel = {};
    // kayıtlı görsel boş ya da bozuksa yenisiyle değiştir
    if (!gorselAdresi(src.urun.gorsel) && s.gorsel) guncel.gorsel = s.gorsel;
    if (/^okunuyor/i.test(src.urun.ad || '') && s.ad) guncel.ad = s.ad;
    if (Object.keys(guncel).length) {
      await dbKontrol(await db.from('fiyat_urunler').update(guncel).eq('id', src.urun.id), 'Ürün güncellenemedi');
    }
  }

  const fiyatYazi = (s.fiyat !== null ? s.fiyat.toFixed(2) + ' TL' : 'fiyat yok')
    + (s.kart !== null ? ' (kartla ' + s.kart.toFixed(2) + ' TL)' : '')
    + (s.stokta === false ? ' - STOKTA YOK' : '')
    + (s.kampanya ? ' - kampanya: ' + s.kampanya : '')
    + (s.ipucu ? ' - NOT: ' + s.ipucu : '');
  const olayYazi = olaylar.length ? ' → ' + olaylar.map(function (o) { return o.tur; }).join(', ') : '';
  satirlar.push('- ✅ ' + etiket + ': ' + fiyatYazi + olayYazi + (onceki.fiyat === null && onceki.stokta === null ? ' (ilk okuma)' : ''));
  sayac.basarili++;
  sayac.olay += olaylar.length;
}

async function atla(src, satirlar) {
  const mesaj = SKIP_SITES[src.site];
  if (src.durum !== 'engelli' || src.hata_mesaji !== mesaj) {
    await dbKontrol(await db.from('fiyat_kaynaklar').update({
      durum: 'engelli', hata_mesaji: mesaj, son_kontrol: new Date().toISOString()
    }).eq('id', src.id), 'Kaynak güncellenemedi');
  }
  satirlar.push('- ⏭️ ' + src.site + ' / ' + (src.urun && src.urun.ad ? src.urun.ad : '') + ': atlandı. ' + mesaj);
}

// A101 robotu engelliyor; bu linkleri telefon (iPhone Kestirmeler) okuyup veritabanına yazar
function telefonOkur(src) {
    return /^https?:\/\/([a-z0-9-]+\.)*(a101|watsons)\.com\.tr\//i.test(src.url || '');
}

async function main() {
  const r = await db.from('fiyat_kaynaklar').select('*, urun:fiyat_urunler(id, ad, gorsel)');
  if (r.error) throw new Error('Kaynaklar okunamadı: ' + r.error.message);
  const kaynaklar = r.data || [];
  const satirlar = ['# Fiyat kontrolü', ''];
  const sayac = { basarili: 0, sorunlu: 0, olay: 0 };

  if (!kaynaklar.length) {
    satirlar.push('Takip edilen ürün yok.');
  } else {
    const browser = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled'] });
    const context = await browser.newContext({
      userAgent: UA, locale: 'tr-TR', timezoneId: 'Europe/Istanbul', viewport: { width: 1366, height: 900 }
    });
    try {
      for (const src of kaynaklar) {
        if (telefonOkur(src)) { satirlar.push('- 📱 ' + src.site + ': telefondan okunuyor, atlandı'); continue; }
        if (SKIP_SITES[src.site]) { await atla(src, satirlar); continue; }
        const s = await okuDene(context, src.url);
        await isle(src, s, satirlar, sayac);
        await bekle(2000 + Math.floor(Math.random() * 2000));
      }
    } finally {
      await browser.close().catch(function () {});
    }
    satirlar.push('');
    satirlar.push('**Özet:** ' + sayac.basarili + ' başarılı, ' + sayac.sorunlu + ' sorunlu, ' + sayac.olay + ' yeni olay.');
  }

  const out = satirlar.join('\n');
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + '\n');
  // Hiçbir kaynak okunamadıysa kırmızı çarpı göster
  if (kaynaklar.length && sayac.basarili === 0 && kaynaklar.some(function (k) { return !SKIP_SITES[k.site] && !telefonOkur(k); })) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(function (e) { console.error(e); process.exit(1); });
} else {
  module.exports = { parsePrice: parsePrice, sonucuCikar: sonucuCikar, olaylariBul: olaylariBul, kampanyaBul: kampanyaBul };
}
