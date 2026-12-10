// Drop Tray on Cloudflare Workers.
// Static pages come from public/ (Workers static assets). /api/* creates and joins sessions and
// hands device WebSockets to the session's Durable Object, which relays the WebRTC handshake.
// Transferred content goes browser to browser and never reaches Cloudflare.

import { Room } from './room.js';
import { Registry } from './registry.js';
import { json, normalize, randomToken, roomKey } from './util.js';

export { Room, Registry };

const SESSION_TTL_S = 7 * 24 * 3600; // sign-in cookie lifetime
const COOKIE = 'ft_session';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, url);
    } catch (err) {
      console.error(err);
      return json({ error: 'Something went wrong. Try again.' }, 500);
    }
  },
};

async function api(request, env, url) {
  const { pathname } = url;
  const method = request.method;
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName('global'));
  const room = (key) => env.ROOMS.get(env.ROOMS.idFromName(key));

  // A fresh, unused passphrase for a new session. The page asks for one on every load.
  if (method === 'GET' && pathname === '/api/passphrase') {
    return json({ passphrase: await registry.issue() });
  }

  // Start (mode "create") or join (mode "join") a session.
  if (method === 'POST' && pathname === '/api/session') {
    const body = await readJson(request);
    const passphrase = normalize(body.passphrase);
    const key = await roomKey(passphrase);
    const token = randomToken();
    const expiresAt = Date.now() + SESSION_TTL_S * 1000;

    if (body.mode === 'create') {
      if (!(await registry.consume(passphrase)) || !(await room(key).create(passphrase, token, expiresAt))) {
        return json({ error: 'That passphrase is no longer available. Generate a new one.' }, 409);
      }
    } else {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (await registry.isLimited(ip)) return json({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
      if (!(await room(key).join(token, expiresAt))) {
        await registry.recordFailure(ip);
        return json({ error: 'No session found with that passphrase. Check the words and try again.' }, 404);
      }
    }
    return json({ ok: true, passphrase }, 200, { 'Set-Cookie': cookie(url, `${key}.${token}`, SESSION_TTL_S) });
  }

  const session = readSession(request);

  if (method === 'POST' && pathname === '/api/leave') {
    if (session) await room(session.key).revoke(session.token);
    return json({ ok: true }, 200, { 'Set-Cookie': cookie(url, '', 0) });
  }

  if (!session) return json({ error: 'Not in a session' }, 401);

  if (method === 'GET' && pathname === '/api/me') {
    const passphrase = await room(session.key).verify(session.token);
    if (!passphrase) return json({ error: 'Not in a session' }, 401);
    return json({ ok: true, passphrase, iceServers: await iceServers(env) });
  }

  // The device's live connection to its session: handed to the session's Durable Object. A WebSocket,
  // or HTTP long-polling (/api/poll, /api/poll/join, /api/poll/send) where WebSockets are held back.
  const isPoll = pathname === '/api/poll' || pathname === '/api/poll/join' || pathname === '/api/poll/send';
  if ((method === 'GET' && pathname === '/api/ws') || (isPoll && (method === 'POST' || (method === 'GET' && pathname === '/api/poll')))) {
    const forward = new Request(request);
    forward.headers.set('X-Session-Token', session.token);
    return room(session.key).fetch(forward);
  }

  return json({ error: 'Not found' }, 404);
}

// ---------- Helpers ----------

function readSession(request) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name !== COOKIE || !value) continue;
    const m = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/.exec(value);
    if (m) return { key: m[1], token: m[2] };
  }
  return null;
}

function cookie(url, value, maxAge) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 4096) throw new Error('Body too large');
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}

// STUN by default. With a Cloudflare Realtime TURN key, each device also gets short-lived TURN
// credentials so it can connect from networks that block direct peer-to-peer traffic.
async function iceServers(env) {
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      });
      if (res.ok) {
        const { iceServers: servers } = await res.json();
        // Browsers block port 53, so drop those URLs.
        return servers.map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
          .filter((s) => s.urls.length);
      }
      console.error('TURN credentials request failed', res.status);
    } catch (err) {
      console.error('TURN credentials request failed', err);
    }
  }
  if (env.ICE_SERVERS) return JSON.parse(env.ICE_SERVERS);
  return [{ urls: 'stun:stun.cloudflare.com:3478' }];
}
