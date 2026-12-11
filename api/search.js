// Koi bhi user apni Google Sheets ke links tool mein daal kar search kar sakta hai.
const cache = new Map(); // key -> { time, sheet }
const TTL = 5 * 60 * 1000;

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

// Link ya seedhi ID se sheet ID aur tab (gid) nikalo
function parseSheetRef(input) {
  const s = String(input || "").trim();
  if (!s) return null;
  let id = null, gid = null;
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (m) id = m[1];
  else if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) id = s;
  if (!id) return null;
  const g = s.match(/[#&?]gid=(\d+)/);
  if (g) gid = g[1];
  return { id, gid };
}

async function loadSheet(entry, force) {
  const ref = parseSheetRef(entry.link);
  if (!ref) throw new Error(`${entry.name}: Google Sheet ka link sahi nahi hai`);
  const key = ref.id + ":" + (ref.gid || "");
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.time < TTL) return { name: entry.name, ...hit.sheet };

  let url = `https://docs.google.com/spreadsheets/d/${ref.id}/gviz/tq?tqx=out:csv`;
  if (ref.gid) url += `&gid=${ref.gid}`;
  const r = await fetch(url);
  const text = await r.text();
  if (!r.ok || /^\s*<(!doctype|html)/i.test(text))
    throw new Error(`${entry.name}: sheet open nahi hui (Share mein "Anyone with the link - Viewer" karein)`);
  const all = parseCSV(text);
  // original row numbers (sheet ki row ginti) ke saath non-empty rows
  const filled = [];
  all.forEach((r, i) => { if (r.some(c => c.trim() !== "")) filled.push({ n: i + 1, cells: r }); });
  const sheet = filled.length < 2
    ? { id: ref.id, gid: ref.gid, headers: [], rows: [] }
    : {
        id: ref.id, gid: ref.gid,
        headers: filled[0].cells.map((h, i) => h.trim() || `Column ${i + 1}`),
        rows: filled.slice(1)
      };
  cache.set(key, { time: Date.now(), sheet });
  return { name: entry.name, ...sheet };
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "POST use karein" });
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const force = !!(req.query && req.query.refresh);

    const domains = [...new Set((body.domains || []).map(norm).filter(Boolean))].slice(0, 200);
    const entries = (body.sheets || [])
      .filter(s => s && s.link)
      .slice(0, 20)
      .map((s, i) => ({ name: String(s.name || "").trim().slice(0, 60) || `Sheet ${i + 1}`, link: String(s.link) }));
    if (!entries.length) return res.status(400).json({ error: "Pehle apni Google Sheet ka link add karein" });

    const errors = [];
    const sheets = (await Promise.all(entries.map((e, i) => loadSheet(e, force).then(sh => ({ ...sh, sheetNo: i + 1 })).catch(err => { errors.push(err.message); return null; })))).filter(Boolean);

    const results = domains.map(d => {
      const matches = [];
      for (const sh of sheets) {
        for (const row of sh.rows) {
          if (row.cells.some(c => norm(c) === d)) {
            const obj = {};
            sh.headers.forEach((h, i) => { if ((row.cells[i] || "").trim() !== "") obj[h] = row.cells[i].trim(); });
            const url = `https://docs.google.com/spreadsheets/d/${sh.id}/edit` +
              (sh.gid ? `#gid=${sh.gid}&range=A${row.n}` : `#range=A${row.n}`);
            matches.push({ vendor: sh.name, sheetNo: sh.sheetNo, row: row.n, url, data: obj });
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
