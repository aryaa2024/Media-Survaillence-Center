import { audit, getSettings, haversineKm, nowISO, safeFetch, severityRank, uid } from './utils.js';

const CITIES = [
  { name: 'Jakarta', lat: -6.2088, lng: 106.8456 },
  { name: 'Bogor', lat: -6.5971, lng: 106.8060 },
  { name: 'Bandung', lat: -6.9175, lng: 107.6191 },
  { name: 'Semarang', lat: -6.9667, lng: 110.4167 },
  { name: 'Surabaya', lat: -7.2575, lng: 112.7521 },
  { name: 'Medan', lat: 3.5952, lng: 98.6722 },
  { name: 'Makassar', lat: -5.1477, lng: 119.4327 },
  { name: 'Palembang', lat: -2.9761, lng: 104.7754 },
];

const CITY_INDEX = CITIES.map((c) => ({ ...c, keys: [c.name.toLowerCase()] }));

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokens(s) {
  return new Set(normalize(s).split(' ').filter((t) => t.length > 3));
}

function jaccard(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

// Scout Agent — saring relevansi operasi
export function scoutAgent(item) {
  const text = normalize(`${item.title} ${item.summary}`);
  const relevant = /indonesia|jakarta|bogor|bandung|surabaya|medan|makassar|palembang|jawa|sumatera|kalimantan|sulawesi|papua|bali|gempa|banjir|kebakaran|hotspot|angin|cuaca|ancaman|keamanan|teror|demo|tma|katulampa|cikeas|cisadane|fire|flood|earthquake|storm|security/i.test(text);
  if (!relevant) return { relevant: false, reason: 'Scout Agent: di luar cakupan relevansi operasional Indonesia.' };
  return { relevant: true, reason: 'Scout Agent: relevan dengan cakupan pemantauan nasional.' };
}

// Analyst Agent — skor ancaman, tingkat keparahan, ekstraksi koordinat
export function analystAgent(item) {
  let score = 35;
  const text = normalize(`${item.title} ${item.summary}`);
  if (/critical|evakuasi|korban|bencana besar|ancaman serius|teror|bom/i.test(text)) score += 45;
  if (/extreme|darurat|mengancam|evacuation|severe/i.test(text)) score += 30;
  if (/kebakaran|hotspot|fire|banjir|flood|gempa|earthquake|longsor/i.test(text)) score += 18;
  if (/waspada|peringatan|angin kencang|badai|hujan lebat/i.test(text)) score += 10;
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
    ...item,
    threat_score: score,
    severity,
    lat: Number(lat),
    lng: Number(lng),
    region,
    ai_reason: `Analyst Agent: skor ${score} (${severity}); koordinat ${lat.toFixed(4)}, ${lng.toFixed(4)} (${region}).`,
  };
}

// Verifier Agent — deteksi duplikasi / false positive terhadap data existing
export async function verifierAgent(db, item) {
  const recent = await db.prepare("SELECT id, code, title, category, lat, lng, occurred_at FROM incidents WHERE occurred_at >= ? ORDER BY occurred_at DESC LIMIT 120")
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
  const year = new Date().getUTCFullYear().toString().slice(-2);
  const code = `MSC-${year}${Math.floor(1000 + Math.random() * 9000)}`;
  const reason = `${scout.reason} ${analyzed.ai_reason} ${verify.reason}`;
  await db.prepare(`INSERT INTO incidents
    (id, code, title, summary, category, severity, source, source_url, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
    .bind(uid('inc'), code, analyzed.title, analyzed.summary || '', analyzed.category, analyzed.severity,
      analyzed.source || 'Pipeline AI', analyzed.source_url || '', analyzed.lat, analyzed.lng, analyzed.region,
      analyzed.threat_score, reason, analyzed.occurred_at || ts, ts, ts).run();

  // Notifikasi internal untuk HIGH ke atas (siaran regional tetap butuh verifikasi manual)
  if (severityRank(analyzed.severity) >= 3) {
    await db.prepare('INSERT INTO notifications (id, title, body, severity, region, channel, incident_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(uid('not'), `${analyzed.severity} — ${analyzed.title}`, reason, analyzed.severity, analyzed.region, 'internal', code, ts).run();
  }
  await audit(db, actor, 'AI_INGEST', 'incident', code, `${analyzed.source}: ${analyzed.severity} (${analyzed.threat_score})`);
  return { inserted: true, code, severity: analyzed.severity, title: analyzed.title };
}

async function fetchUSGS() {
  const res = await safeFetch('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson');
  if (!res.ok) throw new Error(`USGS ${res.status}`);
  const data = await res.json();
  return (data.features || [])
    .filter((f) => f.geometry?.coordinates && (f.properties?.mag || 0) >= 4.0 && /Indonesia/i.test(f.properties?.place || ''))
    .map((f) => {
      const [lng, lat] = f.geometry.coordinates;
      const place = f.properties.place || 'Wilayah Indonesia';
      return {
        title: `Gempa M${Number(f.properties.mag).toFixed(1)} — ${place}`,
        summary: `Sumber USGS. Kedalaman ${f.geometry.coordinates[2] ?? '-'} km. Wilayah ${place}.`,
        category: 'earthquake',
        source: 'USGS',
        source_url: f.properties.url || 'https://earthquake.usgs.gov/',
        lat, lng, magnitude: f.properties.mag,
        region: 'Indonesia',
        occurred_at: new Date(f.properties.time).toISOString(),
      };
    })
    .filter((i) => i.lat >= -12 && i.lat <= 7 && i.lng >= 93 && i.lng <= 142);
}

async function fetchGDELT(keyword = '') {
  const q = keyword
    ? `Indonesia (${keyword})`
    : 'Indonesia (kebakaran OR banjir OR gempa OR "cuaca ekstrem" OR ancaman keamanan)';
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(q)}&mode=artlist&maxrecords=15&format=json&timespan=24h&sort=datedesc`;
  const res = await safeFetch(url, { headers: { 'User-Agent': 'MediaSurvaillenceCenter/1.0' } }, 9000);
  if (!res.ok) throw new Error(`GDELT ${res.status}`);
  const data = await res.json();
  return (data.articles || []).slice(0, 12).map((a) => ({
    title: a.title,
    summary: `Pemantauan media: ${a.domain || 'media lokal'}. ${a.seen_date || ''}`,
    category: /kebakaran|fire|hotspot/i.test(a.title) ? 'fire'
      : /banjir|flood/i.test(a.title) ? 'flood'
      : /gempa|earthquake/i.test(a.title) ? 'earthquake'
      : /cuaca|angin|badai|hujan/i.test(a.title) ? 'weather' : 'news',
    source: `News & Media Scraping (${a.domain || 'GDELT'})`,
    source_url: a.url || '',
    lat: null, lng: null,
    region: '',
    occurred_at: a.seendate ? new Date(a.seendate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')).toISOString() : nowISO(),
  }));
}

async function fetchOpenMeteo() {
  const out = [];
  const results = await Promise.allSettled(CITIES.map(async (c) => {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lng}&current=temperature_2m,wind_speed_10m,precipitation,weather_code&timezone=Asia%2FJakarta`;
    const res = await safeFetch(url);
    if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
    const d = await res.json();
    const cur = d.current || {};
    if ((cur.wind_speed_10m || 0) >= 35 || (cur.precipitation || 0) >= 20) {
      out.push({
        title: `Prakiraan Cuaca Ekstrem — ${c.name}`,
        summary: `Angin ${cur.wind_speed_10m} km/jam, curah hujan ${cur.precipitation} mm, suhu ${cur.temperature_2m}°C (BMKG / Open-Meteo).`,
        category: 'weather',
        source: 'BMKG / Open-Meteo',
        lat: c.lat, lng: c.lng, region: c.name,
        wind_speed: cur.wind_speed_10m,
        occurred_at: nowISO(),
      });
    }
  }));
  void results;
  return out;
}

async function fetchFirms(key) {
  if (!key) return [];
  const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(key)}/VIIRS_SNPP_NRT/94,-11,142,6/1`;
  const res = await safeFetch(url, {}, 10000);
  if (!res.ok) throw new Error(`NASA FIRMS ${res.status}`);
  const csv = await res.text();
  const lines = csv.trim().split('\n');
  const head = lines.shift().split(',');
  const idx = (name) => head.indexOf(name);
  return lines.slice(0, 15).map((line) => {
    const cols = line.split(',');
    const lat = Number(cols[idx('latitude')]);
    const lng = Number(cols[idx('longitude')]);
    return {
      title: `Hotspot NASA-VIIRS terdeteksi (${lat.toFixed(2)}, ${lng.toFixed(2)})`,
      summary: `Bright T4 ${cols[idx('bright_ti4')]} K, confidence ${cols[idx('confidence')]}, satelit SNPP.`,
      category: 'fire', source: 'NASA-VIIRS (SNPP & NOAA-20)',
      lat, lng, region: 'Indonesia', confidence: cols[idx('confidence')],
      occurred_at: nowISO(),
    };
  }).filter((i) => Number.isFinite(i.lat) && Number.isFinite(i.lng));
}

// Sensor TMA: pakai endpoint eksternal bila dikonfigurasi, simulasi realistis bila belum
export async function updateSensors(db, settings) {
  let external = null;
  if (settings.sensor_api_url) {
    try {
      const res = await safeFetch(settings.sensor_api_url);
      if (res.ok) external = await res.json();
    } catch { /* fallback simulasi */ }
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
        .bind(uid('not'), `WARNING TMA ${station} melewati ambang aman`, `TMA ${level} cm (ambang ${threshold} cm). Estimasi tiba di ${nextGate[station]} ~${eta} menit. Periksa aset terdampak.`, 'HIGH', station, 'internal', nowISO()).run();
    }
  }
}

// Pipeline utama: Scout -> Analyst -> Verifier -> Human Verification Queue
export async function runIngest(env, db, actor = null, keyword = '') {
  const settings = await getSettings(db);
  const sources = [];
  let items = [];

  const tasks = [
    ['USGS', fetchUSGS],
    ['GDELT / News', () => fetchGDELT(keyword)],
    ['BMKG / Open-Meteo', fetchOpenMeteo],
    ['NASA-VIIRS', () => fetchFirms(settings.nasa_firms_key)],
  ];
  const results = await Promise.allSettled(tasks.map(async ([name, fn]) => {
    const data = await fn();
    return { name, data };
  }));
  for (const r of results) {
    if (r.status === 'fulfilled') { sources.push(`${r.value.name}: ${r.value.data.length}`); items = items.concat(r.value.data); }
    else sources.push(`${r.status}`);
  }

  await updateSensors(db, settings);

  const inserted = [];
  for (const item of items.slice(0, 40)) {
    try {
      const res = await insertIncident(db, item, actor);
      if (res.inserted) inserted.push(res);
    } catch (e) {
      sources.push(`insert-error: ${e.message}`);
    }
  }
  await audit(db, actor, keyword ? 'ON_DEMAND_SCAN' : 'AI_PIPELINE_RUN', 'pipeline', '', `${sources.join(' | ')}; baru: ${inserted.length}`);
  return { sources, scanned: items.length, inserted, message: `Selesai: ${items.length} item dipindai, ${inserted.length} insiden baru masuk antrean verifikasi.` };
}
