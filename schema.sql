-- Media Survaillence Center — Cloudflare D1 Schema
-- Semua data tersimpan di cloud sehingga akun & insiden sinkron di semua perangkat.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'operator',      -- admin | operator | viewer
  region TEXT NOT NULL DEFAULT 'Nasional',
  phone TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',      -- active | suspended
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  user_agent TEXT DEFAULT '',
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'security',  -- fire|flood|earthquake|weather|security|news
  severity TEXT NOT NULL DEFAULT 'MEDIUM',    -- LOW|MEDIUM|HIGH|EXTREME|CRITICAL
  source TEXT NOT NULL DEFAULT 'Manual',
  source_url TEXT DEFAULT '',
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  region TEXT NOT NULL DEFAULT 'Jakarta',
  threat_score INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending|confirmed|rejected|escalated
  ai_reason TEXT NOT NULL DEFAULT '',
  duplicate_of TEXT DEFAULT '',
  camera_id TEXT DEFAULT '',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  verified_by TEXT DEFAULT '',
  verified_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
CREATE INDEX IF NOT EXISTS idx_incidents_severity ON incidents(severity);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'staff',         -- staff|premise|vehicle|asset
  owner TEXT DEFAULT '',
  region TEXT NOT NULL DEFAULT 'Jakarta',
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  phone TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cameras (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'Jakarta',
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'simulated',     -- simulated|hls|mjpeg|iframe
  status TEXT NOT NULL DEFAULT 'online',      -- online|offline|maintenance
  group_name TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL DEFAULT '',
  external_id TEXT DEFAULT '',
  verified_at TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cameras_external ON cameras(external_id);

-- Berita nasional real-time (RSS Antara / CNN / CNBC / Google News Indonesia)
CREATE TABLE IF NOT EXISTS news_articles (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Nasional',
  url TEXT NOT NULL UNIQUE,
  image_url TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'Nasional',
  lat REAL NOT NULL DEFAULT -6.2088,
  lng REAL NOT NULL DEFAULT 106.8456,
  published_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_published ON news_articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_category ON news_articles(category);

-- Daily Log Book operasional SOC
CREATE TABLE IF NOT EXISTS daily_logs (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  entry_date TEXT NOT NULL,                   -- YYYY-MM-DD
  time_wib TEXT NOT NULL,                     -- HH:mm
  operator_name TEXT NOT NULL,
  operator_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'operasional', -- insiden|verifikasi|cctv|sensor|siaran|operasional
  severity TEXT NOT NULL DEFAULT 'LOW',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'Nasional',
  status TEXT NOT NULL DEFAULT 'selesai',     -- selesai|berjalan|tindak_lanjut
  incident_id TEXT NOT NULL DEFAULT '',
  actions_taken TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_date ON daily_logs(entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_logs_category ON daily_logs(category);

CREATE TABLE IF NOT EXISTS sensor_readings (
  id TEXT PRIMARY KEY,
  station TEXT NOT NULL,                      -- Katulampa|Cikeas|Cisadane|Muara
  water_level REAL NOT NULL,                  -- cm
  threshold REAL NOT NULL DEFAULT 150,
  unit TEXT NOT NULL DEFAULT 'cm',
  next_gate TEXT DEFAULT '',
  eta_minutes INTEGER DEFAULT 0,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sensor_station ON sensor_readings(station, recorded_at);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'MEDIUM',
  region TEXT NOT NULL DEFAULT 'Nasional',
  channel TEXT NOT NULL DEFAULT 'internal',   -- internal|broadcast|telegram|whatsapp|email
  incident_id TEXT DEFAULT '',
  camera_id TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT DEFAULT '',
  user_name TEXT DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT DEFAULT '',
  target_id TEXT DEFAULT '',
  details TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,                         -- user|assistant
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_user ON chat_messages(user_id, created_at);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  period TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'Nasional',
  content TEXT NOT NULL,
  created_by TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS comms_signals (
  id TEXT PRIMARY KEY,
  from_user TEXT NOT NULL,
  from_name TEXT NOT NULL,
  signal_type TEXT NOT NULL,                  -- offer|answer|ice| ptStart|ptStop|hello|bye
  payload TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT 'all',
  created_at TEXT NOT NULL
);

-- ======================= SEED DATA =======================
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('access_code', '0866', datetime('now')),
  ('org_name', 'Media Survaillence Center', datetime('now')),
  ('tagline', 'Integrated Security & Intelligence Operations Center', datetime('now')),
  ('description', 'Ekosistem pemantauan dan keamanan terintegrasi yang menggabungkan intelijen media, data satelit, sensor IoT, CCTV, dan AI lokal untuk pengawasan serta pengambilan keputusan berbasis bukti data di seluruh Indonesia.', datetime('now')),
  ('broadcast_enabled', 'true', datetime('now')),
  ('nasa_firms_key', '', datetime('now')),
  ('telegram_bot_token', '', datetime('now')),
  ('telegram_chat_id', '', datetime('now')),
  ('whatsapp_api_url', '', datetime('now')),
  ('smtp_api_url', '', datetime('now')),
  ('ai_endpoint', '', datetime('now')),
  ('ai_model', '', datetime('now'));

INSERT OR IGNORE INTO assets (id, name, type, owner, region, lat, lng, phone, active, created_at) VALUES
  ('ast-01', 'Kantor Pusat Media Prima', 'premise', 'Facility Management', 'Jakarta Selatan', -6.2255, 106.8095, '', 1, datetime('now')),
  ('ast-02', 'Studio & Newsroom', 'premise', 'Operations', 'Jakarta Selatan', -6.2240, 106.8080, '', 1, datetime('now')),
  ('ast-03', 'Security Officer — A. Pratama', 'staff', 'Security', 'Jakarta Pusat', -6.1944, 106.8229, '0812-0000-0866', 1, datetime('now')),
  ('ast-04', 'Field Correspondent — S. Rahma', 'staff', 'Editorial', 'Jakarta Timur', -6.2088, 106.8456, '', 1, datetime('now')),
  ('ast-05', 'Transmitter Tower Cibubur', 'asset', 'Engineering', 'Jakarta Timur', -6.3810, 106.9710, '', 1, datetime('now')),
  ('ast-06', 'Regional Desk Bandung', 'premise', 'Regional', 'Bandung', -6.9175, 107.6191, '', 1, datetime('now'));

INSERT OR IGNORE INTO cameras (id, name, region, lat, lng, url, type, status, created_at) VALUES
  ('cam-01', 'CCTV — Sudirman Corridor', 'Jakarta Pusat', -6.1940, 106.8195, '', 'simulated', 'online', datetime('now')),
  ('cam-02', 'CCTV — Kebayoran Baru', 'Jakarta Selatan', -6.2290, 106.8090, '', 'simulated', 'online', datetime('now')),
  ('cam-03', 'CCTV — Katulampa Weir', 'Bogor', -6.6200, 106.8200, '', 'simulated', 'online', datetime('now')),
  ('cam-04', 'CCTV — Cawang Interchange', 'Jakarta Timur', -6.2320, 106.8660, '', 'simulated', 'online', datetime('now')),
  ('cam-05', 'CCTV — Bandung City Center', 'Bandung', -6.9175, 107.6191, '', 'simulated', 'online', datetime('now'));

INSERT OR IGNORE INTO sensor_readings (id, station, water_level, threshold, unit, next_gate, eta_minutes, recorded_at) VALUES
  ('sen-01', 'Katulampa', 118, 150, 'cm', 'Cikeas / Manggarai', 95, datetime('now')),
  ('sen-02', 'Cikeas', 84, 150, 'cm', 'Cisadane / Guru', 70, datetime('now')),
  ('sen-03', 'Cisadane', 96, 150, 'cm', 'Muara / Tanjung Priok', 120, datetime('now')),
  ('sen-04', 'Muara', 62, 150, 'cm', 'Estuari', 0, datetime('now'));

INSERT OR IGNORE INTO incidents
  (id, code, title, summary, category, severity, source, source_url, lat, lng, region, threat_score, status, ai_reason, occurred_at, created_at, updated_at)
VALUES
  ('inc-01', 'MSC-2401', 'Hotspot terdeteksi di kawasan hutan Bogor Selatan', 'NASA-VIIRS SNPP mendeteksi klaster hotspot aktif dengan konfirmasi angin kencang.', 'fire', 'HIGH', 'NASA-VIIRS (SNPP)', 'https://firms.modaps.eosdis.nasa.gov/', -6.6410, 106.8060, 'Bogor', 82, 'pending', 'Scout: relevan; Analyst: skor 82 (HIGH); Verifier: belum ada duplikat.', datetime('now','-2 hours'), datetime('now','-2 hours'), datetime('now','-2 hours')),
  ('inc-02', 'MSC-2402', 'Gempa M5.1 di zona Subduksi Selatan Jawa', 'Data USGS menunjukkan gempa dangkal dengan potensi getaran di wilayah pesisir.', 'earthquake', 'EXTREME', 'USGS', 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php', -7.8100, 107.9100, 'Jawa Barat', 91, 'pending', 'Disaster Agent: gempa M5.1 kedalaman 18 km; Estimasi dampak aset regional.', datetime('now','-1 hours'), datetime('now','-1 hours'), datetime('now','-1 hours')),
  ('inc-03', 'MSC-2403', 'Lonjakan tinggi muka air Katulampa mendekati ambang waspada', 'Sensor TMA Katulampa mencatat kenaikan 18 cm dalam 3 jam terakhir.', 'flood', 'HIGH', 'Sensor TMA', '', -6.6200, 106.8200, 'Bogor', 76, 'confirmed', 'Disaster Agent: tren naik; proyeksi tiba di Manggarai ~95 menit.', datetime('now','-40 minutes'), datetime('now','-40 minutes'), datetime('now','-30 minutes')),
  ('inc-04', 'MSC-2404', 'Peringatan cuaca ekstrem — angin kencang Jakarta Utara', 'BMKG memprakirakan angin 45 km/jam disertai hujan lebat petir.', 'weather', 'MEDIUM', 'BMKG / Open-Meteo', '', -6.1400, 106.8800, 'Jakarta Utara', 58, 'pending', 'Scout: peringatan cuaca; Analyst: MEDIUM.', datetime('now','-25 minutes'), datetime('now','-25 minutes'), datetime('now','-25 minutes')),
  ('inc-05', 'MSC-2405', 'Laporan gangguan keamanan di sekitar fasilitas transmisi', 'Pemantauan media sosial mendeteksi penyebutan aktivitas mencurigakan dekat tower.', 'security', 'CRITICAL', 'Social Media Monitoring', '', -6.3810, 106.9710, 'Jakarta Timur', 95, 'confirmed', 'Analyst: kedekatan 0 m dengan aset Transmitter Tower Cibubur; verifikasi operator diperlukan.', datetime('now','-15 minutes'), datetime('now','-15 minutes'), datetime('now','-10 minutes'));

INSERT OR IGNORE INTO notifications (id, title, body, severity, region, channel, incident_id, camera_id, created_at) VALUES
  ('not-01', 'CRITICAL — Gangguan keamanan di fasilitas transmisi', 'Aset Transmitter Tower Cibubur berada dalam zona bahaya. CCTV terdekat: CCTV — Cawang Interchange.', 'CRITICAL', 'Jakarta Timur', 'broadcast', 'inc-05', 'cam-04', datetime('now','-10 minutes')),
  ('not-02', 'HIGH — Kenaikan TMA Katulampa', 'TMA 118 cm (ambang 150 cm). Estimasi tiba pintu air berikutnya 95 menit.', 'HIGH', 'Bogor', 'internal', 'inc-03', 'cam-03', datetime('now','-30 minutes'));
