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
  return new RegExp("(^|[^a-z0-9.@-])" + escRe(d) + "(?![a-z0-9-]|\\.[a-z])");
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

// Header row pehchano: chhote chhote cells jaise Price, DR, Country, Traffic, TAT...
const HEAD_WORDS = /\b(price|prices|pricing|cost|rate|rates|traffic|country|niche|category|categories|language|currency|dr|da|tat|domain|domains|websites?|url|link|authority|rating|spam|delivery|follow|dofollow|nofollow)\b/;
const HEAD_SITE = /^sites?\b/;
const WEBSITE_CELL = /^https?:|^www\.|^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/|\s|$)/i;
// Header row wohi hai jis mein kam az kam 3 column-naam hon aur koi website (data) na ho
function isHeaderRow(cells) {
  let hits = 0;
  for (const c of cells) {
    const t = c.trim();
    if (!t) continue;
    if (!t.includes("@") && WEBSITE_CELL.test(t)) return false; // yeh data row hai
    if (t.length > 30 || /^[\d.,]+k?$/i.test(t)) continue;
    const n = t.toLowerCase().replace(/[_-]+/g, " ");
    if (HEAD_WORDS.test(n) || HEAD_SITE.test(n)) hits++;
  }
  return hits >= 3;
}
const cleanHeaders = cells => cells.map(h => h.trim()); // naam bilkul sheet wala, khud se kuch nahi

const colLetter = i => { let n = i + 1, s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
// "AA, AB" jaisi list se column index nikalo
const colIndex = L => { let n = 0; for (const ch of L) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
const parseHide = str => new Set(String(str || "").toUpperCase().split(/[^A-Z]+/).filter(x => /^[A-Z]{1,3}$/.test(x)).map(colIndex));
const lastIdx = cells => { for (let i = cells.length - 1; i >= 0; i--) if (cells[i].trim() !== "") return i + 1; return 0; };
const DOMAINISH = /[a-z0-9-]+\.[a-z]{2,}(\/|\s|$)/i;
// Pehli row tabhi header maani jaye jab usme koi website/link na ho (yani wo data row na ho)
function looksLikeHeader(cells) {
  const ne = cells.map(c => c.trim()).filter(Boolean);
  if (ne.length < 2) return false;
  if (ne.some(c => DOMAINISH.test(c) || /^https?:/i.test(c))) return false;
  return ne.filter(c => !/^[\d.,k%$ -]+$/i.test(c)).length >= 2;
}

function buildTab(all) {
  const filled = [];
  all.forEach((cells, i) => { if (cells.some(c => c.trim() !== "")) filled.push({ n: i + 1, cells }); });
  if (!filled.length) return { rows: [], header: null, width: 0 };
  let mode = "kw";
  if (filled.findIndex(r => isHeaderRow(r.cells)) === -1) mode = looksLikeHeader(filled[0].cells) ? "first" : "none";
  let current = null, own = null;
  const rows = [];
  filled.forEach((r, idx) => {
    const isHead = mode === "kw" ? isHeaderRow(r.cells) : (mode === "first" && idx === 0);
    if (isHead) { current = cleanHeaders(r.cells); if (!own) own = current; return; }
    rows.push({ n: r.n, cells: r.cells, headers: current });
  });
  const width = rows.slice(0, 30).reduce((m, r) => Math.max(m, lastIdx(r.cells)), 0);
  return { rows, header: own, width };
}

async function fetchCSV(url) {
  const r = await fetch(url, { redirect: "follow" });
  const text = await r.text();
  if (!r.ok || /^\s*<(!doctype|html)/i.test(text)) throw new Error("open nahi hui");
  return text;
}

async function loadTab(id, tab, force, byName) {
  const key = id + ":" + (byName ? "n:" + tab.name : (tab.gid || ""));
  const hit = tabDataCache.get(key);
  if (!force && hit && Date.now() - hit.time < TTL) return hit.data;

  let text = null;
  if (!byName) {
    // 1) Export CSV: sheet ka asal data, exact row numbers ke saath
    try { text = await fetchCSV(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv${tab.gid ? `&gid=${tab.gid}` : ""}`); } catch (e) {}
  }
  if (text === null) {
    // 2) Backup: gviz
    let url = `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv`;
    if (byName) url += `&sheet=${encodeURIComponent(tab.name)}`;
    else if (tab.gid) url += `&gid=${tab.gid}`;
    text = await fetchCSV(url);
  }
  const data = buildTab(parseCSV(text));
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
  const sig = d => JSON.stringify([d.rows.length, d.rows.slice(0, 15).map(r => r.cells)]);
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
  // Jis tab mein apna header nahi, usko usi sheet ke kisi doosre tab ka header diya jata hai
  // (jis ke columns ki ginti sab se qareeb ho), aur result mein bata diya jata hai ke naam kahan se liye.
  const withHeader = loaded.filter(t => t.header);
  loaded.forEach(t => {
    if (t.header || !withHeader.length) return;
    let best = withHeader[0], bestDiff = Infinity;
    for (const c of withHeader) {
      const diff = Math.abs(lastIdx(c.header) - t.width);
      if (diff < bestDiff) { bestDiff = diff; best = c; }
    }
    t.fallback = { headers: best.header, from: best.name || "" };
  });
  return { name: entry.name, id: ref.id, tabs: loaded, tabCount: loaded.length, hide: parseHide(entry.hide) };
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "POST use karein" });
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const force = !!(req.query && req.query.refresh);

    const domains = [...new Set((body.domains || []).map(norm).filter(Boolean))].slice(0, 200);
    const entries = (body.sheets || [])
      .filter(s => s && s.link)
      .slice(0, 40)
      .map((s, i) => ({ name: String(s.name || "").trim().slice(0, 60) || `Sheet ${i + 1}`, link: String(s.link), hide: String(s.hide || "").slice(0, 80) }));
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
              // Column ke naam aur values bilkul sheet wali, usi tarteeb mein (duplicate naam bhi alag alag)
              const hdrs = row.headers || tab.header || (tab.fallback && tab.fallback.headers) || [];
              const headersFrom = (!row.headers && !tab.header && tab.fallback) ? tab.fallback.from : null;
              const obj = [];
              const len = Math.max(hdrs.length, row.cells.length);
              for (let i = 0; i < len; i++) {
                const v = (row.cells[i] || "").trim();
                if (v !== "" && !sh.hide.has(i)) obj.push({ label: hdrs[i] || "", value: v, col: colLetter(i) });
              }
              const url = `https://docs.google.com/spreadsheets/d/${sh.id}/edit` +
                (tab.gid ? `#gid=${tab.gid}&range=A${row.n}` : `#range=A${row.n}`);
              matches.push({
                vendor: sh.name, sheetNo: sh.sheetNo, tab: tab.name, tabCount: sh.tabCount,
                row: row.n, url, headersFrom, data: obj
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
