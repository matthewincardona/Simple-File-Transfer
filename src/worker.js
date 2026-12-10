// Drop Tray on Cloudflare Workers, with storage.
// Static pages come from public/ (Workers static assets). /api/* stores items in R2 and keeps their
// list in one Durable Object (Hub), which also deletes them 24 hours after they were added.
// Cloudflare Access protects the site; the Worker checks the Access token on every API request.

import { Hub, objectKey, deleteObjects } from './hub.js';
import { verifyAccess } from './access.js';
import { TTL_MS, cleanName, json } from './util.js';

export { Hub };

const MAX_UPLOAD = 100 * 1000 * 1000; // Cloudflare's request body limit on the Free and Pro plans
const MAX_TEXT = 1024 * 1024;
const KINDS = new Set(['text', 'image', 'file']);
// Content types that are safe to show in the page itself; everything else downloads.
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif|bmp)|text\/plain)$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const user = await authorize(request, env, url);
      if (user === 'unconfigured') {
        return json({ error: 'This site is not set up yet: Cloudflare Access settings are missing (see the README).' }, 503);
      }
      if (!user) return json({ error: 'Not signed in. Reload the page to sign in again.' }, 401);
      return await api(request, env, url, user);
    } catch (err) {
      console.error(err);
      return json({ error: 'Something went wrong. Try again.' }, 500);
    }
  },
};

// Cloudflare Access is required, except on the local development server.
async function authorize(request, env, url) {
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) return verifyAccess(request, env);
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return { email: null };
  return 'unconfigured';
}

async function api(request, env, url, user) {
  const { pathname } = url;
  const method = request.method;
  const hub = env.HUB.get(env.HUB.idFromName('main'));
  const itemMatch = /^\/api\/items\/([0-9a-f-]{36})$/.exec(pathname);

  if (method === 'GET' && pathname === '/api/me') {
    return json({ email: user.email, ttlMs: TTL_MS, maxUpload: MAX_UPLOAD });
  }

  // The item list. With ?since=<version>, waits (up to 25 s) until something changes.
  if (method === 'GET' && pathname === '/api/items') {
    const since = url.searchParams.get('since');
    return json(await hub.changes(since == null ? null : Number(since)));
  }

  // Add an item: the body is the file or text, details are in headers.
  if (method === 'POST' && pathname === '/api/items') {
    const length = Number(request.headers.get('Content-Length'));
    if (!request.body || !Number.isFinite(length)) return json({ error: 'Upload is missing its size.' }, 411);
    const kind = request.headers.get('X-Item-Kind');
    if (!KINDS.has(kind)) return json({ error: 'Unknown item type.' }, 400);
    if (length > (kind === 'text' ? MAX_TEXT : MAX_UPLOAD)) {
      return json({ error: kind === 'text' ? 'Text is too long (1 MB at most).' : 'File is too large (100 MB at most).' }, 413);
    }
    const mime = kind === 'text' ? 'text/plain;charset=utf-8' : cleanName(request.headers.get('Content-Type'), 'application/octet-stream', 100);
    const item = {
      id: crypto.randomUUID(),
      kind,
      name: cleanName(decodeHeader(request.headers.get('X-Item-Name')), kind === 'text' ? 'Text' : 'file', 255),
      mime,
      size: length,
      origin: cleanName(decodeHeader(request.headers.get('X-Origin'))),
      createdAt: Date.now(),
    };

    let text = null;
    if (kind === 'text') {
      text = await request.text();
      item.size = new TextEncoder().encode(text).length;
      await env.BUCKET.put(objectKey(item.id), text, { httpMetadata: { contentType: mime }, customMetadata: meta(item) });
    } else {
      await env.BUCKET.put(objectKey(item.id), request.body, { httpMetadata: { contentType: mime }, customMetadata: meta(item) });
    }
    await hub.add(item, text);
    return json({ ...item, expiresAt: item.createdAt + TTL_MS, ...(text != null ? { text } : {}) }, 201);
  }

  // Get an item's content. ?download=1 always downloads.
  if (method === 'GET' && itemMatch) {
    const obj = await env.BUCKET.get(objectKey(itemMatch[1]));
    if (!obj) return json({ error: 'That item is gone.' }, 404);
    const m = obj.customMetadata || {};
    if (Number(m.createdAt) + TTL_MS <= Date.now()) return json({ error: 'That item is gone.' }, 404);
    const type = (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
    const base = type.split(';')[0].trim().toLowerCase();
    const inline = url.searchParams.get('download') !== '1' && INLINE_TYPES.test(base);
    const name = m.name || 'file';
    return new Response(obj.body, {
      headers: {
        'Content-Type': type,
        'Content-Length': String(obj.size),
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'private, max-age=86400, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      },
    });
  }

  if (method === 'DELETE' && itemMatch) {
    await env.BUCKET.delete(objectKey(itemMatch[1]));
    await hub.remove(itemMatch[1]);
    return json({ ok: true });
  }

  if (method === 'DELETE' && pathname === '/api/items') {
    const ids = await hub.clear();
    await deleteObjects(env.BUCKET, ids.map(objectKey));
    return json({ ok: true, deleted: ids.length });
  }

  return json({ error: 'Not found' }, 404);
}

// R2 custom metadata: kept with the content so a download needs no list lookup.
function meta(item) {
  return { name: item.name, kind: item.kind, origin: item.origin, createdAt: String(item.createdAt) };
}

// Names travel in headers, URI-encoded so any characters survive.
function decodeHeader(value) {
  if (!value) return '';
  try { return decodeURIComponent(value); } catch { return value; }
}
