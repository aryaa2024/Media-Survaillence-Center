// Sinkronisasi CCTV publik Indonesia dari katalog trafik.live/cctv
// Katalog mencakup Jakarta/Bodetabek, Bandung/Jabar, Bali/Denpasar, Surabaya/Jatim.
// Hanya kamera yang benar-benar menjawab HLS (#EXTM3U) yang disimpan ke D1.

import { audit, getSettings, nowISO, safeFetch, setSetting, uid } from './utils.js';

const BASE = 'https://trafik.live';

export const TRAFIK_REGIONS = [
  { key: 'jabodetabek', label: 'Jakarta & Bodetabek', asset: '/assets/asset-cctv-GZ5YZ5KJ.json' },
  { key: 'bandung', label: 'Bandung & Jawa Barat', asset: '/assets/asset-cctv-bandung-7W2UN3LE.json' },
  { key: 'bali', label: 'Bali / Denpasar', asset: '/assets/asset-cctv-bali-NZYFGYFA.json' },
  { key: 'surabaya', label: 'Surabaya & Jawa Timur', asset: '/assets/asset-cctv-surabaya-AFWVFICQ.json' },
];

// Sumber yang saat ini memakai proxy/URL lama yang sering 403/404; tetap dicek di putaran belakang.
const DEPRIORITIZED = new Set(['tol', 'pel']);

export async function loadTrafikCandidates() {
  const responses = await Promise.allSettled(
    TRAFIK_REGIONS.map(async (reg) => {
      const res = await safeFetch(BASE + reg.asset, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json,*/*' } }, 12000);
      if (!res.ok) throw new Error(`${reg.key}: HTTP ${res.status}`);
      return { reg, data: await res.json() };
    })
  );

  const buckets = new Map();
  const errors = [];
  let catalogTotal = 0;
  for (const r of responses) {
    if (r.status !== 'fulfilled') { errors.push(r.reason?.message || 'gagal'); continue; }
    const { reg, data } = r.value;
    const sources = data.sources || {};
    const offline = new Set((data.offline || []).map((x) => x.id));
    for (const cam of data.cams || []) {
      if (offline.has(cam.id)) continue;
      if (!Number.isFinite(Number(cam.lat)) || !Number.isFinite(Number(cam.lng))) continue;
      const view = (cam.views || []).find((v) => Array.isArray(v) && typeof v[1] === 'string' && /\.m3u8(\?|$)/i.test(v[1]));
      if (!view) continue;
      const rawUrl = String(view[1]).trim();
      const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : BASE + (rawUrl.startsWith('/') ? rawUrl : '/' + rawUrl);
      const label = String(view[0] || '').trim();
      const displayName = label && !/^kamera( utama)?$/i.test(label) ? `${cam.name} · ${label}` : cam.name;
      const sourceName = sources[cam.src]?.name || cam.src || 'CCTV Publik';
      const candidate = {
        external_id: `${reg.key}|${cam.id}|${label}`,
        name: String(displayName).slice(0, 160),
        region: reg.label,
        group_name: `trafik.live · ${reg.label}`,
        source_name: sourceName,
        sub: String(cam.sub || '').slice(0, 180),
        lat: Number(cam.lat),
        lng: Number(cam.lng),
        url,
        src: cam.src || '',
        deprioritized: DEPRIORITIZED.has(cam.src) ? 1 : 0,
      };
      const bucket = `${reg.key}:${cam.src}`;
      if (!buckets.has(bucket)) buckets.set(bucket, []);
      buckets.get(bucket).push(candidate);
      catalogTotal++;
    }
  }

  // Interleave per (wilayah, sumber) agar setiap sinkronisasi merata ke seluruh Indonesia
  const out = [];
  const keys = [...buckets.keys()].sort((a, b) => (buckets.get(a)[0].deprioritized - buckets.get(b)[0].deprioritized) || a.localeCompare(b));
  let more = true;
  let i = 0;
  while (more) {
    more = false;
    for (const k of keys) {
      const arr = buckets.get(k);
      if (i < arr.length) { out.push(arr[i]); more = true; }
    }
    i++;
  }
  return { candidates: out, catalogTotal, errors };
}

async function verifyHls(url, timeoutMs = 4200) {
  try {
    const res = await safeFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*' },
    }, timeoutMs);
    if (!res.ok) return false;
    const text = await res.text();
    return text.includes('#EXTM3U');
  } catch {
    return false;
  }
}

export async function syncTrafikCameras(db, user, budget = 40) {
  const { candidates, catalogTotal, errors } = await loadTrafikCandidates();
  if (!candidates.length) throw new Error(`Katalog trafik.live tidak dapat diakses (${errors.join('; ') || 'respons kosong'}).`);

  const settings = await getSettings(db);
  const offset = Number(settings.trafik_offset || 0) % candidates.length;
  const batch = [];
  for (let i = 0; i < Math.min(budget, candidates.length); i++) batch.push(candidates[(offset + i) % candidates.length]);

  const live = [];
  for (let i = 0; i < batch.length; i += 10) {
    const chunk = batch.slice(i, i + 10);
    const checks = await Promise.all(chunk.map(async (c) => ({ c, ok: await verifyHls(c.url) })));
    for (const x of checks) if (x.ok) live.push(x.c);
  }

  const ts = nowISO();
  // Bersihkan 5 kamera simulasi awal dari seed schema agar direktori berisi kamera nyata
  await db.prepare("DELETE FROM cameras WHERE type = 'simulated' AND id LIKE 'cam-%'").run();

  for (const c of live) {
    await db.prepare(`INSERT INTO cameras (id, name, region, lat, lng, url, type, status, group_name, source_name, external_id, verified_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'hls', 'online', ?, ?, ?, ?, ?)
      ON CONFLICT(external_id) DO UPDATE SET
        name=excluded.name, region=excluded.region, lat=excluded.lat, lng=excluded.lng,
        url=excluded.url, type='hls', status='online', group_name=excluded.group_name,
        source_name=excluded.source_name, verified_at=excluded.verified_at`)
      .bind(uid('cam'), c.name, c.region, c.lat, c.lng, c.url, c.group_name, c.source_name, c.external_id, ts, ts).run();
  }

  // Batasi penyimpanan agar D1 tetap ringan (prioritas kamera terbaru terverifikasi)
  const totalRow = await db.prepare('SELECT COUNT(*) AS c FROM cameras').first();
  if (totalRow.c > 240) {
    await db.prepare(`DELETE FROM cameras WHERE external_id IS NOT NULL AND id IN (
      SELECT id FROM cameras WHERE external_id IS NOT NULL ORDER BY verified_at ASC LIMIT ?)`)
      .bind(totalRow.c - 240).run();
  }

  await setSetting(db, 'trafik_offset', String((offset + batch.length) % candidates.length));
  await setSetting(db, 'trafik_catalog_total', String(catalogTotal));
  await setSetting(db, 'trafik_last_sync', ts);
  await audit(db, user, 'SYNC_TRAFIK_CCTV', 'camera', '', `katalog ${catalogTotal} titik; dicek ${batch.length}; live ${live.length}`);

  const grouped = (await db.prepare(`SELECT group_name, COUNT(*) AS c FROM cameras WHERE status='online' AND type='hls' GROUP BY group_name ORDER BY group_name`).all()).results || [];
  const count = (await db.prepare('SELECT COUNT(*) AS c FROM cameras').first()).c;
  return { ok: true, checked: batch.length, verified: live.length, total: count, catalogTotal, grouped, time: ts };
}
