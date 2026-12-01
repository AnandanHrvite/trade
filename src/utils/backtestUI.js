/**
 * backtestUI.js — Shared full-featured backtest results page renderer.
 * ─────────────────────────────────────────────────────────────────────────────
 * Used by orbBacktest to render a results page with the
 * same shape as bbRsiBacktest/emaRsiStBacktest: sticky breadcrumb, run-bar with
 * date pickers + split-by-year/month, preset rows (week/month/year + each
 * year + each month), 14-card stat grid, cumulative P&L chart, equity /
 * monthly / drawdown / hourly analytics, day-wise toggle, filterable +
 * sortable trades table with pagination + per-trade detail modal.
 *
 * Strategy-specific bits (extra stat cards, extra table columns) are passed
 * as config so this file stays mode-agnostic.
 *
 * Usage:
 *   const { renderBacktestForm, renderBacktestResults, computeBacktestStats } = require("../utils/backtestUI");
 *   ...
 *   const stats = computeBacktestStats(trades);
 *   res.send(renderBacktestResults({
 *     mode: "ORB", accent: "#10b981", strategyName: "ORB_15MIN",
 *     endpoint: "/orb-backtest", from, to, summary: stats, trades,
 *     extraTradeColumns: [{ key: "rangePts", label: "Range" }, ...],
 *     extraTopRowStats: [{ label: "OR Range Avg", value: "..." }],
 *     activePage: "orbBacktest",
 *   }));
 */

const { buildSidebar, sidebarCSS, faviconLink, modalCSS, modalJS, clearCacheButtonHTML, clearCacheJS, settingsButtonHTML } = require("./sharedNav");
const { resolveTheme } = require("./theme");
const { aiExportButton, aiExportScriptTag } = require("./backtestAiExport");

// ── Stats computer ──────────────────────────────────────────────────────────
/**
 * trade fields: { entry, exit, ePrice, xPrice, sl, side, pnl, entryReason, reason, entryTs, exitTs, spotPts? }
 */
function computeBacktestStats(trades) {
  const wins = trades.filter(t => (t.pnl || 0) > 0);
  const losses = trades.filter(t => (t.pnl || 0) < 0);
  const totalPnl = trades.reduce((a, t) => a + (t.pnl || 0), 0);
  const grossProfit = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
  // Sequential drawdown
  let eq = 0, peak = 0, maxDD = 0;
  for (const t of trades) {
    eq += (t.pnl || 0);
    if (eq > peak) peak = eq;
    const dd = eq - peak;
    if (dd < maxDD) maxDD = dd;
  }
  const winRate = trades.length ? ((wins.length / trades.length) * 100).toFixed(1) : "0.0";
  const avgWin  = wins.length   ? wins.reduce((a, t) => a + t.pnl, 0) / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((a, t) => a + t.pnl, 0) / losses.length : 0;
  const maxProfit = wins.length ? Math.max(...wins.map(t => t.pnl)) : 0;
  const maxLoss   = losses.length ? Math.min(...losses.map(t => t.pnl)) : 0;
  const profitFactor = grossLoss > 0 ? parseFloat((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? Infinity : 0);
  const expectancy = trades.length ? parseFloat((totalPnl / trades.length).toFixed(2)) : 0;
  const recoveryFactor = maxDD < 0 ? parseFloat((totalPnl / Math.abs(maxDD)).toFixed(2)) : 0;
  const riskReward = avgLoss !== 0 ? `1 : ${(avgWin / Math.abs(avgLoss)).toFixed(2)}` : "—";

  // Daily Sharpe approximation
  const dayMap = {};
  for (const t of trades) {
    const d = (t.entry || "").split(",")[0].trim();
    if (!dayMap[d]) dayMap[d] = 0;
    dayMap[d] += (t.pnl || 0);
  }
  const dayPnls = Object.values(dayMap);
  const mean = dayPnls.length ? dayPnls.reduce((a, b) => a + b, 0) / dayPnls.length : 0;
  const variance = dayPnls.length ? dayPnls.reduce((a, b) => a + (b - mean) ** 2, 0) / dayPnls.length : 0;
  const std = Math.sqrt(variance);
  const sharpeRatio = std > 0 ? parseFloat(((mean / std) * Math.sqrt(252)).toFixed(2)) : 0;

  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: parseFloat(winRate),
    totalPnl: parseFloat(totalPnl.toFixed(2)),
    grossProfit: parseFloat(grossProfit.toFixed(2)),
    grossLoss: parseFloat(grossLoss.toFixed(2)),
    maxProfit: parseFloat(maxProfit.toFixed(2)),
    maxLoss: parseFloat(maxLoss.toFixed(2)),
    maxDrawdown: parseFloat(maxDD.toFixed(2)),
    totalDrawdown: parseFloat((-grossLoss).toFixed(2)),
    avgWin: parseFloat(avgWin.toFixed(2)),
    avgLoss: parseFloat(avgLoss.toFixed(2)),
    riskReward,
    profitFactor: profitFactor === Infinity ? Infinity : parseFloat(profitFactor.toFixed(2)),
    expectancy,
    recoveryFactor,
    sharpeRatio,
  };
}

// ── Page renderer ───────────────────────────────────────────────────────────

// ── Server-side trade table ─────────────────────────────────────────────────
// A results page registers its full trade list here and gets a runKey back; the
// table then asks `<endpoint>/trades?runKey=…` for one filtered + sorted page
// instead of slicing the embedded array in the browser. The registry is a small
// in-memory LRU (the trade arrays are already held by the job store). After a
// restart the key is gone → the endpoint answers 404 and the page falls back to
// the embedded array (the same query function runs on both sides).
const crypto = require("crypto");
const _TRADE_RUNS = new Map();                 // runKey → { trades, opts, at }
const _TRADE_RUN_KEYS = new WeakMap();         // trades array → runKey (page refresh reuses it)
const TRADE_RUNS_MAX = 40;
const TRADE_RUN_TTL_MS = 12 * 60 * 60 * 1000;
const _RUN_KEY_RE = /^[a-f0-9]{24}$/;

/**
 * Filter → sort → slice one page of trades. Plain ES5 and self-contained: its
 * source is also embedded in the page (tradesPagerClientJS) as the offline
 * fallback, so server and browser page identically. UI listing only — no
 * strategy logic.
 *   q:    { page, pageSize (5|10|25|100, 0/'all' = all), sort, dir ('asc'|'desc'), search, side, result ('win'|'loss') }
 *   opts: { searchFields: ['reason'], winIncludesZero: false, defaultSort: 'entry', defaultDir: 'desc' }
 */
function btQueryTrades(trades, q, opts) {
  trades = trades || []; q = q || {}; opts = opts || {};
  var search = String(q.search == null ? '' : q.search).toLowerCase().trim();
  var side = q.side ? String(q.side) : '';
  var result = (q.result === 'win' || q.result === 'loss') ? q.result : '';
  var fields = (opts.searchFields && opts.searchFields.length) ? opts.searchFields : ['reason'];
  var winZero = !!opts.winIncludesZero;
  var rows = [];
  for (var i = 0; i < trades.length; i++) {
    var t = trades[i];
    if (!t) continue;
    if (side && t.side !== side) continue;
    var p = t.pnl;
    if (result === 'win' && (p == null || (winZero ? p < 0 : p <= 0))) continue;
    if (result === 'loss' && (p == null || p >= 0)) continue;
    if (search) {
      var hay = '';
      for (var f = 0; f < fields.length; f++) { var v = t[fields[f]]; hay += ' ' + (v == null ? '' : String(v)); }
      if (hay.toLowerCase().indexOf(search) < 0) continue;
    }
    rows.push(t);
  }
  var col = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(String(q.sort || '')) ? String(q.sort) : (opts.defaultSort || 'entry');
  var dir = q.dir === 'asc' ? 1 : q.dir === 'desc' ? -1 : (opts.defaultDir === 'asc' ? 1 : -1);
  // Dates sort on the unix timestamps the engines stamp, never the DD/MM string.
  var key = col === 'entry' ? 'entryTs' : col === 'exit' ? 'exitTs' : col;
  var own = Object.prototype.hasOwnProperty;
  rows.sort(function (a, b) {
    var av = own.call(a, key) ? a[key] : null, bv = own.call(b, key) ? b[key] : null;
    var an = av == null || (typeof av === 'number' && isNaN(av)), bn = bv == null || (typeof bv === 'number' && isNaN(bv));
    if (an && bn) return 0;
    if (an) return 1;               // blanks last, either direction
    if (bn) return -1;
    if (typeof av === 'string' || typeof bv === 'string') { av = String(av); bv = String(bv); return av < bv ? -dir : av > bv ? dir : 0; }
    return (av - bv) * dir;
  });
  var total = rows.length;
  var ps = q.pageSize;
  var size = parseInt(ps, 10);
  var all = String(ps).toLowerCase() === 'all' || size === 0 || size >= 9999;
  if (!all && [5, 10, 25, 100].indexOf(size) < 0) size = 5;
  var pages = all ? 1 : Math.max(1, Math.ceil(total / size));
  var page = parseInt(q.page, 10);
  if (!(page >= 1)) page = 1;
  if (page > pages) page = pages;
  var start = all ? 0 : (page - 1) * size;
  var slice = all ? rows : rows.slice(start, start + size);
  return {
    rows: slice, total: total, grandTotal: trades.length, page: page, pages: pages,
    pageSize: all ? 0 : size, from: total ? start + 1 : 0, to: start + slice.length,
    sort: col, dir: dir === 1 ? 'asc' : 'desc',
  };
}

/** Keep `trades` queryable by the /trades endpoint; returns its runKey. */
function registerTradesRun(trades, opts) {
  const list = Array.isArray(trades) ? trades : [];
  const now = Date.now();
  for (const [k, v] of _TRADE_RUNS) if (now - v.at > TRADE_RUN_TTL_MS) _TRADE_RUNS.delete(k);
  let key = _TRADE_RUN_KEYS.get(list);
  if (!key || !_TRADE_RUNS.has(key)) {
    key = crypto.randomBytes(12).toString("hex");
    _TRADE_RUN_KEYS.set(list, key);
  }
  _TRADE_RUNS.delete(key);   // re-insert = most recent
  _TRADE_RUNS.set(key, { trades: list, opts: opts || {}, at: now });
  while (_TRADE_RUNS.size > TRADE_RUNS_MAX) _TRADE_RUNS.delete(_TRADE_RUNS.keys().next().value);
  return key;
}

/**
 * GET <backtest route>/trades?runKey=&page=&pageSize=&sort=&dir=&search=&side=&result=
 * → { ok, rows, total, grandTotal, page, pages, pageSize, from, to, sort, dir }
 * Mounted by every backtest router (`router.get("/trades", backtestTradesHandler)`).
 */
function backtestTradesHandler(req, res) {
  const key = String((req.query && req.query.runKey) || "");
  const run = _RUN_KEY_RE.test(key) ? _TRADE_RUNS.get(key) : null;
  res.set("Cache-Control", "no-store");
  if (!run || Date.now() - run.at > TRADE_RUN_TTL_MS) {
    if (run) _TRADE_RUNS.delete(key);
    return res.status(404).json({ ok: false, error: "Backtest run not found (expired or server restarted) — re-run the backtest." });
  }
  _TRADE_RUNS.delete(key); run.at = Date.now(); _TRADE_RUNS.set(key, run);   // LRU touch
  try {
    res.json(Object.assign({ ok: true }, btQueryTrades(run.trades, req.query, run.opts)));
  } catch (err) {
    console.error("[backtestUI] /trades query failed:", err.message);
    res.status(500).json({ ok: false, error: "Trade query failed" });
  }
}

/**
 * Client half (plain ES5, embed inside a <script>): btQueryTrades (offline
 * fallback), btFetchTrades(url, runKey, q, localTrades, opts, cb) which asks the
 * server for one page and falls back to the embedded array on any failure, plus
 * small label/page-size helpers. Stale responses (a newer request already sent)
 * are dropped, so typing in the search box never paints an older page.
 */
function tradesPagerClientJS() {
  return `
${btQueryTrades.toString()}
var _btReqSeq = 0, _btServerOff = false;
function btPageSizeParam(v){ v=parseInt(v,10); return (!v||v>=9999)?'all':v; }
function btRangeLabel(r){
  var s=(r.total?(r.from+'\\u2013'+r.to):'0')+' of '+r.total+' trades';
  if(r.grandTotal!=null && r.total!==r.grandTotal) s+=' (filtered from '+r.grandTotal+')';
  return s;
}
function btFetchTrades(url, runKey, q, localTrades, opts, cb){
  var seq=++_btReqSeq;
  function local(){ if(seq!==_btReqSeq) return; var r=btQueryTrades(localTrades,q,opts); r.source='local'; cb(r); }
  if(_btServerOff || !url || !runKey || typeof fetch!=='function') return local();
  var qs='runKey='+encodeURIComponent(runKey);
  ['page','pageSize','sort','dir','search','side','result'].forEach(function(k){ if(q[k]!=null && q[k]!=='') qs+='&'+k+'='+encodeURIComponent(q[k]); });
  var h={'Accept':'application/json'};
  try{ var sec=sessionStorage.getItem('__api_secret'); if(sec) h['x-api-secret']=sec; }catch(e){}
  fetch(url+(url.indexOf('?')<0?'?':'&')+qs,{headers:h,credentials:'same-origin'})
    .then(function(res){ if(res.status===404||res.status===403) _btServerOff=true; if(!res.ok) throw new Error('HTTP '+res.status); return res.json(); })
    .then(function(d){ if(seq!==_btReqSeq) return; if(!d||!d.ok||!d.rows) throw new Error('bad response'); d.source='server'; cb(d); })
    .catch(function(){ local(); });
}
`;
}

function renderBacktestResults(opts) {
  const {
    mode = "ORB",
    accent = "#10b981",
    strategyName = "Strategy",
    endpoint = "/orb-backtest",   // path used by Run/preset form submission
    from, to,
    summary: s,
    trades,
    extraStats = [],          // [{ label, value, color, sub }]
    extraTradeColumns = [],   // [{ key, label, render?: function (t) { return string } }]
    activePage = "orbBacktest",
    notes = "",
    // ── Unified /backtest page only (defaults leave every per-strategy page
    //    byte-for-byte as it was) ──
    endpointQuery = "",       // extra query (e.g. "strategy=orb&market=NIFTY&") Run Again keeps
    preface = "",             // HTML shown above the run bar (strategy · market · settings used)
    mobileCards = false,      // ≤640px: trade rows become cards, 44px controls
    openPanels = false,       // open Day P&L + Analytics (equity curve) on load
    strategyId = "",          // strategyRegistry id → "⚙️ Settings" shortcut in the run bar
    market = "",              // non-home market → that pair's Settings pane
  } = opts;

  // Embed trades safely
  const tradesJSON = JSON.stringify(trades).replace(/<\/script>/gi, "<\\/script>");
  // The table pages from the server (<endpoint>/trades); the embedded array
  // stays for Day P&L / Analytics / Copy / AI export and as the offline fallback.
  const runKey = registerTradesRun(trades, { searchFields: ["reason"], winIncludesZero: false });
  const tradesUrl = String(endpoint).replace(/\/run$/, "") + "/trades";

  // Build extra trade columns header + cell JS
  const extraTHs = extraTradeColumns.map(c => `<th>${c.label}</th>`).join("");
  // Provide a serializable JS function for extra column rendering — we'll
  // build the cell HTML inline in the client by reading fields from each
  // trade row, so just pass the key list.
  const extraKeys = JSON.stringify(extraTradeColumns.map(c => ({ key: c.key, label: c.label })));

  // Run Again / split runs: ENDPOINT?from=…, plus the unified page's own query.
  const _runHref = endpointQuery ? "ENDPOINT+'?'+ENDPOINT_Q+'from='" : "ENDPOINT+'?from='";

  const fmt = n => n != null ? Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
  const fmtPnl = n => `₹${Math.round(n).toLocaleString("en-IN")}`;
  const pnlColor = n => n > 0 ? "#10b981" : n < 0 ? "#ef4444" : "#8ba1c2";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
${faviconLink()}
<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<title>${mode} Backtest — ${strategyName}</title>
<script>(function(){ if ('${resolveTheme()}' === 'light') document.documentElement.setAttribute('data-theme', 'light'); })();</script>
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'IBM Plex Mono',monospace;background:#060810;color:#a0b8d8;min-height:100vh;}
.page{padding:16px 20px 40px;}
.main-content{flex:1;margin-left:200px;}
@media(max-width:768px){.main-content{margin-left:0;}}
.stat-grid,.stat-grid-2{display:grid;grid-template-columns:repeat(7,1fr);gap:10px;margin-bottom:16px;}
@media(max-width:900px){.stat-grid,.stat-grid-2{grid-template-columns:repeat(3,1fr);}}
@media(max-width:640px){.stat-grid,.stat-grid-2{grid-template-columns:1fr 1fr;}}
.sc{background:#08091a;border:0.5px solid #0e1428;border-radius:7px;padding:12px 14px;position:relative;overflow:hidden;}
.sc::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;}
.sc.blue::before{background:#3b82f6;}.sc.green::before{background:#10b981;}.sc.red::before{background:#ef4444;}.sc.yellow::before{background:#f59e0b;}.sc.purple::before{background:#8b5cf6;}.sc.orange::before{background:#f97316;}.sc.cyan::before{background:#06b6d4;}.sc.pink::before{background:#ec4899;}
.sc-label{font-size:0.56rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:5px;}
.sc-val{font-size:1.05rem;font-weight:700;color:#a0b8d8;line-height:1.2;}
.sc-sub{font-size:0.6rem;color:var(--muted-1,#8ba1c2);margin-top:3px;}
.run-bar{display:flex;align-items:flex-end;gap:10px;background:#08091a;border:0.5px solid #0e1428;border-radius:8px;padding:11px 14px;margin-bottom:14px;flex-wrap:wrap;}
.run-bar label{font-size:0.58rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);display:block;margin-bottom:3px;}
.run-bar input{background:#fff;border:1px solid #1e3a8a;color:#0f172a;padding:5px 8px;border-radius:5px;font-size:0.75rem;font-family:inherit;cursor:pointer;color-scheme:light;}
.run-btn{background:${accent};color:#040c18;border:1px solid ${accent};padding:6px 14px;border-radius:5px;font-size:0.7rem;font-weight:700;cursor:pointer;font-family:inherit;white-space:nowrap;}
.run-btn:hover{filter:brightness(1.15);}
.preset-btn{flex:1 1 auto;text-align:center;font-size:0.65rem;padding:3px 10px;border-radius:4px;background:rgba(59,130,246,0.08);color:#60a5fa;border:0.5px solid rgba(59,130,246,0.2);cursor:pointer;font-family:inherit;transition:all 0.15s;}
.preset-btn:hover{background:rgba(59,130,246,0.18);}
.preset-row{display:flex;gap:6px;margin:0 0 6px;flex-wrap:wrap;align-items:center;}

.tbar{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;}
.tbar input,.tbar select{background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:5px 9px;border-radius:6px;font-size:0.76rem;font-family:inherit;}
.tbar input:focus,.tbar select:focus{outline:none;border-color:${accent};}
.tbar-label{color:var(--muted-1,#8ba1c2);font-size:0.7rem;font-weight:600;text-transform:uppercase;letter-spacing:1px;}
.tbar-count{color:var(--muted-1,#8ba1c2);font-size:0.7rem;}
.dw-toggle{background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:${accent};font-size:0.85rem;}
.dw-toggle:hover{border-color:${accent};background:#0a1e3d;}
.dw-toggle.active{background:#0a1e3d;border-color:${accent};}
.copy-btn{background:#0d1320;border:1px solid #1a2236;color:${accent};padding:4px 12px;border-radius:6px;font-size:0.68rem;cursor:pointer;font-family:inherit;white-space:nowrap;}
.copy-btn:hover{background:#0a1e3d;border-color:${accent};}
.copy-btn.copied{background:#064e3b;border-color:#10b981;color:#34d399;}

.tw{border:0.5px solid #0e1428;border-radius:8px;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;margin-bottom:10px;}
.tw::-webkit-scrollbar{height:6px;}
.tw::-webkit-scrollbar-thumb{background:#1a2236;border-radius:3px;}
/* Only BELOW the desktop breakpoint. On a wide screen the table still lays out
   at width:100% exactly as it always has — forcing max-content there would make
   pages that currently fit start scrolling. Below it, width:100% is what caused
   the ~14-column trade table to compress into an unreadable smear inside a
   wrapper that used to be overflow:hidden, so the columns simply vanished off
   the right edge; letting the table exceed the wrapper is what makes the
   horizontal scroll above actually reachable. */
@media(max-width:900px){.tw table{min-width:max-content;}}
table{width:100%;border-collapse:collapse;}
thead th{background:#04060e;padding:7px 10px;text-align:left;font-size:0.58rem;text-transform:uppercase;letter-spacing:0.8px;color:var(--muted-2,#6d85a8);cursor:pointer;user-select:none;white-space:nowrap;}
thead th:hover{color:#c8d8f0;}
thead th.sorted{color:${accent};}
tbody tr{border-top:0.5px solid #080e1a;}
tbody tr:hover{background:#060c1a;}
tbody td{padding:6px 10px;font-size:0.72rem;color:var(--muted-1,#8ba1c2);}

.pag{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-bottom:14px;}
.pag button{background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 9px;border-radius:5px;font-size:0.72rem;cursor:pointer;font-family:inherit;}
.pag button:hover{border-color:${accent};color:${accent};}
.pag button.active{background:#0a1e3d;border-color:${accent};color:${accent};font-weight:700;}
.pag button:disabled{opacity:.3;cursor:default;}
.pag-info{font-size:0.7rem;color:var(--muted-1,#8ba1c2);padding:0 4px;}

#tooltip{position:fixed;z-index:9999;background:#1e293b;color:#e2e8f0;border:1px solid ${accent};border-radius:7px;padding:8px 12px;font-size:0.72rem;max-width:340px;word-break:break-word;box-shadow:0 8px 24px rgba(0,0,0,.7);pointer-events:none;display:none;line-height:1.5;font-family:sans-serif;}

.ana-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px;}
@media(max-width:900px){.ana-row{grid-template-columns:1fr;}}
.ana-row3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:12px;}
@media(max-width:900px){.ana-row3{grid-template-columns:1fr;}}
.ana-card{background:#08091a;border:0.5px solid #0e1428;border-radius:8px;padding:14px 16px;position:relative;}
.ana-card h3{font-size:0.6rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:10px;}
.ana-chart-wrap{position:relative;height:220px;}
.ana-mini{background:#08091a;border:0.5px solid #0e1428;border-radius:8px;padding:12px 14px;}
.ana-mini h3{font-size:0.58rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:8px;}
.ana-tbl{width:100%;border-collapse:collapse;}
.ana-tbl th{text-align:left;font-size:0.55rem;text-transform:uppercase;letter-spacing:0.8px;color:var(--muted-2,#6d85a8);padding:5px 8px;border-bottom:0.5px solid #0e1428;}
.ana-tbl td{padding:5px 8px;font-size:0.72rem;color:var(--muted-1,#8ba1c2);border-bottom:0.5px solid #060a14;}
.ana-tbl tr:hover{background:#060c1a;}
.ana-stat{display:flex;align-items:baseline;gap:6px;margin-bottom:6px;}
.ana-stat-val{font-size:1rem;font-weight:700;}
.ana-stat-label{font-size:0.62rem;color:var(--muted-2,#6d85a8);}

.dw-table{width:100%;border-collapse:collapse;}
.dw-table thead th{background:#04060e;padding:7px 10px;text-align:left;font-size:0.58rem;text-transform:uppercase;letter-spacing:0.8px;color:var(--muted-2,#6d85a8);}
.dw-table tbody tr{border-top:0.5px solid #080e1a;}
.dw-table tbody tr:hover{background:#060c1a;}
.dw-table tbody td{padding:6px 10px;font-size:0.72rem;color:var(--muted-1,#8ba1c2);}
.dw-table tfoot td{padding:8px 10px;font-size:0.72rem;font-weight:700;border-top:1px solid #1a2236;background:#04060e;}

${sidebarCSS()}
${modalCSS()}${mobileCards ? `
/* Phone (≤640px): each trade row is a card of label/value lines, no sideways
   scroll; every control is a 44px tap target. */
@media(max-width:640px){
  .page{padding:12px max(12px,env(safe-area-inset-right)) 40px max(12px,env(safe-area-inset-left));}
  .bt-crumb{flex-wrap:wrap;margin:-12px -12px 12px !important;padding:6px 12px !important;}
  .run-bar>div{flex:1 1 140px;}
  .run-bar input{min-height:44px;width:100%;}
  .run-btn,.preset-btn,.dw-toggle,.copy-btn,.pag button,.tbar select,.tbar input,.tbar button{min-height:44px;}
  .tbar input{width:100% !important;}
  .bt-cards{border:0;overflow:visible;}
  .bt-cards table{min-width:0 !important;}
  .bt-cards thead{display:none;}
  .bt-cards table,.bt-cards tbody,.bt-cards tr,.bt-cards td{display:block;width:100%;}
  .bt-cards tbody tr{border:0.5px solid #0e1428;border-radius:8px;margin:0 0 10px;padding:6px 12px;background:#08091a;}
  .bt-cards tbody td{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:5px 0;border:0;text-align:right;word-break:break-word;}
  .bt-cards tbody td::before{content:attr(data-label);color:var(--muted-2,#6d85a8);font-size:0.6rem;text-transform:uppercase;letter-spacing:0.6px;text-align:left;flex:0 0 auto;}
  .bt-cards .bt-eye-btn{min-height:44px;min-width:44px;}
  :root[data-theme="light"] .bt-cards tbody tr{background:#ffffff;border-color:#e0e4ea;}
}` : ""}

:root[data-theme="light"] body{background:#f5f6fa;color:#1e293b;}
:root[data-theme="light"] .sc{background:#ffffff;border-color:#e0e4ea;}
:root[data-theme="light"] .sc-val{color:#1e293b;}
:root[data-theme="light"] .sc-label,:root[data-theme="light"] .sc-sub{color:#5c6b7f;}
:root[data-theme="light"] .run-bar,:root[data-theme="light"] .ana-card,:root[data-theme="light"] .ana-mini,:root[data-theme="light"] .tw{background:#ffffff;border-color:#e0e4ea;}
:root[data-theme="light"] thead th{background:#f1f5f9;color:#4b5769;}
:root[data-theme="light"] tbody td,:root[data-theme="light"] .dw-table tbody td{color:#475569;}
</style>
</head>
<body>
<div class="app-shell">
${buildSidebar(activePage, false)}
<div class="main-content">
<div class="page">

<!-- Breadcrumb -->
<div${mobileCards ? ' class="bt-crumb"' : ""} style="background:#06090e;border-bottom:0.5px solid #0e1428;padding:6px 20px;display:flex;align-items:center;gap:7px;margin:-16px -20px 14px;position:sticky;top:0;z-index:90;">
  <span style="font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;background:${accent}22;color:${accent};border:0.5px solid ${accent}55;text-transform:uppercase;letter-spacing:0.5px;">${mode} BACKTEST</span>
  <span style="color:var(--muted-2,#6d85a8);font-size:10px;">›</span>
  <span style="font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;background:rgba(16,185,129,0.1);color:#34d399;border:0.5px solid rgba(16,185,129,0.2);text-transform:uppercase;">${strategyName}</span>
  <span style="color:var(--muted-2,#6d85a8);font-size:10px;">›</span>
  <span style="font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;background:rgba(245,158,11,0.1);color:#fbbf24;border:0.5px solid rgba(245,158,11,0.2);">${from} → ${to}</span>
  <span style="margin-left:auto;font-size:0.6rem;color:var(--muted-2,#6d85a8);">${trades.length.toLocaleString()} trades · 5-min</span>
</div>

${preface}<!-- Run-bar -->
<div class="run-bar">
  <div><label>From</label><input type="date" id="f" value="${from}"/></div>
  <div><label>To</label><input type="date" id="t" value="${to}"/></div>
  <div style="display:flex;align-items:center;gap:5px;"><input type="checkbox" id="splitYears" style="accent-color:${accent};cursor:pointer;" onchange="if(this.checked)document.getElementById('splitMonths').checked=false;"/><label for="splitYears" style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);cursor:pointer;white-space:nowrap;">Split by years</label></div>
  <div style="display:flex;align-items:center;gap:5px;"><input type="checkbox" id="splitMonths" style="accent-color:#f59e0b;cursor:pointer;" onchange="if(this.checked)document.getElementById('splitYears').checked=false;"/><label for="splitMonths" style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);cursor:pointer;white-space:nowrap;">Split by months</label></div>
  <button class="run-btn" id="runBtn">🔄 Run Again</button>
  ${clearCacheButtonHTML()}
  ${settingsButtonHTML(strategyId, market)}
  <span style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);margin-left:auto;">Strategy: <strong style="color:${accent};">${strategyName}</strong></span>
</div>

<!-- Preset rows -->
<div class="preset-row">
  <button class="preset-btn" onclick="setPreset('thisWeek')">This week</button>
  <button class="preset-btn" onclick="setPreset('lastWeek')">Last week</button>
  <button class="preset-btn" onclick="setPreset('thisMonth')">This month</button>
  <button class="preset-btn" onclick="setPreset('lastMonth')">Last month</button>
  <button class="preset-btn" onclick="setPreset('last3')">Last 3 months</button>
  <button class="preset-btn" onclick="setPreset('last6')">Last 6 months</button>
  <button class="preset-btn" onclick="setPreset('thisYear')">This year</button>
  <button class="preset-btn" onclick="setPreset('lastYear')">Last year</button>
</div>
<div class="preset-row">
  <button class="preset-btn" onclick="setPreset('last2y')">Last 2 yr</button>
  <button class="preset-btn" onclick="setPreset('last3y')">Last 3 yr</button>
  <button class="preset-btn" onclick="setPreset('last5y')">Last 5 yr</button>
</div>
<div class="preset-row">
  ${(() => { const cy = new Date().getFullYear(); return Array.from({ length: 6 }, (_, i) => cy - i).map(yr => `<button class="preset-btn" onclick="setPreset('y${yr}')">${yr}</button>`).join(""); })()}
</div>
<div class="preset-row">
  <span class="yr-now" style="font-size:0.6rem;color:#94a3b8;">${new Date().getFullYear()}</span>
  ${(() => { const mths = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"]; const labels = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; const curMonth = new Date().getMonth(); return mths.map((k, i) => i <= curMonth ? `<button class="preset-btn" onclick="setPreset('${k}')">${labels[i]}</button>` : `<button class="preset-btn" disabled style="opacity:0.3;cursor:not-allowed">${labels[i]}</button>`).join(""); })()}
</div>

<!-- Stat grid row 1 -->
<div class="stat-grid">
  <div class="sc blue"><div class="sc-label">Total Trades</div><div class="sc-val">${s.totalTrades}</div><div class="sc-sub">${s.wins}W · ${s.losses}L</div></div>
  <div class="sc green"><div class="sc-label">Max Profit</div><div class="sc-val" style="color:#10b981;">${fmtPnl(s.maxProfit)}</div><div class="sc-sub">Best single trade</div></div>
  <div class="sc ${s.totalPnl >= 0 ? "green" : "red"}"><div class="sc-label">Total PnL</div><div class="sc-val" style="color:${pnlColor(s.totalPnl)};">${fmtPnl(s.totalPnl)}</div><div class="sc-sub">Sim: δ + θ approximation</div></div>
  <div class="sc red"><div class="sc-label">Max Drawdown</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.maxDrawdown)}</div><div class="sc-sub">Worst peak-to-trough</div></div>
  <div class="sc red"><div class="sc-label">Gross Loss</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(-s.grossLoss)}</div><div class="sc-sub">Sum of losing trades</div></div>
  <div class="sc purple"><div class="sc-label">Risk/Reward</div><div class="sc-val">${s.riskReward}</div><div class="sc-sub">1 : avg win ÷ avg loss</div></div>
  <div class="sc yellow"><div class="sc-label">Win Rate</div><div class="sc-val">${s.winRate}%</div><div class="sc-sub">${s.wins} of ${s.totalTrades}</div></div>
</div>
<!-- Stat grid row 2 -->
<div class="stat-grid-2">
  <div class="sc orange"><div class="sc-label">Profit Factor</div><div class="sc-val" style="color:${s.profitFactor >= 1.5 ? "#10b981" : s.profitFactor >= 1 ? "#f59e0b" : "#ef4444"};">${s.profitFactor === Infinity ? "∞" : s.profitFactor}</div><div class="sc-sub">Gross P ${fmtPnl(s.grossProfit)} / L ${fmtPnl(s.grossLoss)}</div></div>
  <div class="sc cyan"><div class="sc-label">Expectancy</div><div class="sc-val" style="color:${pnlColor(s.expectancy)};">${fmtPnl(s.expectancy)}</div><div class="sc-sub">Avg P&L per trade</div></div>
  <div class="sc red"><div class="sc-label">Max Loss</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.maxLoss)}</div><div class="sc-sub">Worst single trade</div></div>
  <div class="sc green"><div class="sc-label">Avg Win</div><div class="sc-val" style="color:#10b981;">${fmtPnl(s.avgWin)}</div><div class="sc-sub">${s.wins} winning trades</div></div>
  <div class="sc red"><div class="sc-label">Avg Loss</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.avgLoss)}</div><div class="sc-sub">${s.losses} losing trades</div></div>
  <div class="sc blue"><div class="sc-label">Recovery Factor</div><div class="sc-val" style="color:${s.recoveryFactor >= 2 ? "#10b981" : s.recoveryFactor >= 1 ? "#f59e0b" : "#ef4444"};">${s.recoveryFactor}</div><div class="sc-sub">PnL ÷ Max DD</div></div>
  <div class="sc purple"><div class="sc-label">Sharpe Ratio</div><div class="sc-val" style="color:${s.sharpeRatio >= 1 ? "#10b981" : s.sharpeRatio >= 0.5 ? "#f59e0b" : "#ef4444"};">${s.sharpeRatio}</div><div class="sc-sub">Annualized (daily)</div></div>
</div>

${extraStats.length ? `<div class="stat-grid">${extraStats.map(e => `<div class="sc pink"><div class="sc-label">${e.label}</div><div class="sc-val" style="color:${e.color || "#a0b8d8"};">${e.value}</div><div class="sc-sub">${e.sub || ""}</div></div>`).join("")}</div>` : ""}

<!-- Day-wise toggle -->
<div id="dayWiseWrap" style="display:none;margin-bottom:16px;">
  <div class="tw">
    <table class="dw-table">
      <thead><tr><th>Date</th><th>Trades</th><th>Wins</th><th>Losses</th><th>Day P&L</th><th>Cumulative P&L</th></tr></thead>
      <tbody id="dwBody"></tbody>
    </table>
  </div>
</div>

<!-- Analytics -->
<div id="anaWrap" style="display:none;margin-bottom:16px;">
  <div class="ana-row">
    <div class="ana-card"><h3>📈 Equity Curve</h3><div class="ana-chart-wrap"><canvas id="anaEquity"></canvas></div></div>
    <div class="ana-card"><h3>📊 Monthly P&L</h3><div class="ana-chart-wrap"><canvas id="anaMonthly"></canvas></div></div>
  </div>
  <div class="ana-row">
    <div class="ana-card"><h3>📉 Drawdown</h3><div class="ana-chart-wrap"><canvas id="anaDrawdown"></canvas></div></div>
    <div class="ana-card"><h3>⏰ Hourly Performance</h3><div class="ana-chart-wrap"><canvas id="anaHourly"></canvas></div></div>
  </div>
  <div class="ana-row3">
    <div class="ana-mini"><h3>🔥 Streaks &amp; Days</h3><div id="anaStreaks"></div></div>
    <div class="ana-mini"><h3>🚪 Exit Reason Breakdown</h3><div style="overflow-x:auto;max-height:300px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Count</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaExitBody"></tbody></table></div></div>
    <div class="ana-mini"><h3>📅 Day of Week</h3><div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Day</th><th>Trades</th><th>WR%</th><th>P&L</th></tr></thead><tbody id="anaDowBody"></tbody></table></div></div>
  </div>
</div>

<!-- Filter bar -->
<div class="tbar">
  <span class="tbar-label">Trade Log</span>
  <button id="dwToggle" class="dw-toggle" onclick="toggleDayWise()">👁 Day P&L</button>
  <button id="anaToggle" class="dw-toggle" onclick="toggleAnalytics()">📊 Analytics</button>
  <input id="fSearch" placeholder="Search reason…" oninput="doFilter()" style="width:150px;"/>
  <select id="fSide" onchange="doFilter()"><option value="">All Sides</option><option value="CE">CE only</option><option value="PE">PE only</option></select>
  <select id="fResult" onchange="doFilter()"><option value="">All Results</option><option value="win">Wins only</option><option value="loss">Losses only</option></select>
  <select id="fPP" onchange="doFilter()"><option value="5" selected>5/page</option><option value="10">10/page</option><option value="25">25/page</option><option value="100">100/page</option><option value="9999">All</option></select>
  <span class="tbar-count" id="cntLabel"></span>
  <button class="copy-btn" onclick="copyTradeLog(this)" style="margin-left:auto;">📋 Copy Trade Log</button>
  ${aiExportButton()}
  <button onclick="doReset()" style="background:#0d1320;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);padding:4px 10px;border-radius:6px;font-size:0.7rem;cursor:pointer;font-family:inherit;">Reset</button>
</div>

<!-- Table -->
<div class="tw${mobileCards ? " bt-cards" : ""}">
  <table data-own-pager>
    <thead><tr>
      <th onclick="doSort('side')" id="h-side">Side ▼</th>
      <th onclick="doSort('entry')" id="h-entry" class="sorted">Date ▼</th>
      <th>Entry Time</th>
      <th onclick="doSort('ePrice')" id="h-ePrice">Entry Spot</th>
      <th>Exit Time</th>
      <th onclick="doSort('xPrice')" id="h-xPrice">Exit Spot</th>
      <th onclick="doSort('sl')" id="h-sl">SL</th>
      ${extraTHs}
      <th onclick="doSort('pnl')" id="h-pnl">PnL</th>
      <th>Entry Reason</th>
      <th>Exit Reason</th>
      <th style="text-align:center;">Action</th>
    </tr></thead>
    <tbody id="tbody"></tbody>
  </table>
</div>
<div class="pag" id="pagBar"></div>
<div id="tooltip"></div>

<!-- Trade Detail Modal -->
<div id="btModal" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.8);backdrop-filter:blur(3px);align-items:center;justify-content:center;padding:16px;">
  <div style="background:#0d1320;border:1px solid #1d3b6e;border-radius:16px;padding:24px 28px;max-width:680px;width:100%;max-height:90vh;overflow-y:auto;">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;">
      <div><span id="btm-badge" style="font-size:0.62rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;padding:4px 10px;border-radius:6px;"></span><span style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-left:10px;">${mode} Backtest — Full Details</span></div>
      <button onclick="document.getElementById('btModal').style.display='none';" style="background:none;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);font-size:1rem;cursor:pointer;padding:4px 10px;border-radius:6px;">✕ Close</button>
    </div>
    <div id="btm-grid"></div>
  </div>
</div>

</div></div></div>

<script id="trades-data" type="application/json">${tradesJSON}</script>
${aiExportScriptTag({ mode, strategyName, from, to, optionSim: !!(s && s.optionSim), fullCount: trades.length, extraCols: extraTradeColumns.map(c => ({ key: c.key, label: c.label })) })}
<script>
${modalJS()}
${clearCacheJS()}
var ACCENT = '${accent}';
var ENDPOINT = '${endpoint}';${endpointQuery ? `\nvar ENDPOINT_Q = ${JSON.stringify(String(endpointQuery).replace(/&?$/, "&")).replace(/</g, "\\u003c")};` : ""}
var EXTRA_COLS = ${extraKeys};
var MODE_LABEL = '${mode}';

var TRADES = JSON.parse(document.getElementById('trades-data').textContent);
var filtered = TRADES.slice();
var sortCol = 'entry', sortDir = -1, pg = 1, pp = 5, pgTotal = 1;
var BT_RUN_KEY = '${runKey}', BT_TRADES_URL = ${JSON.stringify(tradesUrl).replace(/</g, "\\u003c")};
var BT_QOPTS = { searchFields: ['reason'], winIncludesZero: false };
${tradesPagerClientJS()}

function esc(v){ return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmt(n){ return n!=null ? Number(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—'; }
function fmtAna(n){ var s = n>=0?'+':'−'; return s + '₹' + Math.round(Math.abs(n)).toLocaleString('en-IN'); }
function fpts(n){ if(n==null) return '—'; var s = n>=0?'+':'−'; return s+'₹'+Math.round(Math.abs(n)).toLocaleString('en-IN'); }
function fmtDate(dt){ if(!dt) return '—'; var p=dt.split(', '); var d=(p[0]||'').split('/'); if(d.length===3) return d[0].padStart(2,'0')+'/'+d[1].padStart(2,'0')+'/'+d[2]; return p[0]||'—'; }
function fmtTime(dt){ if(!dt) return '—'; var p=dt.split(', '); return p[1]||'—'; }
// Format exit time-of-day; if exit date differs from entry date, prepend +Nd suffix
// so the user can see at a glance that a position held overnight/multi-day.
function fmtExitTime(entryDt, exitDt){
  if(!exitDt) return '—';
  var ep = entryDt ? entryDt.split(', ')[0] : '';
  var xp = exitDt.split(', ');
  var t = xp[1] || '—';
  if(ep && xp[0] && ep !== xp[0]){
    // Compute day-delta from DD/MM/YYYY strings
    function toMs(d){ var s = d.split('/'); return s.length===3 ? Date.UTC(+s[2], +s[1]-1, +s[0]) : 0; }
    var dd = Math.round((toMs(xp[0]) - toMs(ep)) / 86400000);
    return t + ' <span style="color:#fbbf24;font-size:0.62rem;">+' + dd + 'd</span>';
  }
  return t;
}

// ── Run button ─────────────────────────────────────────────────────────────
document.getElementById('runBtn').onclick = function(){
  var f=document.getElementById('f').value, t=document.getElementById('t').value;
  if(!f || !t){ alert('Set both From and To dates'); return; }
  if(document.getElementById('splitYears').checked){
    var fy=parseInt(f.split('-')[0]), ty=parseInt(t.split('-')[0]);
    for(var y=fy;y<=ty;y++){
      var yf=(y===fy)?f:y+'-01-01', yt=(y===ty)?t:y+'-12-31';
      window.open(${_runHref}+yf+'&to='+yt,'_blank');
    }
  } else if(document.getElementById('splitMonths').checked){
    var fd=new Date(f), td=new Date(t);
    var cm=fd.getFullYear()*12+fd.getMonth(), em=td.getFullYear()*12+td.getMonth();
    for(var m=cm;m<=em;m++){
      var yr=Math.floor(m/12), mo=m%12;
      var mf=(m===cm)?f:yr+'-'+String(mo+1).padStart(2,'0')+'-01';
      var last=new Date(yr,mo+1,0);
      var mt=(m===em)?t:yr+'-'+String(mo+1).padStart(2,'0')+'-'+String(last.getDate()).padStart(2,'0');
      window.open(${_runHref}+mf+'&to='+mt,'_blank');
    }
  } else {
    window.location = ${_runHref}+f+'&to='+t;
  }
};

function setPreset(p){
  var d=new Date(),y=d.getFullYear(),m=d.getMonth(),day=d.getDay();
  function fmtD(dt){var yy=dt.getFullYear(),mm=String(dt.getMonth()+1).padStart(2,'0'),dd=String(dt.getDate()).padStart(2,'0');return yy+'-'+mm+'-'+dd;}
  var today=fmtD(d);
  var monday=new Date(d); monday.setDate(d.getDate()-(day===0?6:day-1));
  var lastWeekMon=new Date(monday); lastWeekMon.setDate(lastWeekMon.getDate()-7);
  var lastWeekFri=new Date(lastWeekMon); lastWeekFri.setDate(lastWeekFri.getDate()+4);
  var monthMap={jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
  if(monthMap.hasOwnProperty(p)){var mi=monthMap[p];var endD=fmtD(new Date(y,mi+1,0));document.getElementById('f').value=fmtD(new Date(y,mi,1));document.getElementById('t').value=mi<m?endD:(mi===m?today:endD);return;}
  if(/^y\\d{4}$/.test(p)){var yr=parseInt(p.slice(1));document.getElementById('f').value=yr+'-01-01';document.getElementById('t').value=(yr===y)?today:(yr+'-12-31');return;}
  var presets={
    thisWeek:[fmtD(monday),today], lastWeek:[fmtD(lastWeekMon),fmtD(lastWeekFri)],
    thisMonth:[fmtD(new Date(y,m,1)),today], lastMonth:[fmtD(new Date(y,m-1,1)),fmtD(new Date(y,m,0))],
    last3:[fmtD(new Date(y,m-2,1)),today], last6:[fmtD(new Date(y,m-5,1)),today],
    thisYear:[fmtD(new Date(y,0,1)),today], lastYear:[fmtD(new Date(y-1,0,1)),fmtD(new Date(y-1,11,31))],
    last2y:[fmtD(new Date(y-2,0,1)),today], last3y:[fmtD(new Date(y-3,0,1)),today], last5y:[fmtD(new Date(y-5,0,1)),today]
  };
  document.getElementById('f').value=presets[p][0];
  document.getElementById('t').value=presets[p][1];
}

// ── Filter / Sort / Render ──────────────────────────────────────────────────
function doFilter(){
  var s=document.getElementById('fSearch').value.toLowerCase();
  var side=document.getElementById('fSide').value;
  var res=document.getElementById('fResult').value;
  pp=parseInt(document.getElementById('fPP').value);
  pg=1;
  filtered=TRADES.filter(function(t){
    if(side && t.side!==side) return false;
    if(res==='win'  && (t.pnl==null||t.pnl<=0)) return false;
    if(res==='loss' && (t.pnl==null||t.pnl>=0)) return false;
    if(s && ((t.reason||'').toLowerCase().indexOf(s)<0)) return false;
    return true;
  });
  doSort2();
}
function doSort(col){
  if(sortCol===col){ sortDir*=-1; } else { sortCol=col; sortDir=-1; }
  pg=1;
  document.querySelectorAll('thead th').forEach(function(th){ th.classList.remove('sorted'); th.innerHTML=th.innerHTML.replace(/ [▼▲]$/,''); });
  var h=document.getElementById('h-'+col);
  if(h){ h.classList.add('sorted'); h.innerHTML=h.innerHTML.replace(/ [▼▲]$/,'')+(sortDir===-1?' ▼':' ▲'); }
  doSort2();
}
function doSort2(){
  var sortKey = sortCol === 'entry' ? 'entryTs' : sortCol === 'exit' ? 'exitTs' : sortCol;
  filtered.sort(function(a,b){
    var av=a[sortKey], bv=b[sortKey];
    if(av==null) av=sortDir===-1?-1e18:1e18;
    if(bv==null) bv=sortDir===-1?-1e18:1e18;
    if(typeof av==='string') return av<bv?-sortDir:av>bv?sortDir:0;
    return (av-bv)*sortDir;
  });
  render();
}

// The table page comes from the server (filter → sort → slice there); the
// client-side \`filtered\` above only feeds Day P&L / Analytics / Copy.
function render(){
  btFetchTrades(BT_TRADES_URL, BT_RUN_KEY, {
    page: pg, pageSize: btPageSizeParam(pp), sort: sortCol, dir: sortDir===1?'asc':'desc',
    search: document.getElementById('fSearch').value, side: document.getElementById('fSide').value, result: document.getElementById('fResult').value
  }, TRADES, BT_QOPTS, renderRows);
}
function renderRows(r){
  pg=r.page; pgTotal=r.pages;
  var slice=r.rows;
  var tbody=document.getElementById('tbody');
  document.getElementById('cntLabel').textContent=btRangeLabel(r);
  if(slice.length===0){
    tbody.innerHTML='<tr><td colspan="'+(11+EXTRA_COLS.length)+'" style="text-align:center;padding:20px;color:var(--muted-1,#8ba1c2);">No trades match filters.</td></tr>';
    document.getElementById('pagBar').innerHTML='';
    return;
  }
  window._btSlice = slice;
  var rows='';
  for(var i=0;i<slice.length;i++){
    var t=slice[i];
    var sc=t.side==='CE'?'#10b981':t.side==='PE'?'#ef4444':'#ec4899';
    var pc=t.pnl==null?'#c8d8f0':t.pnl>0?'#10b981':t.pnl<0?'#ef4444':'#c8d8f0';
    var sr=(t.reason||'').length>25?t.reason.substring(0,25)+'…':(t.reason||'');
    var ser=t.entryReason?(t.entryReason.length>25?t.entryReason.substring(0,25)+'…':t.entryReason):'—';
    var extraCells = '';
    for(var k=0;k<EXTRA_COLS.length;k++){
      var col=EXTRA_COLS[k];
      var val=t[col.key];
      if(val==null) val='—';
      extraCells += '<td style="color:#94a3b8;">'+val+'</td>';
    }
    rows+='<tr>'
      +'<td style="color:'+sc+';font-weight:700;">'+t.side+'</td>'
      +'<td style="font-size:0.75rem;">'+fmtDate(t.entry)+'</td>'
      +'<td style="font-size:0.75rem;">'+fmtTime(t.entry)+'</td>'
      +'<td>'+fmt(t.ePrice)+'</td>'
      +'<td style="font-size:0.75rem;">'+fmtExitTime(t.entry, t.exit)+'</td>'
      +'<td>'+fmt(t.xPrice)+'</td>'
      +'<td style="color:#f59e0b;">'+(t.sl!=null?fmt(t.sl):'—')+'</td>'
      + extraCells
      +'<td style="color:'+pc+';font-weight:700;">'+fpts(t.pnl)+'</td>'
      +'<td style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);cursor:default;" data-ereason="'+esc(t.entryReason)+'">'+esc(ser)+'</td>'
      +'<td style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);cursor:default;" data-reason="'+esc(t.reason)+'">'+esc(sr)+'</td>'
      +'<td style="text-align:center;padding:6px 8px;"><button data-idx="'+i+'" class="bt-eye-btn" style="background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:'+ACCENT+';font-size:0.85rem;">👁</button></td>'
      +'</tr>';
  }
  tbody.innerHTML=rows;${mobileCards ? "\n  labelCells(tbody);" : ""}
  Array.from(tbody.querySelectorAll('.bt-eye-btn')).forEach(function(btn){
    btn.addEventListener('click',function(){ showBTModal(window._btSlice[parseInt(this.getAttribute('data-idx'))]); });
  });
  renderPag();
}
function hideTip(){ var tip=document.getElementById('tooltip'); if(!tip) return; tip.style.display='none'; tip.textContent=''; }
// One delegated handler for the whole document: a per-cell mouseenter/mouseleave
// pair can be stranded (row re-rendered or scrolled out from under the cursor,
// tab switched) and leaves an empty dark box floating over the table.
document.addEventListener('mousemove',function(e){
  var tip=document.getElementById('tooltip'); if(!tip) return;
  var td=e.target&&e.target.closest?e.target.closest('td[data-reason],td[data-ereason]'):null;
  if(!td){ hideTip(); return; }
  var v=(td.getAttribute('data-reason')||td.getAttribute('data-ereason')||'').trim();
  if(!v){ hideTip(); return; }
  tip.textContent=v; tip.style.display='block'; moveTip(e);
});
document.addEventListener('mouseleave',hideTip);
window.addEventListener('scroll',hideTip,true);
window.addEventListener('blur',hideTip);
function moveTip(e){ var tip=document.getElementById('tooltip'); var x=e.clientX+14, y=e.clientY+14; if(x+360>window.innerWidth) x=e.clientX-360; if(y+80>window.innerHeight) y=e.clientY-60; tip.style.left=x+'px'; tip.style.top=y+'px'; }
function renderPag(){
  var total=pgTotal;
  var bar=document.getElementById('pagBar');
  if(total<=1){ bar.innerHTML=''; return; }
  var h='<button onclick="goPg('+(pg-1)+')" '+(pg===1?'disabled':'')+'>← Prev</button>';
  h+='<span class="pag-info">Page '+pg+' of '+total+'</span>';
  var s=Math.max(1,pg-2), e=Math.min(total,pg+2);
  for(var p=s;p<=e;p++) h+='<button onclick="goPg('+p+')" class="'+(p===pg?'active':'')+'">'+p+'</button>';
  h+='<button onclick="goPg('+(pg+1)+')" '+(pg===total?'disabled':'')+'>Next →</button>';
  bar.innerHTML=h;
}
function goPg(p){ var total=pgTotal; pg=Math.max(1,Math.min(total,p)); render(); window.scrollTo({top:0,behavior:'smooth'}); }
function doReset(){
  document.getElementById('fSearch').value=''; document.getElementById('fSide').value=''; document.getElementById('fResult').value=''; document.getElementById('fPP').value='5';
  document.querySelectorAll('thead th').forEach(function(th){ th.classList.remove('sorted'); });
  var h=document.getElementById('h-entry'); if(h) h.classList.add('sorted');
  sortCol='entry'; sortDir=-1; pp=5; pg=1;
  filtered=TRADES.slice(); doSort2();
}

function showBTModal(t){
  var modal=document.getElementById('btModal');
  var badge=document.getElementById('btm-badge');
  var grid=document.getElementById('btm-grid');
  var sc=t.side==='CE'?'rgba(16,185,129,0.18)':t.side==='PE'?'rgba(239,68,68,0.18)':'rgba(236,72,153,0.18)';
  var col=t.side==='CE'?'#10b981':t.side==='PE'?'#ef4444':'#ec4899';
  badge.style.background=sc; badge.style.color=col;
  badge.textContent=t.side+' · '+fmtDate(t.entry);
  function row(k,v,c){ return '<tr><td style="padding:6px 10px;color:var(--muted-1,#8ba1c2);font-size:0.7rem;text-transform:uppercase;letter-spacing:0.8px;">'+k+'</td><td style="padding:6px 10px;color:'+(c||'#c8d8f0')+';font-size:0.78rem;font-weight:600;">'+v+'</td></tr>'; }
  var h='<table style="width:100%;border-collapse:collapse;">';
  h+=row('Entry Time', t.entry || '—');
  h+=row('Exit Time', t.exit || '—');
  h+=row('Side', t.side, col);
  h+=row('Entry Spot', fmt(t.ePrice));
  h+=row('Exit Spot', fmt(t.xPrice));
  h+=row('Stop Loss', t.sl!=null?fmt(t.sl):'—');
  for(var k=0;k<EXTRA_COLS.length;k++){
    var ec=EXTRA_COLS[k]; h += row(ec.label, t[ec.key]!=null ? t[ec.key] : '—');
  }
  h+=row('P&L', fpts(t.pnl), t.pnl>=0?'#10b981':'#ef4444');
  h+='<tr><td style="padding:8px 10px;color:var(--muted-1,#8ba1c2);font-size:0.7rem;text-transform:uppercase;vertical-align:top;">Entry Reason</td><td style="padding:8px 10px;color:#c8d8f0;font-size:0.75rem;white-space:pre-wrap;line-height:1.5;">'+(t.entryReason||'—')+'</td></tr>';
  h+='<tr><td style="padding:8px 10px;color:var(--muted-1,#8ba1c2);font-size:0.7rem;text-transform:uppercase;vertical-align:top;">Exit Reason</td><td style="padding:8px 10px;color:#c8d8f0;font-size:0.75rem;white-space:pre-wrap;line-height:1.5;">'+(t.reason||'—')+'</td></tr>';
  h+='</table>';
  grid.innerHTML=h;
  modal.style.display='flex';
}

function copyTradeLog(btn){
  var lines = ['Date,Entry Time,Exit Time,Side,EntrySpot,ExitSpot,SL,'+EXTRA_COLS.map(function(c){return c.label;}).join(',')+',PnL,Entry Reason,Exit Reason'];
  filtered.forEach(function(t){
    var extras = EXTRA_COLS.map(function(c){ return JSON.stringify(t[c.key]||''); }).join(',');
    lines.push([fmtDate(t.entry), fmtTime(t.entry), fmtTime(t.exit), t.side, t.ePrice, t.xPrice, t.sl, extras, t.pnl, JSON.stringify(t.entryReason||''), JSON.stringify(t.reason||'')].join(','));
  });
  navigator.clipboard.writeText(lines.join('\\n')).then(function(){
    btn.classList.add('copied'); btn.textContent='✓ Copied'; setTimeout(function(){ btn.classList.remove('copied'); btn.textContent='📋 Copy Trade Log'; },1500);
  });
}

// ── Day-wise ─────────────────────────────────────────────────────────────
var dwVisible = false;
function toggleDayWise(){ dwVisible=!dwVisible; document.getElementById('dayWiseWrap').style.display=dwVisible?'block':'none'; document.getElementById('dwToggle').classList.toggle('active',dwVisible); if(dwVisible) renderDayWise(); }
function renderDayWise(){
  var dayMap={};
  filtered.forEach(function(t){ var d=(t.entry||'').split(',')[0].trim(); if(!dayMap[d]) dayMap[d]={date:d,ts:t.entryTs,trades:0,wins:0,losses:0,pnl:0}; dayMap[d].trades++; if(t.pnl>0) dayMap[d].wins++; else if(t.pnl<0) dayMap[d].losses++; dayMap[d].pnl+=(t.pnl||0); });
  // Cumulative P&L is a running total, so it is built oldest→newest; the rows
  // are then reversed so the latest day is on top like the trade table.
  var days=Object.values(dayMap).sort(function(a,b){ return a.ts-b.ts; });
  var cum=0;
  days.forEach(function(d){ cum+=d.pnl; d._cum=cum; });
  var rows='';
  days.slice().reverse().forEach(function(d){ var pc=d.pnl>=0?'#10b981':'#ef4444'; var cc=d._cum>=0?'#10b981':'#ef4444'; rows+='<tr><td>'+d.date+'</td><td>'+d.trades+'</td><td style="color:#10b981;">'+d.wins+'</td><td style="color:#ef4444;">'+d.losses+'</td><td style="color:'+pc+';font-weight:700;">'+fpts(d.pnl)+'</td><td style="color:'+cc+';font-weight:700;">'+fpts(d._cum)+'</td></tr>'; });
  document.getElementById('dwBody').innerHTML = rows || '<tr><td colspan="6" style="text-align:center;color:var(--muted-1,#8ba1c2);padding:18px;">No days in this range</td></tr>';
}

// ── Analytics ────────────────────────────────────────────────────────────
var anaVisible=false, anaCharts={};
function toggleAnalytics(){ anaVisible=!anaVisible; document.getElementById('anaWrap').style.display=anaVisible?'block':'none'; document.getElementById('anaToggle').classList.toggle('active',anaVisible); if(anaVisible) renderAnalytics(); }
function renderAnalytics(){
  // Chronological, whatever the table is sorted by — the equity curve, the
  // drawdown series and the win/loss streaks are all order-dependent, so they
  // must not follow a Date-descending or a PnL-sorted table.
  var trades=filtered.slice().sort(function(a,b){ return a.entryTs - b.entryTs; });
  if(!trades.length){ Object.keys(anaCharts).forEach(function(k){ if(anaCharts[k]) anaCharts[k].destroy(); anaCharts[k]=null; }); document.getElementById('anaStreaks').innerHTML='<div class="ana-stat-label">No trades</div>'; document.getElementById('anaExitBody').innerHTML=''; document.getElementById('anaDowBody').innerHTML=''; return; }
  var _gc='#0e1428', _tc='#3a5070';
  // Equity
  var cum=[], labels=[], eq=0;
  trades.forEach(function(t,i){ eq+=(t.pnl||0); cum.push(eq); labels.push(i+1); });
  if(anaCharts.eq) anaCharts.eq.destroy();
  anaCharts.eq = new Chart(document.getElementById('anaEquity'),{ type:'line', data:{ labels:labels, datasets:[{ data:cum, borderColor:ACCENT, borderWidth:1.5, backgroundColor:ACCENT+'22', fill:true, pointRadius:0, tension:0.3 }] }, options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{display:false},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10}}}}} });
  // Monthly
  var mm={};
  trades.forEach(function(t){ var p=(t.entry||'').split(',')[0].trim().split('/'); if(p.length<3) return; var k=p[2]+'-'+p[1].padStart(2,'0'); mm[k]=(mm[k]||0)+(t.pnl||0); });
  var mkeys=Object.keys(mm).sort();
  var mlabels=mkeys.map(function(k){ var p=k.split('-'); var mn=['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return mn[parseInt(p[1])]+" '"+p[0].slice(2); });
  var mvals=mkeys.map(function(k){ return Math.round(mm[k]); });
  var mcols=mvals.map(function(v){ return v>=0?'#10b981':'#ef4444'; });
  if(anaCharts.mo) anaCharts.mo.destroy();
  anaCharts.mo = new Chart(document.getElementById('anaMonthly'),{ type:'bar', data:{ labels:mlabels, datasets:[{ data:mvals, backgroundColor:mcols, borderRadius:4, barPercentage:0.7 }] }, options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{grid:{display:false},ticks:{color:_tc,font:{size:10}}},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10}}}}} });
  // DD
  var eqA=[], peak=0, dd=[];
  var eq2=0;
  trades.forEach(function(t){ eq2+=(t.pnl||0); eqA.push(eq2); if(eq2>peak) peak=eq2; dd.push(eq2-peak); });
  if(anaCharts.dd) anaCharts.dd.destroy();
  anaCharts.dd = new Chart(document.getElementById('anaDrawdown'),{ type:'line', data:{ labels:labels, datasets:[{ data:dd, borderColor:'#ef4444', borderWidth:1.5, backgroundColor:'rgba(239,68,68,0.12)', fill:true, pointRadius:0, tension:0.3 }] }, options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{display:false},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10}}}}} });
  // Hourly
  var hm={};
  trades.forEach(function(t){ var hM=(t.entry||'').match(/(\\d{1,2}):\\d{2}:\\d{2}$/); if(!hM){ var hM2=(t.entry||'').match(/(\\d{1,2}):\\d{2}$/); if(!hM2) return; var h2=parseInt(hM2[1]); if(!hm[h2]) hm[h2]={pnl:0,cnt:0,wins:0}; hm[h2].pnl+=(t.pnl||0); hm[h2].cnt++; if(t.pnl>0) hm[h2].wins++; return; } var h=parseInt(hM[1]); if(!hm[h]) hm[h]={pnl:0,cnt:0,wins:0}; hm[h].pnl+=(t.pnl||0); hm[h].cnt++; if(t.pnl>0) hm[h].wins++; });
  var hours=Object.keys(hm).map(Number).sort(function(a,b){return a-b;});
  if(anaCharts.hr) anaCharts.hr.destroy();
  anaCharts.hr = new Chart(document.getElementById('anaHourly'),{ type:'bar', data:{ labels:hours.map(function(h){return h+':00';}), datasets:[{ data:hours.map(function(h){return Math.round(hm[h].pnl);}), backgroundColor:hours.map(function(h){return hm[h].pnl>=0?'rgba(16,185,129,0.7)':'rgba(239,68,68,0.7)';}), borderRadius:4, barPercentage:0.7 }] }, options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{grid:{display:false},ticks:{color:_tc,font:{size:10}}},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10}}}}} });
  // Streaks
  var maxWS=0,maxLS=0,curWS=0,curLS=0;
  trades.forEach(function(t){ if(t.pnl>0){ curWS++; curLS=0; if(curWS>maxWS) maxWS=curWS; } else if(t.pnl<0){ curLS++; curWS=0; if(curLS>maxLS) maxLS=curLS; } });
  var dayMap={};
  trades.forEach(function(t){ var d=(t.entry||'').split(',')[0].trim(); if(!dayMap[d]) dayMap[d]=0; dayMap[d]+=(t.pnl||0); });
  var profDays=0,lossDays=0;
  Object.values(dayMap).forEach(function(v){ if(v>=0) profDays++; else lossDays++; });
  var totalDays=Math.max(1,profDays+lossDays);
  document.getElementById('anaStreaks').innerHTML =
    '<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+maxWS+'</span><span class="ana-stat-label">Best win streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+maxLS+'</span><span class="ana-stat-label">Worst loss streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+profDays+'</span><span class="ana-stat-label">Profitable days ('+((profDays/totalDays)*100).toFixed(0)+'%)</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+lossDays+'</span><span class="ana-stat-label">Losing days ('+((lossDays/totalDays)*100).toFixed(0)+'%)</span></div>';
  // Exit reasons
  var rm={};
  trades.forEach(function(t){ var r=t.reason||'Unknown'; if(!rm[r]) rm[r]={cnt:0,pnl:0}; rm[r].cnt++; rm[r].pnl+=(t.pnl||0); });
  var reasons=Object.keys(rm).sort(function(a,b){ return rm[b].pnl-rm[a].pnl; });
  document.getElementById('anaExitBody').innerHTML = reasons.map(function(r){ var d=rm[r]; var pc=d.pnl>=0?'#10b981':'#ef4444'; return '<tr><td style="color:#c8d8f0;">'+r+'</td><td>'+d.cnt+'</td><td style="color:'+pc+';font-weight:700;">'+fmtAna(d.pnl)+'</td><td style="color:'+pc+';">'+fmtAna(Math.round(d.pnl/d.cnt))+'</td></tr>'; }).join('') || '<tr><td colspan="4" style="text-align:center;color:var(--muted-1,#8ba1c2);padding:18px;">No data</td></tr>';
  // Day of week
  var dow={};
  trades.forEach(function(t){ var p=(t.entry||'').split(',')[0].trim().split('/'); if(p.length<3) return; var dt=new Date(p[2],parseInt(p[1])-1,p[0]); var d=dt.getDay(); if(!dow[d]) dow[d]={cnt:0,wins:0,pnl:0}; dow[d].cnt++; if(t.pnl>0) dow[d].wins++; dow[d].pnl+=(t.pnl||0); });
  var dowNames=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  document.getElementById('anaDowBody').innerHTML = [1,2,3,4,5].map(function(d){ var x=dow[d]; if(!x) return '<tr><td>'+dowNames[d]+'</td><td>0</td><td>—</td><td>—</td></tr>'; var wr=((x.wins/x.cnt)*100).toFixed(0); var pc=x.pnl>=0?'#10b981':'#ef4444'; return '<tr><td>'+dowNames[d]+'</td><td>'+x.cnt+'</td><td>'+wr+'%</td><td style="color:'+pc+';font-weight:700;">'+fmtAna(x.pnl)+'</td></tr>'; }).join('');
}

${mobileCards ? `// Phone cards: each cell carries its column name (CSS shows it as the label).
function labelCells(tbody){
  var ths=Array.prototype.map.call(document.querySelectorAll('.bt-cards thead th'),function(th){ return th.textContent.replace(/[▲▼]/g,'').trim(); });
  Array.prototype.forEach.call(tbody.querySelectorAll('tr'),function(tr){
    Array.prototype.forEach.call(tr.children,function(td,i){ if(ths[i]) td.setAttribute('data-label', ths[i]); });
  });
}
` : ""}// Newest trade first. doSort2() sorts with the defaults already declared
// (entry, descending); calling doSort('entry') here would see sortCol already
// set to 'entry' and *flip* the direction, which is what used to land the page
// on oldest-first with a ▲ header that disagreed with the markup.
doSort2();${openPanels ? "\nif(TRADES.length){ toggleDayWise(); toggleAnalytics(); }" : ""}
</script>
</body>
</html>`;
}

/**
 * renderBacktestResults() options for a backtest whose engine returns
 * { summary, trades } (backtestEngine-style) and whose old page renders it
 * with its own template. `rows` are the trades already mapped by that page's
 * own row mapping, oldest first. Stats are computeBacktestStats() — the same
 * stat code every shared-renderer page uses; the engine's own summary extras
 * (candles, capital, STRONG/MARGINAL split, VIX blocks, top rejection) ride
 * along as extra stat cards. Used by the unified /backtest page.
 */
function engineResultView({ result, rows, mode, accent, strategyName, endpoint, activePage, from, to, extraTradeColumns }) {
  const r = result || {};
  const s = r.summary || {};
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const stats = computeBacktestStats(rows);
  stats.optionSim = !!s.optionSim;
  const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString("en-IN")}`;
  const extraStats = [];
  if (r.candleCount) extraStats.push({ label: "Candles", value: Number(r.candleCount).toLocaleString("en-IN") });
  if (s.finalCapital != null) extraStats.push({ label: "Final capital", value: inr(s.finalCapital) });
  if (s.strongTrades != null) extraStats.push({ label: "STRONG trades", value: s.strongTrades, sub: `WR ${esc(s.strongWinRate)} · ${inr(s.strongPnl)}` });
  if (s.marginalTrades) extraStats.push({ label: "MARGINAL trades", value: s.marginalTrades, sub: `WR ${esc(s.marginalWinRate)} · ${inr(s.marginalPnl)}` });
  if (s.vixEnabled) extraStats.push({ label: "VIX-blocked entries", value: s.vixBlocked || 0 });
  const rej = Array.isArray(s.rejectBreakdown) ? s.rejectBreakdown[0] : null;
  if (rej) extraStats.push({ label: "Top rejection", value: `${rej.count}×`, sub: esc(rej.reason) });
  return {
    mode, accent, strategyName: s.strategy || strategyName, endpoint, from, to,
    summary: stats, trades: rows, activePage,
    extraTradeColumns: extraTradeColumns || [],
    extraStats,
    notes: `${s.description ? `<b>${esc(s.strategy || strategyName)}</b> — ${esc(s.description)}. ` : ""}` +
      (s.optionSim
        ? `P&L is simulated option premium (δ ${esc(s.delta)}, θ ₹${esc(s.thetaPerDay)}/day) — treat ₹ as directional, not exact.`
        : "P&L is in spot points (option simulation off)."),
  };
}

module.exports = { computeBacktestStats, renderBacktestResults, engineResultView, registerTradesRun, backtestTradesHandler, btQueryTrades, tradesPagerClientJS };
