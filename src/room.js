// One Durable Object per session. It stores the session's passphrase and sign-in tokens, and relays
// WebRTC handshake messages between the devices connected to it over hibernatable WebSockets.
// Transferred content never passes through here.

import { DurableObject } from 'cloudflare:workers';
import { cleanName } from './util.js';

const IDLE_MS = 24 * 3600 * 1000; // delete the session this long after the last device leaves
const MAX_MESSAGE = 256 * 1024;

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keep-alive pings are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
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
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 });
    }
    const id = crypto.randomUUID();
    const name = cleanName(new URL(request.url).searchParams.get('name'));
    const peers = this.devices().map(({ id: pid, name: pname }) => ({ id: pid, name: pname }));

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
    if (!me) return;

    if (msg.type === 'signal' && typeof msg.to === 'string') {
      const [target] = this.ctx.getWebSockets(msg.to);
      if (target) this.send(target, { type: 'signal', from: me.id, data: msg.data });
    } else if (msg.type === 'rename') {
      me.name = cleanName(msg.name);
      ws.serializeAttachment(me);
      this.broadcast({ type: 'peer-renamed', id: me.id, name: me.name }, me.id);
    }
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

  // Connected devices, from the attachments that survive hibernation.
  devices() {
    return this.ctx.getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => ws.deserializeAttachment())
      .filter((a) => a && !a.gone);
  }

  send(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch { /* socket already closing */ }
  }

  broadcast(msg, exceptId) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone && a.id !== exceptId && ws.readyState === WebSocket.OPEN) this.send(ws, msg);
    }
  }
}
