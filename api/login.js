// Sign in to the RetubeCo Tools site with a RetubeCo Explorer account.
// The username/password (and 2FA code, for accounts that have it on) are
// checked by Explorer on flexserver, which only answers yes/no. On a yes this
// sets the signed et_session cookie that middleware.js checks on every request.
const crypto = require("crypto");

const VERIFY_URL = process.env.LOGIN_VERIFY_URL || "https://flexserver.tail5bc9f4.ts.net/api/ergontools/verify";
const DAYS = 30;

function sessionCookie(user, editPassword, assistantKey) {
  const exp = Date.now() + DAYS * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ u: user.username, n: user.displayName || "", r: user.role || "", exp })).toString("base64url");
  const hmacKey = crypto.createHash("sha256").update(`ergontools-session-v1|${editPassword}|${assistantKey}`).digest();
  const sig = crypto.createHmac("sha256", hmacKey).update(payload).digest("base64url");
  return `et_session=${payload}.${sig}; Path=/; Max-Age=${DAYS * 24 * 60 * 60}; HttpOnly; Secure; SameSite=Lax`;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") { res.status(405).json({ error: "Use POST." }); return; }

  const editPassword = process.env.EDIT_PASSWORD;
  const assistantKey = process.env.ASSISTANT_KEY;
  if (!editPassword || !assistantKey) { res.status(500).json({ error: "Sign-in is not set up on this site." }); return; }

  const { username, password, code } = req.body || {};
  if (!username || !password) { res.status(400).json({ error: "Enter your username and password." }); return; }

  const clientIp = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  let r;
  try {
    r = await fetch(VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RetubeCo-Key": assistantKey, "X-Client-Ip": clientIp },
      body: JSON.stringify({ username: String(username), password: String(password), code: code ? String(code) : "" }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    res.status(503).json({ error: "Can't reach the login server (flexserver). Try again in a minute." });
    return;
  }
  const body = await r.json().catch(() => ({}));
  if (r.status !== 200 || !body.ok) {
    res.status(r.status === 200 ? 401 : r.status).json({ error: body.error || "Sign-in failed." });
    return;
  }
  if (body.requires2fa) { res.status(200).json({ ok: false, requires2fa: true }); return; }

  res.setHeader("Set-Cookie", sessionCookie(body.user, editPassword, assistantKey));
  res.status(200).json({ ok: true, user: { username: body.user.username, displayName: body.user.displayName || "" } });
};
