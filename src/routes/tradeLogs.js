/**
 * tradeLogs.js — Per-trade JSONL viewer / downloader / deleter
 *
 * One page to manage the daily ~/trading-data/trades/*.jsonl files written
 * by utils/tradeLogger.js across all 3 modes (EMA_RSI_ST / bb_rsi / pa), plus a
 * Checkpoints tab that lists settings-audit entries (from settingsAudit.js)
 * so settings changes can be correlated with the trade JSONLs.
 *
 * Routes:
 *   GET  /trade-logs                        → UI page (Files + Checkpoints tabs)
 *   GET  /trade-logs/list                   → JSON: all daily files across all modes
 *   GET  /trade-logs/view?mode=&date=       → JSON: parsed trades for one file
 *   GET  /trade-logs/download?mode=&date=   → stream raw JSONL with Content-Disposition
 *   POST /trade-logs/delete?mode=&date=     → delete one file (API_SECRET-protected)
 *   GET  /trade-logs/audit                  → JSON: settings audit entries (newest first)
 */

const express = require("express");
const router  = express.Router();
const fs      = require("fs");
const fsp     = fs.promises;
const path    = require("path");
const { buildSidebar, sidebarCSS, faviconLink, modalCSS, modalJS, toastJS } = require("../utils/sharedNav");
const tradeLogger   = require("../utils/tradeLogger");
const skipLogger    = require("../utils/skipLogger");
const settingsAudit = require("../utils/settingsAudit");
const aiExport      = require("../utils/aiExport");

// True when the caller asked for the AI-friendly Markdown format (?format=ai or ?ai=1).
function wantsAi(req) {
  return String(req.query.format || "").toLowerCase() === "ai" || req.query.ai === "1";
}
// Send a Markdown report built from parsed JSONL records as a .md file download.
function sendAiMarkdown(res, records, baseName, meta) {
  const md = aiExport.buildMarkdown(records, meta);
  res.setHeader("Content-Disposition", `attachment; filename="${baseName}.md"`);
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.send(md);
}
// Same, for skip (rejected-signal) logs — counts by gate, no P&L.
function sendAiSkipMarkdown(res, records, baseName, meta) {
  const md = aiExport.buildSkipMarkdown(records, meta);
  res.setHeader("Content-Disposition", `attachment; filename="${baseName}.md"`);
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.send(md);
}

const MODES = ["ema_rsi_st", "ema_rsi_st_v2", "bb_rsi", "pa", "orb", "ema9vwap", "trend_pb", "trend_day_scalp", "ha_scalp", "prev_orb_scalp", "rsi_pivot_st", "simple930", "early_bird"];
MODES.push("st_rsi_piv_bb"); // ST_RSI_PIV_BB
MODES.push("sail_vwap_st"); // SAIL_VWAP_ST
MODES.push("pivot_ema_st"); // PIVOT_EMA_ST
MODES.push("gap_runaway", "gap_runaway_stk"); // GAP_RUNAWAY (NIFTY) + its stock scanner
MODES.push("itm20_scalp"); // ITM20_SCALP
MODES.push("ema9_cross"); // EMA9_CROSS
// Running (strategy, market) pairs (config/pairs.js runnable) log under their own
// mode key — bn_ema_rsi_st_v2, sensex_ema_rsi_st_v2 … — generated, never typed.
const PAIR_LOG_MODES = require("../config/pairs").runnable().map(p => ({
  key: p.modeKey, label: require("../utils/pairRuntime").forPair(p).title, enabledKey: p.enabledKey,
}));
MODES.push(...PAIR_LOG_MODES.map(m => m.key));

function validMode(m) { return MODES.includes(m); }
function validDate(d) { return typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d); }

// Parse ?page= / ?pageSize=. Returns null when ?page is absent (legacy callers).
// The UI offers 5 / 10 / 25 / 100 / All. A numeric pageSize is clamped to 100;
// ?pageSize=all (or 0) is the explicit "All" option and returns every row.
function parsePaging(req, defaultSize = 5, maxSize = 100) {
  const rawPage = req.query.page;
  if (rawPage === undefined || rawPage === null || rawPage === "") return null;
  const rawSize = String(req.query.pageSize == null ? "" : req.query.pageSize).trim().toLowerCase();
  if (rawSize === "all" || rawSize === "0") return { page: 1, pageSize: Infinity, all: true };
  const page = Math.max(1, parseInt(rawPage, 10) || 1);
  const pageSize = Math.min(Math.max(parseInt(rawSize, 10) || defaultSize, 1), maxSize);
  return { page, pageSize, all: false };
}

// Slice one page out of an already filtered + sorted array. The page is
// clamped to the last page so a delete that empties the current page lands on
// the new last page instead of an empty table. pageSize in the result is the
// real number of rows a page holds (the total when "All").
function pageOf(rows, paging) {
  const total = rows.length;
  if (!paging || paging.all) return { page: 1, pageSize: total, all: !!(paging && paging.all), rows };
  const page = Math.min(paging.page, Math.max(1, Math.ceil(total / paging.pageSize)));
  const start = (page - 1) * paging.pageSize;
  return { page, pageSize: paging.pageSize, all: false, rows: rows.slice(start, start + paging.pageSize) };
}

// ?sort=<key>&dir=asc|desc, restricted to the keys a route allows. Unknown keys
// fall back to the route's default so a stale bookmark can't 400 the table.
function parseSort(req, allowed, dfltKey, dfltDir) {
  const k = String(req.query.sort || "");
  const key = Object.prototype.hasOwnProperty.call(allowed, k) ? k : dfltKey;
  const d = String(req.query.dir || "").toLowerCase();
  const dir = d === "asc" || d === "desc" ? d : (key === dfltKey ? dfltDir : "asc");
  return { key, dir };
}

// Stable sort by one getter. Numbers compare numerically, everything else as
// case-insensitive natural text; empty values always sink to the bottom.
function sortRows(rows, getter, dir) {
  const sign = dir === "asc" ? 1 : -1;
  const isEmpty = (v) => v === null || v === undefined || v === "";
  return rows.slice().sort((a, b) => {
    const va = getter(a), vb = getter(b);
    if (isEmpty(va) || isEmpty(vb)) return isEmpty(va) === isEmpty(vb) ? 0 : (isEmpty(va) ? 1 : -1);
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * sign;
    return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: "base" }) * sign;
  });
}

// ?q= text search, lower-cased and length-capped.
function parseQuery(req) {
  return String(req.query.q || "").trim().toLowerCase().slice(0, 200);
}

// ?from= / ?to= (YYYY-MM-DD, inclusive) applied to a list of { date } rows.
function filterDateRange(rows, req) {
  const from = validDate(String(req.query.from || "")) ? String(req.query.from) : "";
  const to   = validDate(String(req.query.to || ""))   ? String(req.query.to)   : "";
  if (!from && !to) return rows;
  return rows.filter(r => (!from || r.date >= from) && (!to || r.date <= to));
}

// ── Per-file scan cache ─────────────────────────────────────────────────────
// Counting a day file means JSON-parsing every line. Results are cached by
// path and keyed on size + mtimeMs, so only files that changed since the last
// request are re-read. Bounded LRU (oldest evicted) — entries are tiny.
const SCAN_CACHE_MAX = 2000;
const _scanCache = new Map(); // `${kind}:${fp}` → { size, mtimeMs, ...scan }

function _cacheGet(key, size, mtimeMs) {
  const e = _scanCache.get(key);
  if (!e) return null;
  if (e.size !== size || e.mtimeMs !== mtimeMs) { _scanCache.delete(key); return null; }
  _scanCache.delete(key); _scanCache.set(key, e); // refresh LRU position
  return e;
}
function _cacheSet(key, entry) {
  _scanCache.delete(key);
  while (_scanCache.size >= SCAN_CACHE_MAX) _scanCache.delete(_scanCache.keys().next().value);
  _scanCache.set(key, entry);
}

// Read exactly the bytes covered by one stat, so the text and the size/mtime
// cache key describe the same content even while the file is being appended.
// Returns null when the file is missing/unreadable.
async function readSnapshot(fp) {
  let fh;
  try {
    fh = await fsp.open(fp, "r");
    const st = await fh.stat();
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const { bytesRead } = await fh.read(buf, off, st.size - off, off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    return { text: buf.toString("utf-8", 0, off), size: st.size, mtimeMs: st.mtimeMs };
  } catch (_) {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch (_) {} }
  }
}

// One pass over a JSONL text. Same line rules as tradeLogger.readDailyTrades /
// skipLogger.readDailySkips: trim, skip blanks, skip unparseable lines.
// kind "trades": { trades, checkpoints }  ·  kind "skips": { total, byGate }.
// Also returns parsed (lines that parsed) and bad (non-blank lines that didn't).
function scanText(text, kind, collect) {
  const r = kind === "skips" ? { total: 0, byGate: {} } : { trades: 0, checkpoints: 0 };
  let parsed = 0, bad = 0;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try { obj = JSON.parse(t); } catch (_) { bad++; continue; }
    parsed++;
    if (collect) collect.push(obj);
    if (kind === "skips") {
      r.total++;
      const g = obj && obj.gate ? String(obj.gate) : "unknown";
      r.byGate[g] = (r.byGate[g] || 0) + 1;
    } else if (obj && obj.type === "checkpoint") r.checkpoints++;
    else r.trades++;
  }
  r.parsed = parsed; r.bad = bad;
  return r;
}

// Cached scan of one file. size/mtimeMs from a directory listing allow a hit
// without opening the file. Returns null when the file can't be read.
async function scanFileCached(fp, kind, size, mtimeMs) {
  const key = `${kind}:${fp}`;
  if (size != null && mtimeMs != null) {
    const hit = _cacheGet(key, size, mtimeMs);
    if (hit) return hit;
  }
  const snap = await readSnapshot(fp);
  if (!snap) return null;
  const entry = { size: snap.size, mtimeMs: snap.mtimeMs, ...scanText(snap.text, kind) };
  _cacheSet(key, entry);
  return entry;
}

// Async equivalent of readDailyTrades / readDailySkips (whole file, all lines).
async function readParsedAsync(fp) {
  let text;
  try { text = await fsp.readFile(fp, "utf-8"); }
  catch (_) { return []; }
  const out = [];
  scanText(text, "trades", out);
  return out;
}

// One page of parsed records from a day file. Returns { total, slice }, the
// same values a full parse + slice gives. When the cached scan says the file
// has no malformed lines, only the requested page's lines are JSON-parsed.
async function readPageAsync(fp, kind, start, pageSize) {
  const snap = await readSnapshot(fp);
  if (!snap) return { total: 0, slice: [] };
  const key = `${kind}:${fp}`;
  const hit = _cacheGet(key, snap.size, snap.mtimeMs);
  if (hit && hit.bad === 0) {
    const lines = [];
    for (const line of snap.text.split(/\r?\n/)) { const t = line.trim(); if (t) lines.push(t); }
    try {
      return { total: lines.length, slice: lines.slice(start, start + pageSize).map(l => JSON.parse(l)) };
    } catch (_) { /* rewritten in place under the same size+mtime — fall through to a full scan */ }
  }
  const all = [];
  const scan = scanText(snap.text, kind, all);
  _cacheSet(key, { size: snap.size, mtimeMs: snap.mtimeMs, ...scan });
  return { total: all.length, slice: all.slice(start, start + pageSize) };
}

// fs.existsSync without blocking the event loop.
async function fileExists(fp) {
  try { await fsp.access(fp); return true; } catch (_) { return false; }
}

// Route wrapper: stream the AI report, turning a failure into a 500 (or a
// truncated end if bytes were already sent).
function runAiStream(req, res, fps, kind, baseName, meta) {
  return streamAiReport(req, res, fps, kind, baseName, meta).catch((err) => {
    console.warn(`[trade-logs] AI export failed: ${err.message}`);
    if (!res.headersSent) res.status(500).send("export failed");
    else res.end();
  });
}

// Count trades + checkpoint markers in a daily trade JSONL.
async function countTradesFile(mode, date, size, mtimeMs) {
  let s = null;
  try { s = await scanFileCached(tradeLogger.dailyFilePathFor(mode, date), "trades", size, mtimeMs); }
  catch (_) { /* unknown mode */ }
  return s ? { trades: s.trades, checkpoints: s.checkpoints } : { trades: 0, checkpoints: 0 };
}

// Stream an AI Markdown report over many day files without holding every
// parsed record at once. Output is byte-identical to
// aiExport.build(Skip)Markdown(allRecords, meta):
//   pass 1 builds the report from slim records (only the fields the summary,
//          legend and settings read — every key kept, values nulled) and keeps
//          everything up to and including the "## Trades"/"## Skips" heading;
//   pass 2 builds each mode's table section from that mode's full records only
//          (sections are per mode and joined by "\n", so they splice exactly).
async function streamAiReport(req, res, fps, kind, baseName, meta) {
  const isSkips = kind === "skips";
  const build = isSkips ? aiExport.buildSkipMarkdown : aiExport.buildMarkdown;
  const marker = isSkips ? "\n## Skips\n" : "\n## Trades\n";
  const keep = isSkips ? ["mode", "strategy", "gate", "type"] : ["mode", "strategy", "pnl", "type"];
  const isRow = (o) => o && typeof o === "object" && o.type !== "settings_snapshot";
  const modeOf = (o) => String(o.mode || o.strategy || "unknown");
  const slim = (o) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return o;
    if (o.type === "settings_snapshot") return isSkips ? null : o; // snapshots feed the settings section
    const s = {};
    for (const k of Object.keys(o)) s[k] = keep.includes(k) ? o[k] : null;
    return s;
  };

  let aborted = false;
  req.on("close", () => { if (!res.writableEnded) aborted = true; });

  // Pass 1 — slim records + which modes each file holds.
  let slimRecs = [];
  const modesByFile = [];
  for (const fp of fps) {
    const recs = await readParsedAsync(fp);
    const ms = new Set();
    for (const o of recs) {
      if (isRow(o)) ms.add(modeOf(o));
      const s = slim(o);
      if (s !== null || o === null) slimRecs.push(s);
    }
    modesByFile.push(ms);
    if (aborted) return;
  }
  const skeleton = build(slimRecs, meta);
  slimRecs = null;

  res.setHeader("Content-Disposition", `attachment; filename="${baseName}.md"`);
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  const cut = skeleton.lastIndexOf(marker);
  const modes = new Set();
  for (const ms of modesByFile) for (const m of ms) modes.add(m);
  if (!modes.size || cut < 0) return res.send(skeleton); // no rows: report is all header

  const order = isSkips ? Array.from(modes).sort() : Array.from(modes).sort((a, b) => a.localeCompare(b));
  const write = (chunk) => new Promise((resolve) => {
    if (res.write(chunk)) return resolve();
    const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
    res.on("drain", done);
    res.on("close", done);
  });
  await write(skeleton.slice(0, cut + marker.length));
  for (let i = 0; i < order.length; i++) {
    if (aborted) return res.end();
    const m = order[i];
    const rows = [];
    for (let f = 0; f < fps.length; f++) {
      if (!modesByFile[f].has(m)) continue;
      for (const o of await readParsedAsync(fps[f])) if (isRow(o) && modeOf(o) === m) rows.push(o);
    }
    const doc = build(rows, meta);
    const at = doc.lastIndexOf(marker);
    await write((i ? "\n" : "") + doc.slice(at + marker.length, -1));
  }
  res.end("\n");
}

// ── GET /trade-logs/list — daily files. Supports ?mode= for per-mode paging. ─
// Legacy shape (no params)        → { success, modes: { ema_rsi_st: [...], ... } }
// Paged shape (?mode=&page=...)   → { success, mode, page, pageSize, all, total, count, rows, sort, dir }
//   ?pageSize=5|10|25|100|all  ?sort=date|trades|size|mtime  ?dir=asc|desc
//   ?q= (date substring)  ?from=&to= (YYYY-MM-DD, inclusive)
const FILE_SORTS = { date: r => r.date, trades: r => r.trades, size: r => r.size, mtime: r => r.mtimeMs };
router.get("/list", async (req, res) => {
  try {
  const requestedMode = String(req.query.mode || "").toLowerCase();
  const paging = parsePaging(req);

  if (requestedMode) {
    if (!validMode(requestedMode)) return res.status(400).json({ success: false, error: "bad mode" });
    let dates;
    try { dates = tradeLogger.listDailyDates(requestedMode); }
    catch (_) { dates = []; }
    const sort = parseSort(req, FILE_SORTS, "date", "desc");
    const q = parseQuery(req);
    let files = filterDateRange(dates, req);
    if (q) files = files.filter(f => f.date.includes(q));
    // Counting means parsing the file, so only count every file when the sort
    // needs it; otherwise just the page being returned. Scans are cached.
    const count = async (f) => {
      if (f.trades !== undefined) return f;
      const c = await countTradesFile(requestedMode, f.date, f.size, f.mtimeMs);
      return { date: f.date, size: f.size, mtimeMs: f.mtimeMs, trades: c.trades, checkpoints: c.checkpoints };
    };
    if (sort.key === "trades") {
      const all = [];
      for (const f of files) all.push(await count(f));
      files = all;
    }
    const pg = pageOf(sortRows(files, FILE_SORTS[sort.key], sort.dir), paging);
    const rows = [];
    for (const f of pg.rows) rows.push(await count(f));
    return res.json({
      success: true,
      mode: requestedMode,
      page: pg.page,
      pageSize: pg.pageSize,
      all: pg.all,
      total: files.length,
      unfilteredTotal: dates.length,
      count: rows.length,
      sort: sort.key, dir: sort.dir,
      rows,
    });
  }

  // Legacy aggregate shape for callers that don't pass ?mode.
  const out = {};
  for (const mode of MODES) {
    let files;
    try { files = tradeLogger.listDailyDates(mode); }
    catch (_) { files = []; }
    const rows = [];
    for (const f of files) {
      const c = await countTradesFile(mode, f.date, f.size, f.mtimeMs);
      rows.push({ date: f.date, size: f.size, mtimeMs: f.mtimeMs, trades: c.trades, checkpoints: c.checkpoints });
    }
    out[mode] = rows;
  }
  res.json({ success: true, modes: out });
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ success: false, error: err.message });
  }
});

// ── GET /trade-logs/counts — file count per mode, trades + skips ────────────
// Cheap: directory listings only, no JSONL parsing. Powers the strategy chip
// bar + tab badges so the UI can render one strategy at a time yet still show
// every strategy's size without fetching all of them.
router.get("/counts", (_req, res) => {
  const files = {}, skips = {};
  for (const mode of MODES) {
    try { files[mode] = tradeLogger.listDailyDates(mode).length; } catch (_) { files[mode] = 0; }
    try { skips[mode] = skipLogger.listDates(mode).length; }      catch (_) { skips[mode] = 0; }
  }
  res.json({ success: true, files, skips });
});

// ── GET /trade-logs/view — parsed JSONL for one file ────────────────────────
// Legacy (no ?page)  → { success, mode, date, count, trades: [all] }
// Paged (?page=...)  → { success, mode, date, page, pageSize, total, count, trades: [slice] }
router.get("/view", async (req, res) => {
  const mode = String(req.query.mode || "").toLowerCase();
  const date = String(req.query.date || "");
  if (!validMode(mode)) return res.status(400).json({ success: false, error: "bad mode" });
  if (!validDate(date)) return res.status(400).json({ success: false, error: "bad date" });
  const paging = parsePaging(req, 25);
  let fp;
  try { fp = tradeLogger.dailyFilePathFor(mode, date); }
  catch (err) { return res.status(500).json({ success: false, error: err.message }); }
  if (!paging) {
    const trades = await readParsedAsync(fp);
    return res.json({ success: true, mode, date, count: trades.length, trades });
  }
  const start = (paging.page - 1) * (paging.all ? 0 : paging.pageSize);
  const { total, slice } = await readPageAsync(fp, "trades", start, paging.pageSize);
  res.json({
    success: true,
    mode, date,
    page: paging.page, pageSize: paging.all ? total : paging.pageSize, all: paging.all,
    total, count: slice.length,
    trades: slice,
  });
});

// ── GET /trade-logs/download — raw JSONL stream ─────────────────────────────
router.get("/download", async (req, res) => {
  const mode = String(req.query.mode || "").toLowerCase();
  const date = String(req.query.date || "");
  if (!validMode(mode)) return res.status(400).send("bad mode");
  if (!validDate(date)) return res.status(400).send("bad date");
  const fp = tradeLogger.dailyFilePathFor(mode, date);
  if (!(await fileExists(fp))) return res.status(404).send("file not found");
  if (wantsAi(req)) {
    return sendAiMarkdown(res, await readParsedAsync(fp),
      `${mode}_paper_trades_${date}_AI`,
      { title: `${mode.toUpperCase()} paper trades`, source: `Trade Logs · ${mode} · ${date}`, range: date });
  }
  const filename = `${mode}_paper_trades_${date}.txt`;
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  _pipeFile(fp, res);
});

// A file deleted between the exists-check and the open (paper reset, disk
// clean-up) emits ENOENT on the stream; unhandled, that exits the process.
function _pipeFile(fp, res) {
  const rs = fs.createReadStream(fp);
  rs.on("error", (e) => {
    console.warn(`[trade-logs] download failed (${path.basename(fp)}): ${e.message}`);
    if (!res.headersSent) res.status(404).end(); else res.destroy(e);
  });
  rs.pipe(res);
}

// ── GET /trade-logs/download-all — concat ALL daily JSONLs for a mode ───────
// Oldest first so the resulting file reads as a chronological log.
router.get("/download-all", (req, res) => {
  const mode = String(req.query.mode || "").toLowerCase();
  if (!validMode(mode)) return res.status(400).send("bad mode");
  let dates;
  try { dates = tradeLogger.listDailyDates(mode); }
  catch (_) { dates = []; }
  if (!dates.length) return res.status(404).send("no files for this mode");
  // listDailyDates is newest-first; reverse for chronological output.
  dates.sort((a, b) => a.date.localeCompare(b.date));
  const today = tradeLogger.istDateString();
  if (wantsAi(req)) {
    return runAiStream(req, res, dates.map(d => tradeLogger.dailyFilePathFor(mode, d.date)), "trades",
      `${mode}_paper_trades_ALL_${today}_AI`,
      { title: `${mode.toUpperCase()} paper trades (all history)`, source: `Trade Logs · ${mode} · all days`,
        range: dates.length ? `${dates[0].date} → ${dates[dates.length - 1].date}` : "" });
  }
  const filename = `${mode}_paper_trades_ALL_${today}.txt`;
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  (function writeNext(i) {
    if (i >= dates.length) return res.end();
    const fp = tradeLogger.dailyFilePathFor(mode, dates[i].date);
    const rs = fs.createReadStream(fp);
    rs.on("end", () => writeNext(i + 1));
    rs.on("error", () => writeNext(i + 1));
    rs.pipe(res, { end: false });
  })(0);
});

// ── GET /trade-logs/download-everything — concat ALL daily JSONLs, ALL modes ─
// One button to grab every strategy's logs. Grouped by mode, oldest-first within
// each mode. Each JSONL line carries its own "mode" field, so the merged file
// stays self-describing regardless of ordering.
router.get("/download-everything", (req, res) => {
  // Optional inclusive date-range filter. Either bound may be omitted.
  const from = validDate(String(req.query.from || "")) ? String(req.query.from) : null;
  const to = validDate(String(req.query.to || "")) ? String(req.query.to) : null;
  if (from && to && from > to) return res.status(400).send("from date is after to date");
  const inRange = (d) => (!from || d >= from) && (!to || d <= to);
  const files = []; // flat list of { mode, date }, in download order
  for (const mode of MODES) {
    let dates;
    try { dates = tradeLogger.listDailyDates(mode); }
    catch (_) { dates = []; }
    dates.sort((a, b) => a.date.localeCompare(b.date)); // oldest-first per mode
    for (const d of dates) if (inRange(d.date)) files.push({ mode, date: d.date });
  }
  if (!files.length) return res.status(404).send("no trade logs found for the selected range");
  const today = tradeLogger.istDateString();
  const rangeTag = (from || to) ? `_${from || "start"}_to_${to || today}` : "";
  if (wantsAi(req)) {
    const dts = files.map(f => f.date).sort();
    return runAiStream(req, res, files.map(f => tradeLogger.dailyFilePathFor(f.mode, f.date)), "trades",
      `all_strategies_paper_trades_ALL${rangeTag}_${today}_AI`,
      { title: "All strategies — paper trades", source: "Trade Logs · Download Everything",
        range: `${from || dts[0]} → ${to || dts[dts.length - 1]}` });
  }
  const filename = `all_strategies_paper_trades_ALL${rangeTag}_${today}.txt`;
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  (function writeNext(i) {
    if (i >= files.length) return res.end();
    const fp = tradeLogger.dailyFilePathFor(files[i].mode, files[i].date);
    const rs = fs.createReadStream(fp);
    rs.on("end", () => writeNext(i + 1));
    rs.on("error", () => writeNext(i + 1));
    rs.pipe(res, { end: false });
  })(0);
});



// ── POST /trade-logs/delete — delete one file (write op, gated) ─────────────
router.post("/delete", (req, res) => {
  const mode = String(req.query.mode || req.body?.mode || "").toLowerCase();
  const date = String(req.query.date || req.body?.date || "");
  if (!validMode(mode)) return res.status(400).json({ success: false, error: "bad mode" });
  if (!validDate(date)) return res.status(400).json({ success: false, error: "bad date" });
  const fp = tradeLogger.dailyFilePathFor(mode, date);
  try {
    fs.unlinkSync(fp);
    console.log(`[trade-logs] deleted ${fp}`);
    res.json({ success: true, deleted: path.basename(fp) });
  } catch (err) {
    if (err.code === "ENOENT") return res.status(404).json({ success: false, error: "file not found" });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /trade-logs/delete-all — delete every daily file for a mode ────────
router.post("/delete-all", (req, res) => {
  const mode = String(req.query.mode || req.body?.mode || "").toLowerCase();
  if (!validMode(mode)) return res.status(400).json({ success: false, error: "bad mode" });
  let dates;
  try { dates = tradeLogger.listDailyDates(mode); }
  catch (_) { dates = []; }
  const deleted = [];
  const failed = [];
  for (const d of dates) {
    const fp = tradeLogger.dailyFilePathFor(mode, d.date);
    try { fs.unlinkSync(fp); deleted.push(d.date); }
    catch (err) { if (err.code !== "ENOENT") failed.push({ date: d.date, error: err.message }); }
  }
  console.log(`[trade-logs] delete-all mode=${mode} removed=${deleted.length} failed=${failed.length}`);
  res.json({ success: failed.length === 0, mode, deleted, failed });
});

// Count skip lines + per-gate buckets for a daily skip JSONL.
async function countSkipsFile(mode, date, size, mtimeMs) {
  let s = null;
  try { s = await scanFileCached(skipLogger.filePathFor(mode, date), "skips", size, mtimeMs); }
  catch (_) { /* unknown mode */ }
  return s ? { total: s.total, byGate: { ...s.byGate } } : { total: 0, byGate: {} };
}

// ── GET /trade-logs/skips/list — daily skip files. Same paging contract as /list.
//   ?sort=date|skips|size|mtime  ?q= matches the date or any gate name in the file
const SKIP_SORTS = { date: r => r.date, skips: r => r.total, size: r => r.size, mtime: r => r.mtimeMs };
router.get("/skips/list", async (req, res) => {
  try {
  const requestedMode = String(req.query.mode || "").toLowerCase();
  const paging = parsePaging(req);

  if (requestedMode) {
    if (!validMode(requestedMode)) return res.status(400).json({ success: false, error: "bad mode" });
    let dates;
    try { dates = skipLogger.listDates(requestedMode); }
    catch (_) { dates = []; }
    const sort = parseSort(req, SKIP_SORTS, "date", "desc");
    const q = parseQuery(req);
    let files = filterDateRange(dates, req);
    const count = async (f) => {
      if (f.total !== undefined) return f;
      const c = await countSkipsFile(requestedMode, f.date, f.size, f.mtimeMs);
      return { date: f.date, size: f.size, mtimeMs: f.mtimeMs, total: c.total, byGate: c.byGate };
    };
    // A gate-name search or a sort by skip count needs every file's gate
    // tally; both come from the cached per-file scan.
    if (q || sort.key === "skips") {
      const all = [];
      for (const f of files) all.push(await count(f));
      files = q
        ? all.filter(f => f.date.includes(q) || Object.keys(f.byGate).some(g => g.toLowerCase().includes(q)))
        : all;
    }
    const pg = pageOf(sortRows(files, SKIP_SORTS[sort.key], sort.dir), paging);
    const rows = [];
    for (const f of pg.rows) rows.push(await count(f));
    return res.json({
      success: true,
      mode: requestedMode,
      page: pg.page,
      pageSize: pg.pageSize,
      all: pg.all,
      total: files.length,
      unfilteredTotal: dates.length,
      count: rows.length,
      sort: sort.key, dir: sort.dir,
      rows,
    });
  }

  const out = {};
  for (const mode of MODES) {
    let files;
    try { files = skipLogger.listDates(mode); }
    catch (_) { files = []; }
    const rows = [];
    for (const f of files) {
      const c = await countSkipsFile(mode, f.date, f.size, f.mtimeMs);
      rows.push({ date: f.date, size: f.size, mtimeMs: f.mtimeMs, total: c.total, byGate: c.byGate });
    }
    out[mode] = rows;
  }
  res.json({ success: true, modes: out });
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ success: false, error: err.message });
  }
});

// ── GET /trade-logs/skips/view — parsed JSONL for one skip file ─────────────
router.get("/skips/view", async (req, res) => {
  const mode = String(req.query.mode || "").toLowerCase();
  const date = String(req.query.date || "");
  if (!validMode(mode)) return res.status(400).json({ success: false, error: "bad mode" });
  if (!validDate(date)) return res.status(400).json({ success: false, error: "bad date" });
  const paging = parsePaging(req, 25);
  let fp;
  try { fp = skipLogger.filePathFor(mode, date); }
  catch (err) { return res.status(500).json({ success: false, error: err.message }); }
  if (!paging) {
    const skips = await readParsedAsync(fp);
    return res.json({ success: true, mode, date, count: skips.length, skips });
  }
  const start = (paging.page - 1) * (paging.all ? 0 : paging.pageSize);
  const { total, slice } = await readPageAsync(fp, "skips", start, paging.pageSize);
  res.json({
    success: true,
    mode, date,
    page: paging.page, pageSize: paging.all ? total : paging.pageSize, all: paging.all,
    total, count: slice.length,
    skips: slice,
  });
});

// ── GET /trade-logs/skips/download — raw JSONL stream ───────────────────────
router.get("/skips/download", async (req, res) => {
  const mode = String(req.query.mode || "").toLowerCase();
  const date = String(req.query.date || "");
  if (!validMode(mode)) return res.status(400).send("bad mode");
  if (!validDate(date)) return res.status(400).send("bad date");
  const fp = skipLogger.filePathFor(mode, date);
  if (!(await fileExists(fp))) return res.status(404).send("file not found");
  if (wantsAi(req)) {
    return sendAiSkipMarkdown(res, await readParsedAsync(fp),
      `${mode}_paper_skips_${date}_AI`,
      { title: `${mode.toUpperCase()} skips`, source: `Trade Logs · skips · ${mode} · ${date}`, range: date });
  }
  const filename = `${mode}_paper_skips_${date}.txt`;
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  _pipeFile(fp, res);
});

// ── GET /trade-logs/skips/download-all — concat ALL daily skip JSONLs ───────
router.get("/skips/download-all", (req, res) => {
  const mode = String(req.query.mode || "").toLowerCase();
  if (!validMode(mode)) return res.status(400).send("bad mode");
  let dates;
  try { dates = skipLogger.listDates(mode); }
  catch (_) { dates = []; }
  if (!dates.length) return res.status(404).send("no files for this mode");
  dates.sort((a, b) => a.date.localeCompare(b.date));
  const today = skipLogger.istDateString();
  if (wantsAi(req)) {
    return runAiStream(req, res, dates.map(d => skipLogger.filePathFor(mode, d.date)), "skips",
      `${mode}_paper_skips_ALL_${today}_AI`,
      { title: `${mode.toUpperCase()} skips (all history)`, source: `Trade Logs · skips · ${mode} · all days`,
        range: dates.length ? `${dates[0].date} → ${dates[dates.length - 1].date}` : "" });
  }
  const filename = `${mode}_paper_skips_ALL_${today}.txt`;
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  (function writeNext(i) {
    if (i >= dates.length) return res.end();
    const fp = skipLogger.filePathFor(mode, dates[i].date);
    const rs = fs.createReadStream(fp);
    rs.on("end", () => writeNext(i + 1));
    rs.on("error", () => writeNext(i + 1));
    rs.pipe(res, { end: false });
  })(0);
});

// ── GET /trade-logs/skips/download-everything — concat ALL skip JSONLs, ALL modes ─
// One button for every strategy's skip logs. Grouped by mode, oldest-first within
// each mode. Each line carries its own "mode" field, so the merge stays self-describing.
router.get("/skips/download-everything", (req, res) => {
  const files = []; // flat list of { mode, date }, in download order
  for (const mode of MODES) {
    let dates;
    try { dates = skipLogger.listDates(mode); }
    catch (_) { dates = []; }
    dates.sort((a, b) => a.date.localeCompare(b.date)); // oldest-first per mode
    for (const d of dates) files.push({ mode, date: d.date });
  }
  if (!files.length) return res.status(404).send("no skip logs found");
  const today = skipLogger.istDateString();
  if (wantsAi(req)) {
    const dts = files.map(f => f.date).sort();
    return runAiStream(req, res, files.map(f => skipLogger.filePathFor(f.mode, f.date)), "skips",
      `all_strategies_paper_skips_ALL_${today}_AI`,
      { title: "All strategies — skips", source: "Trade Logs · skips · Download Everything",
        range: dts.length ? `${dts[0]} → ${dts[dts.length - 1]}` : "" });
  }
  const filename = `all_strategies_paper_skips_ALL_${today}.txt`;
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  (function writeNext(i) {
    if (i >= files.length) return res.end();
    const fp = skipLogger.filePathFor(files[i].mode, files[i].date);
    const rs = fs.createReadStream(fp);
    rs.on("end", () => writeNext(i + 1));
    rs.on("error", () => writeNext(i + 1));
    rs.pipe(res, { end: false });
  })(0);
});

// ── POST /trade-logs/skips/delete — delete one skip file (gated) ────────────
router.post("/skips/delete", (req, res) => {
  const mode = String(req.query.mode || req.body?.mode || "").toLowerCase();
  const date = String(req.query.date || req.body?.date || "");
  if (!validMode(mode)) return res.status(400).json({ success: false, error: "bad mode" });
  if (!validDate(date)) return res.status(400).json({ success: false, error: "bad date" });
  const fp = skipLogger.filePathFor(mode, date);
  try {
    fs.unlinkSync(fp);
    console.log(`[trade-logs] deleted skip file ${fp}`);
    res.json({ success: true, deleted: path.basename(fp) });
  } catch (err) {
    if (err.code === "ENOENT") return res.status(404).json({ success: false, error: "file not found" });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /trade-logs/skips/delete-all — delete every daily skip file ────────
router.post("/skips/delete-all", (req, res) => {
  const mode = String(req.query.mode || req.body?.mode || "").toLowerCase();
  if (!validMode(mode)) return res.status(400).json({ success: false, error: "bad mode" });
  let dates;
  try { dates = skipLogger.listDates(mode); }
  catch (_) { dates = []; }
  const deleted = [];
  const failed = [];
  for (const d of dates) {
    const fp = skipLogger.filePathFor(mode, d.date);
    try { fs.unlinkSync(fp); deleted.push(d.date); }
    catch (err) { if (err.code !== "ENOENT") failed.push({ date: d.date, error: err.message }); }
  }
  console.log(`[trade-logs] skips delete-all mode=${mode} removed=${deleted.length} failed=${failed.length}`);
  res.json({ success: failed.length === 0, mode, deleted, failed });
});

// ── GET /trade-logs/audit — settings audit entries (newest first) ───────────
// Filters (key, action, noted, q) are applied server-side. ?page= enables paging.
//   ?q= searches key / note / source / from / to   ?sort=ts|action|key|source  ?dir=asc|desc
const AUDIT_SORTS = { ts: e => e.ts, action: e => e.action, key: e => e.key, source: e => e.source };
router.get("/audit", (req, res) => {
  const key    = req.query.key || null;
  const action = req.query.action || null;
  const onlyNoted = String(req.query.noted || "") === "1";
  const paging = parsePaging(req, 25);
  const q = parseQuery(req);
  const sort = parseSort(req, AUDIT_SORTS, "ts", "desc");

  // When paged, read full filtered set then slice. When not paged, honor legacy ?limit=.
  const limit = paging
    ? 100000
    : Math.min(parseInt(req.query.limit, 10) || 1000, 5000);

  let entries;
  try { entries = settingsAudit.readAuditLog({ limit, key, action }); }
  catch (err) { return res.status(500).json({ success: false, error: err.message }); }
  if (onlyNoted) entries = entries.filter(e => typeof e.note === "string" && e.note.trim().length > 0);

  if (!paging) {
    return res.json({ success: true, count: entries.length, entries });
  }
  if (q) {
    const hay = (v) => (v === null || v === undefined ? "" : String(v)).toLowerCase();
    entries = entries.filter(e => [e.key, e.note, e.source, e.action, e.from, e.to].some(v => hay(v).includes(q)));
  }
  // readAuditLog is newest-first already, which is the default ts/desc order.
  if (!(sort.key === "ts" && sort.dir === "desc")) entries = sortRows(entries, AUDIT_SORTS[sort.key], sort.dir);
  const total = entries.length;
  const pg = pageOf(entries, paging);
  res.json({
    success: true,
    page: pg.page, pageSize: pg.pageSize, all: pg.all,
    total, count: pg.rows.length,
    sort: sort.key, dir: sort.dir,
    entries: pg.rows,
  });
});

// Which strategy sections to show — mirrors sidebar/Settings master toggles.
function enabledModesFromEnv() {
  const on = (v) => String(v == null ? "true" : v).toLowerCase() === "true";
  return {
    ema_rsi_st:    on(process.env.EMA_RSI_ST_MODE_ENABLED),
    // EMA_RSI_ST_V2 defaults OFF (every other mode defaults ON), so it is
    // compared explicitly rather than through the default-true on().
    ema_rsi_st_v2: String(process.env.EMA_RSI_ST_V2_MODE_ENABLED || "false").toLowerCase() === "true",
    // ST_RSI_PIV_BB defaults OFF like V2.
    st_rsi_piv_bb: String(process.env.ST_RSI_PIV_BB_MODE_ENABLED || "false").toLowerCase() === "true",
    // SAIL_VWAP_ST defaults OFF.
    sail_vwap_st: String(process.env.SAIL_VWAP_ST_MODE_ENABLED || "false").toLowerCase() === "true",
    // PIVOT_EMA_ST family defaults ON.
    pivot_ema_st: on(process.env.PIVOT_EMA_ST_MODE_ENABLED),
    // GAP_RUNAWAY + its stock scanner default ON.
    gap_runaway: on(process.env.GAP_RUNAWAY_MODE_ENABLED),
    gap_runaway_stk: on(process.env.GAP_RUNAWAY_STK_MODE_ENABLED),
    itm20_scalp: on(process.env.ITM20_SCALP_MODE_ENABLED),
    ema9_cross: on(process.env.EMA9_CROSS_MODE_ENABLED),
    bb_rsi:    on(process.env.BB_RSI_MODE_ENABLED),
    pa:       on(process.env.PA_MODE_ENABLED),
    orb:      on(process.env.ORB_MODE_ENABLED),
    ema9vwap: on(process.env.EMA9VWAP_MODE_ENABLED),
    trend_pb: on(process.env.TREND_PB_MODE_ENABLED),
    trend_day_scalp: on(process.env.TDS_MODE_ENABLED),
  ha_scalp: on(process.env.HA_SCALP_MODE_ENABLED),
    prev_orb_scalp: on(process.env.PREV_ORB_SCALP_MODE_ENABLED),
    rsi_pivot_st: on(process.env.RSI_PIVOT_ST_MODE_ENABLED),
    simple930: on(process.env.SIMPLE930_MODE_ENABLED),
    early_bird: on(process.env.EARLYBIRD_MODE_ENABLED),
    // Every pair ships OFF.
    ...Object.fromEntries(PAIR_LOG_MODES.map(m => [m.key, String(process.env[m.enabledKey] || "false").toLowerCase() === "true"])),
  };
}

// ── GET /trade-logs — UI page ───────────────────────────────────────────────
router.get("/", (req, res) => {
  const enabled = enabledModesFromEnv();
  // Server Logs + Cache Files tabs are gated by the same toggles that used to gate
  // their (now-removed) Settings top-bar buttons. Login Logs is always available.
  // A demo session gets neither the owner-only tabs nor Reset Data. They are
  // dropped here rather than left to fail: each tab is an iframe onto a page
  // the demo policy refuses, so leaving them renders a refusal card in a frame.
  const isDemo = require("../utils/demoMode").isDemo();
  const showLogsTab  = !isDemo && (process.env.UI_SHOW_LOGS ?? "true").toLowerCase() === "true";
  const showCacheTab = !isDemo && (process.env.UI_SHOW_CACHE_FILES ?? "true").toLowerCase() === "true";
  const showLoginLogsTab = !isDemo;
  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1.0"/>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  ${faviconLink()}
  <title>Trade Logs — Trading BOT</title>
  <style>
    *, *::before, *::after { box-sizing:border-box; margin:0; padding:0; }
    html, body { height:100%; }
    body { font-family:'IBM Plex Sans',sans-serif; background:#080c14; color:#c8d8f0; }
    ${sidebarCSS()}
    ${modalCSS()}
    .page { padding:22px 28px 80px; }
    h1 { font-size:1.05rem; color:#60a5fa; font-weight:600; margin-bottom:4px; }
    .sub { font-size:0.72rem; color:var(--muted-1,#8ba1c2); margin-bottom:18px; }
    .tabs-row { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; border-bottom:1px solid #1a2236; margin-bottom:14px; flex-wrap:wrap; }
    .tabs { display:flex; gap:6px; }
    .page-size-ctrl { display:flex; align-items:center; gap:8px; padding-bottom:6px; font-size:0.66rem; color:var(--muted-1,#8ba1c2); text-transform:uppercase; letter-spacing:0.5px; }
    .page-size-ctrl select { padding:5px 9px; background:#0a1528; border:1px solid #1e3a5a; border-radius:6px; color:#c8d8f0; font-family:inherit; font-size:0.72rem; outline:none; }
    .pager { display:flex; align-items:center; justify-content:space-between; padding:8px 14px; background:#08111e; border-top:1px solid #121a2a; gap:10px; flex-wrap:wrap; }
    .pager-info { font-size:0.66rem; color:var(--muted-1,#8ba1c2); font-family:'IBM Plex Mono',monospace; }
    .pager-btns { display:flex; align-items:center; gap:6px; }
    .pager-btns button { font-size:0.66rem; padding:3px 10px; background:#0a1528; border:1px solid #1e3a5a; border-radius:5px; color:#94a3b8; cursor:pointer; font-family:inherit; }
    .pager-btns button:hover:not(:disabled) { color:#60a5fa; border-color:#3b82f6; }
    .pager-btns button:disabled { opacity:0.35; cursor:not-allowed; }
    .pager-btns .pager-page { font-size:0.66rem; color:#94a3b8; font-family:'IBM Plex Mono',monospace; padding:0 4px; }
    .tab { padding:9px 16px; cursor:pointer; font-size:0.74rem; font-weight:600; color:var(--muted-1,#8ba1c2); border-bottom:2px solid transparent; user-select:none; }
    .tab.active { color:#60a5fa; border-bottom-color:#3b82f6; }
    .tab .badge { display:inline-block; margin-left:6px; padding:1px 7px; font-size:0.6rem; background:#0a1528; border:1px solid #1e3a5a; border-radius:999px; color:#94a3b8; }
    .tab-pane { display:none; }
    .tab-pane.active { display:block; }
    /* Embedded pages (Login Logs / Server Logs / Cache Files) shown in an iframe tab */
    .embed-frame { width:100%; height:calc(100vh - 168px); min-height:480px; border:0; border-radius:10px; background:#080c14; display:block; }
    .mode-section { margin-bottom:22px; background:#0a1018; border:1px solid #1a2236; border-radius:8px; overflow:hidden; }
    .mode-head { display:flex; align-items:center; justify-content:space-between; padding:10px 14px; background:#0d1320; border-bottom:1px solid #1a2236; }
    .mode-name { font-weight:700; font-size:0.78rem; letter-spacing:0.5px; text-transform:uppercase; }
    .mode-ema_rsi_st    { color:#60a5fa; }
    .mode-ema_rsi_st_v2 { color:#7dd3fc; }
    .mode-pairmk { color:#5eead4; }
    .mode-st_rsi_piv_bb { color:#bef264; }
    .mode-sail_vwap_st { color:#fecdd3; }
    .mode-pivot_ema_st { color:#7dd3fc; }
    .mode-gap_runaway { color:#c4b5fd; }
    .mode-gap_runaway_stk { color:#d8b4fe; }
    .mode-itm20_scalp { color:#67e8f9; }
    .mode-ema9_cross { color:#fcd34d; }
    .mode-bb_rsi    { color:#fbbf24; }
    .mode-pa       { color:#a78bfa; }
    .mode-orb      { color:#10b981; }
    .mode-ema9vwap { color:#06b6d4; }
    .mode-trend_pb { color:#ec4899; }
    .mode-trend_day_scalp { color:#a855f7; }
.mode-ha_scalp { color:#f97316; }
.mode-prev_orb_scalp { color:#e879f9; }
    .mode-rsi_pivot_st { color:#facc15; }
    .mode-simple930 { color:#fb923c; }
    .mode-early_bird { color:#14b8a6; }
    .mode-meta { font-size:0.68rem; color:var(--muted-1,#8ba1c2); }

    /* Strategy chip bar — shows ONE strategy's table at a time so the page
       stops being a 9-section scroll. Sticky so switching never needs a scroll
       back up. Horizontally scrollable on phones. */
    .mode-chips { position:sticky; top:var(--chips-top,0px); z-index:20; display:flex; gap:7px; align-items:center; margin-bottom:12px; padding:8px 0; background:#080c14; flex-wrap:wrap; }
    .mode-chip { flex:0 0 auto; display:inline-flex; align-items:center; gap:6px; min-height:34px; padding:6px 12px; font-size:0.68rem; font-weight:600; letter-spacing:0.4px; text-transform:uppercase; background:#0a1018; border:1px solid #1a2236; border-radius:999px; color:var(--muted-1,#8ba1c2); cursor:pointer; font-family:inherit; white-space:nowrap; }
    .mode-chip:hover { border-color:#2a3f5f; }
    .mode-chip.active { background:#0e1a2e; border-color:#2d5b96; color:#dbeafe; }
    .mode-chip .chip-n { font-family:'IBM Plex Mono',monospace; font-size:0.62rem; padding:1px 6px; border-radius:999px; background:#0a1528; border:1px solid #1e3a5a; color:#94a3b8; }
    .mode-chip.active .chip-n { background:#123055; color:#bfdbfe; }
    .mode-chip.empty-mode { opacity:0.45; }

    table { width:100%; border-collapse:collapse; font-size:0.72rem; }
    th, td { padding:8px 12px; text-align:left; border-bottom:1px solid #121a2a; }
    th { background:#0a0e18; color:var(--muted-1,#8ba1c2); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; font-size:0.62rem; }
    tr:hover td { background:#0d1320; }
    .empty { padding:18px 14px; color:var(--muted-1,#8ba1c2); font-size:0.72rem; font-style:italic; }
    .btn { font-size:0.66rem; font-weight:600; padding:4px 10px; border-radius:5px; border:1px solid; cursor:pointer; font-family:inherit; text-decoration:none; display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
    .btn-view     { background:#071428; border-color:#0e2850; color:#60a5fa; }
    .btn-download { background:#060a14; border-color:#0e1a28; color:#818cf8; }
    .btn-delete   { background:#180508; border-color:#401018; color:#f87171; }
    .btn-restore  { background:#07140a; border-color:#14401f; color:#34d399; }
    .btn:hover { filter:brightness(1.2); }
    .actions { display:flex; gap:5px; }
    .files-toolbar { display:flex; justify-content:flex-end; align-items:center; gap:10px; margin-bottom:14px; flex-wrap:wrap; }
    .dl-range-lbl { font-size:0.68rem; color:var(--muted-1,#8ba1c2); display:flex; align-items:center; gap:5px; }
    .dl-range-inp { font-size:0.68rem; padding:4px 6px; border:1px solid #cfe0f4; border-radius:5px; background:#fff; color:#1d3a5f; }
    .btn-download-all { font-size:0.72rem; padding:7px 14px; }
    .num { font-family:'IBM Plex Mono',monospace; }
    .filt-bar { display:flex; gap:8px; margin-bottom:12px; flex-wrap:wrap; align-items:center; }
    .filt-bar input, .filt-bar select { padding:6px 10px; background:#0a1528; border:1px solid #1e3a5a; border-radius:6px; color:#c8d8f0; font-family:inherit; font-size:0.72rem; outline:none; }
    .filt-bar label { font-size:0.66rem; color:var(--muted-1,#8ba1c2); text-transform:uppercase; letter-spacing:0.5px; }
    /* Sortable column headers — the click sends ?sort=&dir= to the server. */
    .th-sort { background:none; border:0; padding:0; margin:0; font:inherit; color:inherit; text-transform:inherit; letter-spacing:inherit; cursor:pointer; display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
    .th-sort:hover, .th-sort.on { color:#60a5fa; }
    .th-sort .sort-ind { font-size:0.7em; opacity:0.85; }
    .sort-mobile { display:none; }
    .badge-ck { display:inline-block; padding:1px 7px; font-size:0.6rem; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.3); border-radius:4px; color:#fbbf24; margin-left:6px; }

    /* Audit table */
    .audit-row.has-note { background:rgba(96,165,250,0.04); }
    .audit-row.has-note td:first-child { border-left:2px solid #3b82f6; }
    .audit-note { display:block; margin-top:4px; font-size:0.66rem; color:#94a3b8; font-style:italic; }
    .act-add    { color:#10b981; }
    .act-update { color:#f59e0b; }
    .act-delete { color:#ef4444; }
    .from-val { color:#fca5a5; font-family:'IBM Plex Mono',monospace; }
    .to-val   { color:#86efac; font-family:'IBM Plex Mono',monospace; }

    /* Trade-view modal */
    .tv-overlay { display:none; position:fixed; inset:0; background:rgba(0,0,0,0.7); z-index:1000; align-items:flex-start; justify-content:center; padding:40px 16px; overflow-y:auto; }
    .tv-overlay.visible { display:flex; }
    .tv-box { width:100%; max-width:1100px; background:#0a1018; border:1px solid #1a2236; border-radius:10px; }
    .tv-head { display:flex; align-items:center; justify-content:space-between; padding:14px 18px; border-bottom:1px solid #1a2236; }
    .tv-title { font-size:0.85rem; font-weight:600; color:#c8d8f0; }
    .tv-close { background:transparent; border:none; color:var(--muted-1,#8ba1c2); cursor:pointer; font-size:1.2rem; padding:0 6px; }
    .tv-body { padding:12px 18px 18px; max-height:70vh; overflow-y:auto; }
    .tv-body table { font-size:0.68rem; }
    .tv-body pre { background:#0d1320; border:1px solid #1a2236; border-radius:5px; padding:9px 11px; font-family:'IBM Plex Mono',monospace; font-size:0.66rem; color:#94a3b8; white-space:pre-wrap; word-break:break-all; }

    @media (max-width:640px) {
      html, body { height:auto; }
      body { display:block; height:auto; overflow-x:hidden; }
      .page { padding:14px 12px 70px; }

      .mode-chip { min-height:44px; padding:8px 14px; } /* thumb-sized hit area on phones */

      /* Data tables → one card per row. At 440px the files table needed 523px
         and the audit table far more, so the actions sat outside the screen
         behind the table's own horizontal scroll. Cards need no sideways
         scroll at all: the <th> text is re-printed per cell from data-label. */
      table.log-table, table.log-table tbody, table.log-table tr, table.log-table td { display:block; width:100%; }
      table.log-table { overflow:visible; padding:8px; }
      table.log-table thead { display:none; }
      table.log-table tr { margin:0 0 10px; background:#0d1320; border:1px solid #1a2236; border-radius:8px; overflow:hidden; }
      table.log-table tr:last-child { margin-bottom:0; }
      table.log-table td { display:flex; align-items:center; justify-content:space-between; gap:12px;
                           padding:9px 12px; text-align:right; border-bottom:1px solid #121a2a; word-break:break-word; }
      table.log-table td:last-child { border-bottom:0; }
      table.log-table td[data-label]::before { content:attr(data-label); flex:0 0 auto; text-align:left;
                                               font-size:0.6rem; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;
                                               color:var(--muted-1,#8ba1c2); }
      table.log-table tr:hover td { background:transparent; } /* hover paint is noise on touch */
      table.log-table td.cell-actions { justify-content:flex-end; flex-wrap:wrap; background:#0a1018; }
      table.log-table .actions { flex-wrap:wrap; justify-content:flex-end; gap:6px; }
      table.log-table .btn { min-height:44px; padding:8px 12px; font-size:0.7rem; }
      .empty { padding:14px 12px; }

      /* Section header stacks; its button row already wraps. */
      .mode-head { flex-direction:column; align-items:stretch; gap:8px; }
      .mode-head > div:last-child { justify-content:flex-start; }

      /* Toolbars / filters: full-width controls beat a squeezed single line. */
      .files-toolbar { gap:8px; }
      .files-toolbar .btn-download-all { flex:1 1 100%; justify-content:center; min-height:44px; }
      .dl-range-lbl { flex:1 1 calc(50% - 4px); }
      .dl-range-inp { flex:1; min-height:40px; }
      .filt-bar input[type="text"], .filt-bar select { flex:1 1 100%; min-height:44px; font-size:16px; }
      .filt-bar .dl-range-lbl { flex:1 1 calc(50% - 4px); }
      /* thead is hidden in card mode, so sorting moves to a select. */
      .filt-bar select.sort-mobile { display:block; }
      .tab { padding:9px 10px; font-size:0.7rem; min-height:44px; display:inline-flex; align-items:center; }
      .page-size-ctrl { padding-bottom:8px; }
      .page-size-ctrl select { min-height:44px; font-size:16px; }
      .dl-range-inp { min-height:44px; }
      .pager-btns button { min-height:44px; padding:6px 14px; }

      /* Modal: full-bleed sheet, and let the page behind it do the scrolling
         instead of a 70vh box inside a 100vh overlay. */
      .tv-overlay { padding:12px 8px 32px; align-items:flex-start; }
      .tv-head { padding:12px 14px; }
      .tv-body { padding:10px 12px 16px; max-height:none; }
      .tv-close { min-width:44px; min-height:44px; }
      .embed-frame { height:calc(100vh - 260px); min-height:360px; }

      :root[data-theme="light"] table.log-table tr { background:#fff; border-color:#e0e4ea; }
      :root[data-theme="light"] table.log-table td { border-bottom-color:#eef2f7; }
      :root[data-theme="light"] table.log-table td.cell-actions { background:#f8fafc; }
    }
    /* The five tabs need 546px on one line, and .main-content clips instead of
       scrolling below sharedNav's 768px breakpoint — so Login Logs, Server Logs
       and Cache Files were painted past the right edge and could not be reached
       at any scroll position. Not cramped: gone. */
    @media (max-width:768px) {
      .tabs { flex-wrap:wrap; }
      /* Chips: the sideways scroller hid half the strategies behind a swipe
         nobody finds, and sticky spent viewport height on a phone. Wrap them
         instead — every strategy is one tap away and the bar scrolls off with
         the page. */
      .mode-chips { position:static; flex-wrap:wrap; overflow-x:visible; padding:2px 0 10px; }
      /* .files-toolbar is justify-content:flex-end with no wrap, so once its
         four controls stopped fitting the overflow went off the LEFT edge —
         the From/To date pickers ended up at x=-171, clipped and unreachable. */
      .files-toolbar { flex-wrap:wrap; justify-content:flex-start; }
    }

    /* ── LIGHT THEME OVERRIDES ─────────────────────────────────────────
       Activated when UI_THEME=light. sharedNav.js sets data-theme="light"
       on <html> at runtime; these rules mirror the same palette used by
       Settings / Dashboard so this page matches the rest of the app. */
    :root[data-theme="light"] body { background:#f4f6f9; color:#334155; }
    :root[data-theme="light"] .page { color:#334155; }
    :root[data-theme="light"] h1 { color:#1e40af; }
    :root[data-theme="light"] .sub { color:#4b5769; }
    :root[data-theme="light"] .sub code { background:#f1f5f9; padding:1px 5px; border-radius:3px; color:#475569; }
    :root[data-theme="light"] .tabs-row { border-bottom-color:#e0e4ea; }
    :root[data-theme="light"] .page-size-ctrl { color:#4b5769; }
    :root[data-theme="light"] .page-size-ctrl select { background:#fff; border-color:#e0e4ea; color:#334155; }
    :root[data-theme="light"] .pager { background:#f8fafc; border-top-color:#e0e4ea; }
    :root[data-theme="light"] .pager-info, :root[data-theme="light"] .pager-btns .pager-page { color:#4b5769; }
    :root[data-theme="light"] .pager-btns button { background:#fff; border-color:#e0e4ea; color:#475569; }
    :root[data-theme="light"] .pager-btns button:hover:not(:disabled) { color:#1e40af; border-color:#3b82f6; }
    :root[data-theme="light"] .tab { color:#5c6b7f; }
    :root[data-theme="light"] .tab.active { color:#1e40af; border-bottom-color:#3b82f6; }
    :root[data-theme="light"] .tab .badge { background:#f1f5f9; border-color:#e0e4ea; color:#4b5769; }
    :root[data-theme="light"] .mode-section { background:#fff; border-color:#e0e4ea; }
    :root[data-theme="light"] .mode-head { background:#f8fafc; border-bottom-color:#e0e4ea; }
    :root[data-theme="light"] .mode-meta { color:#5c6b7f; }
    :root[data-theme="light"] .mode-chips { background:#f4f6f9; }
    :root[data-theme="light"] .mode-chip { background:#fff; border-color:#e0e4ea; color:#4b5769; }
    :root[data-theme="light"] .mode-chip.active { background:#e8f1ff; border-color:#93c5fd; color:#1d4ed8; }
    :root[data-theme="light"] .mode-chip .chip-n { background:#f1f5f9; border-color:#e0e4ea; color:#5c6b7f; }
    :root[data-theme="light"] .mode-chip.active .chip-n { background:#dbeafe; color:#1d4ed8; }
    :root[data-theme="light"] th { background:#f1f5f9; color:#4b5769; }
    :root[data-theme="light"] th, :root[data-theme="light"] td { border-bottom-color:#e0e4ea; }
    :root[data-theme="light"] tr:hover td { background:#f8fafc; }
    :root[data-theme="light"] .empty { color:#5c6b7f; }
    :root[data-theme="light"] .filt-bar input,
    :root[data-theme="light"] .filt-bar select { background:#fff; border-color:#e0e4ea; color:#334155; }
    :root[data-theme="light"] .filt-bar label { color:#4b5769; }
    :root[data-theme="light"] .th-sort:hover, :root[data-theme="light"] .th-sort.on { color:#1d4ed8; }
    :root[data-theme="light"] .btn-view     { background:#eff6ff; border-color:#bfdbfe; color:#1e40af; }
    :root[data-theme="light"] .btn-download { background:#eef2ff; border-color:#c7d2fe; color:#4338ca; }
    :root[data-theme="light"] .btn-delete   { background:#fef2f2; border-color:#fecaca; color:#b91c1c; }
    :root[data-theme="light"] .btn-restore  { background:#ecfdf5; border-color:#a7f3d0; color:#047857; }
    :root[data-theme="light"] .tv-overlay { background:rgba(15,23,42,0.55); }
    :root[data-theme="light"] .tv-box { background:#fff; border-color:#e0e4ea; }
    :root[data-theme="light"] .tv-head { border-bottom-color:#e0e4ea; }
    :root[data-theme="light"] .tv-title { color:#1e293b; }
    :root[data-theme="light"] .tv-close { color:#5c6b7f; }
    :root[data-theme="light"] .tv-body pre { background:#f8fafc; border-color:#e0e4ea; color:#475569; }
    :root[data-theme="light"] .audit-row.has-note { background:rgba(59,130,246,0.04); }
    :root[data-theme="light"] .audit-note { color:#475569; }
    :root[data-theme="light"] .from-val { color:#b91c1c; }
    :root[data-theme="light"] .to-val   { color:#15803d; }
  </style>
</head>
<body>
<div class="app-shell">
${buildSidebar('tradeLogs', false)}
<div class="main-content">

<div class="top-bar">
  <div>
    <div class="top-bar-title">🗂 Trade Logs</div>
    <div class="top-bar-meta">Per-trade JSONL files · settings checkpoints · stored under ~/trading-data/trades</div>
  </div>
  <div class="top-bar-right">
    ${isDemo ? '' : `<button class="btn btn-delete" onclick="openResetDataModal()" title="Selectively reset data: paper trade history, skip history, cache, logs, or ticks — with an optional date range. Checking Paper with no date range also restores starting capital + wipes sessions for every mounted paper strategy (a running strategy is skipped)." style="font-size:0.72rem;padding:7px 14px;">🧹 Reset Data</button>`}
  </div>
</div>

<div class="page">
  <div class="tabs-row">
    <div class="tabs">
      <div class="tab active" data-tab="files" onclick="setTab('files')">📁 Trade Files <span class="badge" id="filesBadge">—</span></div>
      <div class="tab" data-tab="skips" onclick="setTab('skips')">🚫 Skip Logs <span class="badge" id="skipsBadge">—</span></div>
      <div class="tab" data-tab="audit" onclick="setTab('audit')">🔖 Checkpoints &amp; Settings Changes <span class="badge" id="auditBadge">—</span></div>
      ${showLoginLogsTab ? `<div class="tab" data-tab="loginlogs" onclick="setTab('loginlogs')">🔐 Login Logs</div>` : ''}
      ${showLogsTab ? `<div class="tab" data-tab="serverlogs" onclick="setTab('serverlogs')">📜 Server Logs</div>` : ''}
      ${showCacheTab ? `<div class="tab" data-tab="cache" onclick="setTab('cache')">🧰 Cache Files</div>` : ''}
    </div>
    <div class="page-size-ctrl">
      <label for="pageSizeSelect">Rows per page</label>
      <select id="pageSizeSelect" onchange="onPageSizeChange()">
        <option value="5">5</option>
        <option value="10">10</option>
        <option value="25">25</option>
        <option value="100">100</option>
        <option value="all">All</option>
      </select>
    </div>
  </div>

  <!-- ── FILES TAB ─────────────────────────────────────────────────── -->
  <div class="tab-pane active" id="pane-files">
    <div class="files-toolbar">
      <label class="dl-range-lbl" title="Filters the table below and the Download Everything export">From <input type="date" id="dlFrom" class="dl-range-inp" onchange="onListFilterChange('files')"/></label>
      <label class="dl-range-lbl" title="Filters the table below and the Download Everything export">To <input type="date" id="dlTo" class="dl-range-inp" onchange="onListFilterChange('files')"/></label>
      <a class="btn btn-download btn-download-all" href="/trade-logs/download-everything" onclick="return onDownloadEverything(event)"
         title="Download every strategy's daily trade logs as one combined file (grouped by mode, oldest first). Leave the dates blank for all history, or pick a From/To range. Each line carries its own mode field.">⬇ Download Everything (all strategies)</a>
      <a class="btn btn-download btn-download-all" href="/trade-logs/download-everything?format=ai" onclick="return onDownloadEverything(event, 'ai')"
         title="Same data as an AI-friendly Markdown report: summary stats, a field legend, the settings that produced the trades, then per-strategy tables. Paste straight into an AI for analysis.">🤖 AI format</a>
    </div>
    <div class="mode-chips" id="filesChips"></div>
    <div class="filt-bar">
      <input id="filesQ" type="text" inputmode="search" placeholder="Search date, e.g. 2026-11" aria-label="Search trade files by date" oninput="onListFilterInput('files')"/>
      <select id="filesSortSel" class="sort-mobile" aria-label="Sort trade files" onchange="onSortSelect('files', this.value)"></select>
    </div>
    <div id="filesArea">Loading…</div>
  </div>

  <!-- ── SKIPS TAB ─────────────────────────────────────────────────── -->
  <div class="tab-pane" id="pane-skips">
    <div class="sub">Strategy / VIX / spread filter rejections — every signal that <em>almost</em> entered but was blocked by a gate. Files at <code>~/trading-data/skips/</code>. Click View to see per-row reason + indicator snapshot. Operational gates (cooldown, daily-loss cap, market-hours) are NOT logged here — only strategy gates.</div>
    <div class="files-toolbar">
      <a class="btn btn-download btn-download-all" href="/trade-logs/skips/download-everything"
         title="Download every strategy's daily skip logs as one combined file (grouped by mode, oldest first). Each line carries its own mode field.">⬇ Download Everything (all strategies)</a>
      <a class="btn btn-download btn-download-all" href="/trade-logs/skips/download-everything?format=ai"
         title="Same skips as an AI-friendly Markdown report: per-gate counts, a field legend, then the rejections grouped by strategy. Paste into an AI to see why trades were blocked.">🤖 AI format</a>
    </div>
    <div class="mode-chips" id="skipsChips"></div>
    <div class="filt-bar">
      <input id="skipsQ" type="text" inputmode="search" placeholder="Search date or gate, e.g. vix" aria-label="Search skip files by date or gate" oninput="onListFilterInput('skips')"/>
      <label class="dl-range-lbl">From <input type="date" id="skipsFrom" class="dl-range-inp" onchange="onListFilterChange('skips')"/></label>
      <label class="dl-range-lbl">To <input type="date" id="skipsTo" class="dl-range-inp" onchange="onListFilterChange('skips')"/></label>
      <select id="skipsSortSel" class="sort-mobile" aria-label="Sort skip files" onchange="onSortSelect('skips', this.value)"></select>
    </div>
    <div id="skipsArea">Click the tab to load…</div>
  </div>

  <!-- ── AUDIT TAB ─────────────────────────────────────────────────── -->
  <div class="tab-pane" id="pane-audit">
    <div class="sub">Every settings save through <code>/settings</code> writes old→new for each changed key here (with the optional checkpoint note you typed). Use this to correlate trade outcomes with the settings active at the time.</div>
    <div class="filt-bar">
      <label>Filter key</label>
      <input id="filtKey" type="text" placeholder="e.g. BB_RSI_ or ADX_MIN" oninput="onAuditFilterChange()"/>
      <label>Action</label>
      <select id="filtAction" onchange="onAuditFilterChange()">
        <option value="">all</option>
        <option value="update">update</option>
        <option value="add">add</option>
        <option value="delete">delete</option>
      </select>
      <label><input id="filtNoted" type="checkbox" onchange="onAuditFilterChange()"/> Checkpoints only (have note)</label>
      <input id="filtQ" type="text" inputmode="search" placeholder="Search note, source, value" aria-label="Search settings changes" oninput="onListFilterInput('audit')"/>
      <select id="auditSortSel" class="sort-mobile" aria-label="Sort settings changes" onchange="onSortSelect('audit', this.value)"></select>
      <span style="flex:1"></span>
      <span id="auditCount" style="font-size:0.66rem; color:var(--muted-1,#8ba1c2);"></span>
    </div>
    <div id="auditArea">Loading…</div>
  </div>

  <!-- ── LOGIN LOGS TAB (embedded /login-logs) ─────────────────────── -->
  ${showLoginLogsTab ? `<div class="tab-pane embed-pane" id="pane-loginlogs">
    <iframe class="embed-frame" data-src="/login-logs?embed=1" title="Login Logs"></iframe>
  </div>` : ''}

  <!-- ── SERVER LOGS TAB (embedded /logs) ──────────────────────────── -->
  ${showLogsTab ? `<div class="tab-pane embed-pane" id="pane-serverlogs">
    <iframe class="embed-frame" data-src="/logs?embed=1" title="Server Logs"></iframe>
  </div>` : ''}

  <!-- ── CACHE FILES TAB (embedded /cache-files) ───────────────────── -->
  ${showCacheTab ? `<div class="tab-pane embed-pane" id="pane-cache">
    <iframe class="embed-frame" data-src="/cache-files?embed=1" title="Cache Files"></iframe>
  </div>` : ''}
</div>

<!-- Trade-view modal -->
<div class="tv-overlay" id="tvOverlay" onclick="if(event.target===this) closeTV()">
  <div class="tv-box">
    <div class="tv-head">
      <div class="tv-title" id="tvTitle">Trades</div>
      <button class="tv-close" onclick="closeTV()">✕</button>
    </div>
    <div class="tv-body" id="tvBody">…</div>
  </div>
</div>

<script>
  ${modalJS()}
  ${toastJS()}

  // ── Reset Data dialog ──────────────────────────────────────────────────────
  // Category picker + optional date range. paper/skip/ticks are date-scoped by
  // the range; cache & logs always clear fully. Checking "paper" with NO date
  // range also fans out to each strategy's /reset route (capital + sessions).
  function openResetDataModal() {
    ['paper','skip','cache','logs','ticks'].forEach(function(k){
      var el = document.getElementById('rd_' + k); if (el) el.checked = false;
    });
    var all = document.getElementById('rd_all'); if (all) all.checked = false;
    document.getElementById('rd_from').value = '';
    document.getElementById('rd_to').value = '';
    document.getElementById('resetDataModal').style.display = 'block';
  }
  function closeResetDataModal() { document.getElementById('resetDataModal').style.display = 'none'; }
  function rdToggleAll(cb) {
    ['paper','skip','cache','logs','ticks'].forEach(function(k){
      var el = document.getElementById('rd_' + k); if (el) el.checked = cb.checked;
    });
  }
  function rdSyncAll() {
    var keys = ['paper','skip','cache','logs','ticks'];
    var allOn = keys.every(function(k){ var el = document.getElementById('rd_' + k); return el && el.checked; });
    var all = document.getElementById('rd_all'); if (all) all.checked = allOn;
  }

  async function runResetData(btn) {
    var cats = {
      paper: document.getElementById('rd_paper').checked,
      skip:  document.getElementById('rd_skip').checked,
      cache: document.getElementById('rd_cache').checked,
      logs:  document.getElementById('rd_logs').checked,
      ticks: document.getElementById('rd_ticks').checked,
    };
    var from = document.getElementById('rd_from').value || '';
    var to   = document.getElementById('rd_to').value || '';
    if (!cats.paper && !cats.skip && !cats.cache && !cats.logs && !cats.ticks) {
      showToast('Pick at least one thing to reset', 'info'); return;
    }
    if (from && to && from > to) { showToast('"From" date is after "To" date', 'info'); return; }
    var ranged = !!(from || to);

    var picked = [];
    if (cats.paper) picked.push('Paper trade history' + (ranged ? '' : ' (+ capital)'));
    if (cats.skip)  picked.push('Skip trade history');
    if (cats.cache) picked.push('Cache');
    if (cats.logs)  picked.push('Logs');
    if (cats.ticks) picked.push('Ticks data');
    var rangeMsg = ranged ? ('\\nDate range: ' + (from || '…') + ' → ' + (to || '…')
                              + '\\n(Cache & Logs clear fully — dates don\\'t apply.)')
                          : '\\nNo date range — every checked category is wiped in full.';

    var ok = await showDoubleConfirm({
      icon: '🧹', title: 'Reset Data',
      message: 'Delete the following:\\n• ' + picked.join('\\n• ') + '\\n' + rangeMsg + '\\n\\nCannot be undone.',
      confirmText: 'Reset', confirmClass: 'modal-btn-danger',
      subject: picked.join(', '),
      secondConfirmText: 'Yes, reset'
    });
    if (!ok) return;

    var origText = btn ? btn.textContent : '';
    if (btn) { btn.textContent = '⏳ Resetting…'; btn.disabled = true; }

    var lines = [];

    // 1) Full paper wipe (no range) → POST /settings/reset-paper, which discovers
    //    every mounted paper engine at request time and runs each one's own
    //    /reset (capital + sessions) plus the per-day trade files. No strategy
    //    list lives here, so a strategy added later is covered automatically.
    var fullPaper = cats.paper && !ranged;
    if (fullPaper) {
      try {
        var r = await secretFetch('/settings/reset-paper', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skip: cats.skip }), timeoutMs: 60000 });
        if (!r) { // user dismissed the API-secret prompt → abort the whole run
          if (btn) { btn.textContent = origText; btn.disabled = false; }
          showToast('Reset cancelled', 'info');
          return;
        }
        var d;
        try { d = await r.json(); } catch (_) { d = { success: false, error: 'Server error (status ' + r.status + ')' }; }
        if (d && d.engines) {
          if (d.done && d.done.length)       lines.push('✅ Capital + sessions reset: ' + d.done.join(', '));
          if (d.skipped && d.skipped.length) lines.push('⏸ Skipped (running — stop first): ' + d.skipped.join(', '));
          if (d.failed && d.failed.length)   lines.push('❌ Failed: ' + d.failed.join(', '));
          if (d.files) lines.push('✅ Paper daily files: ' + d.files.paperFiles + ' removed');
          if (d.files && cats.skip) lines.push('✅ Skip daily files: ' + d.files.skipFiles + ' removed');
          if (d.files && d.files.errors && d.files.errors.length) lines.push('❌ Errors: ' + d.files.errors.join('; '));
        } else {
          lines.push('❌ Paper reset failed: ' + ((d && d.error) || 'unknown error'));
        }
      } catch (e) {
        lines.push('❌ Paper reset failed: ' + (e.name === 'AbortError' ? 'timed out' : e.message));
      }
    }

    // 2) File-based deletions (ranged paper daily JSONL, skip, ticks, cache, logs).
    //    Paper + skip files were already handled above on a full wipe.
    var body = { paper: cats.paper && !fullPaper, skip: cats.skip && !fullPaper, cache: cats.cache, logs: cats.logs, ticks: cats.ticks, from: from, to: to };
    if (body.paper || body.skip || body.cache || body.logs || body.ticks) try {
      var res2 = await secretFetch('/settings/reset-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (!res2) { // secret prompt dismissed
        if (btn) { btn.textContent = origText; btn.disabled = false; }
        showToast('Reset cancelled', 'info');
        return;
      }
      var data2;
      try { data2 = await res2.json(); } catch (_) { data2 = { success: false, error: 'Server error (status ' + res2.status + ')' }; }
      if (data2 && data2.results) {
        var rr = data2.results;
        if (cats.paper && !fullPaper) lines.push('✅ Paper daily files: ' + rr.paperFiles + ' removed');
        if (cats.skip && !fullPaper) lines.push('✅ Skip daily files: ' + rr.skipFiles + ' removed');
        if (cats.ticks) lines.push('✅ Tick days: ' + rr.ticksDays + ' removed');
        if (cats.cache) lines.push('✅ Cache dirs cleared: ' + rr.cacheDirs);
        if (cats.logs)  lines.push('✅ Logs cleared');
        if (data2.errors && data2.errors.length) lines.push('❌ Errors: ' + data2.errors.join('; '));
      } else {
        lines.push('❌ File reset failed: ' + ((data2 && data2.error) || 'unknown error'));
      }
    } catch (e) {
      lines.push('❌ File reset failed: ' + (e.name === 'AbortError' ? 'timed out' : e.message));
    }

    if (btn) { btn.textContent = origText; btn.disabled = false; }
    closeResetDataModal();

    var hadError = lines.some(function(l){ return l.indexOf('❌') === 0; });
    showAlert({
      icon: hadError ? '⚠️' : '🧹',
      title: 'Reset Data — Done',
      message: lines.join('\\n') || 'Nothing was reset.',
      btnClass: hadError ? 'modal-btn-danger' : 'modal-btn-primary'
    });
  }

  var ENABLED_MODES = ${JSON.stringify(enabled)};

  var MODE_LIST = [
    { key: 'ema_rsi_st',    label: 'EMA_RSI_ST',        cls: 'mode-ema_rsi_st' },
    { key: 'ema_rsi_st_v2', label: 'EMA_RSI_ST_V2',     cls: 'mode-ema_rsi_st_v2' },
    { key: 'st_rsi_piv_bb', label: 'ST_RSI_PIV_BB', cls: 'mode-st_rsi_piv_bb' },
    { key: 'sail_vwap_st', label: 'VWAP_ST', cls: 'mode-sail_vwap_st' },
    { key: 'pivot_ema_st', label: 'PIVOT_EMA_ST', cls: 'mode-pivot_ema_st' },
    { key: 'gap_runaway', label: 'GAP_runAway__Kirubakaran', cls: 'mode-gap_runaway' },
    { key: 'gap_runaway_stk', label: 'GAP_runAway Stocks', cls: 'mode-gap_runaway_stk' },
    { key: 'itm20_scalp', label: 'ITM20 SCALP', cls: 'mode-itm20_scalp' },
    { key: 'ema9_cross', label: 'EMA9_CROSS', cls: 'mode-ema9_cross' },
    { key: 'bb_rsi',    label: 'BB_RSI',        cls: 'mode-bb_rsi' },
    { key: 'pa',       label: 'PRICE ACTION', cls: 'mode-pa' },
    { key: 'orb',      label: 'ORB',          cls: 'mode-orb' },
    { key: 'ema9vwap', label: 'EMA9+VWAP',    cls: 'mode-ema9vwap' },
    { key: 'trend_pb', label: 'TREND PB',     cls: 'mode-trend_pb' },
    { key: 'trend_day_scalp', label: 'TREND DAY SCALP', cls: 'mode-trend_day_scalp' },
      { key: 'ha_scalp', label: 'HA SCALP', cls: 'mode-ha_scalp' },
    { key: 'prev_orb_scalp', label: 'PREV ORB SCALP', cls: 'mode-prev_orb_scalp' },
    { key: 'rsi_pivot_st', label: 'RSI PIVOT ST', cls: 'mode-rsi_pivot_st' },
    { key: 'simple930', label: 'SIMPLE_9:30', cls: 'mode-simple930' },
    { key: 'early_bird', label: 'EARLYBIRD', cls: 'mode-early_bird' },
  ].concat(${JSON.stringify(PAIR_LOG_MODES.map(m => ({ key: m.key, label: m.label, cls: "mode-pairmk" })))});
  function enabledModes() { return MODE_LIST.filter(function(m){ return ENABLED_MODES[m.key] !== false; }); }

  // Page size is global across all paginated views, persisted in localStorage.
  // 5 / 10 / 25 / 100, or 0 = "All" (sent to the server as pageSize=all).
  var PAGE_SIZES = [5, 10, 25, 100];
  var _pageSize = (function(){
    try {
      var raw = localStorage.getItem('tradeLogs_pageSize');
      if (raw === 'all') return 0;
      var v = parseInt(raw, 10);
      if (PAGE_SIZES.indexOf(v) !== -1) return v;
    } catch (_) {}
    return 5;
  })();
  function psParam() { return _pageSize === 0 ? 'all' : String(_pageSize); }

  // Server-side sort + search state per table kind. Every change resets to page 1.
  var SORT_DEFS = {
    files: [['date','IST Date','desc'], ['trades','Trades','desc'], ['size','Size','desc'], ['mtime','Modified','desc']],
    skips: [['date','IST Date','desc'], ['skips','Skips','desc'], ['size','Size','desc'], ['mtime','Modified','desc']],
    audit: [['ts','When','desc'], ['action','Action','asc'], ['key','Key','asc'], ['source','Source','asc']],
  };
  var _sort = { files: { key:'date', dir:'desc' }, skips: { key:'date', dir:'desc' }, audit: { key:'ts', dir:'desc' } };
  var _filterTimer = {};

  function sortDefaultDir(kind, key) {
    var d = SORT_DEFS[kind].filter(function(x){ return x[0] === key; })[0];
    return d ? d[2] : 'asc';
  }
  // Header cell whose button asks the server for a new sort order.
  function thSort(kind, key, label) {
    var s = _sort[kind], on = s.key === key;
    var ind = on ? (s.dir === 'asc' ? '▲' : '▼') : '';
    return '<th aria-sort="' + (on ? (s.dir === 'asc' ? 'ascending' : 'descending') : 'none') + '">' +
      '<button type="button" class="th-sort' + (on ? ' on' : '') + '" onclick="setSort(\\'' + kind + '\\',\\'' + key + '\\')" title="Sort by ' + label + '">' +
      label + '<span class="sort-ind">' + ind + '</span></button></th>';
  }
  // Mobile sort select (thead is hidden in card layout) mirrors the header state.
  function syncSortSelect(kind) {
    var el = document.getElementById(kind + 'SortSel');
    if (!el) return;
    if (!el.options.length) {
      el.innerHTML = SORT_DEFS[kind].map(function(d){
        return '<option value="' + d[0] + ':desc">Sort: ' + d[1] + ' ↓</option><option value="' + d[0] + ':asc">Sort: ' + d[1] + ' ↑</option>';
      }).join('');
    }
    el.value = _sort[kind].key + ':' + _sort[kind].dir;
  }
  function sortQs(kind) { return '&sort=' + _sort[kind].key + '&dir=' + _sort[kind].dir; }
  function resetPages(kind) {
    if (kind === 'files') Object.keys(_filesPage).forEach(function(k){ _filesPage[k] = 1; });
    else if (kind === 'skips') Object.keys(_skipsPage).forEach(function(k){ _skipsPage[k] = 1; });
    else if (kind === 'audit') _auditPage = 1;
  }
  function reloadKind(kind) {
    if (kind === 'files') loadFiles(); else if (kind === 'skips') loadSkips(); else loadAudit();
  }
  function setSort(kind, key) {
    var s = _sort[kind];
    if (s.key === key) s.dir = s.dir === 'asc' ? 'desc' : 'asc';
    else { s.key = key; s.dir = sortDefaultDir(kind, key); }
    syncSortSelect(kind);
    resetPages(kind);
    reloadKind(kind);
  }
  function onSortSelect(kind, val) {
    var parts = String(val || '').split(':');
    if (!parts[0]) return;
    _sort[kind] = { key: parts[0], dir: parts[1] === 'asc' ? 'asc' : 'desc' };
    resetPages(kind);
    reloadKind(kind);
  }
  function onListFilterChange(kind) {
    clearTimeout(_filterTimer[kind]);
    resetPages(kind);
    reloadKind(kind);
  }
  // Debounced so typing doesn't fire a request per keystroke.
  function onListFilterInput(kind) {
    clearTimeout(_filterTimer[kind]);
    _filterTimer[kind] = setTimeout(function(){ resetPages(kind); reloadKind(kind); }, 250);
  }
  function listFilterQs(kind) {
    var ids = kind === 'files' ? ['filesQ', 'dlFrom', 'dlTo'] : ['skipsQ', 'skipsFrom', 'skipsTo'];
    var q = (document.getElementById(ids[0]) || {}).value || '';
    var from = (document.getElementById(ids[1]) || {}).value || '';
    var to = (document.getElementById(ids[2]) || {}).value || '';
    var qs = '';
    if (q.trim()) qs += '&q=' + encodeURIComponent(q.trim());
    if (from) qs += '&from=' + encodeURIComponent(from);
    if (to) qs += '&to=' + encodeURIComponent(to);
    return qs;
  }
  function filtersActive(kind) { return listFilterQs(kind) !== ''; }

  // Per-section page state.
  var _filesPage  = { ema_rsi_st:1, ema_rsi_st_v2:1, bb_rsi:1, pa:1, orb:1, ema9vwap:1, trend_pb:1, trend_day_scalp:1, ha_scalp:1, prev_orb_scalp:1, rsi_pivot_st:1, simple930:1, early_bird:1 };
  var _skipsPage  = { ema_rsi_st:1, ema_rsi_st_v2:1, bb_rsi:1, pa:1, orb:1, ema9vwap:1, trend_pb:1, trend_day_scalp:1, ha_scalp:1, prev_orb_scalp:1, rsi_pivot_st:1, simple930:1, early_bird:1 };
  _filesPage.st_rsi_piv_bb = 1; _skipsPage.st_rsi_piv_bb = 1;
  _filesPage.sail_vwap_st = 1; _skipsPage.sail_vwap_st = 1;
  _filesPage.pivot_ema_st = 1; _skipsPage.pivot_ema_st = 1;
  _filesPage.gap_runaway = 1; _skipsPage.gap_runaway = 1;
  _filesPage.gap_runaway_stk = 1; _skipsPage.gap_runaway_stk = 1;
  _filesPage.itm20_scalp = 1; _skipsPage.itm20_scalp = 1;
  _filesPage.ema9_cross = 1; _skipsPage.ema9_cross = 1;
  ${JSON.stringify(PAIR_LOG_MODES.map(m => m.key))}.forEach(function(k){ _filesPage[k] = 1; _skipsPage[k] = 1; });
  var _auditPage  = 1;
  var _view = { mode:null, date:null, kind:null, page:1, total:0, pageSize:25 }; // modal state

  // ── Strategy focus ────────────────────────────────────────────────────
  // The Files/Skips tabs used to stack every enabled strategy's table on one
  // page (9 sections × N rows = an endless scroll). We now show ONE strategy at
  // a time, picked from a sticky chip bar; 'all' restores the old stacked view.
  // Selection is per-tab and persisted so a reload lands where you left off.
  function loadSel(k, dflt) {
    try { var v = localStorage.getItem(k); if (v) return v; } catch (_) {}
    return dflt;
  }
  var _defaultMode = (function(){ var e = enabledModes(); return e.length ? e[0].key : 'all'; })();
  var _sel = {
    files: loadSel('tradeLogs_filesMode', _defaultMode),
    skips: loadSel('tradeLogs_skipsMode', _defaultMode),
  };
  // File counts per mode for every strategy (cheap dir listing), so the chips and
  // the tab badges stay accurate even though we only fetch the selected strategy.
  var _counts = { files: {}, skips: {} };

  // Modes whose sections the given tab should render right now.
  function visibleModes(kind) {
    var modes = enabledModes();
    if (_sel[kind] === 'all') return modes;
    var hit = modes.filter(function(m){ return m.key === _sel[kind]; });
    if (hit.length) return hit;
    _sel[kind] = modes[0].key; // stored mode was disabled since last visit → fall back
    return modes.slice(0, 1);
  }

  function sumCounts(kind) {
    var s = 0;
    enabledModes().forEach(function(m){ s += (_counts[kind][m.key] || 0); });
    return s;
  }

  // Pull per-mode file counts once, then paint chips + both tab badges.
  function loadCounts() {
    return fetch('/trade-logs/counts', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || !d.success) return;
        _counts.files = d.files || {};
        _counts.skips = d.skips || {};
        renderChips('files');
        renderChips('skips');
        var fb = document.getElementById('filesBadge'); if (fb) fb.textContent = sumCounts('files');
        var sb = document.getElementById('skipsBadge'); if (sb) sb.textContent = sumCounts('skips');
      })
      .catch(function(){ /* chips just render without counts */ });
  }

  function renderChips(kind) {
    var el = document.getElementById(kind + 'Chips');
    if (!el) return;
    var modes = enabledModes();
    var sel = _sel[kind];
    var html = modes.map(function(m){
      var n = _counts[kind][m.key];
      var cls = 'mode-chip' + (sel === m.key ? ' active' : '') + (n === 0 ? ' empty-mode' : '');
      return '<button class="' + cls + '" onclick="selectMode(\\'' + kind + '\\',\\'' + m.key + '\\')" title="Show only ' + m.label + '">' +
        '<span class="' + m.cls + '">' + m.label + '</span>' +
        (n === undefined ? '' : '<span class="chip-n">' + n + '</span>') +
      '</button>';
    }).join('');
    html += '<button class="mode-chip' + (sel === 'all' ? ' active' : '') + '" onclick="selectMode(\\'' + kind + '\\',\\'all\\')" title="Stack every strategy on one page (long scroll)">All' +
      '<span class="chip-n">' + sumCounts(kind) + '</span></button>';
    el.innerHTML = html;
  }

  // The chip bar sticks directly under the (already sticky) top bar. Measure the
  // bar's rendered bottom rather than adding up its height + --banner-h: only the
  // mobile stylesheet offsets the top bar by the banner, and a banner can appear
  // after load, so any computed guess drifts and hides the chips behind the bar.
  var _chipsTop = -1;
  function syncChipsOffset() {
    var tb = document.querySelector('.top-bar');
    if (!tb) return;
    var bottom = Math.max(0, tb.getBoundingClientRect().bottom);
    if (bottom === _chipsTop) return; // no-op writes would churn the observers below
    _chipsTop = bottom;
    document.documentElement.style.setProperty('--chips-top', bottom + 'px');
  }
  window.addEventListener('resize', syncChipsOffset);
  window.addEventListener('orientationchange', syncChipsOffset);
  // The top bar wrapping, or one of sharedNav's fixed banners opening/closing,
  // both move that bottom edge. Watch exactly those instead of the whole body,
  // so this doesn't re-measure on every table render.
  if (window.ResizeObserver) {
    var _ro = new ResizeObserver(syncChipsOffset);
    ['.top-bar', '#socket-broken-banner', '#telegram-broken-banner', '#backup-nag-banner']
      .forEach(function(sel){ var el = document.querySelector(sel); if (el) _ro.observe(el); });
  }
  // A banner opening on mobile shifts the top bar via body padding, which is a
  // move rather than a resize — and sharedNav publishes --banner-h from its own
  // observer, so ours can fire first and measure the old position. Re-measuring
  // once per frame while scrolling makes that self-correct either way.
  var _chipsRaf = 0;
  window.addEventListener('scroll', function(){
    if (_chipsRaf) return;
    _chipsRaf = requestAnimationFrame(function(){ _chipsRaf = 0; syncChipsOffset(); });
  }, { passive: true });

  function selectMode(kind, key) {
    if (_sel[kind] === key) return;
    _sel[kind] = key;
    try { localStorage.setItem('tradeLogs_' + kind + 'Mode', key); } catch (_) {}
    renderChips(kind);
    if (kind === 'files') loadFiles(); else loadSkips();
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024*1024) return (n/1024).toFixed(1) + ' KB';
    return (n/(1024*1024)).toFixed(2) + ' MB';
  }
  function fmtMtime(ms) {
    try { return new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hourCycle: 'h23' }).replace(',', ''); }
    catch (_) { return '—'; }
  }
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Initialise the page-size selector to the persisted value before any loads.
  function initPageSizeSelector() {
    var el = document.getElementById('pageSizeSelect');
    if (el) el.value = psParam();
    ['files', 'skips', 'audit'].forEach(syncSortSelect);
  }

  // Build the download-everything URL from the optional From/To date inputs,
  // then navigate to it (browser handles the file download via Content-Disposition).
  function onDownloadEverything(ev, fmt) {
    ev.preventDefault();
    var from = (document.getElementById('dlFrom').value || '').trim();
    var to = (document.getElementById('dlTo').value || '').trim();
    if (from && to && from > to) { alert('From date is after To date.'); return false; }
    var qs = [];
    if (from) qs.push('from=' + encodeURIComponent(from));
    if (to) qs.push('to=' + encodeURIComponent(to));
    if (fmt === 'ai') qs.push('format=ai');
    window.location = '/trade-logs/download-everything' + (qs.length ? '?' + qs.join('&') : '');
    return false;
  }

  function onPageSizeChange() {
    var raw = document.getElementById('pageSizeSelect').value;
    var v = raw === 'all' ? 0 : parseInt(raw, 10);
    if (v !== 0 && PAGE_SIZES.indexOf(v) === -1) v = 5;
    _pageSize = v;
    try { localStorage.setItem('tradeLogs_pageSize', psParam()); } catch (_) {}
    // Reset every page state to 1 and reload the visible tab.
    Object.keys(_filesPage).forEach(function(k){ _filesPage[k] = 1; });
    Object.keys(_skipsPage).forEach(function(k){ _skipsPage[k] = 1; });
    _auditPage = 1;
    _view.page = 1;
    _view.pageSize = v;
    var active = document.querySelector('.tab.active');
    var tab = active ? active.dataset.tab : 'files';
    if (tab === 'files') loadFiles();
    else if (tab === 'skips') loadSkips();
    else if (tab === 'audit') loadAudit();
    // If the modal is open, refresh its current page too.
    if (document.getElementById('tvOverlay').classList.contains('visible') && _view.mode) {
      loadViewPage();
    }
  }

  function setTab(name) {
    document.querySelectorAll('.tab').forEach(function(t){ t.classList.toggle('active', t.dataset.tab === name); });
    document.querySelectorAll('.tab-pane').forEach(function(p){ p.classList.toggle('active', p.id === 'pane-' + name); });
    var pane = document.getElementById('pane-' + name);
    var isEmbed = !!(pane && pane.classList.contains('embed-pane'));
    // "Rows per page" only applies to the file/skip/audit tables — hide it on embedded tabs
    // (Login Logs / Server Logs / Cache Files each own their paging).
    var pzc = document.querySelector('.page-size-ctrl');
    if (pzc) pzc.style.visibility = isEmbed ? 'hidden' : '';
    // Lazy-load the iframe the first time its tab is opened.
    if (isEmbed) {
      var fr = pane.querySelector('iframe.embed-frame');
      if (fr && !fr.getAttribute('src') && fr.dataset.src) fr.setAttribute('src', fr.dataset.src);
    }
    if (name === 'audit') loadAudit();
    if (name === 'skips') loadSkips();
  }

  // Render a pagination footer. The "kind" arg decides which JS handler to invoke on click.
  // "All" (pageSize 0, or the server's all flag) shows the range with no buttons.
  function pagerHtml(kind, modeKey, page, pageSize, total, all) {
    if (all || !pageSize) pageSize = Math.max(1, total);
    var maxPage = Math.max(1, Math.ceil(total / pageSize));
    var p = Math.min(page, maxPage);
    var start = total === 0 ? 0 : (p - 1) * pageSize + 1;
    var end = Math.min(p * pageSize, total);
    var modeArg = modeKey ? ("'" + modeKey + "'") : 'null';
    var prevDisabled = p <= 1 ? ' disabled' : '';
    var nextDisabled = p >= maxPage ? ' disabled' : '';
    var info = '<div class="pager-info">' + (total === 0 ? '0 rows' : ('Showing ' + start + '–' + end + ' of ' + total)) + '</div>';
    if (maxPage <= 1) return '<div class="pager">' + info + '</div>';
    return '<div class="pager">' + info +
      '<div class="pager-btns">' +
        '<button onclick="goPage(\\'' + kind + '\\',' + modeArg + ',-1)"' + prevDisabled + '>‹ Prev</button>' +
        '<span class="pager-page">Page ' + p + ' / ' + maxPage + '</span>' +
        '<button onclick="goPage(\\'' + kind + '\\',' + modeArg + ',1)"' + nextDisabled + '>Next ›</button>' +
      '</div>' +
    '</div>';
  }

  function goPage(kind, modeKey, delta) {
    if (kind === 'files') {
      _filesPage[modeKey] = Math.max(1, (_filesPage[modeKey] || 1) + delta);
      loadFileSection(modeKey);
    } else if (kind === 'skips') {
      _skipsPage[modeKey] = Math.max(1, (_skipsPage[modeKey] || 1) + delta);
      loadSkipSection(modeKey);
    } else if (kind === 'audit') {
      _auditPage = Math.max(1, _auditPage + delta);
      loadAudit();
    } else if (kind === 'view') {
      _view.page = Math.max(1, _view.page + delta);
      loadViewPage();
    }
  }

  // ── FILES tab ───────────────────────────────────────────────────────
  function loadFiles() {
    if (enabledModes().length === 0) {
      document.getElementById('filesArea').innerHTML = '<div class="empty">No strategies enabled.</div>';
      document.getElementById('filesBadge').textContent = '0';
      return;
    }
    var modes = visibleModes('files'); // may self-heal _sel before the chips paint
    renderChips('files');
    // Build empty shells so each section can populate independently.
    document.getElementById('filesArea').innerHTML = modes.map(function(m){
      return '<div class="mode-section" id="filesSection-' + m.key + '"><div class="mode-head"><div class="mode-name ' + m.cls + '">' + m.label + '</div><div class="mode-meta">loading…</div></div></div>';
    }).join('');
    return Promise.all(modes.map(function(m){ return loadFileSection(m.key); }));
  }

  function loadFileSection(modeKey) {
    var page = _filesPage[modeKey] || 1;
    var url = '/trade-logs/list?mode=' + modeKey + '&page=' + page + '&pageSize=' + psParam() + sortQs('files') + listFilterQs('files');
    return fetch(url, { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || !d.success) {
          document.getElementById('filesSection-' + modeKey).innerHTML = '<div class="empty">Failed to load.</div>';
          return;
        }
        _filesPage[modeKey] = d.page || 1;
        var m = MODE_LIST.find(function(x){ return x.key === modeKey; });
        document.getElementById('filesSection-' + modeKey).innerHTML = renderFileSectionHTML(m, d);
        // Keep the chip count for this mode honest after a delete/refresh
        // (the whole mode, not the filtered subset).
        var nFiles = d.unfilteredTotal != null ? d.unfilteredTotal : (d.total || 0);
        if (_counts.files[modeKey] !== nFiles) { _counts.files[modeKey] = nFiles; renderChips('files'); }
        var fb = document.getElementById('filesBadge');
        if (fb) fb.textContent = sumCounts('files');
      })
      .catch(function(){
        document.getElementById('filesSection-' + modeKey).innerHTML = '<div class="empty">Cannot reach server.</div>';
      });
  }

  function renderFileSectionHTML(m, d) {
    var rows = d.rows || [];
    var total = d.total || 0;
    var totalTrades = rows.reduce(function(s,r){ return s + (r.trades || 0); }, 0);
    var bodyHtml = rows.length === 0
      ? '<div class="empty">' + (filtersActive('files') ? 'No ' + m.label + ' files match the filter.' : 'No JSONL files yet for ' + m.label + '.') + '</div>'
      : '<table class="log-table" data-own-pager><thead><tr>' + thSort('files','date','IST Date') + thSort('files','trades','Trades') +
        thSort('files','size','Size') + thSort('files','mtime','Modified (IST)') + '<th></th></tr></thead><tbody>' +
        rows.map(function(r){
          var ckBadge = r.checkpoints > 0
            ? '<span class="badge-ck" title="' + r.checkpoints + ' checkpoint marker(s) in this file">🔖 ' + r.checkpoints + '</span>'
            : '';
          return '<tr>' +
            '<td class="num" data-label="IST Date">' + escHtml(r.date) + ckBadge + '</td>' +
            '<td class="num" data-label="Trades">' + r.trades + '</td>' +
            '<td class="num" data-label="Size">' + fmtSize(r.size) + '</td>' +
            '<td class="num" data-label="Modified">' + fmtMtime(r.mtimeMs) + '</td>' +
            '<td class="cell-actions"><div class="actions">' +
              '<button class="btn btn-view"     onclick="viewFile(\\''+m.key+'\\',\\''+r.date+'\\')">👁 View</button>' +
              '<a       class="btn btn-download" href="/trade-logs/download?mode='+m.key+'&date='+encodeURIComponent(r.date)+'">⬇ Download</a>' +
              '<a       class="btn btn-download" href="/trade-logs/download?mode='+m.key+'&date='+encodeURIComponent(r.date)+'&format=ai" title="AI-friendly Markdown report">🤖 AI</a>' +
              '<button class="btn btn-delete"   onclick="delFile(\\''+m.key+'\\',\\''+r.date+'\\')">🗑 Delete</button>' +
            '</div></td>' +
          '</tr>';
        }).join('') + '</tbody></table>';
    var dlAll = total > 0
      ? '<a class="btn btn-download" href="/trade-logs/download-all?mode=' + m.key + '" title="Download all ' + total + ' daily files concatenated, oldest first">⬇ Download All (' + total + ')</a>' +
        '<a class="btn btn-download" href="/trade-logs/download-all?mode=' + m.key + '&format=ai" title="All ' + total + ' files as one AI-friendly Markdown report">🤖 AI All</a>'
      : '';
    var delAll = total > 0
      ? '<button class="btn btn-delete" onclick="delAllFiles(\\''+m.key+'\\','+total+')" title="Delete every daily file for this mode">🗑 Delete All (' + total + ')</button>'
      : '';
    return '<div class="mode-head">' +
        '<div class="mode-name ' + m.cls + '">' + m.label + '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
          '<div class="mode-meta">' + total + ' file' + (total === 1 ? '' : 's') + ' · ' + totalTrades + ' trade' + (totalTrades === 1 ? '' : 's') + ' on page</div>' +
          dlAll + delAll +
        '</div>' +
      '</div>' +
      bodyHtml +
      (total > 0 ? pagerHtml('files', m.key, d.page, d.pageSize, total, d.all) : '');
  }

  function viewFile(mode, date) {
    _view = { mode: mode, date: date, kind: 'trades', page: 1, total: 0, pageSize: _pageSize };
    document.getElementById('tvTitle').textContent = mode.toUpperCase() + ' · ' + date;
    document.getElementById('tvBody').innerHTML = 'Loading…';
    document.getElementById('tvOverlay').classList.add('visible');
    loadViewPage();
  }

  function loadViewPage() {
    if (!_view.mode || !_view.date) return;
    _view.pageSize = _pageSize;
    var url = _view.kind === 'skips'
      ? '/trade-logs/skips/view?mode=' + _view.mode + '&date=' + encodeURIComponent(_view.date) + '&page=' + _view.page + '&pageSize=' + psParam()
      : '/trade-logs/view?mode=' + _view.mode + '&date=' + encodeURIComponent(_view.date) + '&page=' + _view.page + '&pageSize=' + psParam();
    document.getElementById('tvBody').innerHTML = 'Loading…';
    fetch(url, { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || !d.success) { document.getElementById('tvBody').innerHTML = '<div class="empty">Failed to load.</div>'; return; }
        var items = _view.kind === 'skips' ? d.skips : d.trades;
        _view.total = d.total || 0;
        _view.page = d.page || 1;
        _view.pageSize = d.pageSize || _view.total;
        if (!items || items.length === 0) { document.getElementById('tvBody').innerHTML = '<div class="empty">Empty file.</div>'; return; }
        var startIdx = (_view.page - 1) * _view.pageSize;
        var html;
        if (_view.kind === 'skips') {
          var byGate = {};
          items.forEach(function(s){ var g = s.gate || 'unknown'; byGate[g] = (byGate[g] || 0) + 1; });
          var gateList = Object.keys(byGate).sort(function(a,b){ return byGate[b] - byGate[a]; });
          html = '<div style="margin-bottom:10px;font-size:0.72rem;color:var(--muted-1,#8ba1c2);">' + _view.total + ' skip record(s) · showing page ' + _view.page + '.</div>';
          html += '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap;">' +
            gateList.map(function(g){ return '<span style="font-size:0.66rem;padding:3px 9px;background:rgba(251,191,36,0.1);border:1px solid rgba(251,191,36,0.3);border-radius:4px;color:#fbbf24;"><b>' + byGate[g] + '</b> · ' + escHtml(g) + ' (this page)</span>'; }).join('') +
            '</div>';
          html += items.map(function(s, i){
            var when = s.ts || '';
            return '<div style="margin-bottom:9px;"><div style="font-size:0.66rem;color:var(--muted-1,#8ba1c2);margin-bottom:3px;">#' + (startIdx + i + 1) + ' · ' + escHtml(when) + ' · gate=<span style="color:#fbbf24;">' + escHtml(s.gate || '?') + '</span>' + (s.reason ? ' · reason=' + escHtml(s.reason) : '') + '</div><pre>' + escHtml(JSON.stringify(s, null, 2)) + '</pre></div>';
          }).join('');
        } else {
          html = '<div style="margin-bottom:10px;font-size:0.72rem;color:var(--muted-1,#8ba1c2);">' + _view.total + ' record(s) in this file · showing page ' + _view.page + '.</div>';
          html += items.map(function(t, i){
            var label = t.type === 'checkpoint' ? '🔖 CHECKPOINT' : ('#' + (startIdx + i + 1));
            return '<div style="margin-bottom:9px;"><div style="font-size:0.66rem;color:var(--muted-1,#8ba1c2);margin-bottom:3px;">' + label + (t.loggedAt ? ' · ' + escHtml(t.loggedAt) : '') + '</div><pre>' + escHtml(JSON.stringify(t, null, 2)) + '</pre></div>';
          }).join('');
        }
        html += pagerHtml('view', null, _view.page, _view.pageSize, _view.total, d.all);
        document.getElementById('tvBody').innerHTML = html;
      })
      .catch(function(){ document.getElementById('tvBody').innerHTML = '<div class="empty">Network error.</div>'; });
  }

  function closeTV() {
    document.getElementById('tvOverlay').classList.remove('visible');
    _view = { mode:null, date:null, kind:null, page:1, total:0, pageSize:_pageSize };
  }

  async function delFile(mode, date) {
    var ok = await showDoubleConfirm({
      icon: '🗑',
      title: 'Delete trade log',
      message: 'Permanently delete ' + mode.toUpperCase() + ' trade log for ' + date + '?\\n\\nThis removes the daily JSONL file from ~/trading-data/trades/. The cumulative log (separate file) is not affected.',
      confirmText: 'Delete',
      confirmClass: 'modal-btn-danger',
      subject: mode.toUpperCase() + ' · ' + date,
      secondConfirmText: 'Yes, delete it',
    });
    if (!ok) return;
    var res = await secretFetch('/trade-logs/delete?mode=' + mode + '&date=' + encodeURIComponent(date), { method: 'POST' });
    if (!res) return;
    var data = await res.json().catch(function(){ return null; });
    if (!data || !data.success) { showToast('Delete failed: ' + ((data && data.error) || res.status), '#f87171'); return; }
    showToast('Deleted ' + (data.deleted || (mode + ' ' + date)), '#10b981');
    _filesPage[mode] = 1;
    loadFileSection(mode);
  }

  async function delAllFiles(mode, count) {
    var ok = await showDoubleConfirm({
      icon: '🗑',
      title: 'Delete ALL ' + mode.toUpperCase() + ' trade logs',
      message: 'Permanently delete every ' + mode.toUpperCase() + ' daily trade log (' + count + ' file' + (count === 1 ? '' : 's') + ')?\\n\\nThis cannot be undone. The cumulative log (separate file) is not affected.',
      confirmText: 'Delete All',
      confirmClass: 'modal-btn-danger',
      subject: 'ALL ' + count + ' ' + mode.toUpperCase() + ' daily file' + (count === 1 ? '' : 's'),
      secondConfirmText: 'Yes, delete all',
    });
    if (!ok) return;
    var res = await secretFetch('/trade-logs/delete-all?mode=' + mode, { method: 'POST' });
    if (!res) return;
    var data = await res.json().catch(function(){ return null; });
    if (!data) { showToast('Delete failed: ' + res.status, '#f87171'); return; }
    var n = (data.deleted || []).length;
    if (data.failed && data.failed.length) {
      showToast('Deleted ' + n + ', ' + data.failed.length + ' failed', '#f87171');
    } else {
      showToast('Deleted all ' + n + ' ' + mode.toUpperCase() + ' file' + (n === 1 ? '' : 's'), '#10b981');
    }
    _filesPage[mode] = 1;
    loadFileSection(mode);
  }

  // ── SKIPS tab ───────────────────────────────────────────────────────
  function loadSkips() {
    if (enabledModes().length === 0) {
      document.getElementById('skipsArea').innerHTML = '<div class="empty">No strategies enabled.</div>';
      document.getElementById('skipsBadge').textContent = '0';
      return;
    }
    var modes = visibleModes('skips');
    renderChips('skips');
    document.getElementById('skipsArea').innerHTML = modes.map(function(m){
      return '<div class="mode-section" id="skipsSection-' + m.key + '"><div class="mode-head"><div class="mode-name ' + m.cls + '">' + m.label + '</div><div class="mode-meta">loading…</div></div></div>';
    }).join('');
    return Promise.all(modes.map(function(m){ return loadSkipSection(m.key); }));
  }

  function loadSkipSection(modeKey) {
    var page = _skipsPage[modeKey] || 1;
    var url = '/trade-logs/skips/list?mode=' + modeKey + '&page=' + page + '&pageSize=' + psParam() + sortQs('skips') + listFilterQs('skips');
    return fetch(url, { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || !d.success) {
          document.getElementById('skipsSection-' + modeKey).innerHTML = '<div class="empty">Failed to load.</div>';
          return;
        }
        _skipsPage[modeKey] = d.page || 1;
        var m = MODE_LIST.find(function(x){ return x.key === modeKey; });
        document.getElementById('skipsSection-' + modeKey).innerHTML = renderSkipSectionHTML(m, d);
        var nSkips = d.unfilteredTotal != null ? d.unfilteredTotal : (d.total || 0);
        if (_counts.skips[modeKey] !== nSkips) { _counts.skips[modeKey] = nSkips; renderChips('skips'); }
        var sb = document.getElementById('skipsBadge');
        if (sb) sb.textContent = sumCounts('skips');
      })
      .catch(function(){
        document.getElementById('skipsSection-' + modeKey).innerHTML = '<div class="empty">Cannot reach server.</div>';
      });
  }

  function renderSkipSectionHTML(m, d) {
    var rows = d.rows || [];
    var total = d.total || 0;
    var totalSkips = rows.reduce(function(s,r){ return s + (r.total || 0); }, 0);
    var bodyHtml = rows.length === 0
      ? '<div class="empty">' + (filtersActive('skips') ? 'No ' + m.label + ' skip files match the filter.' : 'No skip files yet for ' + m.label + '.') + '</div>'
      : '<table class="log-table" data-own-pager><thead><tr>' + thSort('skips','date','IST Date') + thSort('skips','skips','Skips') +
        '<th>Top Reasons</th>' + thSort('skips','size','Size') + thSort('skips','mtime','Modified (IST)') + '<th></th></tr></thead><tbody>' +
        rows.map(function(r){
          var gates = Object.keys(r.byGate || {}).map(function(g){ return [g, r.byGate[g]]; });
          gates.sort(function(a,b){ return b[1] - a[1]; });
          var top = gates.slice(0, 3).map(function(g){ return '<span title="' + escHtml(g[0]) + '" style="display:inline-block;margin-right:6px;font-size:0.62rem;color:#94a3b8;"><span style="color:#fbbf24;">' + g[1] + '</span> ' + escHtml(g[0]) + '</span>'; }).join('');
          if (gates.length > 3) top += '<span style="font-size:0.62rem;color:var(--muted-1,#8ba1c2);">+' + (gates.length - 3) + ' more</span>';
          return '<tr>' +
            '<td class="num" data-label="IST Date">' + escHtml(r.date) + '</td>' +
            '<td class="num" data-label="Skips">' + r.total + '</td>' +
            '<td data-label="Top Reasons">' + (top || '<span style="color:var(--muted-1,#8ba1c2);">—</span>') + '</td>' +
            '<td class="num" data-label="Size">' + fmtSize(r.size) + '</td>' +
            '<td class="num" data-label="Modified">' + fmtMtime(r.mtimeMs) + '</td>' +
            '<td class="cell-actions"><div class="actions">' +
              '<button class="btn btn-view"     onclick="viewSkipFile(\\''+m.key+'\\',\\''+r.date+'\\')">👁 View</button>' +
              '<a       class="btn btn-download" href="/trade-logs/skips/download?mode='+m.key+'&date='+encodeURIComponent(r.date)+'">⬇ Download</a>' +
              '<a       class="btn btn-download" href="/trade-logs/skips/download?mode='+m.key+'&date='+encodeURIComponent(r.date)+'&format=ai" title="AI-friendly Markdown report">🤖 AI</a>' +
              '<button class="btn btn-delete"   onclick="delSkipFile(\\''+m.key+'\\',\\''+r.date+'\\')">🗑 Delete</button>' +
            '</div></td>' +
          '</tr>';
        }).join('') + '</tbody></table>';
    var dlAll = total > 0
      ? '<a class="btn btn-download" href="/trade-logs/skips/download-all?mode=' + m.key + '" title="Download all ' + total + ' daily skip files concatenated, oldest first">⬇ Download All (' + total + ')</a>' +
        '<a class="btn btn-download" href="/trade-logs/skips/download-all?mode=' + m.key + '&format=ai" title="All ' + total + ' skip files as one AI-friendly Markdown report">🤖 AI All</a>'
      : '';
    var delAll = total > 0
      ? '<button class="btn btn-delete" onclick="delAllSkips(\\''+m.key+'\\','+total+')" title="Delete every daily skip file for this mode">🗑 Delete All (' + total + ')</button>'
      : '';
    return '<div class="mode-head">' +
        '<div class="mode-name ' + m.cls + '">' + m.label + '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
          '<div class="mode-meta">' + total + ' file' + (total === 1 ? '' : 's') + ' · ' + totalSkips + ' skip' + (totalSkips === 1 ? '' : 's') + ' on page</div>' +
          dlAll + delAll +
        '</div>' +
      '</div>' +
      bodyHtml +
      (total > 0 ? pagerHtml('skips', m.key, d.page, d.pageSize, total, d.all) : '');
  }

  function viewSkipFile(mode, date) {
    _view = { mode: mode, date: date, kind: 'skips', page: 1, total: 0, pageSize: _pageSize };
    document.getElementById('tvTitle').textContent = mode.toUpperCase() + ' SKIPS · ' + date;
    document.getElementById('tvBody').innerHTML = 'Loading…';
    document.getElementById('tvOverlay').classList.add('visible');
    loadViewPage();
  }

  async function delSkipFile(mode, date) {
    var ok = await showDoubleConfirm({
      icon: '🗑',
      title: 'Delete skip log',
      message: 'Permanently delete ' + mode.toUpperCase() + ' SKIP log for ' + date + '?\\n\\nThis removes the daily skip JSONL from ~/trading-data/skips/. Cannot be undone.',
      confirmText: 'Delete',
      confirmClass: 'modal-btn-danger',
      subject: mode.toUpperCase() + ' SKIP · ' + date,
      secondConfirmText: 'Yes, delete it',
    });
    if (!ok) return;
    var res = await secretFetch('/trade-logs/skips/delete?mode=' + mode + '&date=' + encodeURIComponent(date), { method: 'POST' });
    if (!res) return;
    var data = await res.json().catch(function(){ return null; });
    if (!data || !data.success) { showToast('Delete failed: ' + ((data && data.error) || res.status), '#f87171'); return; }
    showToast('Deleted ' + (data.deleted || (mode + ' ' + date)), '#10b981');
    _skipsPage[mode] = 1;
    loadSkipSection(mode);
  }

  async function delAllSkips(mode, count) {
    var ok = await showDoubleConfirm({
      icon: '🗑',
      title: 'Delete ALL ' + mode.toUpperCase() + ' skip logs',
      message: 'Permanently delete every ' + mode.toUpperCase() + ' daily skip log (' + count + ' file' + (count === 1 ? '' : 's') + ')?\\n\\nThis cannot be undone.',
      confirmText: 'Delete All',
      confirmClass: 'modal-btn-danger',
      subject: 'ALL ' + count + ' ' + mode.toUpperCase() + ' daily skip file' + (count === 1 ? '' : 's'),
      secondConfirmText: 'Yes, delete all',
    });
    if (!ok) return;
    var res = await secretFetch('/trade-logs/skips/delete-all?mode=' + mode, { method: 'POST' });
    if (!res) return;
    var data = await res.json().catch(function(){ return null; });
    if (!data) { showToast('Delete failed: ' + res.status, '#f87171'); return; }
    var n = (data.deleted || []).length;
    if (data.failed && data.failed.length) {
      showToast('Deleted ' + n + ', ' + data.failed.length + ' failed', '#f87171');
    } else {
      showToast('Deleted all ' + n + ' ' + mode.toUpperCase() + ' skip file' + (n === 1 ? '' : 's'), '#10b981');
    }
    _skipsPage[mode] = 1;
    loadSkipSection(mode);
  }

  // ── AUDIT tab ───────────────────────────────────────────────────────
  // Filter changes reset the page back to 1 (server filters, so this is correct).
  function onAuditFilterChange() { clearTimeout(_filterTimer.audit); _auditPage = 1; loadAudit(); }

  function loadAudit() {
    var fk = (document.getElementById('filtKey').value || '').trim().toUpperCase();
    var fa = document.getElementById('filtAction').value;
    var fn = document.getElementById('filtNoted').checked;
    var fq = (document.getElementById('filtQ').value || '').trim();
    var qs = 'page=' + _auditPage + '&pageSize=' + psParam() + sortQs('audit');
    if (fq) qs += '&q=' + encodeURIComponent(fq);
    if (fk) qs += '&key=' + encodeURIComponent(fk);
    if (fa) qs += '&action=' + encodeURIComponent(fa);
    if (fn) qs += '&noted=1';
    document.getElementById('auditArea').innerHTML = 'Loading…';
    fetch('/trade-logs/audit?' + qs, { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || !d.success) { document.getElementById('auditArea').innerHTML = '<div class="empty">Failed to load.</div>'; return; }
        var entries = d.entries || [];
        var total = d.total || 0;
        var page = d.page || 1;
        var pageSize = d.pageSize || total || 1;
        _auditPage = page;
        document.getElementById('auditBadge').textContent = total;
        document.getElementById('auditCount').textContent =
          total === 0 ? '0 entries' : ('Showing ' + ((page-1)*pageSize + 1) + '–' + Math.min(page*pageSize, total) + ' of ' + total);
        if (entries.length === 0) {
          document.getElementById('auditArea').innerHTML = '<div class="empty">No matching entries.</div>';
          return;
        }
        var fmtTs = function(ts){
          try { return new Date(ts).toLocaleString('en-IN', { timeZone:'Asia/Kolkata', hourCycle:'h23' }).replace(',', ''); }
          catch (_) { return ts; }
        };
        var fmtVal = function(v){
          if (v === null || v === undefined) return '<span style="color:var(--muted-1,#8ba1c2);">∅</span>';
          var s = String(v);
          if (s.length > 60) return '<span title="' + escHtml(s) + '">' + escHtml(s.slice(0, 60)) + '…</span>';
          return escHtml(s);
        };
        var html = '<table class="log-table" data-own-pager><thead><tr>' +
          thSort('audit','ts','When (IST)') + thSort('audit','action','Action') + thSort('audit','key','Key') +
          '<th>From</th><th>To</th>' + thSort('audit','source','Source') + '<th>Note</th><th></th>' +
          '</tr></thead><tbody>' +
          entries.map(function(e){
            var hasNote = e.note && String(e.note).trim();
            // base64-encode the entry (notes may contain quotes) for the onclick payload.
            var entB64 = btoa(unescape(encodeURIComponent(JSON.stringify({
              ts: e.ts, key: e.key,
              from: (e.from === undefined ? null : e.from),
              to:   (e.to   === undefined ? null : e.to),
              note: e.note || '', action: e.action || ''
            }))));
            return '<tr class="audit-row' + (hasNote ? ' has-note' : '') + '">' +
              '<td class="num" data-label="When" style="white-space:nowrap;">' + escHtml(fmtTs(e.ts)) + '</td>' +
              '<td data-label="Action"><span class="act-' + (e.action || '') + '" style="font-weight:700;text-transform:uppercase;font-size:0.62rem;">' + escHtml(e.action || '') + '</span></td>' +
              '<td data-label="Key" style="font-weight:600;color:#e2e8f0;">' + escHtml(e.key || '') + '</td>' +
              '<td class="from-val" data-label="From">' + fmtVal(e.from) + '</td>' +
              '<td class="to-val" data-label="To">'   + fmtVal(e.to)   + '</td>' +
              '<td data-label="Source" style="color:var(--muted-1,#8ba1c2);font-size:0.66rem;">' + escHtml(e.source || '') + '</td>' +
              '<td data-label="Note">' + (hasNote ? '<span class="audit-note">📝 ' + escHtml(e.note) + '</span>' : '<span style="color:var(--muted-2,#6d85a8);">—</span>') + '</td>' +
              '<td class="cell-actions"><button class="btn btn-restore" title="Revert this key to its previous value" onclick="restoreAudit(\\'' + entB64 + '\\')">↩ Restore</button></td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>' +
          pagerHtml('audit', null, page, pageSize, total, d.all);
        document.getElementById('auditArea').innerHTML = html;
      })
      .catch(function(){ document.getElementById('auditArea').innerHTML = '<div class="empty">Cannot reach server.</div>'; });
  }

  // ── Restore (revert a settings change to its prior value) ─────────────
  function decodeEntry(b64) {
    try { return JSON.parse(decodeURIComponent(escape(atob(b64)))); }
    catch (_) { return null; }
  }

  async function restoreAudit(b64) {
    var e = decodeEntry(b64);
    if (!e) { showToast('Bad audit entry', '#f87171'); return; }
    var hasNote = e.note && String(e.note).trim();
    var toTxt   = (e.to === null || e.to === undefined || e.to === '') ? '∅' : String(e.to);
    var fromTxt = (e.from === null || e.from === undefined) ? '∅ (delete key — it was added)' : String(e.from);
    var msg = 'Revert <b>' + escHtml(e.key) + '</b> to its previous value?' +
      '<div style="margin-top:8px;font-family:monospace;font-size:0.7rem;">' +
      '<span style="color:#fca5a5;">' + escHtml(toTxt) + '</span> → <span style="color:#86efac;">' + escHtml(fromTxt) + '</span></div>';
    if (hasNote) {
      msg += '<div style="margin-top:12px;padding:10px;border:1px solid #1e3a5a;border-radius:6px;text-align:left;">' +
        '<label style="display:flex;gap:8px;align-items:flex-start;font-size:0.72rem;cursor:pointer;">' +
        '<input type="checkbox" id="restoreSameNote" style="margin-top:2px;flex:none;">' +
        '<span>Restore <b>all keys</b> with the same note<br><i style="color:#94a3b8;">"' + escHtml(String(e.note).trim()) + '"</i></span>' +
        '</label></div>';
    }
    var ok = await showConfirm({ icon:'↩', title:'Restore setting', message: msg, confirmText:'Restore', confirmClass:'modal-btn-primary', cancelText:'Cancel' });
    if (!ok) return;
    // Read the checkbox while the (now-hidden) modal DOM is still intact.
    var allSameNote = false;
    if (hasNote) { var cb = document.getElementById('restoreSameNote'); allSameNote = !!(cb && cb.checked); }
    var res = await secretFetch('/settings/audit-restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ts: e.ts, key: e.key, note: hasNote ? String(e.note).trim() : null, allSameNote: allSameNote }),
    });
    if (!res) return;
    var data = await res.json().catch(function(){ return null; });
    if (!data || !data.success) { showToast('Restore failed: ' + ((data && data.error) || res.status), '#f87171'); return; }
    showToast('Restored ' + data.restoredCount + ' key' + (data.restoredCount === 1 ? '' : 's'), '#10b981');
    loadAudit();
    if (data.needsRestart && data.needsRestart.length) restoreRestartPrompt(data.needsRestart);
  }

  // Some restored keys are cached at startup — offer a one-click server restart.
  async function restoreRestartPrompt(keys) {
    var preview = keys.slice(0, 8).join(', ') + (keys.length > 8 ? ', +' + (keys.length - 8) + ' more' : '');
    var ok = await showConfirm({
      icon: '🔄', title: 'Restart required',
      message: 'Restored key' + (keys.length > 1 ? 's are' : ' is') + ' cached at startup — restart to apply:' +
        '<div style="margin-top:6px;font-family:monospace;font-size:0.7rem;">' + escHtml(preview) + '</div>' +
        '<div style="margin-top:10px;">Restart the server now? Active trading sessions will stop and the page will reload.</div>',
      cancelText: 'Later', confirmText: 'Restart now', confirmClass: 'modal-btn-danger',
    });
    if (!ok) { showToast('Restart later to apply: ' + keys.join(', '), '#f59e0b'); return; }
    showToast('Restarting server — page reloads when it returns…', '#f59e0b');
    secretFetch('/settings/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' } }).catch(function(){});
    var attempts = 0;
    var poller = setInterval(function(){
      attempts++;
      if (attempts > 30) { clearInterval(poller); showToast('Server did not come back — check manually', '#f87171'); return; }
      fetch('/settings/data', { cache: 'no-store' })
        .then(function(r){ if (r.ok) { clearInterval(poller); showToast('Server restarted!', '#10b981'); setTimeout(function(){ window.location.reload(); }, 600); } })
        .catch(function(){});
    }, 1000);
  }

  initPageSizeSelector();
  syncChipsOffset();
  loadCounts();
  loadFiles();
</script>

</div></div>
<!-- Reset Data modal -->
<div id="resetDataModal" style="display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);z-index:9999;overflow-y:auto;padding:40px 20px;" onclick="if(event.target===this)closeResetDataModal()">
  <div style="max-width:480px;margin:0 auto;background:#0d1117;border:1px solid #1a2640;border-radius:12px;overflow:hidden;">
    <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 20px;background:#111827;border-bottom:1px solid #1a2640;">
      <span style="font-weight:700;font-size:0.95rem;color:#f87171;">🧹 Reset Data</span>
      <button onclick="closeResetDataModal()" style="background:none;border:none;color:var(--muted-1,#8ba1c2);font-size:1.2rem;cursor:pointer;">&times;</button>
    </div>
    <div style="padding:18px 20px 20px;">
      <div style="font-size:0.78rem;color:#9db4d6;margin-bottom:12px;">Pick what to reset. Deletions cannot be undone.</div>
      <label style="display:flex;align-items:center;gap:9px;padding:7px 0;border-bottom:1px solid #1a2640;cursor:pointer;font-size:0.82rem;color:#cfe0f8;font-weight:700;">
        <input type="checkbox" id="rd_all" onchange="rdToggleAll(this)" style="width:16px;height:16px;cursor:pointer;"> Select all
      </label>
      <label style="display:flex;align-items:center;gap:9px;padding:7px 0;cursor:pointer;font-size:0.82rem;color:#cfe0f8;">
        <input type="checkbox" id="rd_paper" onchange="rdSyncAll()" style="width:16px;height:16px;cursor:pointer;"> Paper trade history
      </label>
      <label style="display:flex;align-items:center;gap:9px;padding:7px 0;cursor:pointer;font-size:0.82rem;color:#cfe0f8;">
        <input type="checkbox" id="rd_skip" onchange="rdSyncAll()" style="width:16px;height:16px;cursor:pointer;"> Skip trade history
      </label>
      <label style="display:flex;align-items:center;gap:9px;padding:7px 0;cursor:pointer;font-size:0.82rem;color:#cfe0f8;">
        <input type="checkbox" id="rd_cache" onchange="rdSyncAll()" style="width:16px;height:16px;cursor:pointer;"> Cache <span style="color:var(--muted-2,#6d85a8);font-size:0.7rem;">(clears fully)</span>
      </label>
      <label style="display:flex;align-items:center;gap:9px;padding:7px 0;cursor:pointer;font-size:0.82rem;color:#cfe0f8;">
        <input type="checkbox" id="rd_logs" onchange="rdSyncAll()" style="width:16px;height:16px;cursor:pointer;"> Logs <span style="color:var(--muted-2,#6d85a8);font-size:0.7rem;">(clears fully)</span>
      </label>
      <label style="display:flex;align-items:center;gap:9px;padding:7px 0;cursor:pointer;font-size:0.82rem;color:#cfe0f8;">
        <input type="checkbox" id="rd_ticks" onchange="rdSyncAll()" style="width:16px;height:16px;cursor:pointer;"> Ticks data
      </label>
      <div style="margin-top:14px;padding-top:12px;border-top:1px solid #1a2640;">
        <div style="font-size:0.72rem;color:#8aa0c0;margin-bottom:6px;">Date range <span style="color:var(--muted-2,#6d85a8);">(optional — applies to Paper, Skip &amp; Ticks; leave blank to wipe all)</span></div>
        <div style="display:flex;gap:10px;">
          <label style="flex:1;font-size:0.68rem;color:#8aa0c0;">From<br><input type="date" id="rd_from" style="width:100%;margin-top:3px;padding:6px 8px;background:#0a0e17;border:1px solid #1a2640;border-radius:6px;color:#cfe0f8;font-family:'IBM Plex Mono',monospace;font-size:0.78rem;"></label>
          <label style="flex:1;font-size:0.68rem;color:#8aa0c0;">To<br><input type="date" id="rd_to" style="width:100%;margin-top:3px;padding:6px 8px;background:#0a0e17;border:1px solid #1a2640;border-radius:6px;color:#cfe0f8;font-family:'IBM Plex Mono',monospace;font-size:0.78rem;"></label>
        </div>
      </div>
      <div style="font-size:0.7rem;color:#f59e0b;margin-top:12px;line-height:1.5;">⚠️ Paper with <b>no</b> date range also restores starting capital &amp; wipes all sessions for every strategy (a running strategy is skipped). Deleting the current day while a session runs may interfere with live writes.</div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
        <button onclick="closeResetDataModal()" style="padding:8px 16px;background:#1a2640;color:#9db4d6;border:none;border-radius:6px;font-size:0.8rem;font-weight:700;cursor:pointer;">Cancel</button>
        <button onclick="runResetData(this)" style="padding:8px 16px;background:#7f1d1d;color:#fecaca;border:1px solid rgba(239,68,68,0.4);border-radius:6px;font-size:0.8rem;font-weight:700;cursor:pointer;">🧹 Reset</button>
      </div>
    </div>
  </div>
</div>
</body>
</html>`);
});

module.exports = router;
