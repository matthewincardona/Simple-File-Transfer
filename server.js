// Signaling server for the P2P file transfer app.
// It only authenticates devices and relays WebRTC handshake messages.
// Transferred content never touches this server.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const PASSPHRASE = process.env.PASSPHRASE || crypto.randomBytes(6).toString('base64url');
const ICE_SERVERS = process.env.ICE_SERVERS
  ? JSON.parse(process.env.ICE_SERVERS)
  : [{ urls: 'stun:stun.l.google.com:19302' }];
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 256 * 1024;

const sessions = new Map(); // token -> expiresAt
const clients = new Map(); // clientId -> { res, name, token }
const loginFailures = new Map(); // ip -> { count, resetAt }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function passphraseMatches(input) {
  return crypto.timingSafeEqual(sha256(input), sha256(PASSPHRASE));
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionToken(req) {
  const token = parseCookies(req).ft_session;
  if (!token) return null;
  const exp = sessions.get(token);
  if (!exp || exp < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return token;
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

function broadcast(event, data, exceptId) {
  for (const [id, c] of clients) if (id !== exceptId) sendEvent(c.res, event, data);
}

function cleanName(name) {
  return String(name || 'Device').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || 'Device';
}

function tooManyFailures(ip) {
  const f = loginFailures.get(ip);
  if (!f || f.resetAt < Date.now()) return false;
  return f.count >= 10;
}

function recordFailure(ip) {
  const now = Date.now();
  const f = loginFailures.get(ip);
  if (!f || f.resetAt < now) loginFailures.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  try {
    if (req.method === 'POST' && pathname === '/api/login') {
      const ip = req.socket.remoteAddress;
      if (tooManyFailures(ip)) return json(res, 429, { error: 'Too many attempts. Try again later.' });
      const body = await readJson(req);
      if (!passphraseMatches(body.passphrase || '')) {
        recordFailure(ip);
        return json(res, 401, { error: 'Wrong passphrase' });
      }
      const token = crypto.randomBytes(32).toString('base64url');
      sessions.set(token, Date.now() + SESSION_TTL_MS);
      return json(res, 200, { ok: true }, {
        'Set-Cookie': `ft_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
      });
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const token = sessionToken(req);
      if (token) sessions.delete(token);
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'ft_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }

    if (pathname.startsWith('/api/')) {
      const token = sessionToken(req);
      if (!token) return json(res, 401, { error: 'Not signed in' });

      if (req.method === 'GET' && pathname === '/api/me') {
        return json(res, 200, { ok: true, iceServers: ICE_SERVERS });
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
        const peers = [...clients].map(([pid, c]) => ({ id: pid, name: c.name }));
        clients.set(id, { res, name, token });
        sendEvent(res, 'welcome', { id, peers });
        broadcast('peer-joined', { id, name }, id);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(id);
          broadcast('peer-left', { id });
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/signal') {
        const { from, to, data } = await readJson(req);
        const sender = clients.get(from);
        if (!sender || sender.token !== token) return json(res, 403, { error: 'Unknown sender' });
        const target = clients.get(to);
        if (!target) return json(res, 404, { error: 'Peer is gone' });
        sendEvent(target.res, 'signal', { from, data });
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/rename') {
        const { id, name } = await readJson(req);
        const c = clients.get(id);
        if (!c || c.token !== token) return json(res, 403, { error: 'Unknown client' });
        c.name = cleanName(name);
        broadcast('peer-renamed', { id, name: c.name }, id);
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

server.listen(PORT, HOST, () => {
  const nets = require('os').networkInterfaces();
  const addrs = Object.values(nets).flat().filter((n) => n && n.family === 'IPv4' && !n.internal);
  console.log(`File transfer signaling server running on port ${PORT}`);
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const a of addrs) console.log(`  Network: http://${a.address}:${PORT}`);
  if (!process.env.PASSPHRASE) console.log(`\nNo PASSPHRASE set; generated one for this run: ${PASSPHRASE}`);
});
