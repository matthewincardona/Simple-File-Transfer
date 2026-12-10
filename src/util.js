// Helpers shared by the Worker and the Durable Object.

export const TTL_MS = 24 * 3600 * 1000; // items are deleted this long after they were added

export function cleanName(name, fallback = 'Device', max = 40) {
  return String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) || fallback;
}

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}
