# Media Survaillence Center

**Integrated Security & Intelligence Operations Center** — aplikasi web pemantauan dan keamanan terintegrasi berbasis konsep *Rivaratech Security Operation Center*.

Live: **https://media-survaillence-center.pages.dev/**

## Arsitektur
- **Frontend:** HTML/CSS/JS modern, tema *Luxury Premium* (hitam, charcoal, emas, putih), Leaflet (peta taktis), Chart.js, hls.js (CCTV).
- **Backend:** Cloudflare Pages Functions (`functions/api/[[path]].js`) + **Cloudflare D1** (SQLite cloud).
- Semua akun, sesi, insiden, aset, kamera, notifikasi, chat, laporan & sinyal WebRTC tersimpan di D1 → **tersinkron di laptop, HP, dan perangkat lain** dengan akun yang sama.

## Mulai Pakai
1. Buka website → pilih **Daftar**.
2. Masukkan **Kode Akses: `0866`** (wajib; diverifikasi server-side, dapat diubah di Admin).
3. **Akun pertama yang mendaftar otomatis menjadi Administrator.** Akun berikutnya menjadi Operator.
4. Admin dapat mengedit, mengubah role/status/kata sandi, atau menghapus akun user lain, serta mengatur kode akses & integrasi eksternal.

## Fitur
| Modul | Fitur |
|---|---|
| Dashboard | Live Tactical Map (Leaflet, basemap Esri/OSM tanpa API key + pengalih Gelap/Satelit/Jalan), marker insiden, aset & CCTV live, KPI, HUD Top 10 Kebakaran Aktif, Trendcards & Chart Generation, Trend Scouting & Ticker, Notifikasi bergulir, On-Demand Scan |
| Pengumpulan Intelijen | Social/News Monitoring via GDELT, **Real-Time National News** (Antara, CNN Indonesia, CNBC Indonesia, Google News, Bing News), USGS gempa, Open-Meteo/BMKG cuaca, NASA-VIIRS hotspot (dengan MAP_KEY), Database Internal & GPS Tracking |
| Satelit & Spasial | Overlay hotspot + WorldPop + Sentinel-2/Landsat, analisa dampak & kedekatan (Haversine), *Staff & Premises Threat Proximity List*, Sensor TMA Katulampa/Cikeas/Cisadane/Muara dengan estimasi tiba & warning ambang |
| CCTV & Peta Wilayah | Sinkronisasi bergilir katalog **trafik.live/cctv** seluruh wilayah aktif Indonesia (Jakarta/Bodetabek, Bandung/Jabar, Bali/Denpasar, Surabaya/Jatim — 851 titik katalog) dengan verifikasi HLS live, direktori dikelompokkan per wilayah & sumber, peta CCTV, live player (HLS/MJPEG/iframe), link CCTV terdekat di notifikasi HIGH+ |
| Berita Nasional Real-Time | RSS nasional tanpa API key, filter kategori/sumber, pencarian keyword, konversi artikel menjadi insiden untuk Verification Queue |
| Daily Log Book | Entri harian operasional SOC (kode otomatis, tanggal WIB, kategori, keparahan, status, insiden terkait, tindakan), filter, edit/hapus, ekspor CSV & cetak, tersinkron lintas perangkat |
| Local AI Multi-Agent | Scout → Disaster → Analyst (skor/keparahan/koordinat) → Verifier (duplikasi/false positive) → Librarian (RAG/SITREP/Advis), opsional endpoint Local AI OpenAI-compatible |
| Verification Queue | Konfirmasi / tolak / eskalasi oleh operator + jejak audit (human-in-the-loop) |
| Komunikasi & Pelaporan | Strategic Regional Broadcast, WebRTC Push-To-Talk (CommsPanel), Telegram/WhatsApp/Email (opsional), SITREP mingguan otomatis (cetak/PDF) |

## Integrasi Eksternal (opsional, diisi di Admin)
- `NASA FIRMS MAP_KEY` → hotspot NASA-VIIRS SNPP & NOAA-20 live
- `Telegram Bot Token` + `Telegram Chat ID` → peringatan & laporan lapangan (`/api/telegram/webhook`)
- `WhatsApp API Webhook URL`, `Email / SITREP Webhook URL` (sentinel_webmail)
- `Local AI Endpoint` + `Model` (mis. Ollama / LM Studio dengan API OpenAI-compatible)
- `Sensor TMA API URL` → data sensor TMA eksternal (tanpa ini sistem menggunakan simulasi realistis)

Tanpa kunci eksternal, seluruh fitur tetap berfungsi dengan sumber publik (Esri/OSM, USGS, Open-Meteo, RSS berita nasional, trafik.live), data seed, dan feed CCTV simulasi.

## Pengembangan Lokal
```bash
npm install
npx wrangler d1 execute media-survaillence-center --local --file=schema.sql
npm run dev       # http://localhost:8788
npm run deploy    # deploy ke Cloudflare Pages
```

## Deploy
```bash
npx wrangler d1 execute media-survaillence-center --remote --file=schema.sql
npx wrangler pages project create media-survaillence-center --production-branch=main
npx wrangler pages deploy public --project-name=media-survaillence-center --branch=main
```
