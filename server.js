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
const TIERS = process.env.TIERS_JSON ? JSON.parse(process.env.TIERS_JSON) : [
  { min: 1, effect: 'petals' }, { min: 10, effect: 'boost' }, { min: 20, effect: 'hand' },
  { min: 50, effect: 'bombs' }, { min: 100, effect: 'moon' }, { min: 300, effect: 'king' }
];
const BY_NAME = { Rose: 'petals' };

/* ---- muat game dari potongan part-1.bin, part-2.bin, ... (supaya muat diunggah lewat browser) ---- */
const parts = fs.readdirSync(__dirname).filter((f) => /^part-\d+\.bin$/.test(f))
  .sort((a, b) => parseInt(a.slice(5)) - parseInt(b.slice(5)));
let GAME = null, GAME_GZ = null;
if (parts.length) {
  GAME = Buffer.concat(parts.map((f) => fs.readFileSync(path.join(__dirname, f))));
  GAME_GZ = zlib.gzipSync(GAME, { level: 6 });
  console.log('[server] game dimuat dari ' + parts.length + ' potongan (' + Math.round(GAME.length / 1e6) + ' MB, gzip ' + Math.round(GAME_GZ.length / 1e6) + ' MB)');
} else console.log('[server] PERINGATAN: file part-*.bin tidak ditemukan');

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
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
  conn.on(EV.GIFT || 'gift', (d) => {
    const det = d.giftDetails || {};
    const gType = det.giftType != null ? det.giftType : d.giftType;
    const repeatEnd = d.repeatEnd != null ? !!d.repeatEnd : true;
    if (gType === 1 && !repeatEnd) return;
    const each = det.diamondCount != null ? det.diamondCount : d.diamondCount || 0;
    const u = d.user || {};
    fire(u.nickname || u.uniqueId || d.nickname || d.uniqueId || 'Penonton', det.giftName || d.giftName || 'Gift', each, d.repeatCount || 1);
  });
  const start = () => conn.connect()
    .then(() => console.log('[server] tersambung ke live @' + USER))
    .catch((e) => { console.log('[server] gagal sambung: ' + (e && e.message ? e.message : e) + ' (pastikan sedang LIVE). Ulangi 15 dtk'); setTimeout(start, 15000); });
  conn.on(EV.DISCONNECTED || 'disconnected', () => { console.log('[server] terputus, sambung ulang...'); setTimeout(start, 8000); });
  start();
}
