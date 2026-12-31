// Login lock for the whole site. Every page and API call needs a signed-in
// RetubeCo account: the same usernames and passwords as RetubeCo Explorer
// (api/login.js checks them against Explorer on flexserver and sets a signed
// cookie). Server-to-server callers (Explorer itself and the assistant
// scripts on flexserver) send the X-RetubeCo-Key header instead. The Claude Pi
// sends X-RetubeCo-Hours-Key, which only opens the read-only GET /api/hours.
//
// Hours-only logins (HOURS_LOGINS env var, see api/login.js) get a session with
// scope "hours": it opens /hours.html, GET /api/hours and GET /api/hours-detail
// and nothing else, and stops working as soon as the name is removed from HOURS_LOGINS.
//
// Left open on purpose:
//   /login.html, /api/login, /api/logout  - the sign-in itself
//   /downloads/*                          - installers, and latest.yml that the
//                                           Vector app checks for auto-updates

const COOKIE = 'et_session';
const OPEN_PATHS = new Set(['/login.html', '/api/login', '/api/logout', '/favicon.ico']);
const OPEN_PREFIXES = ['/downloads/'];

const HOURS_PAGE = '/hours.html';
const HOURS_PATHS = new Set([HOURS_PAGE, '/api/hours', '/api/hours-detail']);

const enc = new TextEncoder();

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(header, name) {
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function hoursLoginExists(name) {
  return (process.env.HOURS_LOGINS || '').split(',').some((pair) => {
    const i = pair.indexOf(':');
    return i > 0 && pair.slice(0, i).trim().toLowerCase() === name;
  });
}

// Returns the session's data, or null if it is missing, forged or expired.
async function readSession(value, editPassword, assistantKey) {
  const dot = value.indexOf('.');
  if (dot < 1) return null;
  const payload = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  try {
    const raw = await crypto.subtle.digest('SHA-256', enc.encode(`ergontools-session-v1|${editPassword}|${assistantKey}`));
    const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, b64urlToBytes(sig), enc.encode(payload)))) return null;
    const data = JSON.parse(new TextDecoder().decode(b64urlToBytes(payload)));
    return typeof data.exp === 'number' && data.exp > Date.now() && data.u ? data : null;
  } catch {
    return null;
  }
}

const pass = () => new Response(null, { headers: { 'x-middleware-next': '1' } });

export default async function middleware(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (OPEN_PATHS.has(path) || OPEN_PREFIXES.some((p) => path.startsWith(p))) return pass();

  const editPassword = process.env.EDIT_PASSWORD;
  const assistantKey = process.env.ASSISTANT_KEY;
  if (!editPassword || !assistantKey) {
    return new Response('Sign-in is not set up on this site (EDIT_PASSWORD / ASSISTANT_KEY missing).', { status: 500 });
  }

  const key = request.headers.get('x-retubeco-key');
  if (key && (sameText(key, assistantKey) || sameText(key, editPassword))) return pass();

  // Read-only man-hours for the Claude Pi clock screen: HOURS_KEY opens GET /api/hours and nothing else.
  const hoursKey = request.headers.get('x-retubeco-hours-key');
  if (hoursKey && path === '/api/hours' && request.method === 'GET' && sameText(hoursKey, process.env.HOURS_KEY)) return pass();

  const cookie = readCookie(request.headers.get('cookie'), COOKIE);
  const session = cookie ? await readSession(cookie, editPassword, assistantKey) : null;
  if (session && !session.scope) return pass();
  if (session && session.scope === 'hours' && hoursLoginExists(session.u)) {
    if (request.method === 'GET' && HOURS_PATHS.has(path)) return pass();
    if (path.startsWith('/api/')) {
      return new Response(JSON.stringify({ error: 'This login can only view man-hours.' }), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    return new Response(null, { status: 302, headers: { location: HOURS_PAGE, 'cache-control': 'no-store' } });
  }

  if (path.startsWith('/api/')) {
    return new Response(JSON.stringify({ error: 'Not signed in.', login: '/login.html' }), {
      status: 401,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const next = path + url.search;
  return new Response(null, {
    status: 302,
    headers: { location: `/login.html?next=${encodeURIComponent(next)}`, 'cache-control': 'no-store' },
  });
}
