// One global Durable Object (SQLite) that issues passphrases for new sessions and rate-limits
// wrong passphrases per client IP.

import { DurableObject } from 'cloudflare:workers';
import WORDS from './words.js';
import { randomInt, roomKey } from './util.js';

const PASSPHRASE_WORDS = 3;
const ISSUED_TTL_MS = 60 * 60 * 1000;      // a generated passphrase must start a session within an hour
const FAIL_WINDOW_MS = 15 * 60 * 1000;     // wrong-passphrase window
const MAX_FAILURES = 10;                   // wrong passphrases allowed per IP per window
const PURGE_EVERY_MS = 60 * 60 * 1000;

export class Registry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS issued (passphrase TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS failures (ip TEXT PRIMARY KEY, attempts INTEGER NOT NULL, reset_at INTEGER NOT NULL)');
  }

  // A fresh passphrase that is neither pending nor in use by a session.
  async issue() {
    for (let i = 0; i < 20; i++) {
      const words = new Set();
      while (words.size < PASSPHRASE_WORDS) words.add(WORDS[randomInt(WORDS.length)]);
      const passphrase = [...words].join(' ');
      if (this.sql.exec('SELECT 1 FROM issued WHERE passphrase = ?', passphrase).toArray().length) continue;
      const room = this.env.ROOMS.get(this.env.ROOMS.idFromName(await roomKey(passphrase)));
      if (await room.exists()) continue;
      this.sql.exec('INSERT INTO issued (passphrase, expires_at) VALUES (?, ?)', passphrase, Date.now() + ISSUED_TTL_MS);
      await this.schedulePurge();
      return passphrase;
    }
    throw new Error('Could not generate a free passphrase');
  }

  // Marks an issued passphrase as used. False if it was never issued, already used, or expired.
  consume(passphrase) {
    return this.sql.exec(
      'DELETE FROM issued WHERE passphrase = ? AND expires_at > ? RETURNING passphrase', passphrase, Date.now(),
    ).toArray().length > 0;
  }

  isLimited(ip) {
    const row = this.sql.exec('SELECT attempts, reset_at FROM failures WHERE ip = ?', ip).toArray()[0];
    return !!row && row.reset_at > Date.now() && row.attempts >= MAX_FAILURES;
  }

  async recordFailure(ip) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO failures (ip, attempts, reset_at) VALUES (?1, 1, ?2)
       ON CONFLICT(ip) DO UPDATE SET
         attempts = CASE WHEN reset_at < ?3 THEN 1 ELSE attempts + 1 END,
         reset_at = CASE WHEN reset_at < ?3 THEN ?2 ELSE reset_at END`,
      ip, now + FAIL_WINDOW_MS, now,
    );
    await this.schedulePurge();
  }

  async schedulePurge() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + PURGE_EVERY_MS);
  }

  async alarm() {
    const now = Date.now();
    this.sql.exec('DELETE FROM issued WHERE expires_at < ?', now);
    this.sql.exec('DELETE FROM failures WHERE reset_at < ?', now);
    const left = this.sql.exec('SELECT (SELECT COUNT(*) FROM issued) + (SELECT COUNT(*) FROM failures) AS n').one().n;
    if (left > 0) await this.ctx.storage.setAlarm(now + PURGE_EVERY_MS);
  }
}
