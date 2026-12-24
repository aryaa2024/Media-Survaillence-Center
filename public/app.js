/* Media Survaillence Center — Client Application */
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v) => v ? new Date(v).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-';
const sevRank = { LOW: 1, MEDIUM: 2, HIGH: 3, EXTREME: 4, CRITICAL: 5 };
const sevColor = { LOW: '#56c596', MEDIUM: '#e3b04b', HIGH: '#f0a35e', EXTREME: '#f47b7b', CRITICAL: '#ff4d6d' };
const catLabel = { fire: 'Kebakaran', flood: 'Banjir', earthquake: 'Gempa', weather: 'Cuaca', security: 'Keamanan', news: 'Berita' };

// Basemap tanpa API key (sumber aplikasi Intel Nusantara: Esri / OpenStreetMap)
const BASEMAPS = {
  dark: [
    'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
  ],
  satellite: [
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
  ],
  street: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
};

const state = {
  user: null, token: localStorage.getItem('msc_token') || '',
  data: {}, map: null, assetMap: null, pubMap: null, cctvMap: null, charts: {},
  basemap: localStorage.getItem('msc_basemap') || 'dark',
  camRegion: 'all', pubCamRegion: 'all', camQuery: '',
  currentCam: null, camTimer: null, hls: null,
  ptt: { enabled: false, peers: {}, pc: {}, localStream: null, audioEls: {}, talking: false, seen: new Date().toISOString() },
  activeView: 'overview',
};

function addBasemap(map, mode = state.basemap) {
  map.eachLayer((l) => { if (l.mscBase) map.removeLayer(l); });
  const urls = BASEMAPS[mode] || BASEMAPS.dark;
  let failed = 0;
  urls.forEach((url, i) => {
    const layer = L.tileLayer(url, {
      maxZoom: i === 0 && mode === 'dark' ? 16 : 19,
      attribution: mode === 'street' ? '&copy; OpenStreetMap' : 'Esri, HERE, Garmin, © OpenStreetMap',
    });
    layer.mscBase = true;
    layer.on('tileerror', () => { if (++failed >= 3 && mode !== 'street') { setBasemap('street'); } });
    layer.addTo(map);
  });
}
function initMap(container, center, zoom) {
  if (state[container]) return state[container];
  const m = L.map(container, { zoomControl: false }).setView(center, zoom);
  L.control.zoom({ position: 'bottomright' }).addTo(m);
  addBasemap(m);
  state[container] = m;
  return m;
}
function setBasemap(mode) {
  state.basemap = mode;
  localStorage.setItem('msc_basemap', mode);
  $$('.basemap-switch').forEach((sw) => $$('button', sw).forEach((b) => b.classList.toggle('active', b.dataset.bm === mode)));
  ['map', 'assetMap', 'pubMap', 'cctvMap'].forEach((k) => { if (state[k]) addBasemap(state[k], mode); });
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('.basemap-switch button');
  if (b) setBasemap(b.dataset.bm);
});

/* ---------- Helpers ---------- */
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toastHost').append(el);
  setTimeout(() => el.remove(), 4500);
}
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(`/api/${path.replace(/^\//, '')}`, { ...opts, headers, credentials: 'include' });
  let body = {};
  try { body = await res.json(); } catch { /* non-json */ }
  if (res.status === 401 && !path.startsWith('auth/')) {
    logout(true);
    throw new Error(body.error || 'Sesi berakhir.');
  }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}
function modal(html) {
  $('#modalHost').innerHTML = `<div class="modal-backdrop" id="modalBg"><div class="modal">${html}</div></div>`;
  $('#modalBg').addEventListener('click', (e) => { if (e.target.id === 'modalBg') closeModal(); });
  return $('#modalHost .modal');
}
function closeModal() { $('#modalHost').innerHTML = ''; }
function pill(text, cls = '') { return `<span class="pill p-${cls || text}">${esc(text)}</span>`; }

/* ---------- Clock ---------- */
setInterval(() => {
  $('#clock').textContent = new Date().toLocaleString('id-ID', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}, 1000);

/* ---------- Auth ---------- */
function setAuthMode(mode) {
  const reg = mode === 'register';
  $('#loginForm').classList.toggle('hidden', reg);
  $('#registerForm').classList.toggle('hidden', !reg);
  $('#tabLogin').classList.toggle('active', !reg);
  $('#tabRegister').classList.toggle('active', reg);
  $('#authTitle').textContent = reg ? 'Buat Akun Operator' : 'Selamat Datang';
  $('#authError').style.display = 'none';
}
$('#tabLogin').onclick = () => setAuthMode('login');
$('#tabRegister').onclick = () => setAuthMode('register');

$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('auth/login', { method: 'POST', body: JSON.stringify({ email: $('#loginEmail').value, password: $('#loginPass').value }) });
    enterApp(r.user, r.token);
  } catch (err) { showAuthError(err.message); }
};
$('#registerForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('auth/register', { method: 'POST', body: JSON.stringify({
      name: $('#regName').value, email: $('#regEmail').value, phone: $('#regPhone').value,
      region: $('#regRegion').value, code: $('#regCode').value, password: $('#regPass').value,
    }) });
    enterApp(r.user, r.token);
    toast('Registrasi berhasil. Akun tersinkron di semua perangkat.', 'ok');
  } catch (err) { showAuthError(err.message); }
};
function showAuthError(msg) { const el = $('#authError'); el.textContent = msg; el.style.display = 'block'; }
function logout(silent = false) {
  state.token = ''; localStorage.removeItem('msc_token'); state.user = null;
  $('#appView').classList.add('hidden'); $('#authView').classList.remove('hidden');
  if (!silent) api('auth/logout', { method: 'POST' }).catch(() => {});
}
$('#logoutBtn').onclick = () => logout();

function enterApp(user, token) {
  state.user = user;
  if (token) { state.token = token; localStorage.setItem('msc_token', token); }
  $('#authView').classList.add('hidden'); $('#appView').classList.remove('hidden');
  $('#uName').textContent = user.name;
  $('#uRole').textContent = user.role.toUpperCase();
  $('#avatar').textContent = (user.name || 'U').slice(0, 1).toUpperCase();
  $('#navAdmin').classList.toggle('hidden', user.role !== 'admin');
  loadDashboard().catch((e) => toast(e.message, 'err'));
}

/* ---------- Navigation ---------- */
const VIEW_META = {
  overview: ['Beranda & Peta Taktis', 'Live Intelligence Overview'],
  incidents: ['Intelijen Insiden', 'Incident Intelligence Feed'],
  verification: ['Verification Queue', 'Human-in-the-Loop Control'],
  proximity: ['Proximity & Aset GPS', 'Staff & Premises Threat Mapping'],
  satellite: ['Satelit, Cuaca & TMA', 'Satellite & Sensor Integration'],
  cctv: ['CCTV & Peta Wilayah', 'trafik.live · Live Visual Verification'],
  news: ['Berita Nasional Real-Time', 'Antara · CNN · CNBC · Google News'],
  logbook: ['Daily Log Book', 'Operational Log & Audit Trail'],
  ai: ['AI Librarian', 'Local AI · RAG Strategic Analysis'],
  comms: ['WebRTC PTT & Siaran', 'Operational Communications'],
  reports: ['SITREP & Broadcast', 'Strategic Reporting & Dissemination'],
  admin: ['Admin & Pengaturan', 'User Control & Integrations'],
};
function switchView(view) {
  state.activeView = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  $('#topTitle').textContent = VIEW_META[view][0];
  $('#topSub').textContent = VIEW_META[view][1];
  $('#sidebar').classList.remove('open');
  if (view === 'overview') loadDashboard();
  if (view === 'incidents') loadIncidents();
  if (view === 'verification') loadVerification();
  if (view === 'proximity') loadProximity();
  if (view === 'satellite') loadSatellite();
  if (view === 'cctv') loadCCTV();
  if (view === 'news') loadNews();
  if (view === 'logbook') loadLogs();
  if (view === 'ai') loadChat();
  if (view === 'comms') loadComms();
  if (view === 'reports') loadReports();
  if (view === 'admin') loadAdmin();
}
$('#nav').onclick = (e) => { const btn = e.target.closest('.nav-item'); if (btn) switchView(btn.dataset.view); };
$('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');

/* ---------- Dashboard / Overview ---------- */
async function loadDashboard() {
  const d = await api('dashboard');
  const t = await api('trends');
  state.data = { ...state.data, ...d, trends: t };
  const s = d.stats;
  $('#badgePending').textContent = s.pending;
  $('#kpiGrid').innerHTML = [
    ['Total Insiden', s.total, 'Terkumpul dari seluruh sumber'],
    ['Menunggu Verifikasi', s.pending, 'Antrean operator manusia'],
    ['Ancaman HIGH+', s.highPlus, 'HIGH / EXTREME / CRITICAL'],
    ['Hotspot Kebakaran', s.fires, 'NASA-VIIRS SNPP & NOAA-20'],
    ['Aset & CCTV', `${s.assets} / ${s.cameras}`, 'GPS aset & titik kamera'],
  ].map(([l, v, n]) => `<div class="kpi"><div class="k-label">${l}</div><div class="k-val mono">${v}</div><div class="k-note">${n}</div></div>`).join('');

  $('#tickerText').textContent = (t.ticker.length ? t.ticker.join('   ◆   ') : 'Belum ada peringatan HIGH ke atas. Sistem memantau seluruh Indonesia.') + '   ◆   ';

  const fires = d.incidents.filter((i) => i.category === 'fire' && i.status !== 'rejected').slice(0, 10);
  $('#hudFires').innerHTML = fires.length ? fires.map((f, n) => `<div class="hud-item"><div class="hud-num">${String(n + 1).padStart(2, '0')}</div><div><b>${esc(f.title)}</b><small>${esc(f.region)} · ${f.severity} · ${fmt(f.occurred_at)}</small></div></div>`).join('') : '<div class="empty">Belum ada hotspot aktif.</div>';
  $('#hudSensors').innerHTML = d.sensors.map((x) => `<div class="hud-item"><div style="flex:1"><b>${esc(x.station)} — ${x.water_level} ${x.unit}</b><small>Ambang ${x.threshold} ${x.unit} · estimasi ${x.eta_minutes} mnt ke ${esc(x.next_gate)}</small></div>${pill(x.water_level >= x.threshold ? 'WASPADA' : 'AMAN', x.water_level >= x.threshold ? 'HIGH' : 'LOW')}</div>`).join('');
  $('#overviewNotifs').innerHTML = renderNotifTable(d.notifications.slice(0, 8));

  renderTacticalMap(d);
  renderCharts(t);
}

function renderNotifTable(rows) {
  if (!rows.length) return '<div class="empty">Belum ada notifikasi.</div>';
  return `<table><thead><tr><th>Waktu</th><th>Keparahan</th><th>Judul</th><th>Wilayah</th><th>Kanal</th><th>CCTV</th></tr></thead><tbody>` +
    rows.map((n) => `<tr><td class="mono muted">${fmt(n.created_at)}</td><td>${pill(n.severity)}</td><td><b>${esc(n.title)}</b><div class="muted" style="font-size:11px">${esc(n.body)}</div></td><td>${esc(n.region)}</td><td>${esc(n.channel)}</td><td>${n.camera_id ? `<button class="btn btn-sm" onclick="openCameraById('${esc(n.camera_id)}')">Lihat</button>` : '-'}</td></tr>`).join('') + '</tbody></table>';
}

function renderTacticalMap(d) {
  state.map = initMap('map', [-6.2, 106.85], 5);
  state.map.eachLayer((l) => { if (l.mscLayer) state.map.removeLayer(l); });
  const mkLayer = (name) => { const g = L.layerGroup(); g.mscLayer = name; return g; };
  const gInc = mkLayer('incidents'), gFire = mkLayer('fires'), gAsset = mkLayer('assets'), gPop = mkLayer('worldpop'), gLand = mkLayer('landcover'), gCctv = mkLayer('cctv');
  const active = d.incidents.filter((i) => i.status !== 'rejected');
  for (const i of active) {
    const color = sevColor[i.severity] || '#e3b04b';
    L.circleMarker([i.lat, i.lng], { radius: 6 + sevRank[i.severity], color, fillColor: color, fillOpacity: .35, weight: 1.5 })
      .bindPopup(`<b>${esc(i.code)} · ${esc(i.severity)}</b><br>${esc(i.title)}<br><span style="color:#aaa">${esc(i.region)} · ${esc(i.status)} · skor ${i.threat_score}</span>`)
      .addTo(gInc);
    if (i.category === 'fire') {
      L.circle([i.lat, i.lng], { radius: 18000, color: '#f0a35e', fillColor: '#f0a35e', fillOpacity: .07, weight: 1 }).addTo(gFire);
      // Overlay kepadatan penduduk & luasan lahan (indikator spasial sekitar titik dampak)
      L.circle([i.lat, i.lng], { radius: 32000, color: '#c9a24b', dashArray: '4 6', fillOpacity: 0, weight: 1 }).addTo(gPop);
      L.circle([i.lat, i.lng], { radius: 48000, color: '#56c596', dashArray: '2 8', fillOpacity: 0, weight: 1 }).addTo(gLand);
    }
  }
  for (const a of d.assets) {
    L.circleMarker([a.lat, a.lng], { radius: 5, color: '#f7f5f0', fillColor: '#c9a24b', fillOpacity: 1, weight: 2 })
      .bindPopup(`<b>${esc(a.name)}</b><br>${esc(a.type)} · ${esc(a.region)}`).addTo(gAsset);
  }
  for (const c of (d.cameras || []).slice(0, 140)) {
    if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) continue;
    L.circleMarker([c.lat, c.lng], { radius: 3.5, color: '#5eead4', fillColor: '#5eead4', fillOpacity: .85, weight: 1 })
      .bindPopup(`<b><i class="rec-dot"></i> ${esc(c.name)}</b><br>${esc(c.group_name || c.region)}<br><button class="btn btn-sm" onclick="openCameraById('${esc(c.id)}')">Tonton CCTV</button>`)
      .addTo(gCctv);
  }
  [gInc, gFire, gAsset, gCctv, gPop, gLand].forEach((g) => g.addTo(state.map));
  L.control.layers(null, {
    'Insiden AI': gInc, 'Hotspot NASA-VIIRS': gFire, 'Aset GPS': gAsset,
    'CCTV Live (trafik.live)': gCctv,
    'Kepadatan Penduduk (WorldPop)': gPop, 'Luas Lahan (Sentinel-2/Landsat)': gLand,
  }, { collapsed: true, position: 'topright' }).addTo(state.map);
  // hapus control layer lama duplikat
  const controls = $$('.leaflet-control-layers', state.map.getContainer());
  if (controls.length > 1) controls.slice(0, -1).forEach((c) => c.remove());
  setTimeout(() => state.map.invalidateSize(), 80);
}

function renderCharts(t) {
  if (state.charts.category) state.charts.category.destroy();
  if (state.charts.severity) state.charts.severity.destroy();
  const common = { responsive: true, maintainAspectRatio: false, plugins: { legend: { labels: { color: '#a6a398', font: { size: 10 } } } } };
  state.charts.category = new Chart($('#chartCategory'), {
    type: 'doughnut',
    data: { labels: Object.keys(t.byCategory), datasets: [{ data: Object.values(t.byCategory), backgroundColor: ['#c9a24b', '#e3b04b', '#f0a35e', '#56c596', '#ff6b8b', '#8d8a80'], borderColor: '#15151b', borderWidth: 2 }] },
    options: { ...common, cutout: '68%' },
  });
  const days = Object.keys(t.daily).sort().slice(-10);
  state.charts.severity = new Chart($('#chartSeverity'), {
    type: 'bar',
    data: { labels: days.length ? days : ['Hari ini'], datasets: [
      { label: 'Insiden per hari', data: days.length ? days.map((k) => t.daily[k]) : [Object.values(t.bySeverity).reduce((a, b) => a + b, 0)], backgroundColor: 'rgba(201,162,75,.65)', borderColor: '#c9a24b', borderWidth: 1, borderRadius: 5 },
    ] },
    options: { ...common, scales: { x: { ticks: { color: '#a6a398', font: { size: 9 } }, grid: { color: 'rgba(255,255,255,.05)' } }, y: { ticks: { color: '#a6a398', font: { size: 9 } }, grid: { color: 'rgba(255,255,255,.05)' }, beginAtZero: true } } },
  });
}

$('#btnRunScan').onclick = () => runScan('');
$('#btnGotoVerify').onclick = () => switchView('verification');
$('#btnOnDemand').onclick = () => {
  const m = modal(`<h3>On-Demand Intelijen Scan</h3><p class="muted" style="font-size:12px">Picu pemindaian manual: media sosial, berita (GDELT), USGS, cuaca ekstrem, dan NASA-VIIRS. Kosongkan keyword untuk scan nasional penuh.</p>
    <label class="field"><span>Keyword / Akun / Topik</span><input class="input" id="scanKeyword" placeholder="mis. kebakaran Jakarta, banjir Bogor, Katulampa"></label>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">Batal</button><button class="btn btn-gold" id="scanGo">Mulai Scan</button></div>`);
  $('#scanGo', m).onclick = async () => { const kw = $('#scanKeyword', m).value; closeModal(); await runScan(kw); };
};
async function runScan(keyword) {
  toast('Pipeline Scout → Analyst → Verifier sedang berjalan…');
  try {
    const r = await api('incidents/scan', { method: 'POST', body: JSON.stringify({ keyword }) });
    toast(r.message, 'ok');
    if (state.activeView === 'overview') loadDashboard();
    else if (state.activeView === 'incidents') loadIncidents();
    else if (state.activeView === 'verification') loadVerification();
  } catch (e) { toast(e.message, 'err'); }
}

/* ---------- Incidents ---------- */
async function loadIncidents() {
  const q = $('#incQ').value, status = $('#incStatus').value, severity = $('#incSeverity').value, category = $('#incCategory').value;
  const p = new URLSearchParams({ q, status, severity, category });
  const { incidents } = await api(`incidents?${p}`);
  $('#incidentTable').innerHTML = incidents.length ? `<table><thead><tr><th>Kode</th><th>Waktu</th><th>Judul &amp; Sumber</th><th>Kategori</th><th>Keparahan</th><th>Status</th><th>Wilayah</th><th>Skor</th><th></th></tr></thead><tbody>` +
    incidents.map((i) => `<tr><td class="mono gold-text">${esc(i.code)}</td><td class="mono muted">${fmt(i.occurred_at)}</td>
      <td><b>${esc(i.title)}</b><div class="muted" style="font-size:10px">${esc(i.source)}</div></td><td>${catLabel[i.category] || i.category}</td>
      <td>${pill(i.severity)}</td><td>${pill(i.status)}</td><td>${esc(i.region)}</td><td class="mono">${i.threat_score}</td>
      <td><button class="btn btn-sm" onclick="showIncident('${esc(i.id)}')">Detail</button></td></tr>`).join('') + '</tbody></table>'
    : '<div class="empty">Tidak ada insiden yang cocok dengan filter.</div>';
  state.data.incidents = incidents;
}
['incQ', 'incStatus', 'incSeverity', 'incCategory'].forEach((id) => { $(`#${id}`).addEventListener('input', () => loadIncidents().catch((e) => toast(e.message, 'err'))); });

window.showIncident = async (id) => {
  const inc = (state.data.incidents || []).find((i) => i.id === id);
  if (!inc) return;
  const cams = (state.data.cameras || []);
  const near = cams.map((c) => ({ c, d: Math.hypot(c.lat - inc.lat, c.lng - inc.lng) })).sort((a, b) => a.d - b.d)[0];
  const m = modal(`<div class="eyebrow">${esc(inc.code)} · ${fmt(inc.occurred_at)}</div><h3>${esc(inc.title)}</h3>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">${pill(inc.severity)} ${pill(inc.status)} <span class="pill">${catLabel[inc.category] || inc.category}</span></div>
    <p style="font-size:13px;line-height:1.7;color:var(--muted)">${esc(inc.summary)}</p>
    <div class="divider"></div>
    <div style="font-size:12px;line-height:2">
      <div><b>Sumber:</b> ${esc(inc.source)} ${inc.source_url ? `<a href="${esc(inc.source_url)}" target="_blank" rel="noopener">↗ Buka sumber</a>` : ''}</div>
      <div><b>Koordinat:</b> <span class="mono">${inc.lat.toFixed(4)}, ${inc.lng.toFixed(4)}</span> · ${esc(inc.region)}</div>
      <div><b>Skor Ancaman:</b> <span class="mono gold-text">${inc.threat_score}/100</span></div>
      <div><b>Pipeline AI:</b> ${esc(inc.ai_reason)}</div>
      ${inc.verified_by ? `<div><b>Diverifikasi:</b> ${esc(inc.verified_by)} · ${fmt(inc.verified_at)}</div>` : ''}
      ${near ? `<div><b>CCTV Terdekat:</b> ${esc(near.c.name)} <button class="btn btn-sm" onclick="openCameraById('${esc(near.c.id)}')">Tonton</button></div>` : ''}
    </div>
    <div class="modal-actions">
      ${state.user.role !== 'viewer' ? `<button class="btn btn-gold" id="incConfirm">Konfirmasi</button><button class="btn" id="incEscalate">Eskalasi</button><button class="btn btn-danger" id="incReject">Tolak</button>` : ''}
      ${state.user.role === 'admin' ? `<button class="btn btn-ghost" id="incDelete">Hapus</button>` : ''}
      <button class="btn btn-ghost" onclick="closeModal()">Tutup</button>
    </div>`);
  const act = async (decision) => {
    await api(`incidents/${inc.id}/verify`, { method: 'POST', body: JSON.stringify({ decision }) });
    closeModal(); toast(`Insiden ${decision.toUpperCase()}`, 'ok');
    if ($('#view-incidents').classList.contains('active')) loadIncidents(); else loadVerification();
  };
  if ($('#incConfirm')) $('#incConfirm').onclick = () => act('confirm');
  if ($('#incEscalate')) $('#incEscalate').onclick = () => act('escalate');
  if ($('#incReject')) $('#incReject').onclick = () => act('reject');
  if ($('#incDelete')) $('#incDelete').onclick = async () => {
    if (!confirm(`Hapus insiden ${inc.code}?`)) return;
    await api(`incidents/${inc.id}`, { method: 'DELETE' }); closeModal(); toast('Insiden dihapus.', 'ok'); loadIncidents();
  };
};

$('#btnAddIncident').onclick = () => {
  const m = modal(`<h3>Input Insiden Manual</h3>
    <label class="field"><span>Judul</span><input class="input" id="aiTitle" placeholder="Deskripsi singkat insiden"></label>
    <label class="field"><span>Ringkasan</span><textarea class="textarea" id="aiSummary" rows="3"></textarea></label>
    <div class="form-grid">
      <label class="field"><span>Kategori</span><select class="select" id="aiCat"><option value="security">Keamanan</option><option value="fire">Kebakaran</option><option value="flood">Banjir</option><option value="earthquake">Gempa</option><option value="weather">Cuaca</option><option value="news">Berita</option></select></label>
      <label class="field"><span>Keparahan</span><select class="select" id="aiSev"><option>MEDIUM</option><option>HIGH</option><option>EXTREME</option><option>CRITICAL</option><option>LOW</option></select></label>
      <label class="field"><span>Latitude</span><input class="input" id="aiLat" value="-6.2088"></label>
      <label class="field"><span>Longitude</span><input class="input" id="aiLng" value="106.8456"></label>
      <label class="field"><span>Wilayah</span><input class="input" id="aiRegion" value="Jakarta"></label>
      <label class="field"><span>Sumber</span><input class="input" id="aiSource" value="Laporan Operator"></label>
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">Batal</button><button class="btn btn-gold" id="aiSave">Simpan ke Antrean</button></div>`);
  $('#aiSave', m).onclick = async () => {
    try {
      await api('incidents', { method: 'POST', body: JSON.stringify({
        title: $('#aiTitle').value, summary: $('#aiSummary').value, category: $('#aiCat').value, severity: $('#aiSev').value,
        lat: $('#aiLat').value, lng: $('#aiLng').value, region: $('#aiRegion').value, source: $('#aiSource').value,
      }) });
      closeModal(); toast('Insiden masuk Verification Queue.', 'ok'); loadIncidents();
    } catch (e) { toast(e.message, 'err'); }
  };
};

/* ---------- Verification Queue ---------- */
async function loadVerification() {
  const { incidents } = await api('incidents?status=pending');
  const sorted = incidents.sort((a, b) => sevRank[b.severity] - sevRank[a.severity]);
  $('#badgePending').textContent = sorted.length;
  $('#verifyList').innerHTML = sorted.length ? sorted.map((i) => `<div class="queue-card">
    <div class="qc-top"><span class="mono gold-text" style="font-size:11px">${esc(i.code)} · ${fmt(i.occurred_at)}</span><div>${pill(i.severity)} ${pill('pending')}</div></div>
    <h4>${esc(i.title)}</h4><p>${esc(i.summary)}</p>
    <div class="meta">${esc(i.source)} · ${esc(i.region)} · Skor AI ${i.threat_score}/100 · ${esc(i.ai_reason)}</div>
    <div class="qc-actions">
      <input class="input" id="note-${esc(i.id)}" placeholder="Catatan verifikasi (opsional)">
      <button class="btn btn-gold btn-sm" onclick="verify('${esc(i.id)}','confirm')">✓ Konfirmasi</button>
      <button class="btn btn-sm" onclick="verify('${esc(i.id)}','escalate')">↑ Eskalasi</button>
      <button class="btn btn-danger btn-sm" onclick="verify('${esc(i.id)}','reject')">✕ Tolak</button>
      <button class="btn btn-ghost btn-sm" onclick="showIncident('${esc(i.id)}')">Detail</button>
    </div></div>`).join('') : '<div class="card"><div class="empty">✓ Semua insiden sudah diverifikasi. Antrean bersih.</div></div>';
}
window.verify = async (id, decision) => {
  const note = $(`#note-${CSS.escape(id)}`)?.value || '';
  await api(`incidents/${id}/verify`, { method: 'POST', body: JSON.stringify({ decision, note }) });
  toast(`Insiden ${decision === 'confirm' ? 'dikonfirmasi' : decision === 'escalate' ? 'dieskalasi' : 'ditolak'} & tercatat di jejak audit.`, 'ok');
  loadVerification();
};
$('#btnRefreshVerify').onclick = () => loadVerification();

/* ---------- Proximity & Assets ---------- */
async function loadProximity() {
  const [{ list, threatened }, { assets }] = await Promise.all([api('proximity'), api('assets')]);
  state.data.assets = assets;
  $('#threatCount').textContent = `${threatened} ASET DALAM ZONA BAHAYA`;
  $('#proxList').innerHTML = list.map((x) => `<div class="prox-item">
    <div><b>${esc(x.asset.name)}</b> <span class="pill" style="margin-left:6px">${esc(x.asset.type)}</span>
      <div class="muted" style="font-size:11px;margin-top:4px">${esc(x.asset.region)} · ${x.asset.nearestIncident ? `${esc(x.asset.nearestIncident.code)} — ${esc(x.asset.nearestIncident.title)}` : 'Tidak ada ancaman HIGH+'}</div></div>
    <div style="text-align:right">${x.nearestKm != null ? `<div class="mono serif gold-text" style="font-size:22px">${x.nearestKm} km</div>` : '-'}
      ${x.inDangerZone ? pill('ZONA BAHAYA', 'CRITICAL') : pill('AMAN', 'LOW')}
      ${x.asset.type === 'staff' || x.inDangerZone ? `<div style="margin-top:6px"><button class="btn btn-sm" onclick="notifyAsset('${esc(x.asset.id)}')">Kirim Notifikasi</button></div>` : ''}
    </div></div>`).join('') || '<div class="empty">Belum ada aset terdaftar.</div>';

  state.assetMap = initMap('assetMap', [-6.2, 106.85], 6);
  state.assetMap.eachLayer((l) => { if (l.msc) state.assetMap.removeLayer(l); });
  const threats = (await api('incidents?status=pending')).incidents;
  for (const i of threats.filter((x) => sevRank[x.severity] >= 3)) {
    const c = L.circle([i.lat, i.lng], { radius: 10000, color: sevColor[i.severity], fillColor: sevColor[i.severity], fillOpacity: .12, weight: 1 });
    c.msc = true; c.bindPopup(`${esc(i.code)} · ${esc(i.severity)}<br>${esc(i.title)}`).addTo(state.assetMap);
  }
  for (const a of assets) {
    const m = L.circleMarker([a.lat, a.lng], { radius: 6, color: '#fff', fillColor: xColor(a.type), fillOpacity: 1, weight: 2 });
    m.msc = true; m.bindPopup(`<b>${esc(a.name)}</b><br>${esc(a.type)} · ${esc(a.region)}`).addTo(state.assetMap);
  }
  setTimeout(() => state.assetMap.invalidateSize(), 80);
}
const xColor = (t) => t === 'staff' ? '#56c596' : t === 'premise' ? '#c9a24b' : '#f0a35e';
window.notifyAsset = async (id) => {
  const a = state.data.assets.find((x) => x.id === id);
  await api('notifications/broadcast', { method: 'POST', body: JSON.stringify({ title: `NOTIFIKASI ASET — ${a.name}`, body: `Pemeriksaan situasi keamanan untuk aset ${a.type} di ${a.region}.`, severity: 'HIGH', region: a.region }) });
  toast(`Notifikasi darurat untuk ${a.name} telah dibuat & disiarkan.`, 'ok');
};
$('#btnAddAsset').onclick = () => {
  const m = modal(`<h3>Tambah Aset / Staff GPS</h3>
    <label class="field"><span>Nama</span><input class="input" id="asName" placeholder="Nama staff / gedung / aset"></label>
    <div class="form-grid">
      <label class="field"><span>Tipe</span><select class="select" id="asType"><option value="staff">Staff</option><option value="premise">Gedung / Premises</option><option value="vehicle">Kendaraan</option><option value="asset">Aset</option></select></label>
      <label class="field"><span>Wilayah</span><input class="input" id="asRegion" value="Jakarta"></label>
      <label class="field"><span>Latitude</span><input class="input" id="asLat" value="-6.2088"></label>
      <label class="field"><span>Longitude</span><input class="input" id="asLng" value="106.8456"></label>
      <label class="field"><span>Pemilik / Unit</span><input class="input" id="asOwner"></label>
      <label class="field"><span>Telepon</span><input class="input" id="asPhone"></label>
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">Batal</button><button class="btn btn-gold" id="asSave">Simpan</button></div>`);
  $('#asSave', m).onclick = async () => {
    try {
      await api('assets', { method: 'POST', body: JSON.stringify({ name: $('#asName').value, type: $('#asType').value, region: $('#asRegion').value, lat: $('#asLat').value, lng: $('#asLng').value, owner: $('#asOwner').value, phone: $('#asPhone').value }) });
      closeModal(); toast('Aset tersimpan.', 'ok'); loadProximity();
    } catch (e) { toast(e.message, 'err'); }
  };
};

/* ---------- Satellite / Weather / TMA ---------- */
async function loadSatellite() {
  const [{ latest }, { weather }, { incidents }] = await Promise.all([api('sensors'), api('weather'), api('incidents?category=fire')]);
  $('#sensorGrid').innerHTML = latest.map((s) => {
    const pct = Math.min(100, Math.round((s.water_level / (s.threshold * 1.4)) * 100));
    const warn = s.water_level >= s.threshold;
    return `<div class="sensor-card"><div class="st">${esc(s.station)} · ${fmt(s.recorded_at)}</div>
      <div class="sv mono">${s.water_level} <span style="font-size:14px;color:var(--muted)">${s.unit}</span></div>
      <div class="sensor-bar"><i class="${warn ? 'warn' : ''}" style="width:${pct}%"></i></div>
      <div style="font-size:11px;color:var(--muted)">Ambang ${s.threshold} ${s.unit} · Estimasi tiba <b>${esc(s.next_gate)}</b> dalam ${s.eta_minutes} mnt ${pill(warn ? 'WASPADA' : 'AMAN', warn ? 'HIGH' : 'LOW')}</div></div>`;
  }).join('');
  $('#weatherGrid').innerHTML = weather.map((w) => `<div class="sensor-card"><div class="st">${esc(w.city)} · ${esc(w.source || 'Cuaca')}${w.unavailable ? ' · OFFLINE' : ''}</div>
    <div class="sv mono">${w.unavailable ? '-' : `${w.temperature_2m ?? '-'}°C`}</div>
    <div style="font-size:11px;color:var(--muted)">${esc(w.weather_desc || '')} · Angin ${w.wind_speed_10m ?? '-'} km/jam · Curah hujan ${w.precipitation ?? '-'} mm ${(w.wind_speed_10m >= 35 || w.precipitation >= 20) ? pill('EKSTREM', 'HIGH') : ''}</div></div>`).join('');
  $('#fireTable').innerHTML = incidents.length ? `<table><thead><tr><th>Kode</th><th>Wilayah</th><th>Koordinat</th><th>Keparahan</th><th>Status</th><th>Sumber</th></tr></thead><tbody>` +
    incidents.map((i) => `<tr><td class="mono gold-text">${esc(i.code)}</td><td>${esc(i.region)}</td><td class="mono">${i.lat.toFixed(3)}, ${i.lng.toFixed(3)}</td><td>${pill(i.severity)}</td><td>${pill(i.status)}</td><td>${esc(i.source)}</td></tr>`).join('') + '</tbody></table>' : '<div class="empty">Belum ada data hotspot.</div>';
}
$('#btnRefreshSensors').onclick = async () => {
  try { await api('ingest/run', { method: 'POST', body: JSON.stringify({}) }); toast('Data sensor & intelijen diperbarui.', 'ok'); loadSatellite(); } catch (e) { toast(e.message, 'err'); }
};

/* ---------- CCTV & PETA WILAYAH (trafik.live) ---------- */
function groupByKey(rows, key) {
  const map = new Map();
  for (const r of rows) {
    const k = r[key] || r.region || 'Lainnya';
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}
function renderRegionTabs(groups, el, active, onPick) {
  const entries = [...groups.entries()];
  const total = entries.reduce((a, [, v]) => a + v.length, 0);
  el.innerHTML = `<button type="button" class="group-tab ${active === 'all' ? 'active' : ''}" data-region="all">Semua Wilayah <span>${total}</span></button>` +
    entries.map(([k, v]) => `<button type="button" class="group-tab ${active === k ? 'active' : ''}" data-region="${esc(k)}">${esc(k.replace(/^trafik\.live · /, ''))} <span>${v.length}</span></button>`).join('');
  el.onclick = (e) => { const b = e.target.closest('.group-tab'); if (b) onPick(b.dataset.region); };
}
function renderCamTiles(rows, activeId) {
  return rows.map((c) => `<button type="button" class="cam-tile ${activeId === c.id ? 'active' : ''}" data-cam-id="${esc(c.id)}" onclick="openCameraById('${esc(c.id)}')">
    <b><i class="rec-dot"></i>${esc(c.name)}</b><small>${esc(c.source_name || c.group_name || c.region)} · ${esc(c.type.toUpperCase())}</small></button>`).join('');
}
function renderCctvMap(cameras) {
  state.cctvMap = initMap('cctvMap', [-6.8, 110.5], 5);
  state.cctvMap.eachLayer((l) => { if (l.msc) state.cctvMap.removeLayer(l); });
  const colors = { 'Jakarta & Bodetabek': '#c9a24b', 'Bandung & Jawa Barat': '#f0a35e', 'Bali / Denpasar': '#5eead4', 'Surabaya & Jawa Timur': '#ff6b8b' };
  for (const c of cameras) {
    if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) continue;
    const color = colors[c.region] || '#c9a24b';
    const m = L.circleMarker([c.lat, c.lng], { radius: state.currentCam?.id === c.id ? 8 : 4.5, color, fillColor: color, fillOpacity: .85, weight: 1.5 });
    m.msc = true;
    m.bindPopup(`<b><i class="rec-dot"></i> ${esc(c.name)}</b><br>${esc(c.source_name || c.region)}<br><button class="btn btn-sm" onclick="openCameraById('${esc(c.id)}')">Tonton CCTV</button>`).addTo(state.cctvMap);
  }
  setTimeout(() => state.cctvMap.invalidateSize(), 80);
}
async function loadCCTV() {
  const { cameras, catalogTotal, lastSync } = await api('cameras');
  state.data.cameras = cameras;
  const groups = groupByKey(cameras, 'group_name');
  $('#camCount').textContent = `${cameras.length} LIVE · ${catalogTotal || cameras.length} KATALOG`;
  $('#cctvStatus').innerHTML = `<i class="dot"></i> <b>${cameras.length} kamera HLS aktif terverifikasi</b> dari katalog <b>${catalogTotal || cameras.length} titik</b> trafik.live (Jakarta/Bodetabek, Bandung, Bali, Surabaya) · sinkron terakhir ${fmt(lastSync)} · klik kamera di peta atau direktori untuk streaming`;
  renderRegionTabs(groups, $('#cctvRegionTabs'), state.camRegion, (reg) => { state.camRegion = reg; loadCCTV(); });
  const q = state.camQuery.trim().toLowerCase();
  const filtered = cameras.filter((c) => (state.camRegion === 'all' || (c.group_name || c.region) === state.camRegion) &&
    (!q || `${c.name} ${c.region} ${c.source_name || ''} ${c.sub || ''}`.toLowerCase().includes(q)));
  const byGroup = groupByKey(filtered, 'group_name');
  let html = '';
  for (const [g, rows] of byGroup) {
    html += `<div class="cam-group"><div class="cam-group-head">${esc(g.replace(/^trafik\.live · /, ''))} <span>${rows.length} kamera</span></div>`;
    for (const [src, list] of groupByKey(rows, 'source_name')) {
      html += `<div class="cam-subhead">${esc(src)} <span>${list.length}</span></div><div class="cam-list">${renderCamTiles(list, state.currentCam?.id)}</div>`;
    }
    html += '</div>';
  }
  $('#camList').innerHTML = html || '<div class="empty">Tidak ada kamera yang cocok.</div>';
  renderCctvMap(filtered);
  if (!state.currentCam && cameras.length) openCameraById(cameras[0].id);
}
$('#camSearch').addEventListener('input', (e) => { state.camQuery = e.target.value; loadCCTV().catch(() => {}); });
window.openCameraById = (id) => {
  const c = (state.data.cameras || []).find((x) => x.id === id);
  if (!c) return;
  state.currentCam = c;
  $$('#camList .cam-tile, #pubCamList .cam-tile').forEach((b) => b.classList.toggle('active', b.dataset.camId === c.id));
  $('#cctvTitle').innerHTML = `<i class="rec-dot"></i> ${esc(c.name)}`;
  $('#cctvMeta').textContent = `${c.status.toUpperCase()} · ${c.type.toUpperCase()}`;
  $('#camDetailName').textContent = c.name;
  $('#camDetailRegion').textContent = c.group_name || c.region;
  $('#camDetail').innerHTML = `Wilayah: <b>${esc(c.group_name || c.region)}</b> · Sumber: <b>${esc(c.source_name || '-')}</b><br>` +
    `Koordinat: <span class="mono">${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}</span> · Tipe: ${esc(c.type)} · Status: ${esc(c.status)}<br>` +
    (c.sub ? `Lokasi: ${esc(c.sub)}<br>` : '') +
    (c.url ? `Sumber: <a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.url)}</a>` : 'Feed simulasi operasional.');
  if (state.cctvMap) { state.cctvMap.setView([c.lat, c.lng], Math.max(state.cctvMap.getZoom(), 12)); renderCctvMap(state.data.cameras || []); }
  stopCameraStream();
  const canvas = $('#cctvCanvas'), video = $('#cctvVideo'), img = $('#cctvImg');
  canvas.classList.add('hidden'); video.classList.add('hidden'); img.classList.add('hidden');
  if (c.type === 'simulated' || !c.url) {
    canvas.classList.remove('hidden'); startSimulatedFeed(c);
  } else if (c.type === 'hls') {
    video.classList.remove('hidden');
    if (window.Hls && Hls.isSupported()) {
      state.hls = new Hls(); state.hls.loadSource(c.url); state.hls.attachMedia(video); state.hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    } else { video.src = c.url; video.play().catch(() => {}); }
  } else if (c.type === 'mjpeg') {
    img.classList.remove('hidden'); img.src = `/api/cctv/proxy?url=${encodeURIComponent(c.url)}`;
  } else {
    const frame = document.createElement('iframe'); frame.id = 'cctvFrame'; frame.src = c.url; frame.allow = 'autoplay; fullscreen';
    $('#cctvStage').appendChild(frame);
    [canvas, video, img].forEach((el) => el.classList.add('hidden'));
  }
};
function stopCameraStream() {
  if (state.camTimer) { clearInterval(state.camTimer); state.camTimer = null; }
  if (state.hls) { state.hls.destroy(); state.hls = null; }
  const f = $('#cctvFrame'); if (f) f.remove();
  $('#cctvVideo').removeAttribute('src'); $('#cctvImg').removeAttribute('src');
}
function startSimulatedFeed(cam) {
  const cv = $('#cctvCanvas'), ctx = cv.getContext('2d');
  const draw = () => {
    const t = new Date();
    ctx.fillStyle = '#0a0c0e'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.strokeStyle = 'rgba(201,162,75,.09)'; ctx.lineWidth = 1;
    for (let x = 0; x < cv.width; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, cv.height); ctx.stroke(); }
    for (let y = 0; y < cv.height; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cv.width, y); ctx.stroke(); }
    // siluet jalan & bangunan bergaya CCTV
    ctx.fillStyle = '#14171b';
    for (let i = 0; i < 9; i++) { const bw = 60 + (i * 17) % 50; ctx.fillRect(i * 110 + 20, 180 + (i % 3) * 20, bw, 220); }
    ctx.fillStyle = '#101316'; ctx.fillRect(0, 390, cv.width, 150);
    ctx.strokeStyle = 'rgba(231,203,134,.35)'; ctx.setLineDash([26, 22]);
    ctx.beginPath(); ctx.moveTo(0, 465); ctx.lineTo(cv.width, 465); ctx.stroke(); ctx.setLineDash([]);
    // kendaraan bergerak
    const vx = (t.getTime() / 45) % (cv.width + 200) - 100;
    ctx.fillStyle = '#2d3138'; ctx.fillRect(vx, 425, 78, 32);
    ctx.fillStyle = '#c9a24b'; ctx.fillRect(vx + 6, 430, 10, 6); ctx.fillRect(vx + 62, 430, 10, 6);
    // noise & scanline
    for (let i = 0; i < 60; i++) { ctx.fillStyle = `rgba(255,255,255,${Math.random() * .04})`; ctx.fillRect(Math.random() * cv.width, Math.random() * cv.height, 3, 2); }
    const sy = (t.getTime() / 12) % cv.height;
    ctx.fillStyle = 'rgba(201,162,75,.06)'; ctx.fillRect(0, sy, cv.width, 3);
    // HUD overlay
    ctx.fillStyle = 'rgba(0,0,0,.65)'; ctx.fillRect(16, 16, 360, 64);
    ctx.fillStyle = '#e7cb86'; ctx.font = 'bold 16px monospace';
    ctx.fillText(`CAM-${cam.id.toUpperCase()} | ${cam.region.toUpperCase()}`, 28, 40);
    ctx.fillStyle = '#a6a398'; ctx.font = '12px monospace';
    ctx.fillText(t.toLocaleString('id-ID') + '  ·  SIMULATED FEED', 28, 64);
    ctx.strokeStyle = 'rgba(201,162,75,.45)'; ctx.strokeRect(10, 10, cv.width - 20, cv.height - 20);
  };
  draw(); state.camTimer = setInterval(draw, 120);
}
$('#btnSyncCams').onclick = async () => {
  const btn = $('#btnSyncCams'); btn.disabled = true; btn.textContent = '⏳ Memverifikasi stream…';
  try {
    const r = await api('cameras/sync', { method: 'POST', body: JSON.stringify({ budget: 40 }) });
    toast(`Dicek ${r.checked} kandidat dari ${r.catalogTotal} titik trafik.live · ${r.verified} live · total ${r.total} kamera aktif.`, 'ok');
    state.currentCam = null; await loadCCTV();
  } catch (e) { toast(e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = '↻ Sinkron +40 Kamera'; }
};
$('#btnAddCam').onclick = () => {
  const m = modal(`<h3>Tambah / Hubungkan Kamera CCTV</h3><p class="muted" style="font-size:12px">Masukkan URL stream kamera nyata (HLS .m3u8, MJPEG, atau embed iframe). Tanpa URL, kamera berjalan dengan feed simulasi.</p>
    <label class="field"><span>Nama Kamera</span><input class="input" id="cmName" placeholder="CCTV — Pos Pengamanan ..."></label>
    <div class="form-grid">
      <label class="field"><span>Wilayah</span><input class="input" id="cmRegion" value="Jakarta"></label>
      <label class="field"><span>Tipe Stream</span><select class="select" id="cmType"><option value="hls">HLS (.m3u8)</option><option value="mjpeg">MJPEG / Image</option><option value="iframe">Embed Iframe</option><option value="simulated">Simulasi</option></select></label>
      <label class="field"><span>Latitude</span><input class="input" id="cmLat" value="-6.2088"></label>
      <label class="field"><span>Longitude</span><input class="input" id="cmLng" value="106.8456"></label>
    </div>
    <label class="field"><span>URL Stream (opsional)</span><input class="input" id="cmUrl" placeholder="https://.../stream.m3u8"></label>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">Batal</button><button class="btn btn-gold" id="cmSave">Simpan Kamera</button></div>`);
  $('#cmSave', m).onclick = async () => {
    try {
      await api('cameras', { method: 'POST', body: JSON.stringify({ name: $('#cmName').value, region: $('#cmRegion').value, type: $('#cmType').value, lat: $('#cmLat').value, lng: $('#cmLng').value, url: $('#cmUrl').value }) });
      closeModal(); toast('Kamera ditambahkan.', 'ok'); state.currentCam = null; loadCCTV();
    } catch (e) { toast(e.message, 'err'); }
  };
};

/* ---------- AI Chat ---------- */
async function loadChat() {
  const { messages } = await api('chat');
  $('#chatLog').innerHTML = messages.length ? messages.map((m) => `<div class="msg ${m.role}"><div class="who">${m.role === 'user' ? esc(state.user.name) : 'AI LIBRARIAN · LOCAL'}</div><div class="bubble">${esc(m.content)}</div></div>`).join('') : '<div class="empty">Tanyakan situasi keamanan atau ketuk salah satu prompt di atas.</div>';
  $('#chatLog').scrollTop = $('#chatLog').scrollHeight;
}
async function sendChat(text) {
  if (!text.trim()) return;
  appendMsg('user', text);
  $('#chatInput').value = '';
  $('#chatLog').innerHTML += '<div class="msg assistant" id="typing"><div class="who">AI LIBRARIAN · LOCAL</div><div class="bubble">Menganalisis konteks intelijen…</div></div>';
  try {
    const r = await api('chat', { method: 'POST', body: JSON.stringify({ message: text }) });
    $('#typing')?.remove(); appendMsg('assistant', r.answer);
  } catch (e) { $('#typing')?.remove(); toast(e.message, 'err'); }
}
function appendMsg(role, content) {
  const lg = $('#chatLog');
  if (lg.querySelector('.empty')) lg.innerHTML = '';
  lg.innerHTML += `<div class="msg ${role}"><div class="who">${role === 'user' ? esc(state.user.name) : 'AI LIBRARIAN · LOCAL'}</div><div class="bubble">${esc(content)}</div></div>`;
  lg.scrollTop = lg.scrollHeight;
}
$('#chatForm').onsubmit = (e) => { e.preventDefault(); sendChat($('#chatInput').value); };
$('#aiSuggestions').onclick = (e) => { if (e.target.tagName === 'BUTTON') sendChat(e.target.textContent); };

/* ---------- WebRTC PTT ---------- */
const pcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let pttPoll = null;
async function pttSignal(type, payload = {}) {
  await api('comms/signal', { method: 'POST', body: JSON.stringify({ signal_type: type, payload: JSON.stringify(payload) }) });
}
async function enableMic() {
  try {
    state.ptt.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.ptt.localStream.getAudioTracks()[0].enabled = false;
    state.ptt.enabled = true;
    $('#pttStatus').textContent = 'Mikrofon aktif. Tekan & tahan tombol PTT untuk berbicara ke seluruh operator.';
    $('#pttEnable').textContent = 'Mikrofon Aktif ✓';
    await pttSignal('hello');
    startPttPoll();
  } catch (e) { toast('Izin mikrofon diperlukan untuk PTT: ' + e.message, 'err'); }
}
$('#pttEnable').onclick = () => state.ptt.enabled ? toast('Mikrofon sudah aktif.') : enableMic();
function startPttPoll() {
  if (pttPoll) return;
  pttPoll = setInterval(async () => {
    try {
      const { signals } = await api(`comms/signal?since=${encodeURIComponent(state.ptt.seen)}`);
      for (const s of signals) {
        state.ptt.seen = s.created_at;
        if (s.from_user === state.user.id) continue;
        await handlePttSignal(s);
      }
      $('#pttConns').innerHTML = `<i class="dot ${Object.keys(state.ptt.peers).length ? '' : 'off'}"></i> ${Object.keys(state.ptt.peers).length} peer`;
    } catch { /* ignore */ }
  }, 2000);
}
async function handlePttSignal(s) {
  const p = state.ptt;
  let data = {}; try { data = JSON.parse(s.payload || '{}'); } catch {}
  p.peers[s.from_user] = { name: s.from_name, last: s.created_at };
  $('#pttPeers').innerHTML = Object.values(p.peers).map((x) => `<div>• ${esc(x.name)} — aktif</div>`).join('');
  const log = (t) => { $('#pttLog').innerHTML = `<div>${fmt(s.created_at)} · ${esc(s.from_name)} ${esc(t)}</div>` + $('#pttLog').innerHTML; };
  if (s.signal_type === 'bye') { p.pc[s.from_user]?.close(); delete p.pc[s.from_user]; delete p.peers[s.from_user]; return; }
  if (s.signal_type === 'ptStart') { log('mulai berbicara (PTT)'); return; }
  if (s.signal_type === 'ptStop') { log('selesai berbicara'); return; }
  if (!p.enabled || !p.localStream) return;
  const getPc = () => {
    if (p.pc[s.from_user]) return p.pc[s.from_user];
    const pc = new RTCPeerConnection(pcConfig);
    p.localStream.getTracks().forEach((t) => pc.addTrack(t, p.localStream));
    pc.onicecandidate = (e) => { if (e.candidate) pttSignal('ice', { candidate: e.candidate, to: s.from_user }); };
    pc.ontrack = (e) => {
      let el = p.audioEls[s.from_user];
      if (!el) { el = document.createElement('audio'); el.autoplay = true; document.body.appendChild(el); p.audioEls[s.from_user] = el; }
      el.srcObject = e.streams[0]; el.play().catch(() => {});
    };
    p.pc[s.from_user] = pc;
    return pc;
  };
  try {
    if (s.signal_type === 'hello') {
      const pc = getPc();
      const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
      await pttSignal('offer', { sdp: offer, to: s.from_user });
    } else if (s.signal_type === 'offer' && data.to === state.user.id) {
      const pc = getPc();
      await pc.setRemoteDescription(data.sdp);
      const ans = await pc.createAnswer(); await pc.setLocalDescription(ans);
      await pttSignal('answer', { sdp: ans, to: s.from_user });
    } else if (s.signal_type === 'answer' && data.to === state.user.id) {
      await p.pc[s.from_user]?.setRemoteDescription(data.sdp);
    } else if (s.signal_type === 'ice' && data.to === state.user.id) {
      await p.pc[s.from_user]?.addIceCandidate(data.candidate);
    }
  } catch (e) { console.warn('WebRTC', e); }
}
async function setPttTalking(on) {
  const p = state.ptt;
  if (!p.enabled) { toast('Aktifkan mikrofon terlebih dahulu.', 'err'); return; }
  p.talking = on;
  p.localStream.getAudioTracks()[0].enabled = on;
  $('#pttBtn').classList.toggle('talking', on);
  $('#pttStatus').textContent = on ? '● MENYIARKAN SUARA KE JARINGAN OPERASIONAL…' : 'Siaran selesai. Tekan & tahan untuk bicara lagi.';
  await pttSignal(on ? 'ptStart' : 'ptStop');
  if (on) $('#pttLog').innerHTML = `<div>${fmt(new Date())} · ${esc(state.user.name)} mulai berbicara (PTT)</div>` + $('#pttLog').innerHTML;
}
$('#pttBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); setPttTalking(true); });
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => $('#pttBtn').addEventListener(ev, () => { if (state.ptt.talking) setPttTalking(false); }));

async function loadComms() {
  const { notifications } = await api('notifications');
  $('#commsFeed').innerHTML = renderNotifTable(notifications.filter((n) => n.channel === 'broadcast').slice(0, 8));
  if (state.ptt.enabled) startPttPoll();
}
window.addEventListener('beforeunload', () => { if (state.ptt.enabled) pttSignal('bye').catch(() => {}); });

/* ---------- Reports & Broadcast ---------- */
async function loadReports() {
  $('#rptPeriod').value = new Date().toISOString().slice(0, 10);
  const { reports } = await api('reports');
  $('#reportList').innerHTML = reports.slice(0, 8).map((r) => `<div class="hud-item"><div style="flex:1"><b>${esc(r.title)}</b><small>${esc(r.created_by)} · ${fmt(r.created_at)} ${r.emailed ? '· Terkirim via email' : ''}</small></div><button class="btn btn-sm" onclick='showReport(${JSON.stringify(r.content).replace(/'/g, "&#39;")})'>Buka</button></div>`).join('') || '<div class="empty">Belum ada laporan.</div>';
}
window.showReport = (content) => { $('#reportPreview').innerHTML = `<div class="eyebrow" style="margin-bottom:8px">Pratinjau SITREP</div><div class="report-paper">${esc(content)}</div>`; };
$('#btnGenReport').onclick = async () => {
  try {
    const { report } = await api('reports/generate', { method: 'POST', body: JSON.stringify({ region: $('#rptRegion').value, period: $('#rptPeriod').value }) });
    showReport(report.content); toast('SITREP berhasil dibuat.', 'ok'); loadReports();
  } catch (e) { toast(e.message, 'err'); }
};
$('#btnPrintReport').onclick = () => {
  const el = $('#reportPreview .report-paper');
  if (!el) return toast('Buat SITREP terlebih dahulu.', 'err');
  const w = window.open('', '_blank'); w.document.write(`<title>SITREP — Media Survaillence Center</title><body style="font-family:monospace;white-space:pre-wrap;padding:32px">${esc(el.textContent)}</body>`); w.print();
};
$('#btnBroadcast').onclick = async () => {
  try {
    const r = await api('notifications/broadcast', { method: 'POST', body: JSON.stringify({ title: $('#bcTitle').value, severity: $('#bcSeverity').value, region: $('#bcRegion').value, body: $('#bcBody').value }) });
    toast(`Siaran regional aktif${r.delivered.length ? ` · terkirim ke ${r.delivered.join(', ')}` : ' · kanal internal'}`, 'ok');
    $('#bcTitle').value = ''; $('#bcBody').value = ''; loadComms();
  } catch (e) { toast(e.message, 'err'); }
};

/* ---------- REAL-TIME NATIONAL NEWS ---------- */
async function loadNews() {
  const p = new URLSearchParams({ q: $('#newsQ').value, category: $('#newsCat').value, source: $('#newsSource').value });
  const { news, total, categories, sources } = await api(`news?${p}`);
  const catSel = $('#newsCat'), srcSel = $('#newsSource');
  const keepCat = catSel.value, keepSrc = srcSel.value;
  catSel.innerHTML = '<option value="all">Semua Kategori</option>' + categories.map((c) => `<option>${esc(c)}</option>`).join('');
  srcSel.innerHTML = '<option value="all">Semua Sumber</option>' + sources.map((s) => `<option>${esc(s)}</option>`).join('');
  catSel.value = keepCat; srcSel.value = keepSrc;
  $('#newsStats').innerHTML = `<div class="kpi"><div class="k-label">Artikel Tersimpan</div><div class="k-val mono">${total}</div><div class="k-note">RSS langsung tanpa API key</div></div>
    <div class="kpi"><div class="k-label">Sumber Aktif</div><div class="k-val mono">${sources.length}</div><div class="k-note">${esc(sources.slice(0, 3).join(' · '))}</div></div>
    <div class="kpi"><div class="k-label">Kategori</div><div class="k-val mono">${categories.length}</div><div class="k-note">Termasuk keyword &amp; pencarian</div></div>`;
  const groups = groupByKey(news, 'category');
  $('#newsGroups').innerHTML = [...groups.entries()].map(([cat, rows]) => `<div class="card" style="margin-bottom:16px"><div class="card-title"><h3>${esc(cat)}</h3><span class="eyebrow">${rows.length} ARTIKEL</span></div>
    <div class="news-grid">${rows.map((a) => `<article class="news-card">
      <div class="news-meta"><span class="gold-text">${esc(a.source)}</span><span>${fmt(a.published_at)} · ${esc(a.region)}</span></div>
      <h4><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.title)}</a></h4>
      <p>${esc(a.summary || 'Buka tautan untuk membaca selengkapnya.')}</p>
      <div class="news-actions"><a class="btn btn-sm" href="${esc(a.url)}" target="_blank" rel="noopener">↗ Baca Sumber</a>
        ${state.user.role !== 'viewer' ? `<button class="btn btn-sm btn-gold" onclick="promoteNews('${esc(a.id)}')">+ Jadikan Insiden</button>` : ''}</div>
    </article>`).join('')}</div></div>`).join('') || '<div class="card"><div class="empty">Belum ada berita. Klik Perbarui Berita.</div></div>';
}
['newsQ', 'newsCat', 'newsSource'].forEach((id) => { $(`#${id}`).addEventListener('input', () => loadNews().catch((e) => toast(e.message, 'err'))); });
$('#btnRefreshNews').onclick = async () => {
  const btn = $('#btnRefreshNews'); btn.disabled = true; btn.textContent = '⏳ Memuat RSS…';
  try { const r = await api('news/refresh', { method: 'POST', body: '{}' }); toast(`${r.scanned} artikel dipindai, ${r.added} berita baru ditambahkan.`, 'ok'); await loadNews(); }
  catch (e) { toast(e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = '↻ Perbarui Berita'; }
};
$('#btnNewsSearch').onclick = async () => {
  const keyword = $('#newsQ').value.trim();
  if (!keyword) return toast('Masukkan keyword pencarian berita terlebih dahulu.', 'err');
  try {
    const r = await api('news/search', { method: 'POST', body: JSON.stringify({ keyword, pushToIncidents: true }) });
    toast(`Pencarian "${keyword}": ${r.scanned} artikel, ${r.added} baru, ${r.incidentsAdded || 0} masuk antrean insiden.`, 'ok');
    await loadNews();
  } catch (e) { toast(e.message, 'err'); }
};
window.promoteNews = async (id) => {
  try { const r = await api(`news/promote/${id}`, { method: 'POST', body: '{}' }); toast(`Berita masuk Verification Queue sebagai ${r.code} (${r.severity}).`, 'ok'); }
  catch (e) { toast(e.message, 'err'); }
};

/* ---------- DAILY LOG BOOK ---------- */
async function loadLogs() {
  const p = new URLSearchParams({ q: $('#logQ').value, date: $('#logDate').value, category: $('#logCat').value, status: $('#logStatus').value });
  const { logs } = await api(`logs?${p}`);
  state.data.logs = logs;
  const groups = groupByKey(logs, 'entry_date');
  $('#logGroups').innerHTML = [...groups.entries()].map(([date, rows]) => `<div class="card" style="margin-bottom:16px"><div class="card-title"><h3>${esc(date)}</h3><span class="eyebrow">${rows.length} ENTRI</span></div>
    <div class="log-list">${rows.map((l) => `<div class="log-entry">
      <div class="log-head"><span class="mono gold-text">${esc(l.code)}</span><span class="mono muted">${esc(l.time_wib)} WIB</span>${pill(l.severity)}<span class="pill">${esc(l.category)}</span>${pill(l.status, l.status === 'selesai' ? 'confirmed' : l.status === 'tindak_lanjut' ? 'HIGH' : 'MEDIUM')}</div>
      <h4>${esc(l.title)}</h4>
      ${l.description ? `<p>${esc(l.description)}</p>` : ''}
      <div class="log-foot"><span>Oleh <b>${esc(l.operator_name)}</b> · ${esc(l.region)}${l.location ? ` · ${esc(l.location)}` : ''}${l.incident_id ? ` · Insiden <b>${esc(l.incident_id)}</b>` : ''}</span>
        ${l.actions_taken ? `<span>Tindakan: ${esc(l.actions_taken)}</span>` : ''}
        <span class="log-actions">${state.user.role !== 'viewer' ? `<button class="btn btn-sm" onclick="editLog('${esc(l.id)}')">Edit</button>` : ''}
          ${(state.user.role === 'admin' || l.operator_name === state.user.name) ? `<button class="btn btn-danger btn-sm" onclick="deleteLog('${esc(l.id)}')">Hapus</button>` : ''}</span></div>
    </div>`).join('')}</div></div>`).join('') || '<div class="card"><div class="empty">Belum ada entri log book untuk filter ini.</div></div>';
}
['logQ', 'logDate', 'logCat', 'logStatus'].forEach((id) => { $(`#${id}`).addEventListener('input', () => loadLogs().catch((e) => toast(e.message, 'err'))); });
function openLogModal(entry = null) {
  const l = entry || {};
  const m = modal(`<h3>${entry ? 'Edit Entri Log Book' : 'Entri Baru — Daily Log Book'}</h3>
    <label class="field"><span>Judul Kegiatan / Kejadian</span><input class="input" id="lgTitle" value="${esc(l.title || '')}" placeholder="mis. Verifikasi gempa BMKG & pengecekan CCTV terdekat"></label>
    <label class="field"><span>Deskripsi / Catatan</span><textarea class="textarea" id="lgDesc" rows="3">${esc(l.description || '')}</textarea></label>
    <div class="form-grid">
      <label class="field"><span>Tanggal</span><input class="input" id="lgDate" type="date" value="${esc(l.entry_date || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()))}"></label>
      <label class="field"><span>Jam (WIB)</span><input class="input" id="lgTime" value="${esc(l.time_wib || new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()))}"></label>
      <label class="field"><span>Kategori</span><select class="select" id="lgCat">${['insiden', 'verifikasi', 'cctv', 'sensor', 'siaran', 'operasional'].map((c) => `<option ${l.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      <label class="field"><span>Keparahan</span><select class="select" id="lgSev">${['LOW', 'MEDIUM', 'HIGH', 'EXTREME', 'CRITICAL'].map((s) => `<option ${l.severity === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <label class="field"><span>Status</span><select class="select" id="lgStatus"><option value="selesai" ${l.status === 'selesai' ? 'selected' : ''}>Selesai</option><option value="berjalan" ${l.status === 'berjalan' ? 'selected' : ''}>Berjalan</option><option value="tindak_lanjut" ${l.status === 'tindak_lanjut' ? 'selected' : ''}>Tindak Lanjut</option></select></label>
      <label class="field"><span>Wilayah</span><input class="input" id="lgRegion" value="${esc(l.region || state.user.region || 'Nasional')}"></label>
      <label class="field"><span>Lokasi / Koordinat</span><input class="input" id="lgLoc" value="${esc(l.location || '')}"></label>
      <label class="field"><span>Kode Insiden Terkait</span><input class="input" id="lgInc" value="${esc(l.incident_id || '')}" placeholder="MSC-26xxxx"></label>
    </div>
    <label class="field"><span>Tindakan / Follow-up</span><input class="input" id="lgActions" value="${esc(l.actions_taken || '')}" placeholder="mis. Notifikasi security officer & pantau CCTV"></label>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">Batal</button><button class="btn btn-gold" id="lgSave">${entry ? 'Simpan Perubahan' : 'Simpan Entri'}</button></div>`);
  $('#lgSave', m).onclick = async () => {
    const body = {
      title: $('#lgTitle').value, description: $('#lgDesc').value, entry_date: $('#lgDate').value, time_wib: $('#lgTime').value,
      category: $('#lgCat').value, severity: $('#lgSev').value, status: $('#lgStatus').value, region: $('#lgRegion').value,
      location: $('#lgLoc').value, incident_id: $('#lgInc').value, actions_taken: $('#lgActions').value,
    };
    if (!body.title.trim()) return toast('Judul entri wajib diisi.', 'err');
    try {
      if (entry) await api(`logs/${entry.id}`, { method: 'PUT', body: JSON.stringify(body) });
      else await api('logs', { method: 'POST', body: JSON.stringify(body) });
      closeModal(); toast(entry ? 'Entri log diperbarui.' : 'Entri log book tersimpan & tersinkron.', 'ok'); loadLogs();
    } catch (e) { toast(e.message, 'err'); }
  };
}
$('#btnAddLog').onclick = () => openLogModal();
window.editLog = (id) => { const l = (state.data.logs || []).find((x) => x.id === id); if (l) openLogModal(l); };
window.deleteLog = async (id) => {
  if (!confirm('Hapus entri log book ini?')) return;
  try { await api(`logs/${id}`, { method: 'DELETE' }); toast('Entri dihapus.', 'ok'); loadLogs(); }
  catch (e) { toast(e.message, 'err'); }
};
window.createLogFromIncident = async (incId) => {
  try { const r = await api(`logs/from-incident/${incId}`, { method: 'POST', body: '{}' }); toast(`Entri ${r.code} dibuat dari insiden.`, 'ok'); }
  catch (e) { toast(e.message, 'err'); }
};
$('#btnExportLogs').onclick = () => {
  const rows = state.data.logs || [];
  const head = ['Kode', 'Tanggal', 'Jam WIB', 'Kategori', 'Keparahan', 'Status', 'Judul', 'Deskripsi', 'Operator', 'Wilayah', 'Lokasi', 'Insiden', 'Tindakan'];
  const csv = [head, ...rows.map((l) => [l.code, l.entry_date, l.time_wib, l.category, l.severity, l.status, l.title, l.description, l.operator_name, l.region, l.location, l.incident_id, l.actions_taken])]
    .map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `daily-logbook-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
};
$('#btnPrintLogs').onclick = () => {
  const rows = state.data.logs || [];
  const w = window.open('', '_blank');
  w.document.write(`<title>Daily Log Book — Media Survaillence Center</title><body style="font-family:monospace;padding:28px"><h2>DAILY LOG BOOK — MEDIA SURVAILLENCE CENTER</h2><p>Dicetak ${fmt(new Date())} · ${rows.length} entri</p><pre>${esc(rows.map((l) => `[${l.entry_date} ${l.time_wib} WIB] ${l.code} ${l.severity}/${l.status} — ${l.title}\n  ${l.description}\n  Operator: ${l.operator_name} | ${l.region} | Insiden: ${l.incident_id || '-'} | Tindakan: ${l.actions_taken || '-'}`).join('\n\n'))}</pre></body>`);
  w.print();
};

/* ---------- Admin ---------- */
async function loadAdmin() {
  if (state.user.role !== 'admin') return toast('Akses khusus administrator.', 'err');
  const [{ users }, { settings }, { logs }] = await Promise.all([api('admin/users'), api('admin/settings'), api('admin/audit')]);
  $('#userCount').textContent = `${users.length} AKUN`;
  $('#adminUsers').innerHTML = `<table><thead><tr><th>Nama</th><th>Email</th><th>Role</th><th>Wilayah</th><th>Status</th><th>Dibuat</th><th>Aksi</th></tr></thead><tbody>` +
    users.map((u) => `<tr><td><b>${esc(u.name)}</b>${u.id === state.user.id ? ' <span class="eyebrow">(ANDA)</span>' : ''}</td><td>${esc(u.email)}</td>
      <td>${pill(u.role.toUpperCase(), u.role === 'admin' ? 'HIGH' : 'LOW')}</td><td>${esc(u.region)}</td><td>${pill(u.status, u.status === 'active' ? 'confirmed' : 'rejected')}</td>
      <td class="mono muted">${fmt(u.created_at)}</td><td style="white-space:nowrap">
        <button class="btn btn-sm" onclick="editUser('${esc(u.id)}')">Edit</button>
        ${u.id === state.user.id ? '' : `<button class="btn btn-danger btn-sm" onclick="deleteUser('${esc(u.id)}','${esc(u.name)}')">Hapus</button>`}
      </td></tr>`).join('') + '</tbody></table>';
  state.data.users = users; state.data.settings = settings;
  $('#setCode').value = settings.access_code || '0866';
  $('#setOrg').value = settings.org_name || '';
  $('#setDesc').value = settings.description || '';
  $('#setBroadcast').value = settings.broadcast_enabled || 'true';
  $('#setFirms').value = settings.nasa_firms_key || '';
  $('#setAiUrl').value = settings.ai_endpoint || '';
  $('#setAiModel').value = settings.ai_model || '';
  $('#setTgToken').value = settings.telegram_bot_token || '';
  $('#setTgChat').value = settings.telegram_chat_id || '';
  $('#setWaUrl').value = settings.whatsapp_api_url || '';
  $('#setSmtpUrl').value = settings.smtp_api_url || '';
  $('#setSensorUrl').value = settings.sensor_api_url || '';
  $('#auditLog').innerHTML = logs.length ? `<table><thead><tr><th>Waktu</th><th>Aktor</th><th>Aksi</th><th>Detail</th></tr></thead><tbody>` +
    logs.map((l) => `<tr><td class="mono muted">${fmt(l.created_at)}</td><td>${esc(l.user_name)}</td><td class="gold-text">${esc(l.action)}</td><td style="font-size:11px">${esc(l.details)}</td></tr>`).join('') + '</tbody></table>' : '<div class="empty">Belum ada aktivitas.</div>';
}
window.editUser = (id) => {
  const u = state.data.users.find((x) => x.id === id); if (!u) return;
  const m = modal(`<h3>Edit Akun — ${esc(u.name)}</h3>
    <div class="form-grid">
      <label class="field"><span>Nama</span><input class="input" id="euName" value="${esc(u.name)}"></label>
      <label class="field"><span>Email</span><input class="input" id="euEmail" type="email" value="${esc(u.email)}"></label>
      <label class="field"><span>Role</span><select class="select" id="euRole"><option value="admin">Admin</option><option value="operator">Operator</option><option value="viewer">Viewer</option></select></label>
      <label class="field"><span>Status</span><select class="select" id="euStatus"><option value="active">Aktif</option><option value="suspended">Nonaktif</option></select></label>
      <label class="field"><span>Wilayah</span><input class="input" id="euRegion" value="${esc(u.region)}"></label>
      <label class="field"><span>Telepon</span><input class="input" id="euPhone" value="${esc(u.phone)}"></label>
    </div>
    <label class="field"><span>Kata Sandi Baru (kosongkan jika tidak diubah)</span><input class="input" id="euPass" type="password" placeholder="Minimal 6 karakter"></label>
    <div class="modal-actions"><button class="btn btn-ghost" onclick="closeModal()">Batal</button><button class="btn btn-gold" id="euSave">Simpan Perubahan</button></div>`);
  $('#euRole', m).value = u.role; $('#euStatus', m).value = u.status;
  $('#euSave', m).onclick = async () => {
    try {
      await api(`admin/users/${u.id}`, { method: 'PUT', body: JSON.stringify({ name: $('#euName').value, email: $('#euEmail').value, role: $('#euRole').value, status: $('#euStatus').value, region: $('#euRegion').value, phone: $('#euPhone').value, password: $('#euPass').value || undefined }) });
      closeModal(); toast('Akun berhasil diperbarui.', 'ok'); loadAdmin();
    } catch (e) { toast(e.message, 'err'); }
  };
};
window.deleteUser = async (id, name) => {
  if (!confirm(`Hapus akun "${name}" secara permanen? Sesi mereka akan langsung berakhir.`)) return;
  try { await api(`admin/users/${id}`, { method: 'DELETE' }); toast(`Akun ${name} dihapus.`, 'ok'); loadAdmin(); }
  catch (e) { toast(e.message, 'err'); }
};
$('#btnSaveSettings').onclick = async () => {
  try {
    await api('admin/settings', { method: 'PUT', body: JSON.stringify({
      access_code: $('#setCode').value, org_name: $('#setOrg').value, description: $('#setDesc').value,
      broadcast_enabled: $('#setBroadcast').value, nasa_firms_key: $('#setFirms').value,
      ai_endpoint: $('#setAiUrl').value, ai_model: $('#setAiModel').value,
      telegram_bot_token: $('#setTgToken').value, telegram_chat_id: $('#setTgChat').value,
      whatsapp_api_url: $('#setWaUrl').value, smtp_api_url: $('#setSmtpUrl').value, sensor_api_url: $('#setSensorUrl').value,
    }) });
    toast('Pengaturan tersimpan & langsung berlaku.', 'ok'); loadAdmin();
  } catch (e) { toast(e.message, 'err'); }
};

/* ---------- Public Live Preview ---------- */
let pubHls = null;
function attachHls(video, url) {
  if (pubHls) { pubHls.destroy(); pubHls = null; }
  if (window.Hls && Hls.isSupported()) {
    pubHls = new Hls({ lowLatencyMode: false, enableWorker: true });
    pubHls.loadSource(url); pubHls.attachMedia(video);
    pubHls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    pubHls.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) video.pause(); });
  } else { video.src = url; video.play().catch(() => {}); }
}
function renderPubCamList(cameras) {
  const q = state.camQuery.trim().toLowerCase();
  const filtered = cameras.filter((c) => (state.pubCamRegion === 'all' || (c.group_name || c.region) === state.pubCamRegion) &&
    (!q || `${c.name} ${c.region} ${c.source_name || ''}`.toLowerCase().includes(q)));
  const byGroup = groupByKey(filtered, 'group_name');
  let html = '';
  for (const [g, rows] of byGroup) {
    html += `<div class="cam-group"><div class="cam-group-head">${esc(g.replace(/^trafik\.live · /, ''))} <span>${rows.length} kamera</span></div>`;
    for (const [src, list] of groupByKey(rows, 'source_name')) {
      html += `<div class="cam-subhead">${esc(src)} <span>${list.length}</span></div><div class="cam-list">${renderCamTiles(list, state.data.pubCurrentCam)}</div>`;
    }
    html += '</div>';
  }
  $('#pubCamList').innerHTML = html || '<div class="empty">Belum ada kamera publik di wilayah ini.</div>';
}
async function loadPublicPreview() {
  try {
    const d = await api('public/overview');
    $('#pubTicker').textContent = (d.ticker.length ? d.ticker.join('   ◆   ') : 'Belum ada peringatan HIGH ke atas. Sistem memantau seluruh Indonesia.') + '   ◆   ';
    $('#pubKpis').innerHTML = [
      ['Total Insiden', d.stats.total], ['Ancaman HIGH+', d.stats.highPlus],
      ['Antrean Verifikasi', d.stats.pending], ['Hotspot / Kebakaran', d.stats.fires],
      ['CCTV Live trafik.live', `${d.cameras.length}/${d.catalogTotal}`], ['Berita Nasional', d.stats.news],
    ].map(([l, v]) => `<div class="kpi"><div class="k-label">${l}</div><div class="k-val mono">${v}</div><div class="k-note">Diperbarui ${fmt(d.time)}</div></div>`).join('');
    $('#pubIncidents').innerHTML = d.incidents.length ? `<table><thead><tr><th>Kode</th><th>Waktu</th><th>Judul</th><th>Kategori</th><th>Keparahan</th><th>Wilayah</th><th>Sumber</th></tr></thead><tbody>` +
      d.incidents.slice(0, 12).map((i) => `<tr><td class="mono gold-text">${esc(i.code)}</td><td class="mono muted">${fmt(i.occurred_at)}</td><td><b>${esc(i.title)}</b></td><td>${catLabel[i.category] || i.category}</td><td>${pill(i.severity)}</td><td>${esc(i.region)}</td><td class="muted" style="font-size:10px">${esc(i.source)}</td></tr>`).join('') + '</tbody></table>'
      : '<div class="empty">Belum ada insiden.</div>';
    $('#pubNews').innerHTML = (d.news || []).slice(0, 8).map((a) => `<article class="news-card">
      <div class="news-meta"><span class="gold-text">${esc(a.source)}</span><span>${fmt(a.published_at)} · ${esc(a.region)}</span></div>
      <h4><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.title)}</a></h4>
      <p>${esc(a.summary || '')}</p></article>`).join('') || '<div class="empty">Memuat berita nasional real-time…</div>';
    $('#pubCamCatalog').textContent = `${d.catalogTotal || d.cameras.length} TITIK KATALOG · ${d.cameras.length} LIVE`;

    state.pubMap = initMap('pubMap', [-6.2, 106.85], 5);
    state.pubMap.eachLayer((l) => { if (l.msc) state.pubMap.removeLayer(l); });
    for (const i of d.incidents) {
      if (!Number.isFinite(i.lat) || !Number.isFinite(i.lng)) continue;
      const color = sevColor[i.severity] || '#e3b04b';
      const m = L.circleMarker([i.lat, i.lng], { radius: 5 + (sevRank[i.severity] || 1), color, fillColor: color, fillOpacity: .35, weight: 1.5 });
      m.msc = true;
      m.bindPopup(`<b>${esc(i.code)} · ${esc(i.severity)}</b><br>${esc(i.title)}<br><span style="color:#aaa">${esc(i.region)} · ${esc(i.source)}</span>`).addTo(state.pubMap);
    }
    for (const a of d.assets) {
      const m = L.circleMarker([a.lat, a.lng], { radius: 5, color: '#fff', fillColor: '#c9a24b', fillOpacity: 1, weight: 2 });
      m.msc = true; m.bindPopup(`<b>${esc(a.name)}</b><br>${esc(a.type)} · ${esc(a.region)}`).addTo(state.pubMap);
    }
    for (const c of (d.cameras || []).slice(0, 120)) {
      if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) continue;
      const m = L.circleMarker([c.lat, c.lng], { radius: 3.5, color: '#5eead4', fillColor: '#5eead4', fillOpacity: .9, weight: 1 });
      m.msc = true;
      m.bindPopup(`<b><i class="rec-dot"></i> ${esc(c.name)}</b><br>${esc(c.group_name || c.region)}<br><button class="btn btn-sm" onclick="playPubCam('${esc(c.id)}')">Tonton CCTV</button>`).addTo(state.pubMap);
    }
    setTimeout(() => state.pubMap.invalidateSize(), 100);

    const liveCams = d.cameras.filter((c) => c.url && c.type === 'hls');
    state.data.pubCams = liveCams;
    renderRegionTabs(groupByKey(liveCams, 'group_name'), $('#pubRegionTabs'), state.pubCamRegion, (reg) => { state.pubCamRegion = reg; renderPubCamList(liveCams); });
    renderPubCamList(liveCams);
    if (liveCams.length && !state.data.pubCurrentCam) playPubCam(liveCams[0].id);
    else if (!liveCams.length) $('#pubVideo').style.display = 'none';
  } catch (e) { console.warn('Public preview', e); }
}
window.playPubCam = (id) => {
  const c = (state.data.pubCams || []).find((x) => x.id === id);
  if (!c) return;
  state.data.pubCurrentCam = c.id;
  $$('#pubCamList .cam-tile').forEach((b) => b.classList.toggle('active', b.dataset.camId === c.id));
  attachHls($('#pubVideo'), c.url);
};
$('#pubLoginBtn').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });

/* ---------- Boot ---------- */
async function boot() {
  try {
    const info = await api('public/info');
    document.title = `${info.name} — ${info.tagline}`;
    $('#heroDesc').textContent = info.description;
  } catch {}
  loadPublicPreview();
  if (state.token) {
    try { const r = await api('auth/me'); enterApp(r.user, state.token); return; } catch { state.token = ''; localStorage.removeItem('msc_token'); }
  }
  setAuthMode('login');
}
boot();
