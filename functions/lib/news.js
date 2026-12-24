// Real-Time National News — RSS media nasional Indonesia + pencarian berita keyword
// Sumber publik tanpa API key: Antara, CNN Indonesia, CNBC Indonesia, Google News Indonesia.

import { audit, nowISO, safeFetch, uid } from './utils.js';

export const NEWS_FEEDS = [
  { name: 'Antara News', category: 'Nasional', url: 'https://www.antaranews.com/rss/terkini.xml' },
  { name: 'CNN Indonesia', category: 'Nasional', url: 'https://www.cnnindonesia.com/nasional/rss' },
  { name: 'CNBC Indonesia', category: 'Ekonomi', url: 'https://www.cnbcindonesia.com/news/rss' },
  { name: 'Google News · Bencana & Keamanan', category: 'Bencana & Keamanan', url: 'https://news.google.com/rss/search?q=Indonesia+(bencana+OR+keamanan+OR+gempa+OR+banjir+OR+kebakaran)&hl=id&gl=ID&ceid=ID:id' },
  { name: 'Google News · Indonesia 24 Jam', category: 'Nasional', url: 'https://news.google.com/rss/search?q=when:1d+Indonesia&hl=id&gl=ID&ceid=ID:id' },
];

const CITIES = [
  ['Jakarta', -6.2088, 106.8456], ['Bogor', -6.5971, 106.8060], ['Bandung', -6.9175, 107.6191],
  ['Surabaya', -7.2575, 112.7521], ['Medan', 3.5952, 98.6722], ['Semarang', -6.9667, 110.4167],
  ['Makassar', -5.1477, 119.4327], ['Denpasar', -8.6705, 115.2126], ['Palembang', -2.9761, 104.7754],
  ['Yogyakarta', -7.7956, 110.3695], ['Malang', -7.9666, 112.6326], ['Banten', -6.4058, 106.0640],
];

function clean(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function pick(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? clean(m[1]) : '';
}
function classify(text, fallback) {
  if (/gempa|earthquake|tsunami|magma|gunung api|erupsi/i.test(text)) return 'Bencana Alam';
  if (/banjir|flood|tma|katulampa|luapan/i.test(text)) return 'Banjir & Hidrologi';
  if (/kebakaran|hotspot|karhutla|fire/i.test(text)) return 'Kebakaran';
  if (/cuaca|angin|badai|hujan|siklon|petir/i.test(text)) return 'Cuaca Ekstrem';
  if (/teror|bom|keamanan|polisi|tindak pidana|kerusuhan|demo|ancaman/i.test(text)) return 'Keamanan';
  if (/ekonomi|inflasi|rupiah|saham|bisnis|pajak/i.test(text)) return 'Ekonomi';
  if (/politik|pemilu|presiden|menteri|parlemen|kebijakan/i.test(text)) return 'Politik & Kebijakan';
  return fallback || 'Nasional';
}
function locate(text) {
  const low = text.toLowerCase();
  for (const [city, lat, lng] of CITIES) if (low.includes(city.toLowerCase())) return { region: city, lat, lng };
  return { region: 'Nasional', lat: -6.2088, lng: 106.8456 };
}

function parseRss(xml, feed) {
  const items = xml.match(/<item>[\s\S]*?<\/item>/gi) || [];
  return items.slice(0, 18).map((it) => {
    const title = pick(it, 'title');
    const url = pick(it, 'link');
    if (!title || !url) return null;
    const summary = pick(it, 'description').slice(0, 600);
    const source = pick(it, 'source') || feed.name;
    const pub = pick(it, 'pubDate');
    const published = pub && !Number.isNaN(Date.parse(pub)) ? new Date(pub).toISOString() : nowISO();
    const media = it.match(/<media:(?:content|thumbnail)[^>]+url=["']([^"']+)["']/i)?.[1] || '';
    const category = classify(`${title} ${summary}`, feed.category);
    const { region, lat, lng } = locate(`${title} ${summary}`);
    return { title: title.slice(0, 260), summary, source, url, published_at: published, category, region, lat, lng, image_url: media, feed_name: feed.name };
  }).filter(Boolean);
}

export async function refreshNationalNews(db, actor = null, keyword = '') {
  const feeds = keyword
    ? [
        { name: `Pencarian: ${keyword}`, category: 'Pencarian', url: `https://news.google.com/rss/search?q=${encodeURIComponent(`${keyword} Indonesia`)}&hl=id&gl=ID&ceid=ID:id` },
        { name: `Bing News: ${keyword}`, category: 'Pencarian', url: `https://www.bing.com/news/search?q=${encodeURIComponent(`${keyword} Indonesia`)}&format=RSS` },
        ...NEWS_FEEDS.slice(0, 3),
      ]
    : NEWS_FEEDS;
  const results = await Promise.allSettled(feeds.map(async (f) => {
    const res = await safeFetch(f.url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 8000);
    if (!res.ok) throw new Error(`${f.name} HTTP ${res.status}`);
    return { feed: f, items: parseRss(await res.text(), f) };
  }));
  const rows = [];
  const okSources = [];
  for (const r of results) {
    if (r.status === 'fulfilled') {
      okSources.push(`${r.value.feed.name}: ${r.value.items.length}`);
      rows.push(...r.value.items);
    } else okSources.push(`${r.reason?.message || 'gagal'}`);
  }
  let pool = rows;
  if (keyword) {
    const k = keyword.toLowerCase();
    const local = (await db.prepare('SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 200').all()).results || [];
    pool = [...rows.filter((a) => `${a.title} ${a.summary}`.toLowerCase().includes(k)), ...local.filter((a) => `${a.title} ${a.summary}`.toLowerCase().includes(k))];
  }

  let added = 0;
  const unique = new Map();
  for (const a of pool) { if (!unique.has(a.url)) unique.set(a.url, a); }
  for (const a of unique.values()) {
    const res = await db.prepare(`INSERT OR IGNORE INTO news_articles
      (id, title, summary, source, category, url, image_url, region, lat, lng, published_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(uid('news'), a.title, a.summary, a.source, a.category, a.url, a.image_url, a.region, a.lat, a.lng, a.published_at, nowISO()).run();
    if (res.meta?.changes > 0) added++;
  }
  await audit(db, actor, keyword ? 'NEWS_KEYWORD_SEARCH' : 'NEWS_REFRESH', 'news', '', `${okSources.join(' | ')}; baru: ${added}/${unique.size}`);
  return { ok: true, added, scanned: unique.size, sources: okSources, keyword };
}
