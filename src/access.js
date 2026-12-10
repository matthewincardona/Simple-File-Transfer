// Checks the Cloudflare Access token on each request, so the API stays private even on a hostname
// Access doesn't cover (for example the workers.dev address).
// Needs two settings: ACCESS_TEAM_DOMAIN ("yourteam.cloudflareaccess.com") and ACCESS_AUD (the
// Application Audience tag of the Access application).

const CERTS_TTL_MS = 3600 * 1000;
let certs = { team: '', keys: [], fetchedAt: 0 };

// Returns { email } for a valid token, otherwise null.
export async function verifyAccess(request, env) {
  const team = String(env.ACCESS_TEAM_DOMAIN).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || readCookie(request, 'CF_Authorization');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header, payload;
  try {
    header = JSON.parse(decodeText(parts[0]));
    payload = JSON.parse(decodeText(parts[1]));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !header.kid) return null;

  let jwk = (await getKeys(team, false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await getKeys(team, true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) return null;

  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decodeBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;

  const now = Math.floor(Date.now() / 1000);
  const aud = [].concat(payload.aud || []);
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (typeof payload.exp !== 'number' || payload.exp < now) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;
  if (payload.iss && payload.iss !== `https://${team}`) return null;
  return { email: payload.email || payload.common_name || 'Signed in' };
}

async function getKeys(team, refresh) {
  if (!refresh && certs.team === team && Date.now() - certs.fetchedAt < CERTS_TTL_MS) return certs.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs request failed: ${res.status}`);
  const { keys } = await res.json();
  certs = { team, keys: keys || [], fetchedAt: Date.now() };
  return certs.keys;
}

function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function decodeBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function decodeText(b64url) {
  return new TextDecoder().decode(decodeBytes(b64url));
}
