// Sign out of the RetubeCo Tools site: drop the session cookie and go back to the sign-in page.
module.exports = function handler(req, res) {
  res.setHeader("Set-Cookie", "et_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = 302;
  res.setHeader("Location", "/login.html");
  res.end();
};
