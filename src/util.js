// Helpers shared by the Worker and the Durable Objects.

// Accepts any separators and case: "Maple  river-OTTER" -> "maple river otter".
export function normalize(input) {
  return String(input || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
}

// A session is identified by a hash of its passphrase, so the passphrase itself is never a storage key.
export async function roomKey(passphrase) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(passphrase));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function cleanName(name) {
  return String(name || 'Device').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || 'Device';
}

// Unbiased random integer in [0, n).
export function randomInt(n) {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

export function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}
