// One Durable Object per session. It stores the session's passphrase and sign-in tokens, and relays
// WebRTC handshake messages between the devices connected to it. Devices connect over hibernatable
// WebSockets, or over HTTP long-polling when their network holds back WebSocket traffic.
// Transferred content never passes through here.

import { DurableObject } from 'cloudflare:workers';
import { cleanName } from './util.js';

const IDLE_MS = 24 * 3600 * 1000; // delete the session this long after the last device leaves
const MAX_MESSAGE = 256 * 1024;
const POLL_HOLD_MS = 25 * 1000;   // how long a long-poll waits for messages before returning empty
const POLL_GONE_MS = 45 * 1000;   // an HTTP device that hasn't polled for this long has left
const POLL_QUEUE_MAX = 500;

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keep-alive pings are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // Devices on HTTP long-polling. Kept in memory: a poll is almost always open, which keeps the
    // object awake; if it was evicted anyway, the device gets 410 and joins again.
    this.pollers = new Map(); // id -> { id, name, queue, waiter, lastSeen }
    this.sweeper = null;
  }

  // ---------- Session lifecycle (called by the Worker over RPC) ----------

  async exists() {
    return !!(await this.ctx.storage.get('passphrase'));
  }

  async create(passphrase, token, expiresAt) {
    if (await this.exists()) return false;
    await this.ctx.storage.put({ passphrase, [`t:${token}`]: expiresAt });
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS); // in case nobody ever connects
    return true;
  }

  async join(token, expiresAt) {
    if (!(await this.exists())) return false;
    await this.ctx.storage.put(`t:${token}`, expiresAt);
    return true;
  }

  // Returns the passphrase if the token is valid for this session, otherwise null.
  async verify(token) {
    if (!token) return null;
    const passphrase = await this.ctx.storage.get('passphrase');
    if (!passphrase) return null;
    const exp = await this.ctx.storage.get(`t:${token}`);
    if (!exp) return null;
    if (exp < Date.now()) {
      await this.ctx.storage.delete(`t:${token}`);
      return null;
    }
    return passphrase;
  }

  async revoke(token) {
    await this.ctx.storage.delete(`t:${token}`);
  }

  // ---------- Device connections ----------

  async fetch(request) {
    if (!(await this.verify(request.headers.get('X-Session-Token')))) {
      return new Response('Not in a session', { status: 401 });
    }
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/api/poll/join') return this.pollJoin(request);
    if (pathname === '/api/poll/send') return this.pollSend(request);
    if (pathname === '/api/poll') return this.poll(searchParams.get('id'));
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 });
    }
    const id = crypto.randomUUID();
    const name = cleanName(new URL(request.url).searchParams.get('name'));
    const peers = this.peerList();

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, name });
    server.send(JSON.stringify({ type: 'welcome', id, peers }));
    this.broadcast({ type: 'peer-joined', id, name }, id);
    await this.ctx.storage.deleteAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const me = ws.deserializeAttachment();
    if (!me || me.gone) return;
    if (msg.type === 'rename') {
      me.name = cleanName(msg.name);
      ws.serializeAttachment(me);
    }
    this.handle(me, msg);
  }

  // A message from a device, whichever way it is connected.
  handle(me, msg) {
    if (msg.type === 'signal' && typeof msg.to === 'string') {
      this.deliver(msg.to, { type: 'signal', from: me.id, data: msg.data });
    } else if (msg.type === 'rename') {
      this.broadcast({ type: 'peer-renamed', id: me.id, name: me.name }, me.id);
    }
  }

  // ---------- HTTP long-polling, for networks that hold back WebSocket messages ----------

  async pollJoin(request) {
    const body = await readBody(request);
    const id = crypto.randomUUID();
    const name = cleanName(body && body.name);
    const peers = this.peerList();
    this.pollers.set(id, { id, name, queue: [{ type: 'welcome', id, peers }], waiter: null, lastSeen: Date.now() });
    this.broadcast({ type: 'peer-joined', id, name }, id);
    this.startSweeper();
    await this.ctx.storage.deleteAlarm();
    return Response.json({ id });
  }

  async poll(id) {
    const p = id && this.pollers.get(id);
    if (!p) return Response.json({ error: 'Unknown device' }, { status: 410 });
    p.lastSeen = Date.now();
    if (p.waiter) p.waiter(); // a newer poll replaces an older one
    if (!p.queue.length) {
      await new Promise((resolve) => {
        const timer = setTimeout(done, POLL_HOLD_MS);
        function done() { clearTimeout(timer); if (p.waiter === done) p.waiter = null; resolve(); }
        p.waiter = done;
      });
    }
    p.lastSeen = Date.now();
    return Response.json({ messages: p.queue.splice(0) }, { headers: { 'Cache-Control': 'no-store' } });
  }

  async pollSend(request) {
    const body = await readBody(request);
    const p = body && typeof body.id === 'string' && this.pollers.get(body.id);
    if (!p) return Response.json({ error: 'Unknown device' }, { status: 410 });
    p.lastSeen = Date.now();
    const msg = body.msg || {};
    if (msg.type === 'leave') {
      await this.pollerLeft(p.id);
    } else {
      if (msg.type === 'rename') p.name = cleanName(msg.name);
      this.handle(p, msg);
    }
    return Response.json({ ok: true });
  }

  async pollerLeft(id) {
    const p = this.pollers.get(id);
    if (!p) return;
    this.pollers.delete(id);
    if (p.waiter) p.waiter();
    this.broadcast({ type: 'peer-left', id }, id);
    if (this.devices().length === 0) await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  // Drop HTTP devices that stopped polling (closed the tab, lost the network).
  startSweeper() {
    if (this.sweeper) return;
    this.sweeper = setInterval(async () => {
      const now = Date.now();
      for (const p of [...this.pollers.values()]) {
        if (!p.waiter && now - p.lastSeen > POLL_GONE_MS) await this.pollerLeft(p.id);
      }
      if (!this.pollers.size) { clearInterval(this.sweeper); this.sweeper = null; }
    }, 10 * 1000);
  }

  async webSocketClose(ws) {
    await this.left(ws);
  }

  async webSocketError(ws) {
    await this.left(ws);
  }

  async left(ws) {
    const me = ws.deserializeAttachment();
    if (!me || me.gone) return; // close and error can both fire for one socket
    ws.serializeAttachment({ ...me, gone: true });
    this.broadcast({ type: 'peer-left', id: me.id }, me.id);
    if (this.devices().length === 0) await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  // Fires 24 hours after the session became empty: remove it unless someone reconnected.
  async alarm() {
    if (this.devices().length === 0) await this.ctx.storage.deleteAll();
  }

  // ---------- Helpers ----------

  // Connected devices: WebSocket attachments (they survive hibernation) plus HTTP devices.
  devices() {
    const ws = this.ctx.getWebSockets()
      .filter((s) => s.readyState === WebSocket.OPEN)
      .map((s) => s.deserializeAttachment())
      .filter((a) => a && !a.gone);
    return [...ws, ...this.pollers.values()];
  }

  peerList() {
    return this.devices().map(({ id, name }) => ({ id, name }));
  }

  send(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch { /* socket already closing */ }
  }

  // Send to one device by id, over its WebSocket or into its poll queue.
  deliver(id, msg) {
    const [ws] = this.ctx.getWebSockets(id);
    if (ws) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone && ws.readyState === WebSocket.OPEN) this.send(ws, msg);
      return;
    }
    const p = this.pollers.get(id);
    if (!p) return;
    if (p.queue.length >= POLL_QUEUE_MAX) p.queue.shift();
    p.queue.push(msg);
    if (p.waiter) p.waiter();
  }

  broadcast(msg, exceptId) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone && a.id !== exceptId && ws.readyState === WebSocket.OPEN) this.send(ws, msg);
    }
    for (const p of this.pollers.values()) if (p.id !== exceptId) this.deliver(p.id, msg);
  }
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_MESSAGE) return null;
  try { return JSON.parse(text || '{}'); } catch { return null; }
}
