import { refreshNationalNews } from './news.js';
import { audit, getSettings, haversineKm, nowISO, safeFetch, severityRank, uid } from './utils.js';

const CITIES = [
  { name: 'Jakarta Pusat', lat: -6.1944, lng: 106.8229, adm4: '31.71.01.1001' },
  { name: 'Jakarta Selatan', lat: -6.2255, lng: 106.8095, adm4: '31.71.04.1001' },
  { name: 'Bogor', lat: -6.5971, lng: 106.8060, adm4: '32.01.01.1001' },
  { name: 'Bandung', lat: -6.9175, lng: 107.6191, adm4: '32.73.01.1001' },
  { name: 'Surabaya', lat: -7.2575, lng: 112.7521, adm4: '35.78.01.1001' },
  { name: 'Medan', lat: 3.5952, lng: 98.6722, adm4: '12.71.01.1001' },
  { name: 'Makassar', lat: -5.1477, lng: 119.4327, adm4: '73.71.01.1001' },
  { name: 'Semarang', lat: -6.9667, lng: 110.4167, adm4: '' },
];

const CITY_INDEX = CITIES.map((c) => ({ ...c, keys: [c.name.toLowerCase()] }));

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
function tokens(s) { return new Set(normalize(s).split(' ').filter((t) => t.length > 3)); }
function jaccard(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}
const pickTag = (xml, tag) => xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, '').trim() || '';

// Scout Agent — saring relevansi operasi
export function scoutAgent(item) {
  const text = normalize(`${item.title} ${item.summary}`);
  const relevant = /indonesia|idn|jakarta|bogor|bandung|surabaya|medan|makassar|palembang|jawa|sumatera|kalimantan|sulawesi|papua|bali|gempa|banjir|kebakaran|hotspot|angin|cuaca|ancaman|keamanan|teror|demo|tma|katulampa|cikeas|cisadane|fire|flood|earthquake|storm|security|siklon|tsunami/i.test(text);
  return relevant
    ? { relevant: true, reason: 'Scout Agent: relevan dengan cakupan pemantauan nasional.' }
    : { relevant: false, reason: 'Scout Agent: di luar cakupan relevansi operasional Indonesia.' };
}

// Analyst Agent — skor ancaman, tingkat keparahan, ekstraksi koordinat
export function analystAgent(item) {
  let score = 35;
  const text = normalize(`${item.title} ${item.summary}`);
  if (/critical|evakuasi|korban|bencana besar|ancaman serius|teror|bom|tsunami/i.test(text)) score += 45;
  if (/extreme|darurat|mengancam|evacuation|severe|orange|red/i.test(text)) score += 30;
  if (/kebakaran|hotspot|fire|banjir|flood|gempa|earthquake|longsor|siklon/i.test(text)) score += 18;
  if (/waspada|peringatan|angin kencang|badai|hujan lebat|hujan deras/i.test(text)) score += 10;
  if (item.magnitude) score += Math.min(35, Math.round(item.magnitude * 6));
  if (item.wind_speed) score += Math.min(20, Math.round(item.wind_speed / 3));
  if (item.water_level) score += Math.min(25, Math.round(item.water_level / 8));
  if (item.confidence === 'h' || item.confidence === 'high') score += 8;
  score = Math.max(10, Math.min(99, score));

  const severity = score >= 90 ? 'CRITICAL' : score >= 78 ? 'EXTREME' : score >= 62 ? 'HIGH' : score >= 42 ? 'MEDIUM' : 'LOW';
  let lat = item.lat, lng = item.lng, region = item.region || 'Nasional';
  if ((lat == null || lng == null) && text) {
    for (const c of CITY_INDEX) {
      if (text.includes(c.keys[0])) { lat = c.lat; lng = c.lng; region = c.name; break; }
    }
  }
  if (lat == null || lng == null) { lat = -6.2088; lng = 106.8456; }
  return {
    ...item, threat_score: score, severity,
    lat: Number(lat), lng: Number(lng), region,
    ai_reason: `Analyst Agent: skor ${score} (${severity}); koordinat ${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)} (${region}).`,
  };
}

// Verifier Agent — deteksi duplikasi / false positive
export async function verifierAgent(db, item) {
  const recent = await db.prepare("SELECT id, code, title, category, lat, lng, occurred_at FROM incidents WHERE occurred_at >= ? ORDER BY occurred_at DESC LIMIT 150")
    .bind(new Date(Date.now() - 3 * 86400000).toISOString()).all();
  for (const prev of recent.results || []) {
    const sameTime = new Date(prev.occurred_at).getTime() > Date.now() - 24 * 3600000;
    if (sameTime && jaccard(item.title, prev.title) >= 0.45) {
      return { duplicate: true, duplicate_of: prev.code, reason: `Verifier Agent: duplikat mirip dengan ${prev.code}.` };
    }
    if (sameTime && prev.category === item.category && haversineKm(prev.lat, prev.lng, item.lat, item.lng) < 8) {
      return { duplicate: true, duplicate_of: prev.code, reason: `Verifier Agent: insiden sama dalam radius 8 km (${prev.code}).` };
    }
  }
  return { duplicate: false, duplicate_of: '', reason: 'Verifier Agent: insiden baru, belum ada duplikat.' };
}

async function insertIncident(db, item, actor) {
  const scout = scoutAgent(item);
  if (!scout.relevant) return { inserted: false, reason: scout.reason };
  const analyzed = analystAgent(item);
  const verify = await verifierAgent(db, analyzed);
  if (verify.duplicate) return { inserted: false, reason: verify.reason, duplicate_of: verify.duplicate_of };

  const ts = nowISO();
  const code = `MSC-${new Date().getUTCFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`;
  const reason = `${scout.reason} ${analyzed.ai_reason} ${verify.reason}`;
  await db.prepare(`INSERT INTO incidents
    (id, code, title, summary, category, severity, source, source_url, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
    .bind(uid('inc'), code, analyzed.title, analyzed.summary || '', analyzed.category, analyzed.severity,
      analyzed.source || 'Pipeline AI', analyzed.source_url || '', analyzed.lat, analyzed.lng, analyzed.region,
      analyzed.threat_score, reason, analyzed.occurred_at || ts, ts, ts).run();

  if (severityRank(analyzed.severity) >= 3) {
    const cam = await db.prepare('SELECT id, name FROM cameras WHERE status = ? ORDER BY ABS(lat - ?) + ABS(lng - ?) LIMIT 1')
      .bind('online', analyzed.lat, analyzed.lng).first();
    await db.prepare('INSERT INTO notifications (id, title, body, severity, region, channel, incident_id, camera_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(uid('not'), `${analyzed.severity} — ${analyzed.title}`, reason + (cam ? ` CCTV terdekat: ${cam.name}.` : ''),
        analyzed.severity, analyzed.region, 'internal', code, cam?.id || '', ts).run();
  }
  await audit(db, actor, 'AI_INGEST', 'incident', code, `${analyzed.source}: ${analyzed.severity} (${analyzed.threat_score})`);
  return { inserted: true, code, severity: analyzed.severity, title: analyzed.title };
}

// 1. BMKG — AutoGempa resmi
async function fetchBMKGQuake() {
  const res = await safeFetch('https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json', {}, 6000);
  if (!res.ok) throw new Error(`BMKG autogempa ${res.status}`);
  const g = (await res.json())?.Infogempa?.gempa;
  if (!g?.Coordinates) return [];
  const [lat, lng] = g.Coordinates.split(',').map(Number);
  const mag = Number(g.Magnitude) || 4;
  return [{
    title: `Gempa BMKG M${mag} — ${g.Wilayah}`,
    summary: `BMKG: ${g.Tanggal} ${g.Jam}, kedalaman ${g.Kedalaman}, ${g.Potensi}. ${g.Dirasakan ? `Dirasakan: ${g.Dirasakan}.` : ''}`,
    category: 'earthquake', source: 'BMKG (AutoGempa)', source_url: 'https://magma.bmkg.go.id/',
    lat, lng, magnitude: mag, region: 'Indonesia',
    occurred_at: g.DateTime ? new Date(g.DateTime).toISOString() : nowISO(),
  }];
}

// 2. BMKG — Prakiraan Cuaca resmi (multi wilayah)
async function fetchBMKGWeather() {
  const out = [];
  const results = await Promise.allSettled(CITIES.filter((c) => c.adm4).map(async (c) => {
    const res = await safeFetch(`https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=${c.adm4}`, {}, 5500);
    if (!res.ok) return;
    const d = await res.json();
    const w = d.data?.[0]?.cuaca?.[0]?.[0];
    if (!w) return;
    const wind = Number(w.ws) || 0;
    const desc = String(w.weather_desc || '');
    if (wind >= 20 || /petir|badai|hujan lebat|hujan deras|angin kencang/i.test(desc)) {
      out.push({
        title: `Prakiraan Cuaca BMKG — ${c.name}: ${desc}`,
        summary: `BMKG: suhu ${w.t}°C, angin ${w.ws} km/jam arah ${w.wd}, kelembapan ${w.hu}%, ${desc}.`,
        category: 'weather', source: 'BMKG (Prakiraan Cuaca)', source_url: 'https://www.bmkg.go.id/',
        lat: c.lat, lng: c.lng, region: c.name, wind_speed: wind, occurred_at: nowISO(),
      });
    }
  }));
  void results;
  return out;
}

// 3. GDACS — Peringatan bencana global (filter Indonesia)
async function fetchGDACS() {
  const res = await safeFetch('https://www.gdacs.org/xml/rss.xml', {}, 8000);
  if (!res.ok) throw new Error(`GDACS ${res.status}`);
  const xml = await res.text();
  const items = xml.match(/<item>[\s\S]*?<\/item>/gi) || [];
  const out = [];
  for (const it of items) {
    const iso3 = pickTag(it, 'gdacs:iso3');
    const country = pickTag(it, 'gdacs:country');
    if (iso3 !== 'IDN' && !/Indonesia/i.test(country)) continue;
    const lat = Number(pickTag(it, 'geo:lat'));
    const lng = Number(pickTag(it, 'geo:long'));
    const title = pickTag(it, 'title').replace(/<[^>]+>/g, '');
    const desc = pickTag(it, 'description').replace(/<[^>]+>/g, '');
    const level = pickTag(it, 'gdacs:alertlevel');
    const type = pickTag(it, 'gdacs:eventtype');
    if (!title || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    out.push({
      title,
      summary: `${desc} Alert GDACS: ${level || '-'} (${type || '-'}).`,
      category: /FL|flood/i.test(type) ? 'flood' : /TC|cyclone|storm/i.test(type) ? 'weather' : /EQ|earthquake/i.test(type) ? 'earthquake' : 'security',
      source: 'GDACS (EC-JRC)', source_url: pickTag(it, 'link') || 'https://www.gdacs.org/',
      lat, lng, region: country || 'Indonesia', occurred_at: new Date(pickTag(it, 'pubDate') || Date.now()).toISOString(),
    });
  }
  return out.slice(0, 6);
}

// 4. USGS — Gempa Indonesia
async function fetchUSGS() {
  const res = await safeFetch('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson', {}, 7000);
  if (!res.ok) throw new Error(`USGS ${res.status}`);
  const data = await res.json();
  return (data.features || [])
    .filter((f) => f.geometry?.coordinates && (f.properties?.mag || 0) >= 4.0 && /Indonesia/i.test(f.properties?.place || ''))
    .map((f) => {
      const [lng, lat] = f.geometry.coordinates;
      const place = f.properties.place || 'Wilayah Indonesia';
      return {
        title: `Gempa M${Number(f.properties.mag).toFixed(1)} — ${place}`,
        summary: `Sumber USGS. Kedalaman ${f.geometry.coordinates[2] ?? '-'} km. ${place}.`,
        category: 'earthquake', source: 'USGS', source_url: f.properties.url || 'https://earthquake.usgs.gov/',
        lat, lng, magnitude: f.properties.mag, region: 'Indonesia',
        occurred_at: new Date(f.properties.time).toISOString(),
      };
    })
    .filter((i) => i.lat >= -12 && i.lat <= 7 && i.lng >= 93 && i.lng <= 142);
}

// 5. GDELT — Berita & media (opsional, bila jaringan mengizinkan)
async function fetchGDELT(keyword = '') {
  const q = keyword ? `Indonesia (${keyword})` : 'Indonesia (kebakaran OR banjir OR gempa OR "cuaca ekstrem" OR ancaman keamanan)';
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(q)}&mode=artlist&maxrecords=12&format=json&timespan=24h&sort=datedesc`;
  const res = await safeFetch(url, { headers: { 'User-Agent': 'MediaSurvaillenceCenter/1.0' } }, 5000);
  if (!res.ok) throw new Error(`GDELT ${res.status}`);
  const data = await res.json();
  return (data.articles || []).slice(0, 10).map((a) => ({
    title: a.title,
    summary: `Pemantauan media: ${a.domain || 'media lokal'}.`,
    category: /kebakaran|fire|hotspot/i.test(a.title) ? 'fire'
      : /banjir|flood/i.test(a.title) ? 'flood'
      : /gempa|earthquake/i.test(a.title) ? 'earthquake'
      : /cuaca|angin|badai|hujan/i.test(a.title) ? 'weather' : 'news',
    source: `News & Media Scraping (${a.domain || 'GDELT'})`,
    source_url: a.url || '', lat: null, lng: null, region: '',
    occurred_at: a.seendate ? new Date(a.seendate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')).toISOString() : nowISO(),
  }));
}

// 6. Open-Meteo — Prakiraan cuaca ekstrem (cadangan BMKG)
async function fetchOpenMeteo() {
  const out = [];
  await Promise.allSettled(CITIES.map(async (c) => {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lng}&current=temperature_2m,wind_speed_10m,precipitation,weather_code&timezone=Asia%2FJakarta`;
    const res = await safeFetch(url, {}, 5000);
    if (!res.ok) return;
    const cur = (await res.json()).current || {};
    if ((cur.wind_speed_10m || 0) >= 35 || (cur.precipitation || 0) >= 20) {
      out.push({
        title: `Cuaca Ekstrem Open-Meteo — ${c.name}`,
        summary: `Angin ${cur.wind_speed_10m} km/jam, hujan ${cur.precipitation} mm, suhu ${cur.temperature_2m}°C.`,
        category: 'weather', source: 'Open-Meteo', lat: c.lat, lng: c.lng, region: c.name,
        wind_speed: cur.wind_speed_10m, occurred_at: nowISO(),
      });
    }
  }));
  return out;
}

// 7. NASA FIRMS VIIRS (butuh MAP_KEY) + fallback publik GDACS/EONET bila tidak ada kunci
async function fetchFirms(key) {
  if (!key) return { items: [], note: 'NASA-VIIRS: masukkan MAP_KEY di Admin' };
  const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(key)}/VIIRS_SNPP_NRT/94,-11,142,6/1`;
  const res = await safeFetch(url, {}, 9000);
  if (!res.ok) throw new Error(`NASA FIRMS ${res.status}`);
  const lines = (await res.text()).trim().split('\n');
  const head = lines.shift().split(',');
  const idx = (n) => head.indexOf(n);
  const items = lines.slice(0, 20).map((line) => {
    const cols = line.split(',');
    const lat = Number(cols[idx('latitude')]), lng = Number(cols[idx('longitude')]);
    return {
      title: `Hotspot NASA-VIIRS (${lat.toFixed(2)}, ${lng.toFixed(2)})`,
      summary: `Bright T4 ${cols[idx('bright_ti4')]} K, confidence ${cols[idx('confidence')]}, satelit SNPP/NOAA-20.`,
      category: 'fire', source: 'NASA-VIIRS (SNPP & NOAA-20)', lat, lng, region: 'Indonesia',
      confidence: cols[idx('confidence')], occurred_at: nowISO(),
    };
  }).filter((i) => Number.isFinite(i.lat) && Number.isFinite(i.lng));
  return { items, note: `NASA-VIIRS: ${items.length}` };
}

// Sensor TMA: API eksternal bila dikonfigurasi, otherwise simulasi realistis berbasis tren
export async function updateSensors(db, settings) {
  let external = null;
  if (settings.sensor_api_url) {
    try {
      const res = await safeFetch(settings.sensor_api_url, {}, 5000);
      if (res.ok) external = await res.json();
    } catch { /* fallback */ }
  }
  const stations = ['Katulampa', 'Cikeas', 'Cisadane', 'Muara'];
  const nextGate = { Katulampa: 'Cikeas / Manggarai', Cikeas: 'Cisadane / Guru', Cisadane: 'Muara / Tanjung Priok', Muara: 'Estuari' };
  for (const station of stations) {
    const prev = await db.prepare('SELECT * FROM sensor_readings WHERE station = ? ORDER BY recorded_at DESC LIMIT 1').bind(station).first();
    let level = prev?.water_level ?? 90;
    if (external && Array.isArray(external)) {
      const found = external.find((x) => String(x.station).toLowerCase() === station.toLowerCase());
      if (found) level = Number(found.water_level ?? level);
    } else {
      const drift = Math.round((Math.random() - 0.42) * 9);
      level = Math.max(35, Math.min(220, level + drift));
    }
    const threshold = prev?.threshold ?? 150;
    const eta = station === 'Muara' ? 0 : Math.max(15, Math.round(level * 0.8));
    await db.prepare('INSERT INTO sensor_readings (id, station, water_level, threshold, unit, next_gate, eta_minutes, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(uid('sen'), station, level, threshold, 'cm', nextGate[station], eta, nowISO()).run();
    if (level >= threshold && prev && prev.water_level < threshold) {
      await db.prepare('INSERT INTO notifications (id, title, body, severity, region, channel, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(uid('not'), `WARNING TMA ${station} melewati ambang aman`, `TMA ${level} cm (ambang ${threshold} cm). Estimasi tiba di ${nextGate[station]} ~${eta} menit.`, 'HIGH', station, 'internal', nowISO()).run();
    }
  }
}

// Pipeline utama: Scout -> Analyst -> Verifier -> Human Verification Queue
export async function runIngest(env, db, actor = null, keyword = '') {
  const settings = await getSettings(db);
  const sources = [];
  let items = [];

  const tasks = [
    ['BMKG AutoGempa', fetchBMKGQuake],
    ['BMKG Prakiraan Cuaca', fetchBMKGWeather],
    ['GDACS', fetchGDACS],
    ['USGS', fetchUSGS],
    ['Open-Meteo', fetchOpenMeteo],
    ['GDELT / News', () => fetchGDELT(keyword)],
    ['NASA-VIIRS', async () => (await fetchFirms(settings.nasa_firms_key)).items],
  ];
  const results = await Promise.allSettled(tasks.map(async ([name, fn]) => ({ name, data: await fn() })));
  results.forEach((r, idx) => {
    const name = tasks[idx][0];
    if (r.status === 'fulfilled') { sources.push(`${name}: ${r.value.data.length}`); items = items.concat(r.value.data); }
    else sources.push(`${name}: gagal`);
  });

  // Berita nasional real-time (Antara / CNN / CNBC / Google News) + pencarian keyword
  try {
    const nr = await refreshNationalNews(db, actor, keyword);
    sources.push(`Berita Nasional: ${nr.scanned} (${nr.added} baru)`);
    if (keyword) {
      const matched = (await db.prepare('SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 15').all()).results || [];
      for (const a of matched.filter((x) => `${x.title} ${x.summary}`.toLowerCase().includes(keyword.toLowerCase())).slice(0, 3)) {
        items.push({
          title: a.title, summary: a.summary, category: 'news', source: `Berita · ${a.source}`,
          source_url: a.url, lat: a.lat, lng: a.lng, region: a.region, occurred_at: a.published_at,
        });
      }
    }
  } catch (e) { sources.push(`Berita Nasional: gagal (${e.message})`); }

  await updateSensors(db, settings);

  const inserted = [];
  for (const item of items.slice(0, 50)) {
    try {
      const res = await insertIncident(db, item, actor);
      if (res.inserted) inserted.push(res);
    } catch (e) { sources.push(`insert-error: ${e.message}`); }
  }
  await audit(db, actor, keyword ? 'ON_DEMAND_SCAN' : 'AI_PIPELINE_RUN', 'pipeline', '', `${sources.join(' | ')}; baru: ${inserted.length}`);
  return { sources, scanned: items.length, inserted, message: `Selesai: ${items.length} item dipindai dari ${sources.length} sumber, ${inserted.length} insiden baru masuk antrean verifikasi.` };
}
