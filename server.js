/* Server online: menyajikan game + menerima gift TikTok LIVE + mengirim efek ke game lewat WebSocket.
   Variabel lingkungan (diisi di dashboard hosting):
     TIKTOK_USERNAME  username TikTok tanpa @   (kosong = mode DEMO dengan gift palsu)
     EULER_API_KEY    opsional, bila library meminta kunci
   Mengatur efek: ubah TIERS / BY_NAME di bawah, atau isi env TIERS_JSON. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const USER = (process.env.TIKTOK_USERNAME || '').replace(/^@/, '').trim();
/* Efek per jumlah koin (total koin = harga gift x jumlah):
     1-9     bombs  hujan bom, kena bom = karakter MATI
     10-19   hand   tangan dorong MUNDUR
     20-49   handf  tangan raksasa dorong MAJU
     50-99   rocks  batu berdatangan dari depan 20 detik
     100-299 moon   gravitasi bulan + gempa
     300+    king   SEMUA efek berurutan */
const TIERS = process.env.TIERS_JSON ? JSON.parse(process.env.TIERS_JSON) : [
  { min: 1, effect: 'bombs' }, { min: 10, effect: 'hand' }, { min: 20, effect: 'handf' },
  { min: 50, effect: 'rocks' }, { min: 100, effect: 'moon' }, { min: 300, effect: 'king' }
];
const BY_NAME = {};   /* kosong: efek ditentukan murni oleh jumlah koin (dulu Rose selalu 'petals') */

/* ---- muat game dari potongan part-1.bin, part-2.bin, ... (supaya muat diunggah lewat browser) ---- */
const parts = fs.readdirSync(__dirname).filter((f) => /^part-\d+\.bin$/.test(f))
  .sort((a, b) => parseInt(a.slice(5)) - parseInt(b.slice(5)));
let GAME = null, GAME_GZ = null;
if (parts.length) {
  GAME = Buffer.concat(parts.map((f) => fs.readFileSync(path.join(__dirname, f))));
  GAME_GZ = zlib.gzipSync(GAME, { level: 6 });
  console.log('[server] game dimuat dari ' + parts.length + ' potongan (' + Math.round(GAME.length / 1e6) + ' MB, gzip ' + Math.round(GAME_GZ.length / 1e6) + ' MB)');
} else console.log('[server] PERINGATAN: file part-*.bin tidak ditemukan');

const STATE = { live: false, lastGift: null, giftEvents: 0, lastError: null };
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ gamesConnected: wss.clients.size, liveConnected: STATE.live, username: USER || '(demo)', giftEvents: STATE.giftEvents, lastGift: STATE.lastGift, lastError: STATE.lastError }, null, 2));
  }
  if (url === '/fx') {              /* uji tanpa TikTok: /fx?effect=hand */
    const q = new URL(req.url, 'http://x').searchParams;
    const key = process.env.FX_KEY;
    if (key && q.get('key') !== key) { res.writeHead(403); return res.end('kunci salah'); }
    const effect = q.get('effect') || 'petals';
    broadcast({ type: 'fx', effect, user: q.get('user') || 'Tes', gift: 'Tes', diamonds: parseInt(q.get('coin') || '50', 10), count: 1 });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('efek ' + effect + ' dikirim ke ' + wss.clients.size + ' game');
  }
  if (url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/') {
    if (!GAME) { res.writeHead(500); return res.end('game tidak ditemukan'); }
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const body = gz ? GAME_GZ : GAME;
    const h = { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-cache' };
    if (gz) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h);
    return res.end(body);
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  console.log('[server] game tersambung (' + wss.clients.size + ')');
  ws.isAlive = true; ws.on('pong', () => (ws.isAlive = true));
});
/* ping berkala menjaga koneksi tetap hidup di balik proxy hosting */
setInterval(() => { for (const c of wss.clients) { if (!c.isAlive) { c.terminate(); continue } c.isAlive = false; try { c.ping() } catch (e) {} } }, 25000);

function broadcast(obj) { const s = JSON.stringify(obj); for (const c of wss.clients) if (c.readyState === 1) c.send(s); }
function pickEffect(name, diamonds) {
  for (const k of Object.keys(BY_NAME)) if (k.toLowerCase() === String(name || '').toLowerCase()) return BY_NAME[k];
  let eff = null;
  for (const t of TIERS.slice().sort((a, b) => a.min - b.min)) if (diamonds >= t.min) eff = t.effect;
  return eff;
}
function fire(user, gift, each, count) {
  const diamonds = each * count, effect = pickEffect(gift, diamonds);
  console.log('[gift] ' + user + ' -> ' + gift + ' x' + count + ' (' + diamonds + ' koin) => ' + (effect || '-'));
  STATE.lastGift = { user, gift, diamonds, count, effect: effect || null, at: new Date().toISOString() };
  if (effect) broadcast({ type: 'fx', effect, user, gift, diamonds, count });
}

server.listen(PORT, '0.0.0.0', () => console.log('[server] jalan di port ' + PORT));

if (!USER) {
  const list = [1, 5, 10, 20, 30, 50, 100, 300]; let i = 0;
  console.log('[DEMO] TIKTOK_USERNAME kosong -> mengirim gift palsu tiap 8 detik (hanya jika ada game terbuka)');
  setInterval(() => { if (wss.clients.size) fire('PenontonDemo', 'GiftDemo', list[i++ % list.length], 1) }, 8000);
} else {
  const lib = require('tiktok-live-connector');
  const Conn = lib.TikTokLiveConnection || lib.WebcastPushConnection;
  const EV = lib.WebcastEvent || { GIFT: 'gift', DISCONNECTED: 'disconnected' };
  const opts = process.env.EULER_API_KEY ? { signApiKey: process.env.EULER_API_KEY } : {};
  const conn = new Conn(USER, opts);
  /* gift beruntun (mis. Mawar): TikTok mengirim beberapa event; hitungan akhir ditandai repeatEnd.
     Bila repeatEnd tak pernah datang, kita tembakkan efek setelah 3,5 dtk tanpa tambahan. */
  const streaks = new Map();
  const CATALOG = new Map();                       /* id gift -> {name, diamonds}, bila library menyediakannya */
  const num = (v) => (typeof v === 'bigint' ? Number(v) : v);
  /* cari nilai di dalam objek bersarang (tahan terhadap perbedaan versi library) */
  const find = (o, keys, kind, depth) => {
    depth = depth || 0;
    if (!o || typeof o !== 'object' || depth > 4) return undefined;
    for (const k of keys) {
      if (!(k in o)) continue;
      const v = num(o[k]);
      if (kind === 'str' && typeof v === 'string' && v) return v;
      if (kind === 'pos' && typeof v === 'number' && v > 0) return v;
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === 'user' || k === 'toUser') continue;
      if (v && typeof v === 'object') { const r = find(v, keys, kind, depth + 1); if (r !== undefined) return r; }
    }
    return undefined;
  };
  const loadCatalog = async () => {
    try {
      const fn = conn.fetchAvailableGifts || conn.getAvailableGifts;
      if (!fn) return console.log('[server] katalog gift: tidak tersedia di library ini');
      const res = await fn.call(conn);
      const arr = Array.isArray(res) ? res : (res && (res.gifts || res.data || res.gift_list)) || [];
      for (const g of arr) {
        const id = g.id != null ? g.id : g.giftId;
        const dc = g.diamond_count != null ? g.diamond_count : g.diamondCount;
        if (id != null) CATALOG.set(String(id), { name: g.name || g.giftName, diamonds: Number(dc) || 0 });
      }
      console.log('[server] katalog gift dimuat: ' + CATALOG.size + ' gift');
    } catch (e) { console.log('[server] katalog gift gagal: ' + (e && e.message ? e.message : e)); }
  };
  let jsonLogged = 0;
  conn.on(EV.GIFT || 'gift', (d) => {
    const det = d.giftDetails || d.gift || {};
    const u = d.user || {};
    const id = d.giftId != null ? d.giftId : det.id != null ? det.id : find(d, ['giftId', 'gift_id'], 'pos');
    const cat = CATALOG.get(String(id)) || {};
    const gType = det.giftType != null ? det.giftType : d.giftType != null ? d.giftType : find(d, ['giftType', 'gift_type'], 'pos');
    const repeatEnd = d.repeatEnd != null ? !!num(d.repeatEnd) : true;
    let each = find(d, ['diamondCount', 'diamond_count', 'diamonds'], 'pos') || cat.diamonds;
    const gift = find(d, ['giftName', 'gift_name'], 'str') || (typeof det.name === 'string' && det.name) || cat.name || 'Gift';
    const user = u.nickname || u.uniqueId || d.nickname || d.uniqueId || 'Penonton';
    const count = Number(num(d.repeatCount)) || 1;
    STATE.giftEvents++;
    console.log('[gift-raw] ' + user + ' | ' + gift + ' | id=' + id + ' | type=' + gType + ' | repeat=' + count + ' | end=' + repeatEnd + ' | koin/buah=' + each);
    if ((!each || gift === 'Gift') && jsonLogged < 3) {       /* bantu diagnosa: cetak bentuk data asli */
      jsonLogged++;
      try { console.log('[gift-json] ' + JSON.stringify(d, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 1500)); } catch (e) {}
    }
    if (!each) { console.log('[gift] koin tidak terbaca, dianggap 1'); each = 1; }
    const key = (u.uniqueId || d.uniqueId || user) + '|' + (id != null ? id : gift);
    if (gType === 1 && !repeatEnd) {
      const old = streaks.get(key); if (old) clearTimeout(old.t);
      streaks.set(key, { t: setTimeout(() => { streaks.delete(key); fire(user, gift, each, count); }, 3500) });
      return;
    }
    const old = streaks.get(key); if (old) { clearTimeout(old.t); streaks.delete(key); }
    fire(user, gift, each, count);
  });
  conn.on('error', (e) => { STATE.lastError = String(e && e.message ? e.message : e); console.log('[server] error library: ' + STATE.lastError); });
  const start = () => conn.connect()
    .then(() => { STATE.live = true; console.log('[server] tersambung ke live @' + USER); loadCatalog(); })
    .catch((e) => { STATE.live = false; STATE.lastError = String(e && e.message ? e.message : e); console.log('[server] gagal sambung: ' + (e && e.message ? e.message : e) + ' (pastikan sedang LIVE). Ulangi 15 dtk'); setTimeout(start, 15000); });
  conn.on(EV.DISCONNECTED || 'disconnected', () => { STATE.live = false; console.log('[server] terputus, sambung ulang...'); setTimeout(start, 8000); });
  start();
}
