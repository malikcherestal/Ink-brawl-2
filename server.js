// Ink Brawl multiplayer server. Zero dependencies: just `node server.js`.
// Serves public/index.html and relays player state over WebSocket at /ws?room=NAME.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;       // per room (the game has 8 characters)
const MAX_ROOMS = 200;
const MAX_CLIENTS = 400;
const MAX_FRAME = 16 * 1024; // bytes per incoming message
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const rooms = new Map();
let clients = 0;

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const base = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { ...base, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(INDEX);
  } else if (p === '/healthz') {
    res.writeHead(200, { ...base, 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404, { ...base, 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

// ---- minimal RFC 6455 WebSocket ------------------------------------------
function frame(op, buf) {
  const n = buf.length;
  let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, buf]);
}
function send(c, obj) {
  if (!c.sock.writable || c.sock.writableLength > 1e6) return;
  c.sock.write(frame(1, Buffer.from(JSON.stringify(obj))));
}
function closeClient(c, code = 1000) {
  if (c.closed) return;
  const b = Buffer.alloc(2); b.writeUInt16BE(code);
  try { c.sock.write(frame(8, b)); } catch {}
  c.sock.end();
  setTimeout(() => c.sock.destroy(), 1000).unref();
}
function onData(c, d) {
  c.alive = true;
  c.buf = Buffer.concat([c.buf, d]);
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = b[0] & 0x80, op = b[0] & 15, masked = b[1] & 0x80;
    let len = b[1] & 127, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) {
      if (b.length < 10) return;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME)) return closeClient(c, 1009);
      len = Number(big); off = 10;
    }
    if (!masked) return closeClient(c, 1002);
    if (len > MAX_FRAME) return closeClient(c, 1009);
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4);
    const pl = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) pl[i] ^= mask[i & 3];
    c.buf = b.subarray(off + 4 + len);
    if (op === 8) return closeClient(c, 1000);
    if (op === 9) { c.sock.write(frame(10, pl)); continue; }
    if (op === 10) continue;
    if (op === 1) c.frag = [pl];
    else if (op === 0 && c.frag) c.frag.push(pl);
    else continue;
    if (c.frag.reduce((a, x) => a + x.length, 0) > MAX_FRAME) return closeClient(c, 1009);
    if (fin) { const m = Buffer.concat(c.frag).toString('utf8'); c.frag = null; handle(c, m); }
  }
}

// ---- game protocol --------------------------------------------------------
const INTS = ['c', 'f', 'd', 'ms'];
const NUMS = ['x', 'y', 'a', 'gs', 'rt'];
function clean(p) {
  if (!p || typeof p !== 'object') return null;
  const o = {};
  for (const k of NUMS) if (k in p && Number.isFinite(p[k])) o[k] = p[k];
  for (const k of INTS) if (k in p && Number.isInteger(p[k])) o[k] = p[k];
  if ('c' in o) o.c = ((o.c % 8) + 8) % 8;
  if (typeof p.t === 'string' && p.t.length <= 3000 && /^[0-9a-z]*$/.test(p.t)) o.t = p.t;
  if (typeof p.m === 'string') o.m = p.m.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
  return o;
}
function broadcast(room, from, obj) {
  for (const c of room.members) if (c !== from) send(c, obj);
}
function handle(c, text) {
  const now = Date.now();
  c.tokens = Math.min(80, c.tokens + (now - c.last) * 0.04); c.last = now; // 40 msgs/s, burst 80
  if (c.tokens < 1) return;
  c.tokens -= 1;
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (!m || typeof m !== 'object') return;
  if (m.t === 'ping') return send(c, { t: 'pong', c: m.c, s: Date.now() });
  if (m.t === 'p') {
    const p = clean(m.p);
    if (!p || !Object.keys(p).length) return;
    Object.assign(c.pres, p);
    broadcast(c.room, c, { t: 'u', id: c.id, p });
  }
}
function leave(c) {
  if (c.closed) return;
  c.closed = true; clients--;
  const room = c.room;
  if (!room) return;
  room.members.delete(c);
  broadcast(room, c, { t: 'l', id: c.id });
  if (!room.members.size) rooms.delete(room.name);
}

server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, 'http://x');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    sock.destroy(); return;
  }
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key + GUID).digest('base64') + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { sock, buf: Buffer.alloc(0), frag: null, alive: true, closed: false, tokens: 80, last: Date.now(),
    id: crypto.randomBytes(4).toString('hex'), pres: {}, room: null };
  sock.on('data', d => onData(c, d));
  sock.on('close', () => leave(c));
  sock.on('error', () => sock.destroy());
  clients++;
  let name = (url.searchParams.get('room') || 'main').toLowerCase();
  if (!/^[a-z0-9_-]{1,24}$/.test(name)) name = 'main';
  let room = rooms.get(name);
  if (!room && (rooms.size >= MAX_ROOMS || clients > MAX_CLIENTS)) { send(c, { t: 'full' }); closeClient(c, 1013); return; }
  if (!room) { room = { name, members: new Set() }; rooms.set(name, room); }
  if (room.members.size >= MAX_PLAYERS) { send(c, { t: 'full' }); closeClient(c, 1013); return; }
  c.room = room;
  send(c, { t: 'init', id: c.id, s: Date.now(), peers: [...room.members].map(o => ({ id: o.id, p: o.pres })) });
  broadcast(room, c, { t: 'j', id: c.id, p: {} });
  room.members.add(c);
});

// keep proxies from idling connections out, and drop dead sockets
setInterval(() => {
  for (const room of rooms.values()) for (const c of room.members) {
    if (!c.alive) { c.sock.destroy(); continue; }
    c.alive = false;
    try { c.sock.write(frame(9, Buffer.alloc(0))); } catch {}
  }
}, 25000).unref();

server.listen(PORT, () => console.log('Ink Brawl running on port ' + PORT));
