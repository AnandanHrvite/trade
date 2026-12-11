/**
 * Consolidation Report — a printable, DAILY consolidated report of every recorded
 * paper trade, rendered as one table per market (NIFTY today) with a row per
 * trading day.
 *
 * Mirrors the Telegram "CONSOLIDATED DAY REPORT" layout (per-strategy trades + P&L,
 * then Total / Wins / Losses / Win rate / Net P&L) but for every day at once, in a
 * table you can filter (Market, Strategy + the shared sharedNav date range) and export to PDF.
 *
 * A sidebar menu item; the "📈 Edge Analytics" button in its toolbar crosses over to
 * the deeper metrics page. Read-only: loads the same per-strategy session
 * files that /consolidation (paper) uses, flattens them,
 * embeds the trade array, and computes everything client-side so filters recompute
 * instantly with no server round-trip.
 *
 * Export: "🖨 Save as PDF" prints the report through a dedicated @media print
 * stylesheet (sidebar / toolbar / buttons hidden, white page, page-break-safe table).
 * No external PDF library — the browser's native print-to-PDF is used.
 *
 * Gated by UI_SHOW_EDGE_ANALYTICS (Settings → Menu Visibility); the Edge Analytics
 * button by UI_SHOW_EDGE_ANALYTICS_BUTTON. The only data written is the daily
 * VIX close store (~/trading-data/vix_daily_close.json), so past days never need Fyers again.
 */
const express = require("express");
const router = express.Router();
const fs = require("fs");
const path = require("path");
const { buildSidebar, sidebarCSS, faviconLink, enabledStrategies,
        dateRangeOptionsHTML, dateRangeJS,
        multiSelectCSS, multiSelectHTML, multiSelectJS } = require("../utils/sharedNav");
const { fetchCandlesCachedBT } = require("../services/backtestEngine");
const { VIX_SYMBOL } = require("../services/vixFilter");
const fyers = require("../config/fyers");
const { resolveTheme } = require("../utils/theme");
const { istDayFromAny } = require("../utils/tradeUtils");
const { marketOf } = require("../utils/consolidationCore");

const _HOME = require("os").homedir();
const DATA_DIR = path.join(_HOME, "trading-data");

// Per-day India VIX, fetched from Fyers daily candles (NSE:INDIAVIX-INDEX) — shown
// here regardless of whether any strategy's VIX filter is enabled, so it can't rely
// on vixAtEntry (that is only captured when a filter runs). One close per trading day.
// Cached in-memory keyed by the date span; TTL keeps today's still-forming close fresh.
const VIX_MAP_TTL_MS = 15 * 60 * 1000;
let _vixMapCache = null; // { from, to, ts, map, note }

function istTodayCR() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

// Finished days' official VIX closes from Fyers, kept on disk ({ 'YYYY-MM-DD': close })
// so a past day is fetched once and then read from here. Today is never stored: its
// close is still forming.
const VIX_DAILY_FILE = path.join(DATA_DIR, "vix_daily_close.json");
// vix_daily.json (first version) also held tick-recorder readings — drop it so
// those days are re-fetched as official closes.
try { fs.unlinkSync(path.join(DATA_DIR, "vix_daily.json")); } catch (_) {}

function readVixStore() {
  try {
    const o = JSON.parse(fs.readFileSync(VIX_DAILY_FILE, "utf8"));
    return (o && typeof o === "object" && !Array.isArray(o)) ? o : {};
  } catch (_) { return {}; }
}

function writeVixStore(store) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = VIX_DAILY_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, VIX_DAILY_FILE);
  } catch (err) {
    console.warn(`[ConsolidationReport] could not save daily VIX: ${err.message}`);
  }
}

// Fallback for finished days Fyers could not give (expired token): the last VIX
// reading the tick recorder saved that day (data/ticks/YYYY-MM-DD/vix.jsonl) up to
// the 15:30 close. Shown only — never written to the store, so the official Fyers
// close still replaces it once Fyers answers. The recorder's files are only read.
const TICK_ROOT = path.resolve(__dirname, "..", "..", "data", "ticks");
function fillVixFromTicks(map, fromDate, toDate, today) {
  let days = [];
  try { days = fs.readdirSync(TICK_ROOT).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)); } catch (_) { return; }
  for (const d of days) {
    if (d < fromDate || d > toDate || d >= today || map[d] != null) continue;
    let text;
    try { text = fs.readFileSync(path.join(TICK_ROOT, d, "vix.jsonl"), "utf8"); } catch (_) { continue; }
    const closeMs = Date.parse(d + "T15:30:00+05:30");
    let bestT = -1, bestV = null;
    for (const line of text.split("\n")) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch (_) { continue; }
      const v = Number(r && r.v), t = Number(r && r.t);
      if (isFinite(v) && v > 0 && isFinite(t) && t <= closeMs && t > bestT) { bestT = t; bestV = v; }
    }
    if (bestV != null) map[d] = bestV;
  }
}

function nextDay(d) {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/** @returns {Promise<{map: Object, note: string}>} — note explains an empty map */
async function loadVixByDate(fromDate, toDate) {
  const now = Date.now();
  if (_vixMapCache && _vixMapCache.from === fromDate && _vixMapCache.to === toDate
      && (now - _vixMapCache.ts) < VIX_MAP_TTL_MS) {
    return { map: _vixMapCache.map, note: _vixMapCache.note };
  }
  const today = istTodayCR();
  const store = readVixStore();
  const stored = Object.keys(store).sort();
  const map = {};
  for (const d of stored) if (d >= fromDate && d <= toDate) map[d] = store[d];

  // Ask Fyers only for what the store cannot answer: everything when the range starts
  // before the store does, else the days after the newest stored one (today included).
  const afterNewest = stored.length ? nextDay(stored[stored.length - 1]) : fromDate;
  const fetchFrom = (!stored.length || fromDate < stored[0] || afterNewest < fromDate) ? fromDate : afterNewest;
  let note = "";
  if (fetchFrom <= toDate) {
    try {
      const candles = await fetchCandlesCachedBT(VIX_SYMBOL, "D", fetchFrom, toDate, false);
      let added = 0;
      for (const c of (candles || [])) {
        const d = new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        const close = Number(c.close);
        if (!(isFinite(close) && close > 0)) continue;
        map[d] = close;
        if (d < today && store[d] !== close) { store[d] = close; added++; }
      }
      if (added) writeVixStore(store);
    } catch (err) {
      note = `VIX history fetch failed: ${err.message}`;
      console.warn(`[ConsolidationReport] ${note}`);
    }
  }

  fillVixFromTicks(map, fromDate, toDate, today);

  // Reaching here means the fetch neither threw nor returned rows. fetchChunk now
  // throws on any status that is not ok/no_data (an expired token included), so
  // that case lands in the catch above with a real message; what is left is a
  // genuine ok/no_data-with-nothing-in-it. Probe once to say which of the two.
  if (!Object.keys(map).length && !note) {
    try {
      const raw = await fyers.getHistory({
        symbol: VIX_SYMBOL, resolution: "D", date_format: "1",
        range_from: fromDate, range_to: toDate, cont_flag: "1",
      });
      const s = (raw && raw.s) || "error";
      note = s === "ok"      ? "Fyers returned no daily VIX candles for this range"
           : s === "no_data" ? "Fyers returned no_data for the daily VIX series — usually an expired Fyers token; log in to Fyers again and reload"
           : `Fyers ${s}: ${(raw && (raw.message || (raw.data && JSON.stringify(raw.data)))) || "no detail"}`;
    } catch (err) {
      note = `VIX history probe failed: ${err.message}`;
    }
    console.warn(`[ConsolidationReport] VIX daily fetch empty — ${note}`);
  }

  // Today's daily bar is not always stamped while the session is still running, so
  // fill the current day from the live quote. Uses getQuotes directly (not
  // vixFilter.fetchLiveVix) so a page view never writes a VIX tick into the
  // recorder — replay must see only the poll cadence the running engines produced.
  if (map[today] == null && toDate >= today) {
    try {
      const q = await fyers.getQuotes([VIX_SYMBOL]);
      const lp = q && q.s === "ok" && q.d && q.d[0] && q.d[0].v && q.d[0].v.lp;
      if (typeof lp === "number" && lp > 0) map[today] = lp;
    } catch (err) {
      console.warn(`[ConsolidationReport] live VIX quote failed: ${err.message}`);
    }
  }

  // Cache only a complete answer — a failed fetch or a missing today (expired token)
  // would otherwise stay blank for 15 more minutes after the user logs back in.
  const complete = !note && Object.keys(map).length && (toDate < today || map[today] != null);
  _vixMapCache = complete ? { from: fromDate, to: toDate, ts: now, map, note } : null;
  return { map, note };
}

// Mirror the source map used by consolidation.js (paper).
// One { mode, file } row per registry entry — mode = group key, file = its
// paper trades file — in the report pages' historic order (ORDERS.reports).
const PAPER_SOURCES = require("../config/strategyRegistry").inOrder("reports")
  .map(s => ({ mode: s.key, file: s.tradesFile }))
  // Running (strategy, market) pairs — each its own book under its env prefix.
  .concat(require("../config/pairs").runnable().map(p => ({ mode: p.envPrefix, file: p.tradesFile })));

// Mode → the strategy's Paper Trade History page. Clicking a per-strategy P&L cell
// in the Daily Breakdown opens that page in a new tab, deep-linked to the day
// (?date=YYYY-MM-DD) so the matching session card is expanded on arrival.
const PAPER_HISTORY_PATH = Object.fromEntries(require("../config/strategyRegistry").inOrder("reports")
  .map(s => [s.key, `${s.paper.path}/history`])
  .concat(require("../config/pairs").runnable().map(p => [p.envPrefix, `${p.paperPath}/history`])));

// Which table a strategy's column sits in: its market, by the same defaults the
// consolidated page uses (consolidationCore.marketOf on the book's file key), so
// SAIL_VWAP_ST and the gap-runaway stock scanner get their own SAIL / STOCKS
// tables and a new market's book lands in its own table with no edit here.
const _BOOK_KEY = Object.fromEntries(PAPER_SOURCES.map((s) => [s.mode, s.file.replace(/_paper_trades\.json$/, "")]));
function groupOf(mode) {
  return marketOf(_BOOK_KEY[mode] || String(mode).toLowerCase(), {});
}
// Table order; any other market follows in name order.
const GROUP_ORDER = ["NIFTY", "NIFTY_FUT", "BANKNIFTY", "SENSEX", "CRUDE", "GOLD", "SILVER", "SAIL", "STOCKS"];
function groupsOf(modes) {
  const present = new Set(modes.map(groupOf));
  return [...GROUP_ORDER.filter((g) => present.has(g)), ...[...present].filter((g) => !GROUP_ORDER.includes(g)).sort()];
}

function safeRead(p) {
  try {
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch (_) { return {}; }
}

// Entry time as IST "HH:MM". NIFTY books store IST text ("23/10/2026, 09:31:29");
// an ISO UTC timestamp is converted too.
function entryHHMM(v) {
  const s = String(v || "");
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    return isNaN(d) ? "" : d.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return (s.match(/\d{1,2}:\d{2}/) || [""])[0];
}

function loadBook(sources, book) {
  const out = [];
  for (const src of sources) {
    const data = safeRead(path.join(DATA_DIR, src.file));
    for (const s of (data.sessions || [])) {
      const sessionDate = istDayFromAny(s.date);
      for (const t of (s.trades || [])) {
        out.push({
          book,
          mode: src.mode,
          date: sessionDate,
          pnl:  Number(t.pnl) || 0,
          // hover popup on the P&L cell: entry note (STRONG / WEAK / MARGINAL), side, time
          str:  t.signalStrength || "",
          side: t.side || t.optionType || "",
          time: entryHHMM(t.entryTime),
        });
      }
    }
  }
  return out;
}

// Cache the flattened trade list — same approach as consolidation.js / edgeAnalytics.js.
// Invalidate by a cheap mtime+size signature so a new trade is picked up immediately.
let _cache = null;
let _sig   = null;
function _sourcesSig() {
  let sig = "";
  for (const src of PAPER_SOURCES) {
    try { const st = fs.statSync(path.join(DATA_DIR, src.file)); sig += `${src.mode}:${st.mtimeMs}:${st.size}|`; }
    catch (_) { sig += `${src.mode}:0|`; }
  }
  return sig;
}
function loadAllTrades() {
  const sig = _sourcesSig();
  if (_cache && sig === _sig) return _cache;
  const trades = loadBook(PAPER_SOURCES, "paper");
  trades.sort((a, b) => (a.date || "").localeCompare(b.date || "")); // oldest → newest
  _cache = trades;
  _sig   = sig;
  return trades;
}

router.get("/", async (req, res) => {
  // Only report strategies that are enabled in Settings — a disabled strategy is
  // hidden from the sidebar, so its columns (and its trades in the day totals)
  // must not appear here either. Filtered per-request, never cached: Settings
  // saves mutate process.env while the process is running.
  const enabled     = enabledStrategies().map(s => ({ mode: s.mode, label: s.mode }))
    .concat(require("../config/pairs").runnable({ enabledOnly: true }).map(p => ({ mode: p.envPrefix, label: p.envPrefix })));
  const enabledSet  = new Set(enabled.map(s => s.mode));
  const trades      = loadAllTrades().filter(t => enabledSet.has(t.mode));
  const theme = resolveTheme();
  const showEdgeAnalytics = (process.env.UI_SHOW_EDGE_ANALYTICS_BUTTON || "true").toLowerCase() === "true";

  // Daily VIX from Fyers across the full recorded span (oldest trade → today, IST),
  // so any day the client filters to has a value. Embedded and looked up client-side.
  let vixByDate = {}, vixNote = "";
  if (trades.length) {
    const fromDate = trades[0].date; // loadAllTrades() sorts oldest → newest
    const toDate   = istTodayCR();
    ({ map: vixByDate, note: vixNote } = await loadVixByDate(fromDate, toDate));
  }
  // Per-day NIFTY trend from utils/trendRecorder's day logs (NIFTY table only).
  const trendStyle = (process.env.UI_TREND_TIMELINE_STYLE || "timeline") === "cards" ? "cards" : "timeline";
  let trendDays = {};
  try { trendDays = require("../utils/trendRecorder").summarizeDays(); } catch (_) {}
  // Per-day OI trend from services/oiAnalytics' saved option-chain snapshots (NIFTY table only).
  let oiDays = {};
  try { oiDays = require("../services/oiAnalytics").summarizeDays() || {}; } catch (_) {}
  // Per-day pre-market analysis from utils/premarket's day files (NIFTY table only).
  let pmDays = {}, pmOn = false;
  try { const pm = require("../utils/premarket"); pmOn = pm.enabled(); pmDays = pm.summarizeDays(); } catch (_) {}

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  ${faviconLink()}
  <title>ௐ Palani Andawar Thunai ॐ — Consolidation Report</title>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;600&display=swap" rel="stylesheet"/>
  <script>(function(){ if ('${theme}' === 'light') document.documentElement.setAttribute('data-theme','light'); })();</script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0;}
    body{font-family:'Inter',sans-serif;background:#040c18;color:#e0eaf8;overflow-x:hidden;}
    ${sidebarCSS()}
    .main-content{flex:1;margin-left:200px;padding:18px 22px 40px;min-width:0;min-height:100vh;}
    @media(max-width:768px){.main-content{margin-left:0;padding:14px;}}
    @media(max-width:560px){
      .ea-link{margin-left:0;width:100%;justify-content:center;padding:9px 14px;}
      .pdf-btn{margin-left:0!important;width:100%;justify-content:center;padding:9px 14px;}
    }
    .page-title{font-size:1.1rem;font-weight:700;color:#e0eaf8;margin-bottom:2px;}
    .page-sub{font-size:0.72rem;color:var(--muted-1,#8ba1c2);margin-bottom:14px;}
    .page-sub a{color:#7dd3fc;text-decoration:none;}
    .tbar{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#07111f;border:0.5px solid #0e1e36;border-radius:10px;margin-bottom:14px;flex-wrap:wrap;}
    .tbar label{font-size:0.58rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);font-family:'IBM Plex Mono',monospace;}
    .tbar input,.tbar select{background:#04090f;border:0.5px solid #0e1e36;color:#e0eaf8;padding:6px 10px;border-radius:6px;font-family:'IBM Plex Mono',monospace;font-size:0.72rem;outline:none;}
    .tbar input:focus,.tbar select:focus{border-color:#38bdf8;}
    .seg{display:inline-flex;border:0.5px solid #0e1e36;border-radius:6px;overflow:hidden;}
    .seg button{background:#04090f;border:none;color:var(--muted-1,#8ba1c2);padding:6px 12px;font-family:'IBM Plex Mono',monospace;font-size:0.7rem;cursor:pointer;}
    .seg button.on{background:#0c4a6e;color:#7dd3fc;}
${multiSelectCSS()}
    .pdf-btn{margin-left:auto;background:#0c4a6e;border:0.5px solid #1e5a80;color:#7dd3fc;padding:7px 14px;border-radius:6px;font-family:'IBM Plex Mono',monospace;font-size:0.72rem;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;}
    .pdf-btn:hover{background:#0e5a84;}
    .ea-link{margin-left:auto;background:#0c4a6e;border:0.5px solid #1e5a80;color:#7dd3fc;padding:7px 14px;border-radius:6px;font-family:'IBM Plex Mono',monospace;font-size:0.72rem;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;}
    .ea-link:hover{background:#0e5a84;}
    .rpt-head{background:#07111f;border:0.5px solid #0e1e36;border-radius:10px;padding:14px 16px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;}
    .rpt-head .rh-title{font-size:1rem;font-weight:700;color:#e0eaf8;}
    .rpt-head .rh-meta{font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:var(--muted-1,#8ba1c2);margin-top:4px;line-height:1.7;}
    .rpt-head .rh-meta b{color:#7dd3fc;font-weight:600;}
    .rpt-head .rh-brand{text-align:right;font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:var(--muted-1,#8ba1c2);}
    .stat-grid{display:grid;grid-template-columns:repeat(6,1fr);gap:10px;margin-bottom:16px;}
    @media(max-width:1300px){.stat-grid{grid-template-columns:repeat(3,1fr);}}
    @media(max-width:560px){.stat-grid{grid-template-columns:repeat(2,1fr);}}
    .sc{background:#07111f;border:0.5px solid #0e1e36;border-radius:10px;padding:12px 14px;position:relative;overflow:hidden;}
    .sc::before{content:'';position:absolute;top:0;left:0;width:3px;height:100%;background:var(--accent,#38bdf8);}
    .sc-label{font-size:0.55rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:5px;font-family:'IBM Plex Mono',monospace;}
    .sc-val{font-size:1.05rem;font-weight:700;font-family:'IBM Plex Mono',monospace;color:#e0eaf8;}
    .sc-sub{font-size:0.6rem;color:var(--muted-1,#8ba1c2);margin-top:3px;}
    .panel{background:#07111f;border:0.5px solid #0e1e36;border-radius:10px;padding:14px 16px;margin-bottom:14px;}
    .panel h3{font-size:0.62rem;text-transform:uppercase;letter-spacing:1.4px;color:var(--muted-2,#6d85a8);margin-bottom:10px;font-family:'IBM Plex Mono',monospace;}
    .panel h3 .h3-sub{display:block;margin-top:4px;font-size:0.62rem;letter-spacing:0;text-transform:none;color:var(--muted-1,#8ba1c2);font-family:'Inter',sans-serif;font-weight:400;}
    .tbl-scroll{overflow-x:auto;scrollbar-width:thin;scrollbar-color:#1e3a5f #04090f;}
    .tbl-scroll::-webkit-scrollbar{height:8px;}
    .tbl-scroll::-webkit-scrollbar-track{background:#04090f;}
    .tbl-scroll::-webkit-scrollbar-thumb{background:#1e3a5f;border-radius:4px;}
    :root[data-theme="light"] .tbl-scroll{scrollbar-color:#cbd5e1 #f1f5f9;}
    :root[data-theme="light"] .tbl-scroll::-webkit-scrollbar-track{background:#f1f5f9;}
    :root[data-theme="light"] .tbl-scroll::-webkit-scrollbar-thumb{background:#cbd5e1;}
    /* Grouped header: a group sits once above its strategies,
       and a rule down the left of each group carries the grouping into the rows. */
    .tbl th.grp{text-align:center;color:#7dd3fc;border-left:0.5px solid #17324f;border-bottom:0.5px solid #0e1e36;}
    .tbl th.grp-first,.tbl td.grp-first{border-left:0.5px solid #17324f;}
    :root[data-theme="light"] .tbl th.grp{color:#0369a1!important;border-left-color:#cbd5e1!important;}
    :root[data-theme="light"] .tbl th.grp-first,:root[data-theme="light"] .tbl td.grp-first{border-left-color:#cbd5e1!important;}
    .tbl{width:100%;border-collapse:collapse;font-family:'IBM Plex Mono',monospace;font-size:0.72rem;}
    .tbl th{padding:8px 10px;text-align:right;font-size:0.56rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);background:#04090f;border-bottom:0.5px solid #0e1e36;font-weight:600;white-space:nowrap;}
    .tbl th:first-child{text-align:left;}
    .tbl td{padding:7px 10px;border-top:0.5px solid #0e1e36;color:#c8d8f0;text-align:right;white-space:nowrap;vertical-align:top;}
    .tbl td:first-child{text-align:left;}
    .tbl tr:hover td{background:rgba(56,189,248,0.05);}
    .tbl tfoot td{border-top:1px solid #17324f;font-weight:700;color:#e0eaf8;background:#04090f;}
    .cnt{font-size:0.56rem;color:var(--muted-1,#8ba1c2);font-weight:400;}
    .muted{color:var(--muted-2,#6d85a8);}
    /* Per-strategy P&L cells open that strategy's paper history for the day.
       Block + min-height keeps a comfortable tap target on a phone. */
    .pnl-link{display:block;text-decoration:none;color:inherit;border-radius:5px;margin:-3px -4px;padding:3px 4px;min-height:38px;}
    .pnl-link:hover,.pnl-link:focus-visible{background:rgba(56,189,248,0.12);outline:none;box-shadow:inset 0 0 0 1px rgba(56,189,248,0.45);}
    :root[data-theme="light"] .pnl-link:hover,:root[data-theme="light"] .pnl-link:focus-visible{background:rgba(2,132,199,0.10);}
    @media print{.pnl-link{color:inherit!important;background:none!important;box-shadow:none!important;}}
    /* Hover popup on a P&L cell — the trades behind it with their entry note.
       Fixed-position on <body> so the table's scroll box can't clip it. */
    .tstrip{display:flex;gap:1px;width:100%;min-width:170px;height:10px;margin-top:5px;border-radius:3px;overflow:hidden;background:#0e1e36;}
    .tstrip span{min-width:2px;}
    .trend-cell{cursor:pointer;outline:none;}
    .trend-cell:focus-visible{box-shadow:inset 0 0 0 1px rgba(56,189,248,0.45);}
    .trtip{max-height:calc(100vh - 16px);overflow:hidden;}
    .tl-hint{font-size:0.54rem;color:var(--muted-2,#6d85a8);margin-bottom:4px;}
    .tl-x{position:sticky;top:0;float:right;z-index:2;margin:-4px -6px 0 8px;width:32px;height:32px;border:0.5px solid #1e3a5f;border-radius:6px;background:#0a1628;color:#c8d8f0;font-size:1rem;line-height:1;cursor:pointer;}
    .tl-x:hover,.tl-x:focus-visible{background:#13243d;outline:none;}
    @media (pointer:coarse){.tl-x{width:44px;height:44px;}}
    :root[data-theme="light"] .tl-x{background:#fff;border-color:#e0e4ea;color:#334155;}
    .trtip.tl-pop{pointer-events:auto;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;}
    .tl-head{font-weight:600;color:#e0eaf8;margin-bottom:2px;}
    .tl-mix{font-size:0.6rem;margin-bottom:8px;}
    .tl-d{font-size:0.56rem;color:var(--muted-1,#8ba1c2);}
    .tl-h{display:grid;grid-template-rows:auto 16px auto;padding:0 36px;}
    .tl-line{grid-column:1/-1;grid-row:2;align-self:center;height:2px;background:#1e3a5f;margin:0 -30px;}
    .tl-dot{grid-row:2;justify-self:center;align-self:center;width:8px;height:8px;border-radius:50%;border:2px solid;background:#0a1628;z-index:1;}
    .tl-h .tl-lab{justify-self:center;width:max-content;text-align:center;line-height:1.35;}
    .tl-h .tl-lab b{display:block;}
    .tl-t{grid-row:1;align-self:end;padding-bottom:4px;}
    .tl-b{grid-row:3;align-self:start;padding-top:4px;}
    .tl-v{position:relative;padding-left:20px;}
    .tl-v::before{content:'';position:absolute;left:5px;top:4px;bottom:10px;width:2px;background:#1e3a5f;}
    .tl-row{position:relative;padding-bottom:8px;line-height:1.35;}
    .tl-row i{position:absolute;left:-20px;top:2px;width:8px;height:8px;border-radius:50%;border:2px solid;background:#0a1628;}
    .tc-row{display:grid;grid-template-columns:44px 14px 1fr;column-gap:8px;}
    .tc-when{text-align:right;line-height:1.25;padding-top:5px;font-variant-numeric:tabular-nums;}
    .tc-when b{display:block;color:#e0eaf8;font-weight:600;}
    .tc-when span{font-size:0.56rem;color:var(--muted-1,#8ba1c2);}
    .tc-rail{position:relative;}
    .tc-rail::before{content:'';position:absolute;left:6px;top:0;bottom:0;width:2px;background:#1e3a5f;}
    .tc-row:first-child .tc-rail::before{top:10px;} .tc-row:last-child .tc-rail::before{bottom:auto;height:12px;}
    .tc-rail i{position:absolute;left:1px;top:8px;width:8px;height:8px;border-radius:50%;border:2px solid;background:#0a1628;}
    .tc-body{padding-bottom:8px;min-width:170px;}
    .tc-card{border:0.5px solid #1e3a5f;border-left:3px solid;border-radius:6px;padding:6px 10px;display:flex;align-items:center;justify-content:space-between;gap:12px;}
    .tc-card b{font-weight:600;}
    .tc-dur{font-size:0.58rem;color:var(--muted-1,#8ba1c2);font-variant-numeric:tabular-nums;}
    :root[data-theme="light"] .tc-card{border-color:#e0e4ea;}
    :root[data-theme="light"] .tc-rail::before{background:#cbd5e1;}
    :root[data-theme="light"] .tc-rail i{background:#fff;}
    :root[data-theme="light"] .tc-when b{color:#1e293b;}
    :root[data-theme="light"] .tl-head{color:#1e293b!important;}
    :root[data-theme="light"] .tl-line,:root[data-theme="light"] .tl-v::before{background:#cbd5e1;}
    :root[data-theme="light"] .tl-dot,:root[data-theme="light"] .tl-row i{background:#fff;}
    .tstrip-ax{display:flex;justify-content:space-between;font-size:0.52rem;color:var(--muted-2,#6d85a8);margin-top:2px;}
    @media print{.tstrip{-webkit-print-color-adjust:exact;print-color-adjust:exact;}}
    .trtip{position:fixed;z-index:1000;pointer-events:none;background:#0a1628;border:0.5px solid #1e3a5f;border-radius:8px;padding:8px 10px;box-shadow:0 6px 20px rgba(0,0,0,0.45);font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:#c8d8f0;max-width:calc(100vw - 16px);}
    .trtip table{border-collapse:collapse;}
    .trtip th{font-size:0.52rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);font-weight:600;text-align:left;padding:0 8px 4px 0;}
    .trtip td{padding:2px 8px 2px 0;white-space:nowrap;text-align:left;}
    .trtip td.r{text-align:right;padding-right:0;}
    .trtip .s-STRONG{color:#10b981;font-weight:700;} .trtip .s-WEAK{color:#ef4444;font-weight:700;} .trtip .s-MARGINAL{color:#f59e0b;font-weight:700;}
    :root[data-theme="light"] .trtip{background:#fff!important;border-color:#e0e4ea!important;color:#334155!important;box-shadow:0 6px 20px rgba(0,0,0,0.12)!important;}
    @media print{.trtip{display:none!important;}}
    .badge-mode{padding:2px 6px;border-radius:4px;font-size:0.52rem;font-weight:700;letter-spacing:0.5px;}
    .badge-EMA_RSI_ST{background:rgba(59,130,246,0.12);color:#3b82f6;}
    .badge-EMA_RSI_ST_V2{background:rgba(56,189,248,0.12);color:#38bdf8;}
    .badge-ST_RSI_PIV_BB{background:rgba(163,230,53,0.12);color:#a3e635;}
    .badge-SAIL_VWAP_ST{background:rgba(253,164,175,0.12);color:#fda4af;}
    .badge-PIVOT_EMA_ST{background:rgba(56,189,248,0.12);color:#38bdf8;}
    .badge-GAP_RUNAWAY{background:rgba(167,139,250,0.12);color:#a78bfa;}
    .badge-GAP_RUNAWAY_STK{background:rgba(192,132,252,0.12);color:#c084fc;}
    .badge-BB_RSI{background:rgba(245,158,11,0.12);color:#f59e0b;}
    .badge-PA{background:rgba(168,85,247,0.12);color:#a855f7;}
    .badge-ORB{background:rgba(16,185,129,0.12);color:#10b981;}
    .badge-EMA9VWAP{background:rgba(6,182,212,0.12);color:#06b6d4;}
    .badge-TREND_PB{background:rgba(236,72,153,0.12);color:#ec4899;}
    .badge-TDS{background:rgba(168,85,247,0.12);color:#a855f7;}
.badge-HA_SCALP{background:rgba(249,115,22,0.12);color:#f97316;}
    .badge-PREV_ORB_SCALP{background:rgba(232,121,249,0.12);color:#e879f9;}
    .badge-ITM20_SCALP{background:rgba(34,211,238,0.12);color:#22d3ee;}
    .badge-EMA9_CROSS{background:rgba(251,191,36,0.12);color:#fbbf24;}
    .badge-RSI_PIVOT_ST{background:rgba(250,204,21,0.12);color:#facc15;}
    .badge-SIMPLE930{background:rgba(251,146,60,0.12);color:#fb923c;}
    .badge-EARLYBIRD{background:rgba(20,184,166,0.12);color:#14b8a6;}
    .empty{text-align:center;padding:50px 20px;color:var(--muted-1,#8ba1c2);font-size:0.85rem;}
    /* Skip column — tick a day to drop it from the cards + TOTAL row. The choice
       is per-browser (localStorage), never written back to any trade file. */
    .tbl th.skip-col,.tbl td.skip-col{text-align:center;width:1%;padding-left:8px;padding-right:8px;}
    .tbl td.skip-col input{width:16px;height:16px;accent-color:#38bdf8;cursor:pointer;margin:0;vertical-align:middle;}
    /* 44px touch target on phones without growing the row visually */
    .tbl td.skip-col label{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:28px;cursor:pointer;}
    .tbl tr.skipped td{opacity:0.38;text-decoration:line-through;}
    .tbl tr.skipped td.skip-col{opacity:1;text-decoration:none;}
    /* Frozen columns — Skip + Date stay on the left, Trades + Day P&L on the right
       while the strategy columns scroll. Offsets (--fz-l2 / --fz-r2) are measured
       after each render. Frozen cells need a solid fill so scrolled cells don't
       show through, and a skipped row dims the inner .fzc span, not the cell
       (opacity on the cell would make its fill see-through too). */
    .tbl .fz{position:sticky;z-index:2;background:#07111f;}
    .tbl thead .fz,.tbl tfoot .fz{background:#04090f;}
    .tbl tr:hover td.fz{background:#0a1a2c;}
    .tbl tfoot tr:hover td.fz{background:#04090f;}
    .tbl .fz-skip{left:0;}
    .tbl .fz-date{left:var(--fz-l2,60px);box-shadow:inset -1px 0 0 #17324f;}
    .tbl .fz-pnl{right:0;}
    .tbl .fz-trades{right:var(--fz-r2,110px);box-shadow:inset 1px 0 0 #17324f;}
    .tbl tr.skipped td.fz{opacity:1;}
    .tbl tr.skipped td.fz .fzc{opacity:0.38;}
    :root[data-theme="light"] .tbl td.fz{background:#fff;}
    :root[data-theme="light"] .tbl tr:hover td.fz{background:#f3f9fd;}
    :root[data-theme="light"] .tbl .fz-date{box-shadow:inset -1px 0 0 #cbd5e1;}
    :root[data-theme="light"] .tbl .fz-trades{box-shadow:inset 1px 0 0 #cbd5e1;}
    /* Phone: four frozen columns would fill the screen — keep just Date + Day P&L. */
    @media (max-width:600px){
      .tbl .fz-skip,.tbl .fz-trades{position:static;box-shadow:none;}
      .tbl .fz-date{left:0;}
    }
    @media print{ .tbl .fz{position:static;box-shadow:none;} .tbl tbody td.fz{background:#fff!important;} }
    .mkt-split{font-size:0.7rem;color:var(--muted-1,#8ba1c2);font-family:'IBM Plex Mono',monospace;margin:-6px 0 16px;display:flex;flex-wrap:wrap;gap:4px 0;}
    .mkt-split i{font-style:normal;opacity:0.5;margin:0 10px;}
    :root[data-theme="light"] .mkt-split{color:#4b5769!important;}
    .skip-note{font-size:0.56rem;color:var(--muted-1,#8ba1c2);font-family:'IBM Plex Mono',monospace;margin-top:8px;}
    .skip-note button{background:none;border:0.5px solid #17324f;color:var(--muted-1,#8ba1c2);border-radius:5px;padding:3px 8px;font-family:inherit;font-size:0.56rem;cursor:pointer;margin-left:8px;min-height:26px;}
    .skip-note button:hover{color:#38bdf8;border-color:#38bdf8;}
    /* warning alert — sits at the very top of the report, not buried under the table */
    .alert-warn{display:flex;align-items:flex-start;gap:10px;background:rgba(245,158,11,0.10);border:0.5px solid rgba(245,158,11,0.45);border-left:3px solid #f59e0b;border-radius:10px;padding:11px 14px;margin-bottom:14px;}
    .alert-warn .aw-ico{font-size:0.95rem;line-height:1.3;}
    .alert-warn .aw-title{font-size:0.7rem;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:#f59e0b;font-family:'IBM Plex Mono',monospace;}
    .alert-warn .aw-body{font-size:0.7rem;color:#c8d8f0;font-family:'IBM Plex Mono',monospace;margin-top:3px;line-height:1.6;}
    /* light theme */
    :root[data-theme="light"] body{background:#f4f6f9!important;color:#334155!important;}
    :root[data-theme="light"] .main-content{background:#f4f6f9!important;}
    :root[data-theme="light"] .page-title,:root[data-theme="light"] .rh-title{color:#1e293b!important;}
    :root[data-theme="light"] .page-sub,:root[data-theme="light"] .sc-label,:root[data-theme="light"] .sc-sub,:root[data-theme="light"] .panel h3,:root[data-theme="light"] .tbar label,:root[data-theme="light"] .rh-meta,:root[data-theme="light"] .rh-brand,:root[data-theme="light"] .cnt{color:#4b5769!important;}
    :root[data-theme="light"] .sc,:root[data-theme="light"] .panel,:root[data-theme="light"] .rpt-head{background:#fff!important;border-color:#e0e4ea!important;box-shadow:0 1px 3px rgba(0,0,0,0.06)!important;}
    :root[data-theme="light"] .sc-val{color:#1e293b!important;}
    :root[data-theme="light"] .tbar{background:#fff!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .tbar input,:root[data-theme="light"] .tbar select,:root[data-theme="light"] .seg button{background:#f8fafc!important;border-color:#e0e4ea!important;color:#334155!important;}
    :root[data-theme="light"] .seg button.on{background:#e0f2fe!important;color:#0369a1!important;}
    /* Same sky-chip pair as Edge Analytics' .cr-link: the resting fill maps but
       the hover (#0e5a84) has no entry, so it went dark on hover. */
    :root[data-theme="light"] .pdf-btn{background:#0369a1!important;border-color:#0369a1!important;color:#ffffff!important;}
    :root[data-theme="light"] .pdf-btn:hover{background:#075985!important;}
    :root[data-theme="light"] .ea-link{background:#0369a1!important;border-color:#0369a1!important;color:#ffffff!important;}
    :root[data-theme="light"] .ea-link:hover{background:#075985!important;}
    :root[data-theme="light"] .tbl th{background:#f1f5f9!important;color:#4b5769!important;border-bottom-color:#e0e4ea!important;}
    :root[data-theme="light"] .tbl td{border-color:#e0e4ea!important;color:#334155!important;}
    :root[data-theme="light"] .tbl tfoot td{background:#f1f5f9!important;color:#1e293b!important;}
    :root[data-theme="light"] .muted{color:#cbd5e1!important;}
    :root[data-theme="light"] .empty{color:#5c6b7f!important;}
    :root[data-theme="light"] .skip-note{color:#4b5769!important;}
    :root[data-theme="light"] .skip-note button{border-color:#e0e4ea!important;color:#4b5769!important;}
    :root[data-theme="light"] .skip-note button:hover{color:#0369a1!important;border-color:#0369a1!important;}
    :root[data-theme="light"] .alert-warn{background:#fffbeb!important;border-color:#fcd34d!important;border-left-color:#f59e0b!important;}
    :root[data-theme="light"] .alert-warn .aw-title{color:#b45309!important;}
    :root[data-theme="light"] .alert-warn .aw-body{color:#78350f!important;}
    /* ── PRINT / Save-as-PDF ─────────────────────────────────────────── */
    @media print {
      @page { size: A4 landscape; margin: 12mm; }
      body{background:#fff!important;color:#111!important;overflow:visible!important;}
      .sidebar,.hamburger,.sidebar-overlay,.deploy-chip,#socket-broken-banner,#telegram-broken-banner,#backup-nag-banner,.tbar,.pdf-btn,.ea-link,.page-sub a{display:none!important;}
      .app-shell{display:block!important;}
      .main-content{margin-left:0!important;padding:0!important;min-height:auto!important;}
      .rpt-head,.sc,.panel{background:#fff!important;border:1px solid #d0d7e2!important;box-shadow:none!important;break-inside:avoid;}
      .alert-warn{background:#fffbeb!important;border:1px solid #d0d7e2!important;border-left:3px solid #b45309!important;break-inside:avoid;}
      .alert-warn .aw-title{color:#b45309!important;} .alert-warn .aw-body{color:#333!important;}
      .rh-title{color:#111!important;} .rh-meta,.rh-brand,.page-sub{color:#555!important;}
      .sc-val{color:#111!important;} .sc-label,.sc-sub,.panel h3{color:#555!important;}
      .tbl{font-size:0.6rem;} .tbl th{background:#eef2f7!important;color:#333!important;}
      .tbl td{color:#222!important;border-color:#d0d7e2!important;}
      .tbl tfoot td{background:#eef2f7!important;color:#111!important;}
      .tbl-scroll{overflow:visible!important;}
      .tbl tr{break-inside:avoid;}
      /* A printed report shows the numbers it totals: skipped days and the
         tick-boxes that excluded them are both left off the page. */
      .skip-col,.skip-note{display:none!important;}
      .tbl tr.skipped{display:none!important;}
      thead{display:table-header-group;}
    }
  </style>
</head>
<body>
<div class="app-shell">
  ${buildSidebar('consolidationReport', false)}
  <div class="main-content">
    <h1 class="page-title">📑 Consolidation Report</h1>
    <p class="page-sub">What every strategy made or lost, day by day. Pick a market and period — the totals come first, then one table per market.</p>

    <div class="tbar">
      <label>Market</label>
      <div class="seg" id="segMkt">
        <button data-mkt="all" class="on">All</button>
        ${groupsOf(enabled.map(s => s.mode)).map(g => `<button data-mkt="${g}">${g}</button>`).join("")}
      </div>
      <label>Strategy</label>
      ${multiSelectHTML('fMode', enabled.map(s => ({ value: s.mode, label: s.label })), 'All strategies')}
      <label>Range</label>
      <select id="fRange">${dateRangeOptionsHTML('tm')}</select>
      <span id="customWrap" style="display:none;">
        <label>From</label><input type="date" id="fFrom"/>
        <label>To</label><input type="date" id="fTo"/>
      </span>
      ${showEdgeAnalytics ? `<a href="/edge-analytics" class="ea-link" title="Open Edge Analytics — win rate, expectancy, profit factor, drawdown">📈 Edge Analytics</a>` : ''}
      <button class="pdf-btn"${showEdgeAnalytics ? ' style="margin-left:8px;"' : ''} onclick="window.print()">🖨 Save as PDF</button>
    </div>

    <div id="content"></div>
  </div>
</div>

<script>
${dateRangeJS()}
${multiSelectJS()}
const ALL = ${JSON.stringify(trades)};
const VIX_BY_DATE = ${JSON.stringify(vixByDate)};   // { 'YYYY-MM-DD': vixClose } from Fyers
const VIX_NOTE    = ${JSON.stringify(vixNote)};     // why the VIX column is empty, if it is
const TL_STYLE    = '${trendStyle}'; // Settings → NIFTY Trend timeline style
const TREND_DAYS  = ${JSON.stringify(trendDays).replace(/</g, "\\u003c")}; // { 'YYYY-MM-DD': NIFTY trend summary }
const OI_DAYS     = ${JSON.stringify(oiDays).replace(/</g, "\\u003c")}; // { 'YYYY-MM-DD': OI trend summary }
const PM_DAYS     = ${JSON.stringify(pmDays).replace(/</g, "\\u003c")}; // { 'YYYY-MM-DD': pre-market analysis }
const PM_ON       = ${pmOn}; // Settings → Pre-market analysis
const OI_ON       = ${(process.env.OIA_ENABLED || "true").toLowerCase() === "true"}; // Settings → Record OI Analytics
const MODES = ${JSON.stringify(enabled.map(s => s.mode))};
const MODE_LABEL = ${JSON.stringify(Object.fromEntries(enabled.map(s => [s.mode, s.label])))};
const HIST_PATH  = ${JSON.stringify(PAPER_HISTORY_PATH)};   // mode → paper history page
// Table headers only: a grouped column prints as its strategy, under one
// header cell per group. NIFTY columns have no group.
const COL_GROUP  = ${JSON.stringify(Object.fromEntries(enabled.filter(s => s.group).map(s => [s.mode, s.group])))};
const COL_LABEL  = ${JSON.stringify(Object.fromEntries(enabled.filter(s => s.group).map(s => [s.mode, s.col])))};
const GROUP_OF   = ${JSON.stringify(Object.fromEntries(enabled.map(s => [s.mode, groupOf(s.mode)])))};
const GROUPS     = ${JSON.stringify(groupsOf(enabled.map(s => s.mode)))};

function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function inr2(n){ return (n<0?'-':'')+'₹'+Math.abs(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}); }
function inr(n){ const v=Math.round(n); return (v<0?'-':'')+'₹'+Math.abs(v).toLocaleString('en-IN'); }
function pc(n){ return n>=0?'#10b981':'#ef4444'; }
// NIFTY trend of a day: the trend it spent most 5-min candles in, then the close.
const TREND_WORD  = { BULLISH:'Bullish ▲', BEARISH:'Bearish ▼', SIDEWAYS:'Sideways ◆', MIXED:'Mixed ◆' };
const TREND_COLOR = { BULLISH:'#10b981', BEARISH:'#ef4444', SIDEWAYS:'#ca8a04', MIXED:'#ca8a04' };
function fmtTrend(day){
  const s=TREND_DAYS[day];
  if(!s) return '<span class="muted">—</span>';
  const order=Object.keys(s.mix).sort((a,b)=>s.mix[b]-s.mix[a]);
  const top=order[0], w=k=>TREND_WORD[k]||k;
  return '<span style="color:'+(TREND_COLOR[top]||'inherit')+';font-weight:600">'+esc(w(top))+' '+s.mix[top]+'%</span>'
    +'<br><span class="cnt">close '+esc(w(s.last.trend))+'</span>';
}
// Pre-market of a day: the opening gap coloured by where the open sat vs the CPR
// (above = Bullish, below = Bearish, inside = Sideways), then the CPR width.
function fmtPm(day){
  const a=PM_DAYS[day];
  if(!a) return '<span class="muted">—</span>';
  const col={ Bullish:'#10b981', Bearish:'#ef4444', Sideways:'#ca8a04' }[a.bias]||'inherit';
  const top=a.gapPct==null ? '<span class="muted">no open</span>'
    : '<span style="color:'+col+';font-weight:600">'+(a.gapType==='GAP_UP'?'Gap-up':a.gapType==='GAP_DOWN'?'Gap-down':'Flat')+' '+(a.gapPct>=0?'+':'')+a.gapPct+'%</span>';
  return top+'<br><span class="cnt">'+(a.side?esc(a.side)+' CPR · ':'')+esc(a.cprType)+' CPR</span>';
}
function pmTitle(day){
  const a=PM_DAYS[day]; if(!a) return '';
  return 'Prev H/L/C '+a.prev.high+' / '+a.prev.low+' / '+a.prev.close
    +(a.price!=null?' · '+a.priceSource+' '+a.price+' ('+(a.gapPts>=0?'+':'')+a.gapPts+' pts) → '+a.bias:'')
    +' · CPR '+a.bc+'–'+a.tc+' ('+a.cprPct+'%) · Pivot '+a.pivot+' · R1 '+a.r1+' · S1 '+a.s1+(a.vix!=null?' · VIX '+a.vix:'');
}
// OI trend of a day: the signal it held most of the day, then the close.
const OI_WORD  = { Bullish:'Bullish ▲', Bearish:'Bearish ▼', Sideways:'Sideways ◆' };
const OI_COLOR = { Bullish:'#10b981', Bearish:'#ef4444', Sideways:'#ca8a04' };
function fmtOi(day){
  const s=OI_DAYS[day];
  if(!s||!s.last) return '<span class="muted">—</span>';
  const w=k=>OI_WORD[k]||k, mix=s.mix||{};
  const top=Object.keys(mix).sort((a,b)=>mix[b]-mix[a])[0];
  if(!top) return '<span style="color:'+(OI_COLOR[s.last.signal]||'inherit')+';font-weight:600">'+esc(w(s.last.signal))+'</span>';
  return '<span style="color:'+(OI_COLOR[top]||'inherit')+';font-weight:600">'+esc(w(top))+' '+mix[top]+'%</span>'
    +'<br><span class="cnt">close '+esc(w(s.last.signal))+'</span>';
}
// The day's trend by time: one coloured block per run of same-trend 5-min candles,
// width = its candle count. Shown at the top of the trend cell's hover panel.
const STRIP_COLOR = { BULLISH:'#10b981', BEARISH:'#ef4444', SIDEWAYS:'#ca8a04', MIXED:'#64748b' };
function candleStart(hhmm){ // asOf is a candle's close time → its 5-min candle opened 5 min earlier
  const p=String(hhmm||'').split(':'), hh=+p[0], mm=+p[1];
  if(p.length!==2||!isFinite(hh)||!isFinite(mm)) return hhmm||'';
  const t=Math.max(0,hh*60+mm-5);
  return String(Math.floor(t/60)).padStart(2,'0')+':'+String(t%60).padStart(2,'0');
}
function trendStrip(s){
  if(!s.timeline||!s.timeline.length) return '';
  let h='<div class="tstrip">';
  for(const r of s.timeline){
    const n=r.n||1;
    h+='<span style="flex:'+n+' 1 0;background:'+(STRIP_COLOR[r.trend]||'#64748b')+'"></span>';
  }
  const last=s.timeline[s.timeline.length-1];
  return h+'</div><div class="tstrip-ax"><span>'+esc(candleStart(s.timeline[0].asOf))+'</span><span>'+esc(last.to||last.asOf)+'</span></div>';
}
// Hover popup for a trend cell: the day as a real timeline — across on a wide
// screen, top-to-bottom on a phone or when there are too many changes to fit.
const TL_COLW = 92;
function fmtDur(m){ return m>=60 ? Math.floor(m/60)+'h'+(m%60?' '+(m%60)+'m':'') : m+'m'; }
// OI cells reuse the same popup: their data-trend is 'oi:YYYY-MM-DD'.
function oiTimelineParts(day){
  const s=OI_DAYS[day];
  if(!s||!s.timeline||!s.timeline.length) return null;
  const w=k=>OI_WORD[k]||k, col=k=>OI_COLOR[k]||'#64748b', mixO=s.mix||{};
  const runs=s.timeline.map(r=>{ const n=r.n||1; return { from:r.from, to:r.to||r.from, mins:n*5, trend:r.signal, col:col(r.signal) }; });
  const flips=runs.length-1;
  const mix=Object.keys(mixO).sort((a,b)=>mixO[b]-mixO[a]).map(k=>'<span style="color:'+col(k)+'">'+esc(w(k))+' '+mixO[k]+'%</span>').join(' · ');
  const head='<div class="tl-head">OI trend · '+esc(prettyDate(day))+' · '+flips+' change'+(flips===1?'':'s')+'</div><div class="tl-mix">'+mix+'</div>';
  let strip='<div class="tstrip">';
  for(const r of runs) strip+='<span style="flex:'+(r.mins/5)+' 1 0;background:'+r.col+'"></span>';
  strip+='</div><div class="tstrip-ax"><span>'+esc(runs[0].from)+'</span><span>'+esc(runs[runs.length-1].to)+'</span></div>';
  return { runs, head, strip, w };
}
function trendTimelineHtml(key){
  let runs, head, strip, w;
  if(String(key).indexOf('oi:')===0){
    const o=oiTimelineParts(String(key).slice(3)); if(!o) return '';
    ({runs, head, strip, w}=o);
  } else {
    const day=key, s=TREND_DAYS[day];
    if(!s||!s.timeline||!s.timeline.length) return '';
    w=k=>TREND_WORD[k]||k;
    runs=s.timeline.map(r=>{ const n=r.n||1; return { from:candleStart(r.asOf), to:r.to||r.asOf, mins:n*5, trend:r.trend, col:STRIP_COLOR[r.trend]||'#64748b' }; });
    const mix=Object.keys(s.mix).sort((a,b)=>s.mix[b]-s.mix[a]).map(k=>'<span style="color:'+(STRIP_COLOR[k]||'inherit')+'">'+esc(w(k))+' '+s.mix[k]+'%</span>').join(' · ');
    head='<div class="tl-head">NIFTY trend · '+esc(prettyDate(day))+' · '+s.flips+' change'+(s.flips===1?'':'s')+'</div><div class="tl-mix">'+mix+'</div>';
    strip=trendStrip(s);
  }
  const lab=r=>'<b style="color:'+r.col+'">'+esc(r.from)+'</b> <span style="color:'+r.col+'">'+esc(w(r.trend))+'</span><div class="tl-d">'+fmtDur(r.mins)+' · till '+esc(r.to)+'</div>';
  if(TL_STYLE==='cards'){
    let h='<div class="tc">';
    runs.forEach(r=>{
      h+='<div class="tc-row"><div class="tc-when"><b>'+esc(r.from)+'</b><span>'+esc(r.to)+'</span></div>'
        +'<div class="tc-rail"><i style="border-color:'+r.col+'"></i></div>'
        +'<div class="tc-body"><div class="tc-card" style="border-left-color:'+r.col+';background:'+r.col+'1a">'
        +'<b style="color:'+r.col+'">'+esc(w(r.trend))+'</b><span class="tc-dur">'+fmtDur(r.mins)+'</span>'
        +'</div></div></div>';
    });
    return head+strip+'<div style="height:10px"></div>'+h+'</div>';
  }
  const across = window.innerWidth>=720 && runs.length*TL_COLW <= window.innerWidth-120;
  if(across){
    let h='<div class="tl-h" style="grid-template-columns:repeat('+runs.length+','+TL_COLW+'px)"><div class="tl-line"></div>';
    runs.forEach((r,i)=>{
      h+='<div class="tl-lab '+(i%2?'tl-b':'tl-t')+'" style="grid-column:'+(i+1)+'">'+lab(r)+'</div>'
        +'<div class="tl-dot" style="grid-column:'+(i+1)+';border-color:'+r.col+'"></div>';
    });
    return head+strip+'<div style="height:10px"></div>'+h+'</div>';
  }
  let h='<div class="tl-v">';
  for(const r of runs) h+='<div class="tl-row"><i style="border-color:'+r.col+'"></i>'+lab(r)+'</div>';
  return head+strip+'<div style="height:10px"></div>'+h+'</div>';
}
function fmtVix(n){ return (n==null)?'<span class="muted">—</span>':n.toFixed(2); }

// 'YYYY-MM-DD' → "Tue, 14 Jul 2026"  (matches the Telegram day-report header)
function prettyDate(s){ const d=new Date(s+'T12:00:00'); if(isNaN(d)) return s; return d.toLocaleDateString('en-IN',{weekday:'short',day:'2-digit',month:'short',year:'numeric'}); }

// ── Hover popup on a P&L cell ───────────────────────────────────────
// One trade → a single line with its entry note; more than one → a small table.
let TIP_LIST = {};   // 'YYYY-MM-DD|MODE' → trades in that cell, refilled by render()
const TIP_EL = document.createElement('div');
TIP_EL.className = 'trtip'; TIP_EL.setAttribute('role','tooltip'); TIP_EL.hidden = true;
document.body.appendChild(TIP_EL);
function noteSpan(s){ return s ? '<span class="s-'+esc(s)+'">'+esc(s)+'</span>' : '<span class="muted">—</span>'; }
function tipHtml(list){
  const ts=list.slice().sort((a,b)=>(a.time||'').localeCompare(b.time||''));
  if(ts.length===1){
    const t=ts[0];
    return noteSpan(t.str)+(t.side?' · '+esc(t.side):'')+(t.time?' · '+esc(t.time):'')+' · <span style="color:'+pc(t.pnl)+'">'+inr2(t.pnl)+'</span>';
  }
  let h='<table><tr><th>Time</th><th>Side</th><th>Note</th><th style="text-align:right;padding-right:0">P&amp;L</th></tr>';
  for(const t of ts) h+='<tr><td>'+(esc(t.time)||'—')+'</td><td>'+(esc(t.side)||'—')+'</td><td>'+noteSpan(t.str)+'</td><td class="r" style="color:'+pc(t.pnl)+'">'+inr2(t.pnl)+'</td></tr>';
  return h+'</table>';
}
// Trend popup: hover shows it; a click on the trend cell (or a tap, or a click
// inside the popup) PINS it — it then stays open, scrollable, until × / Esc /
// a click elsewhere. Unpinned, it closes a moment after the pointer leaves the
// cell and the popup, and only a popup taller than the screen takes the mouse.
// P&L popups stay click-through.
let _tipFor=null, _hideT=null, _pinned=false;
function trendTipTop(pinned){
  return pinned
    ? '<button type="button" class="tl-x" aria-label="Close">×</button>'
    : '<div class="tl-hint">Click to keep this open</div>';
}
function showTip(td, pin){
  clearTimeout(_hideT);
  if(_pinned && !pin) return;                       // a pinned popup ignores hover
  if(_tipFor===td && !TIP_EL.hidden && (!pin || _pinned)) return;
  const isTrend=td.dataset.trend!=null;
  if(isTrend){ const h=trendTimelineHtml(td.dataset.trend); if(!h) return; TIP_EL.innerHTML=trendTipTop(!!pin)+h; }
  else { const list=TIP_LIST[td.dataset.tip]; if(!list||!list.length) return; TIP_EL.innerHTML=tipHtml(list); }
  _pinned=!!(pin && isTrend);
  TIP_EL.classList.remove('tl-pop');
  // Measure from the top-left corner: a fixed box squeezed by the last popup's
  // spot would report a narrower width than it takes once moved.
  TIP_EL.style.left='0px'; TIP_EL.style.top='0px';
  TIP_EL.hidden=false; TIP_EL.scrollTop=0; _tipFor=td;
  if(isTrend && (_pinned || TIP_EL.scrollHeight>TIP_EL.clientHeight+1)) TIP_EL.classList.add('tl-pop');
  const r=td.getBoundingClientRect(), w=TIP_EL.offsetWidth, h=TIP_EL.offsetHeight, vw=window.innerWidth, vh=window.innerHeight;
  let left, top;
  if(isTrend && (r.right+6+w <= vw-8 || r.left-6-w >= 8)){
    // beside the trend column (right, else left), so it never covers its own
    // cell or another day's trend cell
    left=(r.right+6+w <= vw-8) ? r.right+6 : r.left-6-w; top=Math.max(8, Math.min(r.top, vh-h-8));
  } else {
    left=Math.max(8, Math.min(r.right-w, vw-w-8));
    top=(r.bottom+6+h <= vh-8) ? r.bottom+6 : Math.max(8, r.top-h-6);
  }
  TIP_EL.style.left=left+'px'; TIP_EL.style.top=top+'px';
}
// Pin the popup already on screen without re-drawing it (keeps its scroll spot).
function pinOpen(){
  if(_pinned || TIP_EL.hidden || !_tipFor || _tipFor.dataset.trend==null) return;
  _pinned=true; TIP_EL.classList.add('tl-pop');
  const hint=TIP_EL.querySelector('.tl-hint');
  if(hint) hint.outerHTML=trendTipTop(true);
}
function hideTip(){ clearTimeout(_hideT); TIP_EL.hidden=true; _tipFor=null; _pinned=false; }
function hideSoon(){ if(_pinned) return; clearTimeout(_hideT); _hideT=setTimeout(hideTip,350); }
const TIP_SEL='[data-tip],[data-trend]';
document.addEventListener('mouseover',e=>{
  if(TIP_EL.contains(e.target)){ clearTimeout(_hideT); return; }
  const td=e.target.closest&&e.target.closest(TIP_SEL); if(td) showTip(td);
});
document.addEventListener('mouseout',e=>{
  if(_pinned) return;
  if(TIP_EL.contains(e.target)){ if(!TIP_EL.contains(e.relatedTarget)) hideSoon(); return; }
  const td=e.target.closest&&e.target.closest(TIP_SEL);
  if(td && !td.contains(e.relatedTarget)){ if(td.dataset.trend!=null) hideSoon(); else hideTip(); }
});
document.addEventListener('focusin',e=>{
  if(TIP_EL.contains(e.target)) return;
  const td=e.target.closest&&e.target.closest(TIP_SEL); if(td) showTip(td); else if(!_pinned) hideTip();
});
// Click / tap: on a trend cell → pin its popup; inside the popup → pin it (× closes);
// anywhere else → close.
document.addEventListener('click',e=>{
  if(TIP_EL.contains(e.target)){ if(e.target.closest('.tl-x')) hideTip(); else pinOpen(); return; }
  const b=e.target.closest&&e.target.closest('[data-trend]'); if(b) showTip(b, true);
  else if(!(e.target.closest&&e.target.closest('[data-tip]'))) hideTip();
});
document.addEventListener('keydown',e=>{ if(e.key==='Escape' && !TIP_EL.hidden) hideTip(); });
// A page scroll closes an unpinned popup (it would drift off its cell); a pinned one stays.
window.addEventListener('scroll',e=>{ if(!_pinned && !TIP_EL.contains(e.target)) hideTip(); },true);

// ── Skipped days ────────────────────────────────────────────────────
// A day can be excluded from the report without touching any trade file: the
// tick lives only in this browser's localStorage, keyed by date, and every
// aggregate below (cards, TOTAL row, per-strategy totals, avg VIX) is computed
// from the un-skipped days only. Wiped by "Clear skipped".
const SKIP_KEY='consolReport.skipDays';
let SKIP=new Set();
try{ const raw=localStorage.getItem(SKIP_KEY); if(raw) SKIP=new Set(JSON.parse(raw)||[]); }catch(_){}
function saveSkip(){ try{ localStorage.setItem(SKIP_KEY, JSON.stringify([...SKIP])); }catch(_){} }
function toggleSkip(d, on){ if(on) SKIP.add(d); else SKIP.delete(d); saveSkip(); render(); }
function clearSkip(){ SKIP.clear(); saveSkip(); render(); }

// Range bounds come from sharedNav's drRange() — the same resolver the Dashboard
// and Edge Analytics use, so "This month" means one thing across the whole app.
// The printed "Period:" line reads the option's own text rather than a private
// label map, which is what let this page's list drift from the others before.
function rangeLabelFor(range, from, to){
  if(range==='custom') return (from||'…')+' → '+(to||'…');
  const sel = document.getElementById('fRange');
  const txt = (sel.options[sel.selectedIndex] || {}).text || range;
  // The expiry cycle is the one range whose dates a reader can't infer, so spell it out.
  return range==='exp' ? txt+' ('+(from||'…')+' → '+(to||'today')+')' : txt;
}

function currentFilter(){
  const book = 'paper';
  const mkt  = document.querySelector('#segMkt button.on').dataset.mkt;
  // ticked strategies ([] = none ticked), narrowed to the chosen market
  const modes = msValues('fMode').filter(m => mkt==='all' || GROUP_OF[m]===mkt);
  const range = document.getElementById('fRange').value;
  const r = drRange(range, document.getElementById('fFrom').value, document.getElementById('fTo').value);
  return {book,mkt,modes,from:r.from,to:r.to,rangeLabel:rangeLabelFor(range,r.from,r.to)};
}
function applyFilter(f){
  return ALL.filter(t=>{
    if(t.book!==f.book) return false;
    if(f.modes.indexOf(t.mode)===-1) return false;
    if(f.from && t.date < f.from) return false;
    if(f.to   && t.date > f.to)   return false;
    return true;
  });
}

// Build one bucket per day: per-strategy {n,pnl} + totals {n,wins,losses,net}
function byDay(arr){
  const m=new Map();
  for(const t of arr){
    const d=t.date||'—';
    if(!m.has(d)) m.set(d,{ date:d, modes:{}, n:0, wins:0, losses:0, net:0 });
    const g=m.get(d);
    if(!g.modes[t.mode]) g.modes[t.mode]={n:0,pnl:0,paperN:0,list:[]};
    g.modes[t.mode].n++; g.modes[t.mode].pnl+=t.pnl; g.modes[t.mode].list.push(t);
    if(t.book==='paper') g.modes[t.mode].paperN++;
    g.n++; g.net+=t.pnl;
    if(t.pnl>0) g.wins++; else if(t.pnl<0) g.losses++;
  }
  return [...m.values()].sort((a,b)=>b.date.localeCompare(a.date)); // newest day first
}

function dayTable(title, gModes, gArr, showVix, showTrend){
  const days = byDay(gArr);
  const hasLinks = gArr.some(t => t.book==='paper' && HIST_PATH[t.mode]);
  const keptArr = gArr.filter(t => !SKIP.has(t.date));
  let tN=0,tW=0,tL=0,tNet=0,tWP=0,tLP=0; const totByMode={};
  for(const mo of gModes) totByMode[mo]={n:0,pnl:0,wins:0,losses:0,wP:0,lP:0};
  for(const t of keptArr){
    tN++; tNet+=t.pnl;
    if(t.pnl>0){ tW++; tWP+=t.pnl; } else if(t.pnl<0){ tL++; tLP+=t.pnl; }
    const m=totByMode[t.mode];
    if(m){ m.n++; m.pnl+=t.pnl; if(t.pnl>0){ m.wins++; m.wP+=t.pnl; } else if(t.pnl<0){ m.losses++; m.lP+=t.pnl; } }
  }
  const tWR = tN?(tW/tN*100):0;

  // Grouped tables get a two-line header; gModes arrive already in group order.
  const grouped = gModes.some(mo => COL_GROUP[mo]);
  const span = grouped ? ' rowspan="2"' : '';
  // first column of each group — draws the rule that separates the groups
  const firstOf = {};
  gModes.forEach((mo,i) => { if(grouped && (i===0 || COL_GROUP[mo]!==COL_GROUP[gModes[i-1]])) firstOf[mo]=true; });
  const gc = mo => firstOf[mo] ? ' class="grp-first"' : '';
  // Realised risk:reward per strategy — average win ÷ average loss over the kept days.
  const rrOf = mo => {
    const c=totByMode[mo];
    if(!c || !c.wins || !c.losses) return '—';
    return '1:'+((c.wP/c.wins)/Math.abs(c.lP/c.losses)).toFixed(2);
  };
  // Shown on hover over the strategy name; covers the chosen range (gArr is already filtered).
  const modeTip = mo => {
    const c=totByMode[mo];
    const wr = c && c.n ? (c.wins/c.n*100).toFixed(0)+'%' : '—';
    return ' title="RR '+rrOf(mo)+' (avg win ÷ avg loss) · Win rate '+wr+' · '+(c?c.n:0)+' trades"';
  };
  // OI Trend sits beside NIFTY Trend, and only once any OI day has been saved.
  const showOi = showTrend && (OI_ON || Object.keys(OI_DAYS).length>0);
  // Pre-Market sits before NIFTY Trend, while the Setting is on or any day has been saved.
  const showPm = showTrend && (PM_ON || Object.keys(PM_DAYS).length>0);
  const tradesTh = ' title="Trades taken · winners · losers · share of trades that won">Trades · W / L · Win %</th>';

  let thead='<tr><th class="skip-col fz fz-skip"'+span+' title="Tick a day to leave it out of the totals">Skip</th><th class="fz fz-date"'+span+'>Date</th>'+(showVix?'<th'+span+'>VIX</th>':'')+(showPm?'<th'+span+' title="Opening gap vs the previous close (pre-open / 9:15 open), coloured by where the open sat vs the CPR: above = Bullish, below = Bearish, inside = Sideways. Below it: the CPR position and width (narrow = trending day more likely, wide = sideways). Hover a cell for the levels.">Pre-Market</th>':'')+(showTrend?'<th'+span+' title="NIFTY 50 trend on 5-min candles (SuperTrend, EMA 9/21, +DI/−DI, day open; ADX under 20 = sideways). Hover or tap a cell for the timeline of the day.">NIFTY Trend</th>':'')+(showOi?'<th'+span+' title="Option-chain OI trend the day held most of the time (with %), and the trend at the close below it. Put OI change vs Call OI change (ATM±7). Hover or tap a cell for the timeline of the day. More Put change = Bullish, more Call change = Bearish; a gap under 30 % = Sideways.">OI Trend</th>':'');
  if(grouped){
    for(let i=0;i<gModes.length;){
      const grp=COL_GROUP[gModes[i]]||''; let n=0;
      while(i+n<gModes.length && (COL_GROUP[gModes[i+n]]||'')===grp) n++;
      thead+='<th class="grp" colspan="'+n+'">'+esc(grp)+'</th>';
      i+=n;
    }
    thead+='<th class="fz fz-trades"'+span+tradesTh+'<th class="fz fz-pnl"'+span+'>Day P&amp;L</th></tr><tr>';
    for(const mo of gModes) thead+='<th'+gc(mo)+modeTip(mo)+'>'+esc(COL_LABEL[mo]||MODE_LABEL[mo]||mo)+'</th>';
    thead+='</tr>';
  } else {
    for(const mo of gModes) thead+='<th'+modeTip(mo)+'>'+esc(MODE_LABEL[mo]||mo)+'</th>';
    thead+='<th class="fz fz-trades"'+tradesTh+'<th class="fz fz-pnl">Day P&amp;L</th></tr>';
  }

  let body='';
  for(const g of days){
    const dayVix = (VIX_BY_DATE[g.date]!=null) ? VIX_BY_DATE[g.date] : null;
    const off = SKIP.has(g.date);
    let row='<td class="skip-col fz fz-skip"><label><input type="checkbox" data-skip="'+esc(g.date)+'"'+(off?' checked':'')
      +' aria-label="Skip '+esc(prettyDate(g.date))+'"/></label></td>'
      +'<td class="fz fz-date"><span class="fzc">'+esc(prettyDate(g.date))+'</span></td>'+(showVix?'<td>'+fmtVix(dayVix)+'</td>':'')+(showPm?'<td'+(PM_DAYS[g.date]?' title="'+esc(pmTitle(g.date))+'"':'')+'>'+fmtPm(g.date)+'</td>':'')+(showTrend?(TREND_DAYS[g.date]?'<td class="trend-cell" data-trend="'+esc(g.date)+'" tabindex="0">':'<td>')+fmtTrend(g.date)+'</td>':'')+(showOi?((OI_DAYS[g.date]&&OI_DAYS[g.date].timeline&&OI_DAYS[g.date].timeline.length)?'<td class="trend-cell" data-trend="oi:'+esc(g.date)+'" tabindex="0">':'<td>')+fmtOi(g.date)+'</td>':'');
    for(const mo of gModes){
      const c=g.modes[mo];
      if(!c || !c.n){ row+='<td class="muted'+(firstOf[mo]?' grp-first':'')+'">—</td>'; continue; }
      const cell='<span style="color:'+pc(c.pnl)+'">'+inr2(c.pnl)+'</span><br><span class="cnt">'+c.n+' trade'+(c.n>1?'s':'')+'</span>';
      // Only a cell that actually holds paper trades gets the deep link.
      const hp=HIST_PATH[mo];
      const tk=g.date+'|'+mo; TIP_LIST[tk]=c.list;
      const tipAttr=' data-tip="'+esc(tk)+'"';
      // No title= on the link: the browser tooltip would cover the hover popup.
      row+= (hp && c.paperN)
        ? '<td'+gc(mo)+tipAttr+'><a class="pnl-link" href="'+hp+'?date='+encodeURIComponent(g.date)+'" target="_blank" rel="noopener" aria-label="Open '+esc(MODE_LABEL[mo]||mo)+' paper history for '+esc(prettyDate(g.date))+'">'+cell+'</a></td>'
        : '<td'+gc(mo)+tipAttr+'>'+cell+'</td>';
    }
    const wr=g.n?(g.wins/g.n*100):0;
    row+='<td class="fz fz-trades"><span class="fzc">'+g.n+' · <span style="color:#10b981">'+g.wins+'W</span> <span style="color:#ef4444">'+g.losses+'L</span> · '+wr.toFixed(0)+'%</span></td>'
      +'<td class="fz fz-pnl" style="font-weight:700"><span class="fzc" style="color:'+pc(g.net)+'">'+inr2(g.net)+'</span></td>';
    body+='<tr'+(off?' class="skipped"':'')+'>'+row+'</tr>';
  }

  // totals footer — VIX averaged across this table's kept days that have a reading
  const vixVals = days.filter(g=>!SKIP.has(g.date)).map(g => VIX_BY_DATE[g.date]).filter(v => v != null);
  const avgVix  = vixVals.length ? vixVals.reduce((s,v)=>s+v,0)/vixVals.length : null;
  let foot='<tr><td class="skip-col fz fz-skip"></td><td class="fz fz-date"><b>TOTAL</b></td>'+(showVix?'<td>'+fmtVix(avgVix)+'</td>':'')+(showPm?'<td></td>':'')+(showTrend?'<td></td>':'')+(showOi?'<td></td>':'');
  for(const mo of gModes){
    const c=totByMode[mo];
    if(!c || !c.n){ foot+='<td class="muted'+(firstOf[mo]?' grp-first':'')+'">—</td>'; continue; }
    foot+='<td'+gc(mo)+'><span style="color:'+pc(c.pnl)+'">'+inr2(c.pnl)+'</span><br><span class="cnt">'+c.n+' trade'+(c.n>1?'s':'')+' · '
      +'<span style="color:#10b981">'+c.wins+'W</span> / <span style="color:#ef4444">'+c.losses+'L</span></span></td>';
  }
  // The colour lives on an inner span: the light-theme .cnt rule is !important,
  // so a colour set on .cnt itself would be greyed out in light mode.
  foot+='<td class="fz fz-trades"><b>'+tN+'</b> · <span style="color:#10b981">'+tW+'W</span> <span style="color:#ef4444">'+tL+'L</span> · '+tWR.toFixed(0)+'%'
    +'<br><span class="cnt">won <span style="color:#10b981">'+inr(tWP)+'</span> · lost <span style="color:#ef4444">'+inr(Math.abs(tLP))+'</span></span></td>'
    +'<td class="fz fz-pnl" style="font-weight:700"><span style="color:'+pc(tNet)+'">'+inr2(tNet)+'</span></td></tr>';

  return '<div class="panel"><h3>'+esc(title)+' — day by day'
    +'<span class="h3-sub">One row per trading day, one column per strategy'+(hasLinks?' — click a P&amp;L to open the trades behind it':'')+'. TOTAL covers this market only.</span></h3><div class="tbl-scroll"><table class="tbl"><thead>'+thead+'</thead><tbody>'+body+'</tbody><tfoot>'+foot+'</tfoot></table></div></div>';
}

function render(){
  const f=currentFilter();
  const arr=applyFilter(f);
  const C=document.getElementById('content');
  TIP_LIST={}; hideTip();

  const bookLabel = 'Paper';
  const gen = new Date().toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'short'});
  const days = byDay(arr);

  // Skipped days stay visible in the table (struck through) but count for nothing:
  // every aggregate from here on is built from kept / keptArr, not the full set.
  const kept    = days.filter(g => !SKIP.has(g.date));
  const keptArr = arr.filter(t => !SKIP.has(t.date));
  const nSkipped = days.length - kept.length;

  // VIX readings for the kept days — drives both the TOTAL row and the alert below.
  const vixVals = kept.map(g => VIX_BY_DATE[g.date]).filter(v => v != null);

  // Silence is the worst outcome here — if every VIX cell is a dash, say why, and
  // say it at the top of the page where it can't be scrolled past.
  const vixWarn = (!vixVals.length && VIX_NOTE)
    ? '<div class="alert-warn" role="alert"><div class="aw-ico">⚠️</div><div>'
      + '<div class="aw-title">VIX unavailable</div>'
      + '<div class="aw-body">' + esc(VIX_NOTE) + ' — the VIX column stays empty until this is fixed.</div>'
      + '</div></div>'
    : '';

  // Only show a column for a strategy that actually traded in this range — an
  // all-dashes column is dead width, and on a phone it pushes the real numbers
  // off screen. MODES order is kept so columns don't reshuffle as boxes are ticked.
  // Note this counts ALL days in range, skipped ones included, so ticking Skip
  // doesn't make columns appear/disappear under the user mid-read.
  const traded = {};
  for(const t of arr) traded[t.mode] = true;
  const activeModes = MODES.filter(m => f.modes.indexOf(m)>=0 && traded[m]);

  // overall totals — every market together; each table below has its own TOTAL
  let tN=0,tW=0,tL=0,tNet=0;
  for(const t of keptArr){
    tN++; tNet+=t.pnl;
    if(t.pnl>0) tW++; else if(t.pnl<0) tL++;
  }
  const tWR = tN?(tW/tN*100):0;

  let head=vixWarn+'<div class="rpt-head"><div>'
    +'<div class="rh-title">Totals — '+(f.mkt==='all'?'all markets combined':esc(f.mkt)+' only')+'</div>'
    +'<div class="rh-meta">Book: <b>'+bookLabel+'</b> &nbsp;·&nbsp; Market: <b>'+(f.mkt==='all'?'All':esc(f.mkt))+'</b> &nbsp;·&nbsp; Strategies: <b>'+esc(f.modes.length===MODES.filter(m=>f.mkt==='all'||GROUP_OF[m]===f.mkt).length ? 'All' : (f.modes.length ? f.modes.map(m=>MODE_LABEL[m]||m).join(', ') : 'None'))+'</b> &nbsp;·&nbsp; Period: <b>'+esc(f.rangeLabel)+'</b> &nbsp;·&nbsp; Trading days: <b>'+kept.length+'</b> &nbsp;·&nbsp; Trades: <b>'+tN+'</b>'
    // A total that silently omits days would be misread as the full period.
    +(nSkipped ? ' &nbsp;·&nbsp; <b style="color:#f59e0b">'+nSkipped+' day'+(nSkipped>1?'s':'')+' skipped</b>' : '')+'</div>'
    +'</div><div class="rh-brand">ௐ Palani Andawar Thunai ॐ<br>Generated '+esc(gen)+'</div></div>';

  if(!days.length){ C.innerHTML=head+'<div class="empty">No trades for this filter. Try widening the range or switching Book.</div>'; return; }

  // summary cards (mirror the Telegram totals block)
  const cards=[
    {l:'Total Trades',v:tN,sub:kept.length+' trading day'+(kept.length===1?'':'s')+(nSkipped?' · '+nSkipped+' skipped':''),a:'#38bdf8'},
    {l:'Wins',v:tW,sub:'',a:'#10b981'},
    {l:'Losses',v:tL,sub:'',a:'#ef4444'},
    {l:'Win Rate',v:tWR.toFixed(1)+'%',sub:'',a:tWR>=50?'#10b981':'#f59e0b'},
    {l:'Net P&L',v:inr(tNet),sub:tNet>=0?'🟢 PROFIT':'🔴 LOSS',a:pc(tNet)},
    {l:'Avg / Day',v:inr(kept.length?tNet/kept.length:0),sub:'per trading day',a:pc(tNet)},
  ];
  let h=head+'<div class="stat-grid">';
  for(const c of cards) h+='<div class="sc" style="--accent:'+c.a+'"><div class="sc-label">'+c.l+'</div><div class="sc-val" style="color:'+c.a+'">'+c.v+'</div><div class="sc-sub">'+c.sub+'</div></div>';
  h+='</div>';

  // All view: show how the combined total splits by market, so it visibly
  // differs from a single-market view before the per-market tables below.
  if(f.mkt==='all'){
    const split=GROUPS.map(G=>{
      const g=keptArr.filter(t=>GROUP_OF[t.mode]===G);
      return g.length ? '<span><b>'+esc(G)+'</b> '+g.length+' trade'+(g.length>1?'s':'')+' · <span style="color:'+pc(g.reduce((s,t)=>s+t.pnl,0))+'">'+inr(g.reduce((s,t)=>s+t.pnl,0))+'</span></span>' : '';
    }).filter(Boolean);
    if(split.length>1) h+='<div class="mkt-split">By market: '+split.join('<i>│</i>')+'</div>';
  }

  // One Daily Breakdown table per market, each with its own day rows and TOTAL.
  // The cards above stay the all-market total.
  for(const G of GROUPS){
    const gModes = activeModes.filter(m => GROUP_OF[m]===G);
    if(!gModes.length) continue;
    h += dayTable(G, gModes, arr.filter(t => GROUP_OF[t.mode]===G), true, G==='NIFTY');
  }
  h+='<div class="skip-note">Tick <b>Skip</b> to leave a day out of the cards and the TOTAL rows — the trade files are not touched, and the choice stays in this browser.'
    +(nSkipped?'<button type="button" id="clearSkip">Clear '+nSkipped+' skipped</button>':'')+'</div>';
  C.innerHTML=h;

  // Re-bound on every render because render() replaces the whole table.
  C.querySelectorAll('input[data-skip]').forEach(cb=>cb.addEventListener('change',()=>toggleSkip(cb.dataset.skip, cb.checked)));
  const cs=document.getElementById('clearSkip');
  if(cs) cs.addEventListener('click',clearSkip);
  measureFrozen();
}

// Date sticks just right of Skip, Trades just left of Day P&L — so each
// needs its neighbour's real width as its offset.
function measureFrozen(){
  document.querySelectorAll('.tbl').forEach(t=>{
    const sk=t.querySelector('thead .fz-skip'), pn=t.querySelector('thead .fz-pnl');
    if(sk) t.style.setProperty('--fz-l2', sk.getBoundingClientRect().width+'px');
    if(pn) t.style.setProperty('--fz-r2', pn.getBoundingClientRect().width+'px');
  });
}
let _fzT; window.addEventListener('resize',()=>{ clearTimeout(_fzT); _fzT=setTimeout(measureFrozen,120); });

// wire controls
document.querySelectorAll('#segMkt button').forEach(b=>b.addEventListener('click',()=>{
  document.querySelectorAll('#segMkt button').forEach(x=>x.classList.remove('on'));
  b.classList.add('on'); render();
}));
msInit('fMode', render);
document.getElementById('fRange').addEventListener('change',()=>{
  const range = document.getElementById('fRange').value;
  document.getElementById('customWrap').style.display = range==='custom'?'inline':'none';
  // Only 'Current week expiry' needs the expiry calendar — fetched on first use
  // and cached, so every later selection resolves without a round-trip.
  if(range==='exp'){ drReady().then(render); return; }
  render();
});
document.getElementById('fFrom').addEventListener('change',render);
document.getElementById('fTo').addEventListener('change',render);
render();
</script>
</body>
</html>`;
  res.send(html);
});

module.exports = router;
