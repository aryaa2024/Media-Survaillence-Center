import { getSettings, haversineKm, nowISO, safeFetch, severityRank, uid } from './utils.js';

const SOP = `
SOP Media Survaillence Center:
1. Setiap insiden dari Scout/Analyst/Verifier Agent wajib melewati Verification Queue sebelum disiarkan.
2. Ancaman HIGH, EXTREME, CRITICAL setelah verifikasi manual disiarkan melalui Strategic Regional Broadcast ke pengguna, editor, dan admin di wilayah terdampak.
3. Notifikasi level HIGH ke atas menyertakan link CCTV terdekat untuk verifikasi visual jarak jauh.
4. Sensor TMA Katulampa, Cikeas, Cisadane memicu warning jika melewati ambang 150 cm, disertai estimasi tiba di pintu air berikutnya dan daftar aset terdampak.
5. Weekly SITREP dibuat otomatis per wilayah operasi dalam format Word/PDF lalu dikirim melalui sentinel_webmail.
6. Seluruh pemrosesan intelijen sensitif menggunakan Local AI agar data rahasia tidak keluar dari server.
`;

export async function librarianAnswer(query, user, env) {
  const db = env.DB;
  const q = String(query || '').trim();
  const settings = await getSettings(db);
  const all = await db.prepare('SELECT * FROM incidents ORDER BY occurred_at DESC LIMIT 200').all();
  const incidents = all.results || [];
  const pending = incidents.filter((i) => i.status === 'pending');
  const confirmed = incidents.filter((i) => i.status === 'confirmed' || i.status === 'escalated');
  const high = incidents.filter((i) => severityRank(i.severity) >= 3);
  const sensors = (await db.prepare('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 4').all()).results || [];
  const assets = (await db.prepare('SELECT * FROM assets WHERE active = 1').all()).results || [];
  const cameras = (await db.prepare('SELECT * FROM cameras').all()).results || [];
  const reports = (await db.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT 3').all()).results || [];

  const lines = (arr, n = 5) => arr.slice(0, n).map((i) => `• [${i.code}] ${i.severity} / ${i.status.toUpperCase()} — ${i.title} (${i.region}, skor ${i.threat_score})`).join('\n') || '• Tidak ada data.';

  const ql = q.toLowerCase();
  let answer = '';

  if (/sitrep|laporan|advis|rangkum|ringkas|report|mingguan|harian/.test(ql)) {
    answer = `LAPORAN SITUASI (SITREP) — ${new Date().toLocaleString('id-ID')}\n` +
      `Total insiden tercatat: ${incidents.length} | Antrean verifikasi: ${pending.length} | Terverifikasi: ${confirmed.length} | HIGH+: ${high.length}\n\n` +
      `Prioritas HIGH ke atas:\n${lines(high, 6)}\n\n` +
      `Kondisi Sensor TMA:\n${sensors.map((s) => `• ${s.station}: ${s.water_level} ${s.unit} (ambang ${s.threshold}, estimasi ke ${s.next_gate} ${s.eta_minutes} mnt)`).join('\n')}\n\n` +
      `Rekomendasi Advis: prioritas verifikasi manual pada ${pending.filter((i) => severityRank(i.severity) >= 3).length} insiden HIGH+ yang masih pending, cek CCTV terdekat, dan siarkan ke wilayah terdampak setelah dikonfirmasi.`;
  } else if (/kebakaran|hotspot|fire|api/.test(ql)) {
    const fires = incidents.filter((i) => i.category === 'fire');
    answer = `ANALISIS KEBAKARAN (NASA-VIIRS SNPP & NOAA-20)\nDitemukan ${fires.length} insiden kebakaran/hotspot:\n${lines(fires, 10)}\n\nTop 10 Kebakaran Aktif (HUD):\n${fires.slice(0, 10).map((f, n) => `${n + 1}. ${f.title} — ${f.region} [${f.severity}]`).join('\n') || 'Belum ada hotspot aktif.'}`;
  } else if (/banjir|tma|air|katulampa|cikeas|cisadane|muara/.test(ql)) {
    answer = `STATUS SENSOR TMA & BANJIR\n${sensors.map((s) => `• ${s.station}: ${s.water_level} ${s.unit} / ambang ${s.threshold} ${s.water_level >= s.threshold ? '(WASPADA)' : '(AMAN)'} — estimasi tiba ${s.next_gate}: ${s.eta_minutes} menit`).join('\n')}\n\nInsiden banjir:\n${lines(incidents.filter((i) => i.category === 'flood'), 5)}`;
  } else if (/gempa|earthquake|bencana/.test(ql)) {
    answer = `ANALISIS BENCANA ALAM (Disaster Agent / USGS)\n${lines(incidents.filter((i) => i.category === 'earthquake' || i.category === 'flood'), 8)}`;
  } else if (/kedekatan|proximity|aset|staff|gedung|premises|terdampak/.test(ql)) {
    const threats = incidents.filter((i) => i.status !== 'rejected' && severityRank(i.severity) >= 3);
    const list = [];
    for (const a of assets) {
      const near = threats.map((t) => ({ t, d: haversineKm(a.lat, a.lng, t.lat, t.lng) })).sort((x, y) => x.d - y.d)[0];
      if (near) list.push(`• ${a.name} (${a.type}, ${a.region}) — ${near.d.toFixed(1)} km dari [${near.t.code}] ${near.t.title} [${near.t.severity}]`);
    }
    answer = `STAFF & PREMISES THREAT PROXIMITY LIST\n${list.slice(0, 10).join('\n') || 'Belum ada aset dalam pemetaan.'}`;
  } else if (/cctv|kamera|camera/.test(ql)) {
    answer = `DIREKTORI CCTV (${cameras.length} titik terdaftar)\n${cameras.slice(0, 10).map((c) => `• ${c.name} — ${c.region} [${c.status}, ${c.type}]`).join('\n')}\n\nLink CCTV terdekat otomatis dilampirkan pada notifikasi keamanan level HIGH ke atas.`;
  } else if (/verifikasi|antrean|queue|pending/.test(ql)) {
    answer = `VERIFICATION QUEUE (${pending.length} insiden menunggu)\n${lines(pending, 10)}\n\nKontrol manusia: konfirmasi / tolak / eskalasi tercatat di jejak audit sebelum siaran regional.`;
  } else if (/sop|prosedur|kebijakan|kode|register|admin/.test(ql)) {
    answer = `PANDUAN & SOP\n${SOP.trim()}\n\nKode registrasi diatur di Pengaturan Admin (default: ${settings.access_code || '0866'}).`;
  } else if (/cuaca|angin|hujan|ekstrem/.test(ql)) {
    answer = `PERINGATAN CUACA EKSTREM\n${lines(incidents.filter((i) => i.category === 'weather'), 8)}`;
  } else {
    answer = `RINGKASAN INTELIJEN NASIONAL — ${new Date().toLocaleString('id-ID')}\n` +
      `Insiden aktif: ${incidents.length} | Pending: ${pending.length} | HIGH+: ${high.length} | CCTV: ${cameras.length} titik | Aset: ${assets.length}\n\n` +
      `Insiden terbaru:\n${lines(incidents, 6)}\n\n` +
      `Tanya saya: "rangkum SITREP", "top 10 kebakaran", "status TMA", "aset terdampak", "antrean verifikasi", "CCTV terdekat", atau "SOP".`;
  }

  // Integrasi Local AI opsional (OpenAI-compatible endpoint di server lokal / on-premise)
  if (settings.ai_endpoint && settings.ai_model) {
    try {
      const context = `Data live: ${incidents.length} insiden, ${pending.length} pending, ${high.length} HIGH+.\n` +
        incidents.slice(0, 10).map((i) => `[${i.code}] ${i.severity} ${i.status} ${i.title} (${i.region})`).join('\n') + `\n\n${SOP}`;
      const res = await safeFetch(settings.ai_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: settings.ai_model,
          messages: [
            { role: 'system', content: `Anda adalah Librarian Agent dari Media Survaillence Center. Jawab dalam Bahasa Indonesia berdasarkan konteks berikut:\n${context}` },
            { role: 'user', content: q },
          ],
          temperature: 0.2,
        }),
      }, 12000);
      if (res.ok) {
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content;
        if (text) answer = text;
      }
    } catch { /* fallback ke analisis lokal deterministik */ }
  }

  await db.prepare('INSERT INTO chat_messages (id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(uid('msg'), user.id, 'assistant', answer, nowISO()).run();
  return answer;
}
