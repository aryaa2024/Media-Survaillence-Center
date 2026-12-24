import { canOperate, clearCookieHeader, cookieHeader, createSession, destroySession, getCurrentUser, isAdmin } from '../lib/auth.js';
import { librarianAnswer } from '../lib/ai.js';
import { analystAgent, runIngest, scoutAgent, verifierAgent } from '../lib/ingest.js';
import { refreshNationalNews } from '../lib/news.js';
import { syncTrafikCameras } from '../lib/trafik.js';
import { audit, fail, getSettings, hashPassword, haversineKm, json, nowISO, readBody, safeFetch, setSetting, severityRank, uid, verifyPassword } from '../lib/utils.js';

// Migrasi kolom/tabel baru secara idempoten agar deploy lama tetap kompatibel dengan D1 produksi
let schemaPromise = null;
async function ensureSchema(db) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const cols = (await db.prepare('PRAGMA table_info(cameras)').all()).results || [];
      const has = (n) => cols.some((c) => c.name === n);
      for (const [name, def] of [
        ['group_name', "TEXT NOT NULL DEFAULT ''"],
        ['source_name', "TEXT NOT NULL DEFAULT ''"],
        ['external_id', "TEXT DEFAULT ''"],
        ['verified_at', "TEXT DEFAULT ''"],
      ]) if (!has(name)) await db.prepare(`ALTER TABLE cameras ADD COLUMN ${name} ${def}`).run();
      await db.prepare('DROP INDEX IF EXISTS idx_cameras_external').run();
      await db.prepare("UPDATE cameras SET external_id = NULL WHERE external_id = ''").run();
      await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_cameras_external ON cameras(external_id)').run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS news_articles (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'Nasional', url TEXT NOT NULL UNIQUE, image_url TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT 'Nasional', lat REAL NOT NULL DEFAULT -6.2088, lng REAL NOT NULL DEFAULT 106.8456,
        published_at TEXT NOT NULL, created_at TEXT NOT NULL)`).run();
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_news_published ON news_articles(published_at DESC)').run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS daily_logs (
        id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, entry_date TEXT NOT NULL, time_wib TEXT NOT NULL,
        operator_name TEXT NOT NULL, operator_id TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'operasional',
        severity TEXT NOT NULL DEFAULT 'LOW', title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT 'Nasional', status TEXT NOT NULL DEFAULT 'selesai',
        incident_id TEXT NOT NULL DEFAULT '', actions_taken TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`).run();
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_logs_date ON daily_logs(entry_date DESC)').run();
    })().catch((e) => { schemaPromise = null; throw e; });
  }
  return schemaPromise;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  const segments = path.split('/').filter(Boolean);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' } });

  try {
    await ensureSchema(env.DB);
    if (path === 'health' && method === 'GET') {
      const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
      return json({ ok: true, service: 'Media Survaillence Center', users: row.c, time: nowISO() });
    }

    if (path === 'public/info' && method === 'GET') {
      const s = await getSettings(env.DB);
      return json({
        name: s.org_name || 'Media Survaillence Center',
        tagline: s.tagline || 'Integrated Security & Intelligence Operations Center',
        description: s.description || '',
        logo: '/assets/logo.jpeg',
        version: '1.0.0',
      });
    }

    // Pratinjau intelijen langsung (tanpa login) agar halaman publik tidak kosong
    if (path === 'public/overview' && method === 'GET') {
      const [inc, cams, sens, assets, news, settings] = await Promise.all([
        env.DB.prepare("SELECT * FROM incidents WHERE status != 'rejected' ORDER BY occurred_at DESC LIMIT 60").all(),
        env.DB.prepare("SELECT * FROM cameras ORDER BY group_name, name").all(),
        env.DB.prepare('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 40').all(),
        env.DB.prepare('SELECT * FROM assets').all(),
        env.DB.prepare('SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 12').all(),
        getSettings(env.DB),
      ]);
      const rows = inc.results || [];
      const cameraRows = cams.results || [];
      const latestSensors = ['Katulampa', 'Cikeas', 'Cisadane', 'Muara']
        .map((st) => (sens.results || []).find((r) => r.station === st)).filter(Boolean);
      const groups = {};
      for (const c of cameraRows) {
        const k = c.group_name || c.region || 'Lainnya';
        groups[k] = (groups[k] || 0) + 1;
      }
      return json({
        incidents: rows,
        cameras: cameraRows,
        cameraGroups: groups,
        catalogTotal: Number(settings.trafik_catalog_total || cameraRows.length),
        sensors: latestSensors,
        assets: assets.results || [],
        news: news.results || [],
        stats: {
          total: rows.length,
          highPlus: rows.filter((i) => severityRank(i.severity) >= 3).length,
          pending: rows.filter((i) => i.status === 'pending').length,
          fires: rows.filter((i) => i.category === 'fire').length,
          cameras: cameraRows.length,
          news: (news.results || []).length,
        },
        ticker: rows.filter((i) => severityRank(i.severity) >= 3).slice(0, 8).map((i) => `${i.severity} · ${i.region} · ${i.title}`),
        time: nowISO(),
      });
    }

    // ================= AUTH =================
    if (path === 'auth/register' && method === 'POST') {
      const b = await readBody(request);
      const name = String(b.name || '').trim();
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      const code = String(b.code || '').trim();
      const s = await getSettings(env.DB);
      const requiredCode = s.access_code || '0866';
      if (code !== requiredCode) return fail('Kode akses tidak valid. Hubungi administrator untuk mendapatkan kode registrasi.', 403, { codeError: true });
      if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 6) {
        return fail('Nama minimal 2 karakter, email valid, dan kata sandi minimal 6 karakter.');
      }
      const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
      if (existing) return fail('Email sudah terdaftar. Silakan login.', 409);

      const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
      const role = count.c === 0 ? 'admin' : 'operator'; // Akun pertama dengan kode 0866 menjadi Admin
      const ts = nowISO();
      const user = { id: uid('usr'), name, email, role, region: String(b.region || 'Nasional').trim(), phone: String(b.phone || '').trim(), status: 'active', created_at: ts };
      await env.DB.prepare('INSERT INTO users (id, name, email, password_hash, role, region, phone, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(user.id, user.name, user.email, await hashPassword(password), role, user.region, user.phone, 'active', ts, ts).run();
      const token = await createSession(env.DB, user, request);
      await audit(env.DB, user, 'REGISTER', 'user', user.id, `role=${role}`);
      return json({ user, token }, 201, { 'Set-Cookie': cookieHeader(token) });
    }

    if (path === 'auth/login' && method === 'POST') {
      const b = await readBody(request);
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      const row = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
      if (!row || !(await verifyPassword(password, row.password_hash))) return fail('Email atau kata sandi salah.', 401);
      if (row.status !== 'active') return fail('Akun dinonaktifkan oleh administrator.', 403);
      const { password_hash, ...user } = row;
      const token = await createSession(env.DB, user, request);
      await audit(env.DB, user, 'LOGIN', 'user', user.id, '');
      return json({ user, token }, 200, { 'Set-Cookie': cookieHeader(token) });
    }

    if (path === 'auth/logout' && method === 'POST') {
      await destroySession(request, env);
      return json({ ok: true }, 200, { 'Set-Cookie': clearCookieHeader() });
    }

    if (path === 'auth/me' && method === 'GET') {
      const user = await getCurrentUser(request, env);
      if (!user) return fail('Belum login.', 401);
      return json({ user });
    }

    // Semua endpoint di bawah butuh login
    const user = await getCurrentUser(request, env);
    if (!user) return fail('Sesi berakhir. Silakan login kembali.', 401);
    const admin = isAdmin(user);
    const operator = canOperate(user);

    // ================= DASHBOARD =================
    if (path === 'dashboard' && method === 'GET') {
      const totalInc = await env.DB.prepare('SELECT COUNT(*) AS c FROM incidents').first();
      if (totalInc.c < 5) {
        try { await runIngest(env, env.DB, user); } catch (e) { console.warn('[MSC auto-ingest]', e.message); }
      }
      const [incidents, sensors, notifications, assets, cameras, reports, news, logs, settings] = await Promise.all([
        env.DB.prepare('SELECT * FROM incidents ORDER BY occurred_at DESC LIMIT 250').all(),
        env.DB.prepare('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 40').all(),
        env.DB.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 20').all(),
        env.DB.prepare('SELECT * FROM assets').all(),
        env.DB.prepare('SELECT * FROM cameras ORDER BY group_name, name').all(),
        env.DB.prepare('SELECT COUNT(*) AS c FROM reports').first(),
        env.DB.prepare('SELECT COUNT(*) AS c FROM news_articles').first(),
        env.DB.prepare('SELECT COUNT(*) AS c FROM daily_logs').first(),
        getSettings(env.DB),
      ]);
      const inc = incidents.results || [];
      const latestSensors = [];
      for (const st of ['Katulampa', 'Cikeas', 'Cisadane', 'Muara']) {
        const found = (sensors.results || []).find((r) => r.station === st);
        if (found) latestSensors.push(found);
      }
      const stats = {
        total: inc.length,
        pending: inc.filter((i) => i.status === 'pending').length,
        confirmed: inc.filter((i) => i.status === 'confirmed' || i.status === 'escalated').length,
        highPlus: inc.filter((i) => severityRank(i.severity) >= 3).length,
        fires: inc.filter((i) => i.category === 'fire' && i.status !== 'rejected').length,
        assets: (assets.results || []).length,
        cameras: (cameras.results || []).length,
        catalogTotal: Number(settings.trafik_catalog_total || 0),
        news: news.c,
        logs: logs.c,
        reports: reports.c,
      };
      return json({ stats, incidents: inc.slice(0, 80), sensors: latestSensors, sensorHistory: sensors.results || [], notifications: notifications.results || [], assets: assets.results || [], cameras: cameras.results || [] });
    }

    // ================= INCIDENTS =================
    if (path === 'incidents' && method === 'GET') {
      const status = url.searchParams.get('status');
      const severity = url.searchParams.get('severity');
      const category = url.searchParams.get('category');
      const q = (url.searchParams.get('q') || '').toLowerCase();
      let rows = (await env.DB.prepare('SELECT * FROM incidents ORDER BY occurred_at DESC LIMIT 300').all()).results || [];
      if (status && status !== 'all') rows = rows.filter((i) => i.status === status);
      if (severity && severity !== 'all') rows = rows.filter((i) => i.severity === severity);
      if (category && category !== 'all') rows = rows.filter((i) => i.category === category);
      if (q) rows = rows.filter((i) => `${i.code} ${i.title} ${i.summary} ${i.region} ${i.source}`.toLowerCase().includes(q));
      return json({ incidents: rows });
    }

    if (path === 'incidents' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      if (!b.title || !Number.isFinite(Number(b.lat)) || !Number.isFinite(Number(b.lng))) return fail('Judul, latitude, dan longitude wajib diisi.');
      const ts = nowISO();
      const code = `MSC-${new Date().getUTCFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`;
      const severity = ['LOW', 'MEDIUM', 'HIGH', 'EXTREME', 'CRITICAL'].includes(b.severity) ? b.severity : 'MEDIUM';
      const id = uid('inc');
      await env.DB.prepare(`INSERT INTO incidents (id, code, title, summary, category, severity, source, source_url, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
        .bind(id, code, String(b.title).trim(), String(b.summary || ''), b.category || 'security', severity,
          b.source || `Input Manual — ${user.name}`, b.source_url || '', Number(b.lat), Number(b.lng), b.region || 'Nasional',
          Number(b.threat_score) || Math.min(99, severityRank(severity) * 20), `Input operator ${user.name}; menunggu verifikasi.`, ts, ts, ts).run();
      await audit(env.DB, user, 'CREATE_INCIDENT', 'incident', code, b.title);
      return json({ ok: true, code }, 201);
    }

    if (path === 'incidents/scan' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const result = await runIngest(env, env.DB, user, String(b.keyword || ''));
      return json(result);
    }

    const verifyMatch = path.match(/^incidents\/([^/]+)\/verify$/);
    if (verifyMatch && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const id = verifyMatch[1];
      const b = await readBody(request);
      const decision = String(b.decision || '').toLowerCase();
      if (!['confirm', 'reject', 'escalate'].includes(decision)) return fail('Keputusan tidak valid.');
      const inc = await env.DB.prepare('SELECT * FROM incidents WHERE id = ? OR code = ?').bind(id, id).first();
      if (!inc) return fail('Insiden tidak ditemukan.', 404);
      const status = decision === 'confirm' ? 'confirmed' : decision === 'reject' ? 'rejected' : 'escalated';
      const ts = nowISO();
      await env.DB.prepare('UPDATE incidents SET status = ?, verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ?')
        .bind(status, user.name, ts, ts, inc.id).run();
      await audit(env.DB, user, `VERIFY_${status.toUpperCase()}`, 'incident', inc.code, `${inc.title} | catatan: ${b.note || '-'}`);

      if (status !== 'rejected' && severityRank(inc.severity) >= 3) {
        const cam = await env.DB.prepare('SELECT * FROM cameras ORDER BY ABS(lat - ?) + ABS(lng - ?) LIMIT 1').bind(inc.lat, inc.lng).first();
        await env.DB.prepare('INSERT INTO notifications (id, title, body, severity, region, channel, incident_id, camera_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(uid('not'), `${inc.severity} — ${inc.title}`, `Terverifikasi oleh ${user.name}. ${b.note || inc.summary}${cam ? ` CCTV terdekat: ${cam.name}.` : ''}`,
            inc.severity, inc.region, 'internal', inc.code, cam?.id || '', ts).run();
      }
      return json({ ok: true, status });
    }

    const delInc = path.match(/^incidents\/([^/]+)$/);
    if (delInc && method === 'DELETE') {
      if (!admin) return fail('Hanya admin yang dapat menghapus insiden.', 403);
      await env.DB.prepare('DELETE FROM incidents WHERE id = ? OR code = ?').bind(delInc[1], delInc[1]).run();
      await audit(env.DB, user, 'DELETE_INCIDENT', 'incident', delInc[1], '');
      return json({ ok: true });
    }

    // ================= TRENDS & TICKER =================
    if (path === 'trends' && method === 'GET') {
      const inc = (await env.DB.prepare('SELECT * FROM incidents ORDER BY occurred_at DESC LIMIT 300').all()).results || [];
      const byCategory = {}, bySeverity = {}, byRegion = {}, daily = {};
      for (const i of inc) {
        byCategory[i.category] = (byCategory[i.category] || 0) + 1;
        bySeverity[i.severity] = (bySeverity[i.severity] || 0) + 1;
        byRegion[i.region] = (byRegion[i.region] || 0) + 1;
        const day = (i.occurred_at || '').slice(0, 10);
        if (day) daily[day] = (daily[day] || 0) + 1;
      }
      const ticker = inc.filter((i) => severityRank(i.severity) >= 3).slice(0, 8).map((i) => `${i.severity} · ${i.region} · ${i.title}`);
      return json({ byCategory, bySeverity, byRegion, daily, ticker });
    }

    // ================= PROXIMITY =================
    if (path === 'proximity' && method === 'GET') {
      const [assets, incidents] = await Promise.all([
        env.DB.prepare('SELECT * FROM assets WHERE active = 1').all(),
        env.DB.prepare("SELECT * FROM incidents WHERE status != 'rejected' ORDER BY occurred_at DESC LIMIT 100").all(),
      ]);
      const threats = (incidents.results || []).filter((i) => severityRank(i.severity) >= 3);
      const list = (assets.results || []).map((a) => {
        const hits = threats.map((t) => ({ incident: t, distanceKm: haversineKm(a.lat, a.lng, t.lat, t.lng) }))
          .sort((x, y) => x.distanceKm - y.distanceKm);
        const nearest = hits[0];
        return {
          asset: a,
          nearestKm: nearest ? Number(nearest.distanceKm.toFixed(2)) : null,
          inDangerZone: nearest ? nearest.distanceKm <= 10 : false,
          nearestIncident: nearest?.incident || null,
          threats: hits.slice(0, 3).map((h) => ({ code: h.incident.code, title: h.incident.title, severity: h.incident.severity, distanceKm: Number(h.distanceKm.toFixed(2)) })),
        };
      }).sort((a, b) => (a.nearestKm ?? 9999) - (b.nearestKm ?? 9999));
      return json({ list, threatened: list.filter((x) => x.inDangerZone).length });
    }

    // ================= ASSETS =================
    if (path === 'assets' && method === 'GET') {
      return json({ assets: (await env.DB.prepare('SELECT * FROM assets ORDER BY name').all()).results || [] });
    }
    if (path === 'assets' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      if (!b.name || !Number.isFinite(Number(b.lat)) || !Number.isFinite(Number(b.lng))) return fail('Nama, lat, lng wajib.');
      const id = uid('ast');
      await env.DB.prepare('INSERT INTO assets (id, name, type, owner, region, lat, lng, phone, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)')
        .bind(id, String(b.name), b.type || 'staff', b.owner || '', b.region || 'Nasional', Number(b.lat), Number(b.lng), b.phone || '', nowISO()).run();
      await audit(env.DB, user, 'CREATE_ASSET', 'asset', id, b.name);
      return json({ ok: true, id }, 201);
    }
    const updAsset = path.match(/^assets\/([^/]+)$/);
    if (updAsset && (method === 'PUT' || method === 'PATCH')) {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const cur = await env.DB.prepare('SELECT * FROM assets WHERE id = ?').bind(updAsset[1]).first();
      if (!cur) return fail('Aset tidak ditemukan.', 404);
      await env.DB.prepare('UPDATE assets SET name=?, type=?, owner=?, region=?, lat=?, lng=?, phone=?, active=? WHERE id=?')
        .bind(b.name ?? cur.name, b.type ?? cur.type, b.owner ?? cur.owner, b.region ?? cur.region,
          Number(b.lat ?? cur.lat), Number(b.lng ?? cur.lng), b.phone ?? cur.phone, b.active == null ? cur.active : Number(b.active), cur.id).run();
      await audit(env.DB, user, 'UPDATE_ASSET', 'asset', cur.id, b.name || cur.name);
      return json({ ok: true });
    }
    if (updAsset && method === 'DELETE') {
      if (!admin) return fail('Hanya admin yang dapat menghapus aset.', 403);
      await env.DB.prepare('DELETE FROM assets WHERE id = ?').bind(updAsset[1]).run();
      await audit(env.DB, user, 'DELETE_ASSET', 'asset', updAsset[1], '');
      return json({ ok: true });
    }

    // ================= CCTV (trafik.live / seluruh Indonesia) =================
    if (path === 'cameras' && method === 'GET') {
      const s = await getSettings(env.DB);
      return json({
        cameras: (await env.DB.prepare('SELECT * FROM cameras ORDER BY group_name, name').all()).results || [],
        catalogTotal: Number(s.trafik_catalog_total || 0),
        lastSync: s.trafik_last_sync || '',
      });
    }
    // Ringkasan katalog trafik.live tanpa memuat ulang seluruh kamera
    if (path === 'cameras/catalog' && method === 'GET') {
      const s = await getSettings(env.DB);
      const grouped = (await env.DB.prepare("SELECT group_name, COUNT(*) AS c FROM cameras WHERE status='online' GROUP BY group_name ORDER BY group_name").all()).results || [];
      return json({ catalogTotal: Number(s.trafik_catalog_total || 0), lastSync: s.trafik_last_sync || '', grouped });
    }
    // Sinkronisasi bergilir: ambil kandidat dari 4 wilayah trafik.live, verifikasi HLS live, simpan ke D1
    if (path === 'cameras/sync' && (method === 'POST' || method === 'GET')) {
      const b = method === 'POST' ? await readBody(request) : {};
      const budget = Math.max(10, Math.min(60, Number(b.budget) || 40));
      const r = await syncTrafikCameras(env.DB, user, budget);
      return json({ ...r, cameras: (await env.DB.prepare('SELECT * FROM cameras ORDER BY group_name, name').all()).results || [] });
    }
    if (path === 'cameras' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      if (!b.name) return fail('Nama kamera wajib.');
      const id = uid('cam');
      const urlStr = String(b.url || '').trim();
      if (urlStr && !/^https?:\/\//i.test(urlStr)) return fail('URL CCTV harus diawali http:// atau https://');
      await env.DB.prepare('INSERT INTO cameras (id, name, region, lat, lng, url, type, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, String(b.name), b.region || 'Nasional', Number(b.lat) || -6.2088, Number(b.lng) || 106.8456,
          urlStr, b.type || (urlStr ? 'mjpeg' : 'simulated'), b.status || 'online', nowISO()).run();
      await audit(env.DB, user, 'CREATE_CAMERA', 'camera', id, b.name);
      return json({ ok: true, id }, 201);
    }
    const updCam = path.match(/^cameras\/([^/]+)$/);
    if (updCam && method === 'PUT') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const cur = await env.DB.prepare('SELECT * FROM cameras WHERE id = ?').bind(updCam[1]).first();
      if (!cur) return fail('Kamera tidak ditemukan.', 404);
      await env.DB.prepare('UPDATE cameras SET name=?, region=?, lat=?, lng=?, url=?, type=?, status=? WHERE id=?')
        .bind(b.name ?? cur.name, b.region ?? cur.region, Number(b.lat ?? cur.lat), Number(b.lng ?? cur.lng),
          b.url ?? cur.url, b.type ?? cur.type, b.status ?? cur.status, cur.id).run();
      await audit(env.DB, user, 'UPDATE_CAMERA', 'camera', cur.id, b.name || cur.name);
      return json({ ok: true });
    }
    if (updCam && method === 'DELETE') {
      if (!admin) return fail('Hanya admin yang dapat menghapus kamera.', 403);
      await env.DB.prepare('DELETE FROM cameras WHERE id = ?').bind(updCam[1]).run();
      await audit(env.DB, user, 'DELETE_CAMERA', 'camera', updCam[1], '');
      return json({ ok: true });
    }
    if (path === 'cctv/proxy' && method === 'GET') {
      const target = url.searchParams.get('url') || '';
      if (!/^https?:\/\//i.test(target)) return fail('URL tidak valid.');
      try {
        const upstream = await safeFetch(target, { headers: { 'User-Agent': 'MediaSurvaillenceCenter/1.0' } }, 12000);
        if (!upstream.ok || !upstream.body) return fail('Sumber CCTV tidak merespons.', 502);
        const ct = upstream.headers.get('Content-Type') || 'application/octet-stream';
        if (!/image\/|video\/|multipart\/x-mixed-replace/i.test(ct)) return fail('URL bukan stream gambar/video.', 415);
        return new Response(upstream.body, { status: 200, headers: { 'Content-Type': ct, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
      } catch (e) {
        return fail(`Gagal menghubungi CCTV: ${e.message}`, 502);
      }
    }

    // ================= SENSORS & WEATHER =================
    if (path === 'sensors' && method === 'GET') {
      const rows = (await env.DB.prepare('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 80').all()).results || [];
      const latest = [];
      for (const st of ['Katulampa', 'Cikeas', 'Cisadane', 'Muara']) {
        const f = rows.find((r) => r.station === st);
        if (f) latest.push(f);
      }
      return json({ latest, history: rows });
    }
    if (path === 'sensors' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const station = String(b.station || '');
      const level = Number(b.water_level);
      if (!station || !Number.isFinite(level)) return fail('Stasiun dan tinggi muka air wajib.');
      const prev = await env.DB.prepare('SELECT threshold, next_gate FROM sensor_readings WHERE station = ? ORDER BY recorded_at DESC LIMIT 1').bind(station).first();
      await env.DB.prepare('INSERT INTO sensor_readings (id, station, water_level, threshold, unit, next_gate, eta_minutes, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(uid('sen'), station, level, prev?.threshold ?? 150, 'cm', prev?.next_gate || '', Number(b.eta_minutes) || 0, nowISO()).run();
      await audit(env.DB, user, 'UPDATE_SENSOR', 'sensor', station, `${level} cm`);
      return json({ ok: true });
    }
    if (path === 'weather' && method === 'GET') {
      const cities = [
        { city: 'Jakarta Pusat', lat: -6.1944, lng: 106.8229, adm4: '31.71.01.1001' },
        { city: 'Jakarta Selatan', lat: -6.2255, lng: 106.8095, adm4: '31.71.04.1001' },
        { city: 'Bogor', lat: -6.5971, lng: 106.8060, adm4: '32.01.01.1001' },
        { city: 'Bandung', lat: -6.9175, lng: 107.6191, adm4: '32.73.01.1001' },
        { city: 'Surabaya', lat: -7.2575, lng: 112.7521, adm4: '35.78.01.1001' },
        { city: 'Medan', lat: 3.5952, lng: 98.6722, adm4: '12.71.01.1001' },
        { city: 'Makassar', lat: -5.1477, lng: 119.4327, adm4: '73.71.01.1001' },
        { city: 'Semarang', lat: -6.9667, lng: 110.4167, adm4: '' },
      ];
      const out = await Promise.all(cities.map(async (c) => {
        if (c.adm4) {
          try {
            const res = await safeFetch(`https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=${c.adm4}`, {}, 5000);
            if (res.ok) {
              const w = (await res.json())?.data?.[0]?.cuaca?.[0]?.[0];
              if (w) return {
                city: c.city, lat: c.lat, lng: c.lng, source: 'BMKG',
                temperature_2m: Number(w.t), wind_speed_10m: Number(w.ws),
                precipitation: /hujan/i.test(w.weather_desc || '') ? 12 : 0,
                weather_desc: w.weather_desc || '-', humidity: Number(w.hu),
              };
            }
          } catch { /* fallback open-meteo */ }
        }
        try {
          const res = await safeFetch(`https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lng}&current=temperature_2m,wind_speed_10m,precipitation,weather_code&timezone=Asia%2FJakarta`, {}, 5000);
          const d = await res.json();
          return { city: c.city, lat: c.lat, lng: c.lng, source: 'Open-Meteo', ...(d.current || {}) };
        } catch { return { city: c.city, lat: c.lat, lng: c.lng, unavailable: true }; }
      }));
      return json({ weather: out });
    }

    // ================= INGEST & SEARCH =================
    if ((path === 'ingest/run' || path === 'search/news') && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const result = await runIngest(env, env.DB, user, String(b.keyword || ''));
      return json(result);
    }

    // ================= NOTIFICATIONS & BROADCAST =================
    if (path === 'notifications' && method === 'GET') {
      return json({ notifications: (await env.DB.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 60').all()).results || [] });
    }
    if (path === 'notifications/broadcast' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const s = await getSettings(env.DB);
      if (s.broadcast_enabled !== 'true') return fail('Strategic Regional Broadcast sedang dimatikan admin.', 403);
      const b = await readBody(request);
      const title = String(b.title || '').trim();
      if (!title) return fail('Judul siaran wajib.');
      const severity = ['LOW', 'MEDIUM', 'HIGH', 'EXTREME', 'CRITICAL'].includes(b.severity) ? b.severity : 'HIGH';
      const body = String(b.body || '');
      const region = String(b.region || 'Nasional');
      const ts = nowISO();
      const id = uid('not');
      await env.DB.prepare('INSERT INTO notifications (id, title, body, severity, region, channel, incident_id, camera_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, title, body, severity, region, 'broadcast', b.incident_id || '', b.camera_id || '', ts).run();

      // Integrasi Telegram / WhatsApp / Email bila dikonfigurasi
      const delivered = [];
      if (s.telegram_bot_token && s.telegram_chat_id) {
        try {
          const r = await safeFetch(`https://api.telegram.org/bot${s.telegram_bot_token}/sendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: s.telegram_chat_id, text: `🛡️ *${severity} — ${title}*\n${region}\n${body}` }),
          });
          if (r.ok) delivered.push('telegram');
        } catch { /* optional */ }
      }
      if (s.whatsapp_api_url) {
        try {
          const r = await safeFetch(s.whatsapp_api_url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, body, severity, region }),
          });
          if (r.ok) delivered.push('whatsapp');
        } catch { /* optional */ }
      }
      if (s.smtp_api_url) {
        try {
          const r = await safeFetch(s.smtp_api_url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subject: `[SITREP BROADCAST][${severity}] ${title}`, text: `${region}\n${body}` }),
          });
          if (r.ok) delivered.push('email');
        } catch { /* optional */ }
      }
      await audit(env.DB, user, 'BROADCAST', 'notification', id, `${severity}/${region}; channels=${delivered.join(',') || 'internal'}`);
      return json({ ok: true, delivered });
    }

    // ================= REAL-TIME NATIONAL NEWS =================
    if (path === 'news' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const category = url.searchParams.get('category') || 'all';
      const source = url.searchParams.get('source') || 'all';
      let rows = (await env.DB.prepare('SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 200').all()).results || [];
      if (q) rows = rows.filter((a) => `${a.title} ${a.summary} ${a.source} ${a.region} ${a.category}`.toLowerCase().includes(q));
      if (category !== 'all') rows = rows.filter((a) => a.category === category);
      if (source !== 'all') rows = rows.filter((a) => a.source === source);
      const categories = [...new Set(((await env.DB.prepare('SELECT category FROM news_articles').all()).results || []).map((r) => r.category))].sort();
      const sources = [...new Set(((await env.DB.prepare('SELECT source FROM news_articles').all()).results || []).map((r) => r.source))].sort();
      return json({ news: rows.slice(0, 120), total: rows.length, categories, sources });
    }
    if ((path === 'news/refresh' || path === 'news/search') && method === 'POST') {
      const b = await readBody(request);
      const keyword = String(b.keyword || '').trim();
      const r = await refreshNationalNews(env.DB, user, keyword);
      if (keyword && b.pushToIncidents) {
        const items = (await env.DB.prepare('SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 15').all()).results || [];
        const matched = items.filter((a) => `${a.title} ${a.summary}`.toLowerCase().includes(keyword.toLowerCase()));
        let added = 0;
        for (const a of matched.slice(0, 5)) {
          const scout = scoutAgent(a);
          if (!scout.relevant) continue;
          const anal = analystAgent({ ...a, category: /kebakaran|fire/i.test(a.title) ? 'fire' : /banjir|flood/i.test(a.title) ? 'flood' : /gempa/i.test(a.title) ? 'earthquake' : 'news' });
          const ver = await verifierAgent(env.DB, anal);
          if (ver.duplicate) continue;
          await env.DB.prepare(`INSERT INTO incidents (id, code, title, summary, category, severity, source, source_url, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
            .bind(uid('inc'), `MSC-${new Date().getUTCFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`,
              anal.title, anal.summary, anal.category, anal.severity, `Berita Nasional · ${a.source}`, a.url,
              anal.lat, anal.lng, anal.region, anal.threat_score, `${scout.reason} ${anal.ai_reason} ${ver.reason}`,
              a.published_at, nowISO(), nowISO()).run();
          added++;
        }
        r.incidentsAdded = added;
      }
      return json(r);
    }
    const promoteNews = path.match(/^news\/promote\/([^/]+)$/);
    if (promoteNews && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const a = await env.DB.prepare('SELECT * FROM news_articles WHERE id = ?').bind(promoteNews[1]).first();
      if (!a) return fail('Artikel tidak ditemukan.', 404);
      const scout = scoutAgent(a);
      const category = /kebakaran|fire|hotspot/i.test(a.title) ? 'fire' : /banjir|flood/i.test(a.title) ? 'flood' : /gempa|earthquake/i.test(a.title) ? 'earthquake' : /cuaca|angin|badai/i.test(a.title) ? 'weather' : 'news';
      const anal = analystAgent({ ...a, category });
      const ver = await verifierAgent(env.DB, anal);
      const code = `MSC-${new Date().getUTCFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`;
      await env.DB.prepare(`INSERT INTO incidents (id, code, title, summary, category, severity, source, source_url, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
        .bind(uid('inc'), code, anal.title, anal.summary, anal.category, anal.severity, `Berita Nasional · ${a.source}`, a.url,
          anal.lat, anal.lng, anal.region, anal.threat_score, `${scout.reason} ${anal.ai_reason} ${ver.reason}`,
          a.published_at, nowISO(), nowISO()).run();
      await audit(env.DB, user, 'PROMOTE_NEWS', 'incident', code, a.title);
      return json({ ok: true, code, severity: anal.severity }, 201);
    }

    // ================= DAILY LOG BOOK =================
    const wibDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const wibTime = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    if (path === 'logs' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const category = url.searchParams.get('category') || 'all';
      const status = url.searchParams.get('status') || 'all';
      const date = url.searchParams.get('date') || '';
      let rows = (await env.DB.prepare('SELECT * FROM daily_logs ORDER BY entry_date DESC, time_wib DESC LIMIT 300').all()).results || [];
      if (q) rows = rows.filter((l) => `${l.code} ${l.title} ${l.description} ${l.operator_name} ${l.region} ${l.location}`.toLowerCase().includes(q));
      if (category !== 'all') rows = rows.filter((l) => l.category === category);
      if (status !== 'all') rows = rows.filter((l) => l.status === status);
      if (date) rows = rows.filter((l) => l.entry_date === date);
      return json({ logs: rows, total: rows.length });
    }
    if (path === 'logs' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const title = String(b.title || '').trim();
      if (!title) return fail('Judul entri log wajib diisi.');
      const entryDate = String(b.entry_date || wibDate()).slice(0, 10);
      const code = `LOG-${entryDate.replace(/-/g, '').slice(2)}-${String(Math.floor(1000 + Math.random() * 9000))}`;
      const ts = nowISO();
      const id = uid('log');
      await env.DB.prepare(`INSERT INTO daily_logs
        (id, code, entry_date, time_wib, operator_name, operator_id, category, severity, title, description, location, region, status, incident_id, actions_taken, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, code, entryDate, String(b.time_wib || wibTime()).slice(0, 5), user.name, user.id,
          b.category || 'operasional', ['LOW', 'MEDIUM', 'HIGH', 'EXTREME', 'CRITICAL'].includes(b.severity) ? b.severity : 'LOW',
          title, String(b.description || ''), String(b.location || ''), String(b.region || user.region || 'Nasional'),
          ['selesai', 'berjalan', 'tindak_lanjut'].includes(b.status) ? b.status : 'selesai',
          String(b.incident_id || ''), String(b.actions_taken || ''), ts, ts).run();
      await audit(env.DB, user, 'CREATE_LOG', 'daily_log', code, title);
      return json({ ok: true, id, code }, 201);
    }
    const fromIncident = path.match(/^logs\/from-incident\/([^/]+)$/);
    if (fromIncident && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const inc = await env.DB.prepare('SELECT * FROM incidents WHERE id = ? OR code = ?').bind(fromIncident[1], fromIncident[1]).first();
      if (!inc) return fail('Insiden tidak ditemukan.', 404);
      const code = `LOG-${wibDate().replace(/-/g, '').slice(2)}-${String(Math.floor(1000 + Math.random() * 9000))}`;
      const ts = nowISO();
      const id = uid('log');
      await env.DB.prepare(`INSERT INTO daily_logs
        (id, code, entry_date, time_wib, operator_name, operator_id, category, severity, title, description, location, region, status, incident_id, actions_taken, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'insiden', ?, ?, ?, ?, ?, 'tindak_lanjut', ?, ?, ?, ?)`)
        .bind(id, code, wibDate(), wibTime(), user.name, user.id, inc.severity,
          `Catatan operasional: ${inc.title}`, inc.summary, `${inc.lat.toFixed(4)}, ${inc.lng.toFixed(4)}`, inc.region,
          inc.code, `Menindaklanjuti insiden ${inc.code} (${inc.status}).`, ts, ts).run();
      await audit(env.DB, user, 'LOG_FROM_INCIDENT', 'daily_log', code, inc.code);
      return json({ ok: true, id, code }, 201);
    }
    const updLog = path.match(/^logs\/([^/]+)$/);
    if (updLog && method === 'PUT') {
      if (!operator) return fail('Akses ditolak.', 403);
      const cur = await env.DB.prepare('SELECT * FROM daily_logs WHERE id = ?').bind(updLog[1]).first();
      if (!cur) return fail('Entri log tidak ditemukan.', 404);
      const b = await readBody(request);
      await env.DB.prepare(`UPDATE daily_logs SET entry_date=?, time_wib=?, category=?, severity=?, title=?, description=?, location=?, region=?, status=?, actions_taken=?, updated_at=? WHERE id=?`)
        .bind(String(b.entry_date ?? cur.entry_date).slice(0, 10), String(b.time_wib ?? cur.time_wib).slice(0, 5),
          b.category ?? cur.category, b.severity ?? cur.severity, b.title ?? cur.title, b.description ?? cur.description,
          b.location ?? cur.location, b.region ?? cur.region, b.status ?? cur.status, b.actions_taken ?? cur.actions_taken,
          nowISO(), cur.id).run();
      await audit(env.DB, user, 'UPDATE_LOG', 'daily_log', cur.code, b.title || cur.title);
      return json({ ok: true });
    }
    if (updLog && method === 'DELETE') {
      const cur = await env.DB.prepare('SELECT * FROM daily_logs WHERE id = ?').bind(updLog[1]).first();
      if (!cur) return fail('Entri log tidak ditemukan.', 404);
      if (!admin && cur.operator_id !== user.id) return fail('Hanya admin atau penulis yang dapat menghapus entri ini.', 403);
      await env.DB.prepare('DELETE FROM daily_logs WHERE id = ?').bind(cur.id).run();
      await audit(env.DB, user, 'DELETE_LOG', 'daily_log', cur.code, cur.title);
      return json({ ok: true });
    }

    // ================= CHAT / LIBRARIAN =================
    if (path === 'chat' && method === 'GET') {
      return json({ messages: (await env.DB.prepare('SELECT role, content, created_at FROM chat_messages WHERE user_id = ? ORDER BY created_at DESC LIMIT 40').bind(user.id).all()).results.reverse() });
    }
    if (path === 'chat' && method === 'POST') {
      const b = await readBody(request);
      const q = String(b.message || '').trim();
      if (!q) return fail('Pesan kosong.');
      await env.DB.prepare('INSERT INTO chat_messages (id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(uid('msg'), user.id, 'user', q, nowISO()).run();
      const answer = await librarianAnswer(q, user, env);
      return json({ answer });
    }

    // ================= REPORTS / SITREP =================
    if (path === 'reports' && method === 'GET') {
      return json({ reports: (await env.DB.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT 30').all()).results || [] });
    }
    if (path === 'reports/generate' && method === 'POST') {
      if (!operator) return fail('Akses ditolak.', 403);
      const b = await readBody(request);
      const region = String(b.region || 'Nasional');
      const period = String(b.period || new Date().toISOString().slice(0, 10));
      const inc = (await env.DB.prepare('SELECT * FROM incidents ORDER BY occurred_at DESC LIMIT 200').all()).results || [];
      const filtered = region === 'Nasional' ? inc : inc.filter((i) => i.region === region);
      const sev = ['LOW', 'MEDIUM', 'HIGH', 'EXTREME', 'CRITICAL'];
      const lines = filtered.slice(0, 20).map((i, n) => `${n + 1}. [${i.code}] ${i.severity}/${i.status.toUpperCase()} — ${i.title} (${i.region}, skor ${i.threat_score})`).join('\n');
      const content = `MEDIA SURVAILLENCE CENTER — SITUATION REPORT (SITREP)\nWilayah: ${region} | Periode: ${period} | Dibuat: ${nowISO()}\n` +
        `Total insiden: ${filtered.length} | Pending: ${filtered.filter((i) => i.status === 'pending').length} | Terverifikasi: ${filtered.filter((i) => i.status !== 'pending' && i.status !== 'rejected').length}\n` +
        `Distribusi keparahan: ${sev.map((s) => `${s}=${filtered.filter((i) => i.severity === s).length}`).join(', ')}\n\n` +
        `DAFTAR INSIDEN PRIORITAS\n${lines || 'Tidak ada insiden tercatat.'}\n\n` +
        `Disetujui oleh: ${user.name} (${user.role.toUpperCase()})\nDokumen ini dihasilkan otomatis oleh Media Survaillence Center.`;
      const title = `Weekly SITREP — ${region} (${period})`;
      const id = uid('rpt');
      await env.DB.prepare('INSERT INTO reports (id, title, period, region, content, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(id, title, period, region, content, user.name, nowISO()).run();

      const s = await getSettings(env.DB);
      let emailed = false;
      if (s.smtp_api_url) {
        try {
          const r = await safeFetch(s.smtp_api_url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject: title, text: content, format: 'pdf' }) });
          emailed = r.ok;
        } catch { emailed = false; }
      }
      await audit(env.DB, user, 'GENERATE_SITREP', 'report', id, `${region}/${period}`);
      return json({ report: { id, title, period, region, content, created_by: user.name, emailed } }, 201);
    }

    // ================= COMMS (WebRTC PTT Signaling) =================
    if (path === 'comms/signal' && method === 'GET') {
      const since = url.searchParams.get('since') || new Date(Date.now() - 60000).toISOString();
      const rows = (await env.DB.prepare('SELECT * FROM comms_signals WHERE created_at > ? ORDER BY created_at ASC LIMIT 100').bind(since).all()).results || [];
      await env.DB.prepare('DELETE FROM comms_signals WHERE created_at < ?').bind(new Date(Date.now() - 3600000).toISOString()).run();
      return json({ signals: rows });
    }
    if (path === 'comms/signal' && method === 'POST') {
      const b = await readBody(request);
      const type = String(b.signal_type || '').slice(0, 30);
      if (!type) return fail('signal_type wajib.');
      await env.DB.prepare('INSERT INTO comms_signals (id, from_user, from_name, signal_type, payload, target, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(uid('sig'), user.id, user.name, type, String(b.payload || '').slice(0, 12000), b.target || 'all', nowISO()).run();
      return json({ ok: true });
    }

    // ================= TELEGRAM INBOUND REPORTS =================
    if (path === 'telegram/webhook' && method === 'POST') {
      const b = await readBody(request);
      const text = b.message?.text || '';
      const chatId = b.message?.chat?.id;
      if (!text) return json({ ok: true });
      const ts = nowISO();
      const code = `MSC-${new Date().getUTCFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`;
      await env.DB.prepare(`INSERT INTO incidents (id, code, title, summary, category, severity, source, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'security', 'MEDIUM', 'Telegram Field Report', -6.2088, 106.8456, 'Nasional', 55, 'pending', 'Laporan staf lapangan via Telegram; menunggu verifikasi.', ?, ?, ?)`)
        .bind(uid('inc'), code, `Laporan lapangan: ${text.slice(0, 90)}`, text.slice(0, 400), ts, ts, ts).run();
      const s = await getSettings(env.DB);
      if (chatId && s.telegram_bot_token) {
        try {
          const pending = (await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents WHERE status='pending'").first()).c;
          await safeFetch(`https://api.telegram.org/bot${s.telegram_bot_token}/sendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: `✅ Laporan diterima [${code}] dan masuk Verification Queue (${pending} antrean). ${/laporan|sitrep|status|ringkum/i.test(text) ? 'AI Librarian siap menjawab via panel komando.' : ''}` }),
          }, 5000);
        } catch { /* opsional */ }
      }
      return json({ ok: true, code });
    }

    // ================= ADMIN =================
    if (path.startsWith('admin/') && !admin) return fail('Akses khusus administrator.', 403);

    if (path === 'admin/users' && method === 'GET') {
      const rows = (await env.DB.prepare('SELECT id, name, email, role, region, phone, status, created_at, updated_at FROM users ORDER BY created_at ASC').all()).results || [];
      return json({ users: rows });
    }
    const admUser = path.match(/^admin\/users\/([^/]+)$/);
    if (admUser && method === 'PUT') {
      const b = await readBody(request);
      const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(admUser[1]).first();
      if (!target) return fail('User tidak ditemukan.', 404);
      const email = String(b.email ?? target.email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Email tidak valid.');
      const dup = await env.DB.prepare('SELECT id FROM users WHERE email = ? AND id != ?').bind(email, target.id).first();
      if (dup) return fail('Email sudah dipakai user lain.', 409);
      const role = ['admin', 'operator', 'viewer'].includes(b.role) ? b.role : target.role;
      const status = ['active', 'suspended'].includes(b.status) ? b.status : target.status;
      if (target.id === user.id && (role !== 'admin' || status !== 'active')) return fail('Anda tidak dapat menurunkan atau menonaktifkan akun sendiri.');
      const newHash = b.password ? await hashPassword(String(b.password)) : target.password_hash;
      if (b.password && String(b.password).length < 6) return fail('Kata sandi baru minimal 6 karakter.');
      await env.DB.prepare('UPDATE users SET name=?, email=?, role=?, region=?, phone=?, status=?, password_hash=?, updated_at=? WHERE id=?')
        .bind(String(b.name ?? target.name).trim(), email, role, String(b.region ?? target.region), String(b.phone ?? target.phone), status, newHash, nowISO(), target.id).run();
      if (status === 'suspended') await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id).run();
      await audit(env.DB, user, 'UPDATE_USER', 'user', target.id, `${email} role=${role} status=${status}${b.password ? ' password=reset' : ''}`);
      return json({ ok: true });
    }
    if (admUser && method === 'DELETE') {
      const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(admUser[1]).first();
      if (!target) return fail('User tidak ditemukan.', 404);
      if (target.id === user.id) return fail('Anda tidak dapat menghapus akun sendiri.');
      await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(target.id).run();
      await audit(env.DB, user, 'DELETE_USER', 'user', target.id, `${target.name} (${target.email})`);
      return json({ ok: true });
    }
    if (path === 'admin/audit' && method === 'GET') {
      return json({ logs: (await env.DB.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100').all()).results || [] });
    }
    if (path === 'admin/settings' && method === 'GET') {
      return json({ settings: await getSettings(env.DB) });
    }
    if (path === 'admin/settings' && method === 'PUT') {
      const b = await readBody(request);
      const allowed = ['access_code', 'org_name', 'tagline', 'description', 'broadcast_enabled', 'nasa_firms_key', 'telegram_bot_token', 'telegram_chat_id', 'whatsapp_api_url', 'smtp_api_url', 'ai_endpoint', 'ai_model', 'sensor_api_url'];
      for (const key of allowed) {
        if (Object.prototype.hasOwnProperty.call(b, key)) {
          const val = String(b[key] ?? '');
          if (key === 'access_code' && !/^[0-9A-Za-z_-]{3,24}$/.test(val)) return fail('Kode akses 3–24 karakter alfanumerik.');
          await setSetting(env.DB, key, val);
        }
      }
      await audit(env.DB, user, 'UPDATE_SETTINGS', 'settings', '', Object.keys(b).filter((k) => allowed.includes(k)).join(', '));
      return json({ ok: true, settings: await getSettings(env.DB) });
    }

    return fail('Endpoint tidak ditemukan.', 404);
  } catch (err) {
    console.error('[MSC API]', path, err);
    return fail(`Kesalahan server: ${err.message}`, 500);
  }
}
