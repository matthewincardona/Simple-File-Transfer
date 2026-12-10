// Signaling server for the P2P file transfer app.
// It creates sessions (rooms) identified by a 3-word passphrase, authenticates devices into them,
// and relays WebRTC handshake messages between devices in the same session.
// Transferred content never touches this server.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WORDS = require('./words');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || '');
const ICE_SERVERS = process.env.ICE_SERVERS
  ? JSON.parse(process.env.ICE_SERVERS)
  : [{ urls: 'stun:stun.l.google.com:19302' }];
const PASSPHRASE_WORDS = 3;
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;  // sign-in cookie lifetime
const ROOM_IDLE_MS = 24 * 3600 * 1000;        // a session with nobody connected is removed after this
const ISSUED_TTL_MS = 60 * 60 * 1000;         // a generated passphrase must be used to start a session within this
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 256 * 1024;

const rooms = new Map();         // roomKey -> { passphrase, lastActive }
const issued = new Map();        // passphrase -> expiresAt (generated, not yet started)
const sessions = new Map();      // cookie token -> { roomKey, expiresAt }
const clients = new Map();       // clientId -> { res, name, roomKey }
const joinFailures = new Map();  // ip -> { count, resetAt }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// ---------- Passphrases ----------

// Accepts any separators and case: "Maple  river-OTTER" -> "maple river otter".
function normalize(input) {
  return String(input || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
}

function roomKey(passphrase) {
  return crypto.createHash('sha256').update(passphrase).digest('hex');
}

function generatePassphrase() {
  for (;;) {
    const words = Array.from({ length: PASSPHRASE_WORDS }, () => WORDS[crypto.randomInt(WORDS.length)]);
    if (new Set(words).size < words.length) continue; // no repeated words
    const p = words.join(' ');
    if (!issued.has(p) && !rooms.has(roomKey(p))) return p;
  }
}

// ---------- HTTP helpers ----------

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress;
}

function isHttps(req) {
  return req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// Returns { token, roomKey, room } for a valid sign-in cookie whose session still exists.
function currentSession(req) {
  const token = parseCookies(req).ft_session;
  const s = token && sessions.get(token);
  if (!s) return null;
  const room = rooms.get(s.roomKey);
  if (s.expiresAt < Date.now() || !room) {
    sessions.delete(token);
    return null;
  }
  return { token, roomKey: s.roomKey, room };
}

function sessionCookie(req, token, maxAgeSec) {
  return `ft_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(key, event, data, exceptId) {
  for (const [id, c] of clients) if (c.roomKey === key && id !== exceptId) sendEvent(c.res, event, data);
}

function cleanName(name) {
  return String(name || 'Device').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || 'Device';
}

function tooManyFailures(ip) {
  const f = joinFailures.get(ip);
  return !!f && f.resetAt > Date.now() && f.count >= 10;
}

function recordFailure(ip) {
  const now = Date.now();
  const f = joinFailures.get(ip);
  if (!f || f.resetAt < now) joinFailures.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  else f.count++;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'Not found' });
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  });
}

// ---------- Routes ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  try {
    // A fresh, unused passphrase for starting a new session. Called on every page load.
    if (req.method === 'GET' && pathname === '/api/passphrase') {
      const passphrase = generatePassphrase();
      issued.set(passphrase, Date.now() + ISSUED_TTL_MS);
      return json(res, 200, { passphrase });
    }

    // Start (mode "create") or join (mode "join") a session.
    if (req.method === 'POST' && pathname === '/api/session') {
      const ip = clientIp(req);
      const body = await readJson(req);
      const passphrase = normalize(body.passphrase);
      const key = roomKey(passphrase);

      if (body.mode === 'create') {
        const exp = issued.get(passphrase);
        if (!exp || exp < Date.now() || rooms.has(key)) {
          return json(res, 409, { error: 'That passphrase is no longer available. Generate a new one.' });
        }
        issued.delete(passphrase);
        rooms.set(key, { passphrase, lastActive: Date.now() });
      } else {
        if (tooManyFailures(ip)) return json(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
        if (!rooms.has(key)) {
          recordFailure(ip);
          return json(res, 404, { error: 'No session found with that passphrase. Check the words and try again.' });
        }
        rooms.get(key).lastActive = Date.now();
      }

      const token = crypto.randomBytes(32).toString('base64url');
      sessions.set(token, { roomKey: key, expiresAt: Date.now() + SESSION_TTL_MS });
      return json(res, 200, { ok: true, passphrase }, { 'Set-Cookie': sessionCookie(req, token, SESSION_TTL_MS / 1000) });
    }

    if (req.method === 'POST' && pathname === '/api/leave') {
      const s = currentSession(req);
      if (s) sessions.delete(s.token);
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
    }

    if (pathname.startsWith('/api/')) {
      const s = currentSession(req);
      if (!s) return json(res, 401, { error: 'Not in a session' });

      if (req.method === 'GET' && pathname === '/api/me') {
        return json(res, 200, { ok: true, passphrase: s.room.passphrase, iceServers: ICE_SERVERS });
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        const id = crypto.randomUUID();
        const name = cleanName(url.searchParams.get('name'));
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const peers = [...clients].filter(([, c]) => c.roomKey === s.roomKey).map(([pid, c]) => ({ id: pid, name: c.name }));
        clients.set(id, { res, name, roomKey: s.roomKey });
        s.room.lastActive = Date.now();
        sendEvent(res, 'welcome', { id, peers });
        broadcast(s.roomKey, 'peer-joined', { id, name }, id);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(id);
          const room = rooms.get(s.roomKey);
          if (room) room.lastActive = Date.now();
          broadcast(s.roomKey, 'peer-left', { id });
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/signal') {
        const { from, to, data } = await readJson(req);
        const sender = clients.get(from);
        if (!sender || sender.roomKey !== s.roomKey) return json(res, 403, { error: 'Unknown sender' });
        const target = clients.get(to);
        if (!target || target.roomKey !== s.roomKey) return json(res, 404, { error: 'Peer is gone' });
        sendEvent(target.res, 'signal', { from, data });
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/rename') {
        const { id, name } = await readJson(req);
        const c = clients.get(id);
        if (!c || c.roomKey !== s.roomKey) return json(res, 403, { error: 'Unknown client' });
        c.name = cleanName(name);
        broadcast(s.roomKey, 'peer-renamed', { id, name: c.name }, id);
        return json(res, 200, { ok: true, name: c.name });
      }

      return json(res, 404, { error: 'Not found' });
    }

    if (req.method === 'GET') return serveStatic(req, res, pathname);
    json(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    if (!res.headersSent) json(res, 400, { error: 'Bad request' });
  }
});

// ---------- Housekeeping ----------

setInterval(() => {
  const now = Date.now();
  const occupied = new Set([...clients.values()].map((c) => c.roomKey));
  for (const [key, room] of rooms) {
    if (!occupied.has(key) && now - room.lastActive > ROOM_IDLE_MS) rooms.delete(key);
  }
  for (const [p, exp] of issued) if (exp < now) issued.delete(p);
  for (const [t, s] of sessions) if (s.expiresAt < now || !rooms.has(s.roomKey)) sessions.delete(t);
  for (const [ip, f] of joinFailures) if (f.resetAt < now) joinFailures.delete(ip);
}, 10 * 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  const nets = require('os').networkInterfaces();
  const addrs = Object.values(nets).flat().filter((n) => n && n.family === 'IPv4' && !n.internal);
  console.log(`Drop Tray running on port ${PORT} (${WORDS.length} passphrase words)`);
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const a of addrs) console.log(`  Network: http://${a.address}:${PORT}`);
});
