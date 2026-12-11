const SHEETS = require("../sheets.json");

let cache = { time: 0, data: null };
const TTL = 5 * 60 * 1000; // 5 minute cache

function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function norm(v) {
  return String(v || "").trim().toLowerCase()
    .replace(/^https?:\/\//, "").replace(/^www\./, "")
    .split(/[\/?#\s]/)[0];
}

async function loadSheet(s) {
  let url = `https://docs.google.com/spreadsheets/d/${s.id}/gviz/tq?tqx=out:csv`;
  if (s.tab) url += `&sheet=${encodeURIComponent(s.tab)}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${s.name}: sheet open nahi hui (share "Anyone with link - Viewer" karein)`);
  const rows = parseCSV(await r.text()).filter(r => r.some(c => c.trim() !== ""));
  if (rows.length < 2) return { name: s.name, headers: [], rows: [] };
  const headers = rows[0].map((h, i) => h.trim() || `Column ${i + 1}`);
  return { name: s.name, headers, rows: rows.slice(1) };
}

async function loadAll(force) {
  if (!force && cache.data && Date.now() - cache.time < TTL) return cache.data;
  const errors = [];
  const out = await Promise.all(SHEETS.map(s => loadSheet(s).catch(e => { errors.push(e.message); return null; })));
  cache = { time: Date.now(), data: { sheets: out.filter(Boolean), errors } };
  return cache.data;
}

module.exports = async (req, res) => {
  try {
    let domains = [];
    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      domains = body.domains || [];
    } else {
      domains = String(req.query.q || "").split(/[\n,\s]+/);
    }
    domains = [...new Set(domains.map(norm).filter(Boolean))].slice(0, 200);
    const { sheets, errors } = await loadAll(req.query && req.query.refresh);

    const results = domains.map(d => {
      const matches = [];
      for (const sh of sheets) {
        for (const row of sh.rows) {
          if (row.some(c => norm(c) === d)) {
            const obj = {};
            sh.headers.forEach((h, i) => { if ((row[i] || "").trim() !== "") obj[h] = row[i].trim(); });
            matches.push({ vendor: sh.name, data: obj });
          }
        }
      }
      return { domain: d, matches };
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ results, errors, sheetsLoaded: sheets.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
