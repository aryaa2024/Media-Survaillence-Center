import { canOperate, clearCookieHeader, cookieHeader, createSession, destroySession, getCurrentUser, isAdmin } from '../lib/auth.js';
import { librarianAnswer } from '../lib/ai.js';
import { runIngest } from '../lib/ingest.js';
import { audit, fail, getSettings, hashPassword, haversineKm, json, nowISO, readBody, safeFetch, setSetting, severityRank, uid, verifyPassword } from '../lib/utils.js';

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  const segments = path.split('/').filter(Boolean);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' } });

  try {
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
      const [inc, cams, sens, assets] = await Promise.all([
        env.DB.prepare("SELECT * FROM incidents WHERE status != 'rejected' ORDER BY occurred_at DESC LIMIT 60").all(),
        env.DB.prepare('SELECT * FROM cameras ORDER BY name').all(),
        env.DB.prepare('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 40').all(),
        env.DB.prepare('SELECT * FROM assets').all(),
      ]);
      const rows = inc.results || [];
      const latestSensors = ['Katulampa', 'Cikeas', 'Cisadane', 'Muara']
        .map((st) => (sens.results || []).find((r) => r.station === st)).filter(Boolean);
      return json({
        incidents: rows,
        cameras: cams.results || [],
        sensors: latestSensors,
        assets: assets.results || [],
        stats: {
          total: rows.length,
          highPlus: rows.filter((i) => severityRank(i.severity) >= 3).length,
          pending: rows.filter((i) => i.status === 'pending').length,
          fires: rows.filter((i) => i.category === 'fire').length,
          cameras: (cams.results || []).length,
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
      const [incidents, sensors, notifications, assets, cameras, reports] = await Promise.all([
        env.DB.prepare('SELECT * FROM incidents ORDER BY occurred_at DESC LIMIT 250').all(),
        env.DB.prepare('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 40').all(),
        env.DB.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 20').all(),
        env.DB.prepare('SELECT * FROM assets').all(),
        env.DB.prepare('SELECT * FROM cameras').all(),
        env.DB.prepare('SELECT COUNT(*) AS c FROM reports').first(),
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

    // ================= CCTV =================
    if (path === 'cameras' && method === 'GET') {
      return json({ cameras: (await env.DB.prepare('SELECT * FROM cameras ORDER BY name').all()).results || [] });
    }
    // Sinkronisasi kamera CCTV publik Indonesia yang terverifikasi live (HLS)
    if (path === 'cameras/sync' && (method === 'POST' || method === 'GET')) {
      const PUBLIC_CAMS = [
        { name: 'CCTV JORR W1 — KM 7+950 B', region: 'Jakarta Barat', lat: -6.1872261, lng: 106.730582, url: 'https://cctvjorrw1.com/KM/7+950B.m3u8' },
        { name: 'CCTV JORR W1 — KM 4+380 B', region: 'Jakarta Barat', lat: -6.2162449, lng: 106.7440975, url: 'https://cctvjorrw1.com/JLB/KM4+380B.m3u8' },
        { name: 'CCTV JORR S — KM 33+400', region: 'Depok / Jakarta Selatan', lat: -6.3057993, lng: 106.8836701, url: 'https://pub2.hk-opt.com/LiveApp/streams/805476032194386565347579.m3u8' },
        { name: 'CCTV JORR S — KM 27+250', region: 'Jakarta Selatan', lat: -6.2993861, lng: 106.8331354, url: 'https://pub2.hk-opt.com/LiveApp/streams/965292045493317236595034.m3u8' },
        { name: 'CCTV Akses Tanjung Priok — KM 63+000 B', region: 'Jakarta Utara', lat: -6.1086688, lng: 106.9057836, url: 'https://pub2.hk-opt.com/LiveApp/streams/131194518355658410125310.m3u8' },
        { name: 'CCTV Akses Tanjung Priok — KM 60+000 A', region: 'Jakarta Utara', lat: -6.1245894, lng: 106.9275809, url: 'https://pub2.hk-opt.com/LiveApp/streams/062223762734246730973930.m3u8' },
      ];
      let added = 0;
      for (const c of PUBLIC_CAMS) {
        const exists = await env.DB.prepare('SELECT id FROM cameras WHERE name = ?').bind(c.name).first();
        if (exists) continue;
        await env.DB.prepare('INSERT INTO cameras (id, name, region, lat, lng, url, type, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(uid('cam'), c.name, c.region, c.lat, c.lng, c.url, 'hls', 'online', nowISO()).run();
        added++;
      }
      await audit(env.DB, user, 'SYNC_PUBLIC_CCTV', 'camera', '', `${PUBLIC_CAMS.length} kamera publik, ${added} baru`);
      return json({ ok: true, total: PUBLIC_CAMS.length, added, cameras: (await env.DB.prepare('SELECT * FROM cameras ORDER BY name').all()).results || [] });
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
      if (!text) return json({ ok: true });
      const ts = nowISO();
      await env.DB.prepare(`INSERT INTO incidents (id, code, title, summary, category, severity, source, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'security', 'MEDIUM', 'Telegram Field Report', -6.2088, 106.8456, 'Nasional', 55, 'pending', 'Laporan staf lapangan via Telegram; menunggu verifikasi.', ?, ?, ?)`)
        .bind(uid('inc'), `MSC-${new Date().getUTCFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`,
          `Laporan lapangan: ${text.slice(0, 90)}`, text.slice(0, 400), ts, ts, ts).run();
      return json({ ok: true });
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
