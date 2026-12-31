// GET /api/hours-detail?id=<project id> -> who spent the hours on one open job,
// and when, for /hours.html. Read-only. Kept apart from /api/hours because this
// has employee names: the Pi's HOURS_KEY opens /api/hours but not this.
const { readData, jobNumberOf, projectTitle } = require("./hours.js");

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ error: "Read-only." });
    return;
  }
  try {
    const id = String((req.query && req.query.id) || "");
    const data = await readData();
    const p = (data.projects || []).find((x) => id && String(x.id) === id && !x.archived);
    if (!p) { res.status(404).json({ error: "Job not found." }); return; }
    const entries = (p.hoursLog || []).map((e) => ({
      from: e.from || "", to: e.to || e.from || "", employee: e.employee || "",
      reg: num(e.hours), ot: num(e.ot), dt: num(e.dt),
      note: e.source === "manual" ? e.note || "" : "",
    }));
    entries.sort((a, b) => b.to.localeCompare(a.to) || b.from.localeCompare(a.from) || a.employee.localeCompare(b.employee));
    res.status(200).json({ id: p.id, job: jobNumberOf(p), title: projectTitle(p), entries });
  } catch (err) {
    res.status(500).json({ error: "Failed to load hours: " + err.message });
  }
};
