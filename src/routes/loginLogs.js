/**
 * loginLogs.js — Login attempts viewer (failed tries + demo sign-ins)
 * ─────────────────────────────────────────────────────────────────────────────
 * GET  /login-logs           → UI page with paginated log history
 * GET  /login-logs/data      → JSON data (paginated)
 *        ?type=all|failed|demo  ?page=  ?pageSize=5|10|25|100|all (legacy ?limit=)
 *        ?q= (ip / password / location / user agent / date / time)
 *        ?sort=time|result|ip|password|location|ua  ?dir=asc|desc
 * POST /login-logs/clear     → Reset / clear all logs
 */

const express = require("express");
const router  = express.Router();
const { buildSidebar, sidebarCSS, faviconLink, modalCSS, modalJS } = require("../utils/sharedNav");
const loginLogStore = require("../utils/loginLogStore");

// ── Paginated JSON data ─────────────────────────────────────────────────────
router.get("/data", (req, res) => {
  const all   = loginLogStore.loadAll(); // already newest-first
  // Counts are of the WHOLE log, not the filtered slice — the filter chips show
  // them, so they must not change when a filter is applied.
  const counts = { all: all.length, failed: 0, demo: 0 };
  for (const l of all) (l.result === "demo" ? counts.demo++ : counts.failed++);

  const type  = String(req.query.type || "all").toLowerCase();
  const rows  = type === "demo"   ? all.filter(l => l.result === "demo")
              : type === "failed" ? all.filter(l => l.result !== "demo")
              : all;

  // Text search across every visible column.
  const q = String(req.query.q || "").trim().toLowerCase().slice(0, 200);
  let filtered = rows;
  if (q) {
    filtered = rows.filter(l => [l.ip, l.password, l.city, l.lat, l.lon, l.userAgent, l.date, l.time, l.result]
      .some(v => v !== null && v !== undefined && String(v).toLowerCase().includes(q)));
  }

  // Server-side sort. The store is newest-first, so time/desc is the stored
  // order; the original index breaks ties so equal keys keep that order.
  const SORTS = {
    time:     l => `${l.date || ""} ${l.time || ""}`.trim(),
    result:   l => l.result || "",
    ip:       l => l.ip || "",
    password: l => l.password || "",
    location: l => l.city || (l.lat != null && l.lon != null ? `${l.lat}, ${l.lon}` : ""),
    ua:       l => l.userAgent || "",
  };
  const sortKey = Object.prototype.hasOwnProperty.call(SORTS, String(req.query.sort || "")) ? String(req.query.sort) : "time";
  const rawDir = String(req.query.dir || "").toLowerCase();
  const dir = rawDir === "asc" || rawDir === "desc" ? rawDir : (sortKey === "time" ? "desc" : "asc");
  if (!(sortKey === "time" && dir === "desc")) {
    const get = SORTS[sortKey], sign = dir === "asc" ? 1 : -1;
    filtered = filtered.map((l, i) => ({ l, i, k: String(get(l)) }))
      .sort((a, b) => {
        if (!a.k || !b.k) { if (a.k !== b.k) return a.k ? -1 : 1; return a.i - b.i; } // blanks last
        const c = a.k.localeCompare(b.k, undefined, { numeric: true, sensitivity: "base" });
        // time/asc = oldest first, so equal-time rows flip their stored order too.
        return c ? c * sign : (sortKey === "time" ? (b.i - a.i) : (a.i - b.i));
      })
      .map(x => x.l);
  }

  // ?pageSize= (or legacy ?limit=): 5/10/25/100, clamped to 100; "all" or 0 = every row.
  const rawSize = String(req.query.pageSize != null ? req.query.pageSize : (req.query.limit != null ? req.query.limit : "5")).trim().toLowerCase();
  const showAll = rawSize === "all" || rawSize === "0";
  const total = filtered.length;
  const limit = showAll ? Math.max(total, 1) : Math.min(Math.max(parseInt(rawSize, 10) || 5, 1), 100);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page  = showAll ? 1 : Math.min(Math.max(1, parseInt(req.query.page || "1", 10) || 1), totalPages);
  const start = (page - 1) * limit;
  const slice = filtered.slice(start, start + limit);
  res.json({ total, counts, type, q, sort: sortKey, dir, page, totalPages, limit, pageSize: limit, all: showAll, logs: slice });
});

// ── Clear all logs ──────────────────────────────────────────────────────────
router.post("/clear", (req, res) => {
  loginLogStore.clearAll();
  console.log("🧹 Login logs cleared by user via /login-logs/clear");
  res.json({ success: true, message: "Login logs cleared." });
});

// ── UI page ─────────────────────────────────────────────────────────────────
router.get("/", (req, res) => {
  // Embedded mode: rendered inside an <iframe> on the Logs (/trade-logs) page as a tab.
  const embed = req.query.embed === "1" || req.query.embed === "true";

  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  ${faviconLink()}
  <title>Login Logs — Palani Andawar Trading Bot</title>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg:       #080c14;
      --surface:  #0d1320;
      --surface2: #111827;
      --border:   #1a2236;
      --border2:  #243048;
      --text:     #c8d8f0;
      --text2:    #e0eaf8;
      --muted:    #8ba1c2;
      --dim:      #6d85a8;
      --accent:   #3b82f6;
      --green:    #10b981;
      --red:      #ef4444;
      --yellow:   #f59e0b;
    }
    /* Light skin — this page is variable-driven, so one block covers it. */
    :root[data-theme="light"] {
      --bg:       #f4f6f9;
      --surface:  #ffffff;
      --surface2: #f8fafc;
      --border:   #e0e4ea;
      --border2:  #cbd5e1;
      --text:     #1e293b;
      --muted:    #4b5769;
      --dim:      #5c6b7f;
      --text2:    #0f172a;
      --accent:   #1d4ed8;
      --green:    #047857;
      --red:      #b91c1c;
      --yellow:   #b45309;
    }
    *, *::before, *::after { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:'IBM Plex Sans',system-ui,sans-serif; background:var(--bg); color:var(--text); min-height:100vh; overflow-x:hidden; }

    ${sidebarCSS()}
    ${modalCSS()}

    /* ── Page body ─────────────────────────────────────────── */
    .page { padding:24px 28px 60px; }

    /* ── Breadcrumb ─────────────────────────────────────────── */
    .breadcrumb { display:flex; align-items:center; gap:6px; font-size:0.68rem; font-weight:600; margin-bottom:6px; }
    .bc-link { color:var(--muted); text-decoration:none; padding:2px 6px; border-radius:4px; transition:color 0.15s, background 0.15s; }
    .bc-link:hover { color:var(--accent); background:var(--surface2); }
    .bc-sep { color:var(--dim); font-size:0.75rem; }
    .bc-current { color:var(--text2); padding:2px 6px; }

    /* ── Toolbar ──────────────────────────────────────────── */
    .toolbar { display:flex; align-items:center; gap:10px; margin-bottom:18px; flex-wrap:wrap; }
    .badge-count { display:flex; align-items:center; gap:5px; font-size:0.68rem; font-weight:700; padding:4px 12px; border-radius:5px; border:0.5px solid var(--border2); background:var(--surface); color:var(--muted); }
    .badge-count .num { color:var(--text2); }

    .btn { font-size:0.7rem; font-weight:600; padding:5px 14px; border-radius:6px; border:1px solid; cursor:pointer; font-family:inherit; display:inline-flex; align-items:center; gap:5px; white-space:nowrap; transition:all 0.12s; }
    .btn-danger { background:#180508; border-color:#401018; color:#f87171; }
    .btn-danger:hover { background:#200810; border-color:#601828; }
    .btn-nav { background:var(--surface); border-color:var(--border); color:var(--muted); }
    .btn-nav:hover { background:var(--surface2); border-color:var(--border2); color:var(--text); }
    .btn-nav:disabled, .btn-nav.disabled { opacity:0.3; cursor:not-allowed; pointer-events:none; }

    /* ── Table ────────────────────────────────────────────── */
    .tbl-wrap { border-radius:10px; border:0.5px solid var(--border); overflow:hidden; }
    table { width:100%; border-collapse:collapse; font-size:0.72rem; }
    thead { position:sticky; top:0; z-index:2; }
    th { background:#060e1c; color:var(--muted); font-weight:600; font-size:0.62rem; text-transform:uppercase; letter-spacing:0.8px; text-align:left; padding:10px 14px; white-space:nowrap; border-bottom:1px solid var(--border); }
    td { padding:10px 14px; border-top:1px solid #0a1428; color:var(--text); vertical-align:top; }
    tr:hover td { background:rgba(59,130,246,0.03); }
    .mono { font-family:'IBM Plex Mono',monospace; font-size:0.68rem; }
    .pw { color:#f87171; font-weight:600; }
    .pw-demo { color:var(--muted); font-weight:500; }
    .res { display:inline-block; font-size:0.58rem; font-weight:700; letter-spacing:0.5px; text-transform:uppercase; padding:2px 7px; border-radius:4px; white-space:nowrap; }
    .res-failed { background:rgba(239,68,68,0.14); color:#f87171; border:0.5px solid rgba(239,68,68,0.3); }
    .res-demo   { background:rgba(245,158,11,0.14); color:#f59e0b; border:0.5px solid rgba(245,158,11,0.32); }

    /* ── Filter chips ──────────────────────────────────────── */
    .chips { display:flex; gap:6px; flex-wrap:wrap; }
    .chip { font-size:0.66rem; font-weight:600; padding:5px 12px; border-radius:6px; border:1px solid var(--border); background:var(--surface); color:var(--muted); cursor:pointer; font-family:inherit; display:inline-flex; align-items:center; gap:6px; transition:all 0.12s; }
    .chip:hover { border-color:var(--border2); color:var(--text); }
    .chip.on { background:var(--surface2); border-color:var(--accent); color:var(--text2); }
    .chip .n { font-family:'IBM Plex Mono',monospace; font-size:0.62rem; color:var(--dim); }
    .chip.on .n { color:var(--accent); }
    .empty-state { text-align:center; padding:50px 24px; color:var(--dim); font-size:0.78rem; }
    .empty-state .icon { font-size:1.8rem; margin-bottom:10px; display:block; }
    .loc { color:#60a5fa; font-size:0.66rem; }
    .loc-dash { color:var(--dim); }
    .geo-tag { display:inline-block; font-size:0.52rem; font-weight:700; padding:1px 5px; border-radius:3px; margin-left:4px; vertical-align:middle; }
    .geo-gps { background:rgba(16,185,129,0.15); color:#10b981; border:0.5px solid rgba(16,185,129,0.3); }
    .geo-ip  { background:rgba(245,158,11,0.15); color:#f59e0b; border:0.5px solid rgba(245,158,11,0.3); }
    .ua { color:var(--muted-1,#8ba1c2); font-size:0.64rem; max-width:280px; word-break:break-all; line-height:1.5; }
    .time-main { color:var(--text2); }
    .time-date { color:var(--dim); font-size:0.6rem; }
    .idx { color:var(--dim); font-weight:600; }

    /* ── Search / page size / sortable headers ─────────────── */
    .search-inp { flex:1 1 220px; min-width:0; padding:6px 10px; background:var(--surface); border:1px solid var(--border); border-radius:6px; color:var(--text); font-family:inherit; font-size:0.72rem; outline:none; }
    .search-inp:focus, .ps-ctrl select:focus { border-color:var(--accent); }
    .ps-ctrl { display:flex; align-items:center; gap:6px; font-size:0.62rem; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:0.5px; }
    .ps-ctrl select { padding:5px 8px; background:var(--surface); border:1px solid var(--border); border-radius:6px; color:var(--text); font-family:inherit; font-size:0.72rem; outline:none; }
    .th-sort { background:none; border:0; padding:0; margin:0; font:inherit; color:inherit; text-transform:inherit; letter-spacing:inherit; cursor:pointer; display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
    .th-sort:hover, .th-sort.on { color:var(--accent); }
    .th-sort .sort-ind { font-size:0.7em; }
    :root[data-theme="light"] th { background:var(--surface2); }

    /* ── Pagination ───────────────────────────────────────── */
    .pager { display:flex; align-items:center; justify-content:center; gap:8px; margin-top:16px; padding:12px 0; flex-wrap:wrap; }
    .pager-info { font-size:0.65rem; color:var(--muted); font-weight:600; }

    /* ── Mobile ───────────────────────────────────────────── */
    @media (max-width:768px) {
      .page { padding:16px 12px 40px; }
      .tbl-wrap { border-radius:8px; overflow-x:auto; }
      table { min-width:780px; }
      /* Phone: 44px tap targets; inputs at 16px so iOS doesn't zoom. */
      .chip, .btn, .ps-ctrl select, .search-inp { min-height:44px; }
      .search-inp, .ps-ctrl select { font-size:16px; }
      .search-inp { flex:1 1 100%; }
      .th-sort { min-height:44px; }
    }
  </style>
</head>
<body>
${embed ? '<style>.main-content{margin-left:0 !important;} .top-bar{display:none !important;}</style>' : ''}
<div class="app-shell">
${embed ? '' : buildSidebar('tradeLogs', false)}
<div class="main-content">

<div class="top-bar">
  <div>
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href="/" class="bc-link">⌂ Dashboard</a>
      <span class="bc-sep">›</span>
      <a href="/settings" class="bc-link">⚙ Settings</a>
      <span class="bc-sep">›</span>
      <span class="bc-current">🔐 Login Logs</span>
    </nav>
    <div class="top-bar-title">🔐 Login Attempts</div>
    <div class="top-bar-meta">Failed tries and demo (read-only) sign-ins — IP, password, location, browser</div>
  </div>
  <div class="top-bar-right">
    <span class="top-bar-badge" id="topBadge">● 0</span>
  </div>
</div>

<div class="page">
  <div class="toolbar">
    <div class="chips">
      <button class="chip on" id="chip-all"    onclick="setType('all')">All <span class="n" id="cnt-all">0</span></button>
      <button class="chip"    id="chip-failed" onclick="setType('failed')">❌ Failed <span class="n" id="cnt-failed">0</span></button>
      <button class="chip"    id="chip-demo"   onclick="setType('demo')">👁 Demo <span class="n" id="cnt-demo">0</span></button>
    </div>
    <span class="badge-count" id="totalBadge"><span class="num">0</span>&nbsp;shown</span>
    <button class="btn btn-danger" onclick="resetLogs()">🗑 Reset Logs</button>
  </div>
  <div class="toolbar">
    <input id="searchInp" class="search-inp" type="text" inputmode="search" placeholder="Search IP, password, location, browser, date" aria-label="Search login logs" oninput="onSearchInput()"/>
    <div class="ps-ctrl">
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

  <div class="tbl-wrap">
    <table data-own-pager>
      <thead><tr id="logHead">
        <th>#</th>
        <th>Time</th>
        <th>Result</th>
        <th>IP Address</th>
        <th>Password Tried</th>
        <th>Location</th>
        <th>Browser / User Agent</th>
      </tr></thead>
      <tbody id="logBody">
        <tr><td colspan="7" class="empty-state"><span class="icon">⏳</span>Loading…</td></tr>
      </tbody>
    </table>
  </div>

  <div class="pager" id="pager"></div>
</div>

</div>
</div>

<script>
${modalJS()}

var currentPage = 1;
var currentType = 'all';
// Rows per page: 5 / 10 / 25 / 100, or 'all'. Paging, search and sort all run
// on the server; the browser only ever holds the rows it is showing.
var PAGE_SIZES = ['5', '10', '25', '100', 'all'];
var PER_PAGE = (function() {
  try { var v = localStorage.getItem('loginLogs_pageSize'); if (PAGE_SIZES.indexOf(v) !== -1) return v; } catch (_) {}
  return '5';
})();
var currentQ = '';
var sortState = { key: 'time', dir: 'desc' };
var SORT_COLS = [
  [null, '#'], ['time', 'Time'], ['result', 'Result'], ['ip', 'IP Address'],
  ['password', 'Password Tried'], ['location', 'Location'], ['ua', 'Browser / User Agent']
];
var _searchTimer = null;

function renderHead() {
  document.getElementById('logHead').innerHTML = SORT_COLS.map(function(c) {
    if (!c[0]) return '<th>' + c[1] + '</th>';
    var on = sortState.key === c[0];
    return '<th aria-sort="' + (on ? (sortState.dir === 'asc' ? 'ascending' : 'descending') : 'none') + '">' +
      '<button type="button" class="th-sort' + (on ? ' on' : '') + '" onclick="setSort(\\'' + c[0] + '\\')" title="Sort by ' + c[1] + '">' +
      c[1] + '<span class="sort-ind">' + (on ? (sortState.dir === 'asc' ? '▲' : '▼') : '') + '</span></button></th>';
  }).join('');
}

function setSort(key) {
  if (sortState.key === key) sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
  else sortState = { key: key, dir: key === 'time' ? 'desc' : 'asc' };
  renderHead();
  fetchLogs(1);
}

function onSearchInput() {
  clearTimeout(_searchTimer);
  _searchTimer = setTimeout(function() {
    currentQ = (document.getElementById('searchInp').value || '').trim();
    fetchLogs(1);
  }, 250);
}

function onPageSizeChange() {
  var v = document.getElementById('pageSizeSelect').value;
  PER_PAGE = PAGE_SIZES.indexOf(v) !== -1 ? v : '5';
  try { localStorage.setItem('loginLogs_pageSize', PER_PAGE); } catch (_) {}
  fetchLogs(1);
}

function setType(t) {
  currentType = t;
  ['all','failed','demo'].forEach(function(k) {
    document.getElementById('chip-' + k).classList.toggle('on', k === t);
  });
  fetchLogs(1);
}

var _fetchSeq = 0;
function fetchLogs(page) {
  var seq = ++_fetchSeq; // drop out-of-order responses while typing
  var url = '/login-logs/data?type=' + currentType + '&page=' + page + '&pageSize=' + PER_PAGE +
    '&sort=' + sortState.key + '&dir=' + sortState.dir + (currentQ ? '&q=' + encodeURIComponent(currentQ) : '');
  fetch(url, { cache: 'no-store' })
    .then(function(r) { return r.json(); })
    .then(function(d) {
      if (seq !== _fetchSeq) return;
      renderTable(d);
      renderPager(d);
      currentPage = d.page;
      var c = d.counts || { all: d.total, failed: d.total, demo: 0 };
      document.getElementById('cnt-all').textContent    = c.all;
      document.getElementById('cnt-failed').textContent = c.failed;
      document.getElementById('cnt-demo').textContent   = c.demo;
      document.getElementById('topBadge').textContent = '● ' + c.all;
    })
    .catch(function(e) { console.error(e); });
}

function renderTable(d) {
  var numEl = document.querySelector('#totalBadge .num');
  if (numEl) numEl.textContent = d.total;
  var tbody = document.getElementById('logBody');
  if (!d.logs.length) {
    var msg = d.q                 ? 'No login attempts match “' + esc(d.q) + '”.'
            : d.type === 'demo'   ? 'No demo logins recorded.'
            : d.type === 'failed' ? 'No failed login attempts recorded.'
            :                       'No login attempts recorded.';
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state"><span class="icon">✅</span>' + msg + '</td></tr>';
    return;
  }
  tbody.innerHTML = d.logs.map(function(l, i) {
    var idx = (d.page - 1) * d.limit + i + 1;
    var isDemo = l.result === 'demo';
    var geoTag = l.geoSource === 'gps'
      ? '<span class="geo-tag geo-gps">GPS</span>'
      : (l.lat ? '<span class="geo-tag geo-ip">IP</span>' : '');
    var loc = l.lat && l.lon
      ? '<span class="loc">' + esc(String(l.lat)) + ', ' + esc(String(l.lon)) + (l.city ? ' (' + esc(l.city) + ')' : '') + geoTag + '</span>'
      : '<span class="loc-dash">—</span>';
    return '<tr>'
      + '<td class="idx">' + idx + '</td>'
      + '<td class="mono"><span class="time-main">' + esc(l.time || '') + '</span><br><span class="time-date">' + esc(l.date || '') + '</span></td>'
      + '<td>' + (isDemo ? '<span class="res res-demo">👁 Demo</span>' : '<span class="res res-failed">Failed</span>') + '</td>'
      + '<td class="mono">' + esc(l.ip || '—') + '</td>'
      + '<td class="mono ' + (isDemo ? 'pw-demo' : 'pw') + '">' + esc(l.password || '') + '</td>'
      + '<td>' + loc + '</td>'
      + '<td class="ua">' + esc(l.userAgent || '—') + '</td>'
      + '</tr>';
  }).join('');
}

function renderPager(d) {
  var el = document.getElementById('pager');
  if (!d.total) { el.innerHTML = ''; return; }
  var start = (d.page - 1) * d.limit + 1;
  var end = Math.min(d.page * d.limit, d.total);
  var info = '<span class="pager-info">' + start + '–' + end + ' of ' + d.total + '</span>';
  if (d.totalPages <= 1) { el.innerHTML = info; return; }
  var h = '<button class="btn btn-nav" onclick="go(' + (d.page-1) + ')"' + (d.page<=1?' disabled':'') + '>‹ Prev</button>';
  h += info + '<span class="pager-info">Page ' + d.page + ' / ' + d.totalPages + '</span>';
  h += '<button class="btn btn-nav" onclick="go(' + (d.page+1) + ')"' + (d.page>=d.totalPages?' disabled':'') + '>Next ›</button>';
  el.innerHTML = h;
}

function go(p) { if (p >= 1) fetchLogs(p); }

async function resetLogs() {
  var ok = await showDoubleConfirm({
    icon: '🧹',
    title: 'Clear login logs',
    message: 'Clear all login attempt logs?\\nThis cannot be undone.',
    confirmText: 'Clear',
    confirmClass: 'modal-btn-danger',
    secondConfirmText: 'Yes, clear all'
  });
  if (!ok) return;
  // Gated by API_SECRET: wiping the log erases the brute-force evidence.
  secretFetch('/login-logs/clear', { method: 'POST' })
    .then(function() { fetchLogs(1); });
}

function esc(s) { var d=document.createElement('div'); d.textContent=s; return d.innerHTML; }

document.getElementById('pageSizeSelect').value = PER_PAGE;
renderHead();
fetchLogs(1);
</script>
</body>
</html>`);
});

module.exports = router;
