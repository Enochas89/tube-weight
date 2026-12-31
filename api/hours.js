// GET /api/hours -> man-hours per open job (budget vs. spent), for the Claude Pi clock screen.
// Small and read-only on purpose. Besides a normal signed-in session, middleware.js lets
// this one path in with the X-RetubeCo-Hours-Key header (HOURS_KEY env var), so the Pi
// never needs a password or the full-access key.
const { createClient } = require("redis");

const KV_KEY = "projectStatus:data";

async function readData() {
  const url = process.env.REDIS_URL || process.env.KV_URL;
  if (!url) throw new Error("No REDIS_URL found in environment variables.");
  const client = createClient({ url });
  client.on("error", () => {});
  await client.connect();
  try {
    const raw = await client.get(KV_KEY);
    return raw ? JSON.parse(raw) : { projects: [] };
  } finally {
    await client.quit();
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round1 = (n) => Math.round(n * 10) / 10;

function jobNumberOf(p) {
  if (p.jobNumber) return String(p.jobNumber).trim();
  const m = String(p.name || "").match(/^\s*(\d{4,6})\b/);
  return m ? m[1] : "";
}
function projectTitle(p) {
  const stripped = String(p.name || "").replace(/^\s*\d{4,6}(?:\s*[-–]\s*\d{3,6})*\s*[-–:,]?\s*/, "").trim();
  return stripped || p.name || "Untitled project";
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ error: "Read-only." });
    return;
  }
  try {
    const data = await readData();
    const jobs = (data.projects || []).filter((p) => !p.archived).map((p) => {
      const s = { reg: 0, ot: 0, dt: 0, lastTo: "" };
      (p.hoursLog || []).forEach((e) => {
        s.reg += num(e.hours); s.ot += num(e.ot); s.dt += num(e.dt);
        if ((e.to || e.from || "") > s.lastTo) s.lastTo = e.to || e.from;
      });
      const spent = s.reg + s.ot + s.dt;
      const budget = num(p.budgetHours);
      return {
        id: p.id, job: jobNumberOf(p), title: projectTitle(p), client: p.client || "", status: p.status || "on_track",
        budget: round1(budget), spent: round1(spent), reg: round1(s.reg), ot: round1(s.ot), dt: round1(s.dt),
        pct: budget ? Math.round((spent / budget) * 100) : null, through: s.lastTo || null,
      };
    }).filter((j) => j.budget || j.spent);
    jobs.sort((a, b) => (b.through || "").localeCompare(a.through || "") || (b.pct ?? -1) - (a.pct ?? -1));
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ updated: new Date().toISOString(), jobs });
  } catch (err) {
    res.status(500).json({ error: "Failed to load hours: " + err.message });
  }
};

// Shared with api/hours-detail.js.
Object.assign(module.exports, { readData, jobNumberOf, projectTitle });
