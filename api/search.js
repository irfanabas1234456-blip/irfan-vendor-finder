// Koi bhi user apni Google Sheets ke links daal kar search kar sakta hai.
// Har sheet ke SAARE tabs (page 1, page 2, ...) check hote hain.
const TTL = 5 * 60 * 1000;
const tabListCache = new Map(); // sheetId -> { time, tabs }
const tabDataCache = new Map(); // sheetId:gid -> { time, data }
const MAX_TABS_PER_SHEET = 20;
const MAX_TABS_TOTAL = 80;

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

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function domainRegex(d) {
  return new RegExp("(^|[^a-z0-9.-])" + escRe(d) + "(?![a-z0-9-]|\\.[a-z])");
}
function cellHasDomain(cell, re) {
  const c = String(cell || "").toLowerCase().replace(/https?:\/\//g, "").replace(/www\./g, "");
  return re.test(c);
}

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

const decodeHtml = s => s.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

// Sheet ke saare tabs (naam + gid) maloom karo
async function listTabs(id, force) {
  const hit = tabListCache.get(id);
  if (!force && hit && Date.now() - hit.time < TTL) return hit.tabs;
  let tabs = [];

  // 1) Agar server par GOOGLE_API_KEY lagi ho to Google Sheets API (sab se pakka tareeqa)
  const key = process.env.GOOGLE_API_KEY;
  if (key) {
    try {
      const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets.properties(sheetId,title)&key=${key}`);
      const j = await r.json();
      tabs = (j.sheets || []).map(s => ({ gid: String(s.properties.sheetId), name: s.properties.title }));
    } catch (e) {}
  }

  // 2) Warna sheet ke public view page se tabs ki list nikalo
  if (!tabs.length) {
    try {
      const r = await fetch(`https://docs.google.com/spreadsheets/d/${id}/htmlview`);
      const html = await r.text();
      const seen = new Map();
      let m;
      const re1 = /<li[^>]*id="sheet-button-(\d+)"[^>]*>([\s\S]*?)<\/li>/g;
      while ((m = re1.exec(html))) { const nm = decodeHtml(m[2]); if (!seen.has(m[1])) seen.set(m[1], nm || `Tab ${m[1]}`); }
      if (!seen.size) {
        const re2 = /sheet-button-(\d+)/g;
        while ((m = re2.exec(html))) if (!seen.has(m[1])) seen.set(m[1], `Tab ${seen.size + 1}`);
      }
      if (!seen.size) {
        const re3 = /[?&#]gid=(\d+)/g;
        while ((m = re3.exec(html))) if (!seen.has(m[1])) seen.set(m[1], `Tab ${seen.size + 1}`);
      }
      tabs = [...seen].map(([gid, name]) => ({ gid, name }));
    } catch (e) {}
  }
  tabListCache.set(id, { time: Date.now(), tabs });
  return tabs;
}

async function loadTab(id, tab, force, byName) {
  const key = id + ":" + (byName ? "n:" + tab.name : (tab.gid || ""));
  const hit = tabDataCache.get(key);
  if (!force && hit && Date.now() - hit.time < TTL) return hit.data;
  let url = `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv`;
  if (byName) url += `&sheet=${encodeURIComponent(tab.name)}`;
  else if (tab.gid) url += `&gid=${tab.gid}`;
  const r = await fetch(url);
  const text = await r.text();
  if (!r.ok || /^\s*<(!doctype|html)/i.test(text)) throw new Error("open nahi hui");
  const all = parseCSV(text);
  const filled = [];
  all.forEach((row, i) => { if (row.some(c => c.trim() !== "")) filled.push({ n: i + 1, cells: row }); });
  const data = filled.length < 2
    ? { headers: [], rows: [] }
    : { headers: filled[0].cells.map((h, i) => h.trim() || `Column ${i + 1}`), rows: filled.slice(1) };
  tabDataCache.set(key, { time: Date.now(), data });
  return data;
}

async function loadSheet(entry, force) {
  const ref = parseSheetRef(entry.link);
  if (!ref) throw new Error(`${entry.name}: Google Sheet ka link sahi nahi hai`);
  let tabs = (await listTabs(ref.id, force)).slice(0, MAX_TABS_PER_SHEET);
  if (ref.gid && !tabs.some(t => t.gid === ref.gid)) tabs.push({ gid: ref.gid, name: `Tab ${ref.gid}` });
  if (!tabs.length) tabs = [{ gid: ref.gid || null, name: "" }];

  const settled = await Promise.allSettled(tabs.map(t => loadTab(ref.id, t, force)));
  // Har tab ka apna data: agar do tabs ka data bilkul ek jaisa aaye to matlab Google ne
  // ghalat tab bheja (aksar pehla tab). Us surat mein tab ko naam se dobara mangwate hain,
  // aur phir bhi same aaye to us duplicate ko hata dete hain, taake data ghalat tab mein na dikhe.
  const sig = d => JSON.stringify([d.headers, d.rows.length, d.rows.slice(0, 15).map(r => r.cells)]);
  const seen = new Set();
  const loaded = [];
  for (let i = 0; i < tabs.length; i++) {
    if (settled[i].status !== "fulfilled") continue;
    let data = settled[i].value;
    let sg = sig(data);
    if (seen.has(sg)) {
      if (tabs[i].name && !/^Tab /.test(tabs[i].name)) {
        try {
          const d2 = await loadTab(ref.id, tabs[i], force, true);
          const s2 = sig(d2);
          if (seen.has(s2)) continue;
          data = d2; sg = s2;
        } catch (e) { continue; }
      } else continue;
    }
    seen.add(sg);
    loaded.push({ ...tabs[i], ...data });
  }
  if (!loaded.length)
    throw new Error(`${entry.name}: sheet open nahi hui (Share mein "Anyone with the link - Viewer" karein)`);
  return { name: entry.name, id: ref.id, tabs: loaded, tabCount: loaded.length };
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
    const sheets = (await Promise.all(entries.map((e, i) =>
      loadSheet(e, force).then(sh => ({ ...sh, sheetNo: i + 1 }))
        .catch(err => { errors.push(err.message); return null; })
    ))).filter(Boolean);

    let tabsLoaded = 0;
    sheets.forEach(sh => { tabsLoaded += sh.tabs.length; });

    const results = domains.map(d => {
      const re = domainRegex(d);
      const matches = [];
      for (const sh of sheets) {
        for (const tab of sh.tabs) {
          for (const row of tab.rows) {
            if (row.cells.some(c => cellHasDomain(c, re))) {
              const obj = {};
              tab.headers.forEach((h, i) => { if ((row.cells[i] || "").trim() !== "") obj[h] = row.cells[i].trim(); });
              const url = `https://docs.google.com/spreadsheets/d/${sh.id}/edit` +
                (tab.gid ? `#gid=${tab.gid}&range=A${row.n}` : `#range=A${row.n}`);
              matches.push({
                vendor: sh.name, sheetNo: sh.sheetNo, tab: tab.name, tabCount: sh.tabCount,
                row: row.n, url, data: obj
              });
            }
          }
        }
      }
      return { domain: d, matches };
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ results, errors, sheetsLoaded: sheets.length, tabsLoaded });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
