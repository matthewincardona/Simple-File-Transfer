// The one shared space. A single Durable Object keeps the list of items (their content lives in R2),
// tells open pages about changes over HTTP long-polling, and deletes items 24 hours after they were
// added, from R2 and from the list.

import { DurableObject } from 'cloudflare:workers';
import { TTL_MS } from './util.js';

const HOLD_MS = 25 * 1000; // how long a long-poll waits for a change before answering anyway
const INLINE_TEXT = 100 * 1024; // texts up to this size are listed with their content

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
      size INTEGER NOT NULL, origin TEXT NOT NULL, created_at INTEGER NOT NULL, text TEXT
    )`);
    // Changes are numbered from a random start, so a page that last saw another instance's
    // number simply gets the current list.
    this.version = Date.now();
    this.waiters = new Set();
  }

  // The current list. If `since` is the current version, waits for the next change first.
  async changes(since) {
    if (Number(since) === this.version) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, HOLD_MS);
        this.waiters.add(done);
      });
    }
    return { version: this.version, items: this.list() };
  }

  list() {
    const cutoff = Date.now() - TTL_MS;
    return this.sql.exec('SELECT * FROM items WHERE created_at > ? ORDER BY created_at DESC', cutoff).toArray()
      .map((r) => ({
        id: r.id, kind: r.kind, name: r.name, mime: r.mime, size: r.size, origin: r.origin,
        createdAt: r.created_at, expiresAt: r.created_at + TTL_MS,
        ...(r.text != null ? { text: r.text } : {}),
      }));
  }

  async add(item, text) {
    const inline = text != null && text.length <= INLINE_TEXT ? text : null;
    this.sql.exec('INSERT INTO items (id, kind, name, mime, size, origin, created_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      item.id, item.kind, item.name, item.mime, item.size, item.origin, item.createdAt, inline);
    const due = item.createdAt + TTL_MS;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm == null || alarm > due) await this.ctx.storage.setAlarm(due);
    this.changed();
    return item;
  }

  // Returns true if the item was listed.
  remove(id) {
    const n = this.sql.exec('DELETE FROM items WHERE id = ?', id).rowsWritten;
    if (n) this.changed();
    return n > 0;
  }

  // Removes every item and returns their ids, so the Worker can delete their content.
  clear() {
    const ids = this.sql.exec('SELECT id FROM items').toArray().map((r) => r.id);
    this.sql.exec('DELETE FROM items');
    if (ids.length) this.changed();
    return ids;
  }

  // Runs when the oldest item turns 24 hours old.
  async alarm() {
    const now = Date.now();
    const cutoff = now - TTL_MS;
    const expired = this.sql.exec('SELECT id FROM items WHERE created_at <= ?', cutoff).toArray().map((r) => r.id);
    if (expired.length) {
      await deleteObjects(this.env.BUCKET, expired.map(objectKey));
      this.sql.exec('DELETE FROM items WHERE created_at <= ?', cutoff);
      this.changed();
    }
    // Content whose upload finished but never made it into the list (a failed request) also goes.
    await sweepOrphans(this.env.BUCKET, cutoff);

    const next = this.sql.exec('SELECT MIN(created_at) AS t FROM items').one().t;
    if (next != null) await this.ctx.storage.setAlarm(Math.max(next + TTL_MS, now + 1000));
  }

  changed() {
    this.version++;
    for (const wake of [...this.waiters]) wake();
  }
}

export function objectKey(id) {
  return `items/${id}`;
}

export async function deleteObjects(bucket, keys) {
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

async function sweepOrphans(bucket, cutoff) {
  let cursor;
  do {
    const page = await bucket.list({ prefix: 'items/', cursor, limit: 1000 });
    const old = page.objects.filter((o) => o.uploaded.getTime() <= cutoff).map((o) => o.key);
    if (old.length) await deleteObjects(bucket, old);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
