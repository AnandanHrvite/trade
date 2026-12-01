/**
 * paperHistoryUI.js — shared builder for the per-strategy Paper Trade History page.
 *
 * The BB_RSI Paper history page is the canonical UI. This module reproduces that
 * exact layout (top-bar, summary stat cards, server-paginated Daily Data Files,
 * Day View, full Analytics + Loss Analysis panels, session cards, trade-detail
 * and JSONL-viewer modals) so every strategy renders an identical page.
 *
 * Two ways to use it:
 *   1. renderHistoryPage(cfg) — full page (used by ORB).
 *   2. dailyFilesSectionHTML() + dailyFilesClusterJS(prefix) — the
 *      server-side-paginated Daily Data Files cluster, used to patch the
 *      already-built BB_RSI/EMA_RSI_ST/PA pages in place.
 *
 * Server-side pagination: the per-strategy `/download/daily-files` endpoint
 * accepts `?page=&pageSize=` and returns one slice via dailyFilesPaginate().
 * The session cards are paged/filtered/sorted on the server too, through
 * /consolidation/data?table=history (historySessionsPage below).
 */

const {
  buildSidebar, sidebarCSS, modalCSS, modalJS,
  tableEnhancerCSS, tableEnhancerJS, faviconLink,
} = require("./sharedNav");
const {
  attachContractNotes, brokerForRoute,
  contractNoteModalHTML, contractNoteClientJS,
} = require("./contractNote");
const { resolveTheme } = require("./theme");
const { istDayFromAny } = require("./tradeUtils");

function inr(n) {
  return typeof n === "number"
    ? `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "—";
}
function pnlColor(n) { return (typeof n === "number" && n >= 0) ? "#10b981" : "#ef4444"; }

// ── Server-side pagination helper for the daily-files endpoint ───────────────
/**
 * @param {Array} allRows  full, already-sorted row list
 * @param {Object} query   req.query ({ page, pageSize })
 * @returns {{rows:Array,total:number,page:number,pageSize:number,totalPages:number}}
 * pageSize omitted or 0 → return all rows (used by the "All" rows option).
 */
function dailyFilesPaginate(allRows, query) {
  const rows = Array.isArray(allRows) ? allRows : [];
  const total = rows.length;
  let pageSize = (query && query.pageSize !== undefined) ? parseInt(query.pageSize, 10) : 0;
  if (!Number.isFinite(pageSize) || pageSize < 0) pageSize = 0;
  let page = (query && query.page !== undefined) ? parseInt(query.page, 10) : 1;
  if (!Number.isFinite(page) || page < 1) page = 1;

  if (pageSize === 0) {
    return { rows, total, page: 1, pageSize: 0, totalPages: 1 };
  }
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (page > totalPages) page = totalPages;
  const paged = rows.slice((page - 1) * pageSize, page * pageSize);
  return { rows: paged, total, page, pageSize, totalPages };
}

// ── Theme: activation script + light-mode overrides ─────────────────────────
// The Settings UI writes UI_THEME (dark|light|auto); resolveTheme() turns auto
// into a concrete dark/light for this render. This <script> flips the
// data-theme attribute so the :root[data-theme="light"] rules below (and the
// shared sidebar/top-bar rules in sidebarCSS) take effect.
function themeInitScript() {
  return `<script>(function(){ if ('${resolveTheme()}' === 'light') document.documentElement.setAttribute('data-theme', 'light'); })();</script>`;
}

// Light-mode overrides for the history page's own classes (sidebarCSS only
// themes the shell). Mirrors the EMA_RSI_ST history page's light rules so all five
// strategies look identical in either theme.
function historyLightCSS() {
  return `
    :root[data-theme="light"] body{background:#f4f6f9!important;color:#334155!important;}
    :root[data-theme="light"] .main-content{background:#f4f6f9!important;}
    :root[data-theme="light"] .section-title{color:#475569!important;}
    :root[data-theme="light"] .session-card{background:#fff!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .session-head{background:#f8fafc!important;border-bottom-color:#e0e4ea!important;}
    :root[data-theme="light"] .session-meta{color:#5c6b7f!important;}
    :root[data-theme="light"] .session-wl{color:#4b5769!important;}
    :root[data-theme="light"] .tbl th{color:#4b5769!important;background:#f1f5f9!important;border-bottom-color:#e0e4ea!important;}
    :root[data-theme="light"] .tbl td{border-color:#e0e4ea!important;color:#334155!important;}
    :root[data-theme="light"] .tbl tr:hover td{background:rgba(59,130,246,0.05)!important;}
    :root[data-theme="light"] .export-btn{background:#f8fafc!important;border-color:#e0e4ea!important;color:#4b5769!important;}
    :root[data-theme="light"] .export-btn:hover{border-color:#3b82f6!important;color:#2563eb!important;}
    :root[data-theme="light"] .copy-btn{background:#f8fafc!important;border-color:#e0e4ea!important;color:#2563eb!important;}
    :root[data-theme="light"] .copy-btn:hover{background:#eff6ff!important;border-color:#3b82f6!important;}
    :root[data-theme="light"] .dw-toggle{border-color:#e0e4ea!important;color:#2563eb!important;}
    :root[data-theme="light"] .dw-toggle:hover,:root[data-theme="light"] .dw-toggle.active{background:#eff6ff!important;border-color:#3b82f6!important;}
    :root[data-theme="light"] .ana-card{background:#fff!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .ana-card h3{color:#4b5769!important;}
    :root[data-theme="light"] .ana-mini{background:#fff!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .ana-mini h3{color:#4b5769!important;}
    :root[data-theme="light"] .ana-tbl th{color:#4b5769!important;border-bottom-color:#e0e4ea!important;background:#f1f5f9!important;}
    :root[data-theme="light"] .ana-tbl td{color:#334155!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .ana-tbl tr:hover{background:#f8fafc!important;}
    :root[data-theme="light"] .ana-stat-label{color:#4b5769!important;}
    :root[data-theme="light"] .tbar{background:#fff!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .tbar-label{color:#4b5769!important;}
    :root[data-theme="light"] .tbar-count{color:#5c6b7f!important;}
    :root[data-theme="light"] .sc{background:#fff!important;border-color:#e0e4ea!important;}
    :root[data-theme="light"] .sc-label{color:#4b5769!important;}
    :root[data-theme="light"] .sc-val{color:#1e293b!important;}
    :root[data-theme="light"] .sc-sub{color:#5c6b7f!important;}
    :root[data-theme="light"] .hs-bar select,:root[data-theme="light"] .hs-bar input,:root[data-theme="light"] .hs-pager select,:root[data-theme="light"] #dfPageSize,:root[data-theme="light"] #dwPageSize{background:#f8fafc!important;border-color:#e0e4ea!important;color:#334155!important;}
    :root[data-theme="light"] .hs-pager,:root[data-theme="light"] .hs-pager label{color:#4b5769!important;}
    :root[data-theme="light"] .hs-empty{background:#fff!important;border-color:#e0e4ea!important;color:#5c6b7f!important;}
    :root[data-theme="light"] .reset-btn{background:rgba(239,68,68,0.08)!important;color:#b91c1c!important;border-color:rgba(239,68,68,0.3)!important;}`;
}

// ── CSS (mirrors the BB_RSI history page <style> block) ───────────────────────
function historyCSS() {
  return `
    *{box-sizing:border-box;margin:0;padding:0;}
    body{font-family:'Inter',sans-serif;background:#040c18;color:#e0eaf8;overflow-x:hidden;}
    ${sidebarCSS()}
    ${modalCSS()}
    ${tableEnhancerCSS()}
    .session-card{background:#07111f;border:0.5px solid #0e1e36;border-radius:12px;overflow:hidden;margin-bottom:18px;}
    .session-head{padding:16px 20px;display:flex;align-items:center;justify-content:space-between;background:#040c18;border-bottom:0.5px solid #0e1e36;gap:12px;flex-wrap:wrap;cursor:pointer;transition:background 0.15s;}
    .session-head:hover{background:#060e1c;}
    .session-meta{font-size:0.62rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);margin-bottom:4px;}
    .session-pnl{font-size:1.5rem;font-weight:800;font-family:'IBM Plex Mono',monospace;text-align:right;}
    .session-wl{font-size:0.7rem;color:var(--muted-1,#8ba1c2);text-align:right;margin-top:2px;}
    .session-body{display:none;}
    .session-card.open .session-body{display:block;}
    .rtip{position:fixed;z-index:1000;pointer-events:none;background:#0a1628;border:0.5px solid #1e3a5f;border-radius:8px;padding:8px 10px;box-shadow:0 6px 20px rgba(0,0,0,0.45);font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:#c8d8f0;max-width:min(420px,calc(100vw - 16px));white-space:normal;word-break:break-word;}
    :root[data-theme="light"] .rtip{background:#fff!important;border-color:#e0e4ea!important;color:#334155!important;box-shadow:0 6px 20px rgba(0,0,0,0.12)!important;}
    .tbl{width:100%;border-collapse:collapse;font-family:'IBM Plex Mono',monospace;font-size:0.75rem;}
    .tbl th{padding:8px 14px;text-align:left;font-size:0.58rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);background:#04090f;border-bottom:0.5px solid #0e1e36;font-weight:600;}
    .tbl td{padding:8px 14px;border-top:0.5px solid #0e1e36;color:var(--muted-1,#8ba1c2);vertical-align:middle;}
    .tbl tr:hover td{background:rgba(59,130,246,0.03);}
    .badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:0.65rem;font-weight:700;}
    .badge-ce{background:rgba(16,185,129,0.12);color:#10b981;border:0.5px solid rgba(16,185,129,0.25);}
    .badge-pe{background:rgba(239,68,68,0.12);color:#ef4444;border:0.5px solid rgba(239,68,68,0.25);}
    .export-btn{background:#07111f;border:0.5px solid #0e1e36;color:var(--muted-1,#8ba1c2);padding:5px 12px;border-radius:6px;font-size:0.68rem;font-weight:600;cursor:pointer;font-family:inherit;transition:all 0.12s;}
    .export-btn:hover{border-color:#3b82f6;color:#60a5fa;}
    .reset-btn{background:#1a0508;border:0.5px solid #3b0a0a;color:#ef4444;padding:5px 12px;border-radius:6px;font-size:0.68rem;font-weight:600;cursor:pointer;font-family:inherit;transition:all 0.12s;}
    .reset-btn:hover{background:#2a0810;border-color:#ef4444;}
    .copy-btn{background:#0d1320;border:1px solid #1a2236;color:#4a9cf5;padding:4px 12px;border-radius:6px;font-size:0.68rem;cursor:pointer;font-family:inherit;transition:all 0.15s;white-space:nowrap;}
    .copy-btn:hover{background:#0a1e3d;border-color:#3b82f6;}
    .copy-btn.copied{background:#064e3b;border-color:#10b981;color:#34d399;}
    .dw-toggle{background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:#4a9cf5;font-size:0.85rem;transition:all 0.15s;}.dw-toggle:hover{border-color:#3b82f6;background:#0a1e3d;}.dw-toggle.active{background:#0a1e3d;border-color:#3b82f6;}
    .ana-panel{margin-bottom:16px;}
    .ana-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px;}
    @media(max-width:900px){.ana-row{grid-template-columns:1fr;}}
    .ana-card{background:#08091a;border:0.5px solid #0e1428;border-radius:8px;padding:14px 16px;position:relative;}
    .ana-card h3{font-size:0.6rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:10px;font-family:'IBM Plex Mono',monospace;}
    .ana-chart-wrap{position:relative;height:220px;}
    .ana-row3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:12px;}
    @media(max-width:900px){.ana-row3{grid-template-columns:1fr;}}
    .ana-mini{background:#08091a;border:0.5px solid #0e1428;border-radius:8px;padding:12px 14px;}
    .ana-mini h3{font-size:0.58rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:8px;font-family:'IBM Plex Mono',monospace;}
    .ana-tbl{width:100%;border-collapse:collapse;}
    .ana-tbl th{text-align:left;font-size:0.55rem;text-transform:uppercase;letter-spacing:0.8px;color:var(--muted-2,#6d85a8);padding:5px 8px;border-bottom:0.5px solid #0e1428;font-family:'IBM Plex Mono',monospace;}
    .ana-tbl td{padding:5px 8px;font-size:0.72rem;font-family:'IBM Plex Mono',monospace;color:var(--muted-1,#8ba1c2);border-bottom:0.5px solid #060a14;}
    .ana-tbl tr:hover{background:#060c1a;}
    .ana-stat{display:flex;align-items:baseline;gap:6px;margin-bottom:6px;}
    .ana-stat-val{font-size:1rem;font-weight:700;font-family:'IBM Plex Mono',monospace;}
    .ana-stat-label{font-size:0.62rem;color:var(--muted-2,#6d85a8);}
    .tbar{display:flex;align-items:center;gap:8px;padding:8px 12px;background:#07111f;border:0.5px solid #0e1e36;border-radius:8px;margin-bottom:10px;flex-wrap:wrap;}
    .tbar-label{font-size:0.6rem;text-transform:uppercase;letter-spacing:1.5px;color:var(--muted-2,#6d85a8);font-weight:700;font-family:'IBM Plex Mono',monospace;}
    .tbar-count{font-size:0.68rem;color:var(--muted-1,#8ba1c2);}
    .hs-bar select,.hs-bar input{background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.7rem;font-family:'IBM Plex Mono',monospace;outline:none;min-height:30px;max-width:100%;}
    .hs-bar input[type=search]{flex:1 1 160px;min-width:0;}
    .hs-bar select:focus,.hs-bar input:focus{border-color:#3b82f6;}
    .hs-pager{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:4px 0 18px;font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:var(--muted-1,#8ba1c2);}
    .hs-pager label{font-size:0.55rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);}
    .hs-pager select{background:#04090f;border:0.5px solid #0e1e36;color:#e0eaf8;padding:3px 6px;border-radius:5px;font-family:inherit;font-size:0.66rem;outline:none;cursor:pointer;}
    .hs-pager .copy-btn{padding:3px 8px;min-width:30px;}
    .hs-pager .copy-btn:disabled,#dfPager .copy-btn:disabled,#dwPager .copy-btn:disabled{opacity:0.35;cursor:not-allowed;}
    #hsList{transition:opacity 0.12s;}
    .hs-empty{padding:18px;text-align:center;font-size:0.8rem;color:var(--muted-1,#8ba1c2);background:#07111f;border:0.5px solid #0e1e36;border-radius:12px;margin-bottom:12px;}
    @media print {
      .sidebar, .hamburger, .sidebar-overlay, .top-bar, .export-btn, .reset-btn, .copy-btn, .dw-toggle, .ana-panel, #dayWiseWrap, .tbar { display: none !important; }
      .main-content { margin-left: 0 !important; }
      body { background: #fff !important; color: #000 !important; }
      .session-card { background: #fff !important; border: 1px solid #ccc !important; break-inside: avoid; }
      .tbl td, .tbl th { color: #000 !important; border-color: #ddd !important; }
    }
    @media(max-width:768px){
      .sidebar{transform:translateX(-100%);}
      .main-content{margin-left:0;}
      .tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;}
      .tbl{min-width:700px;}
      .tbl td,.tbl th{padding:6px 8px;font-size:0.68rem;}
      .top-bar{padding:7px 10px 7px 48px;}
      .top-bar-meta{display:none;}
      .stat-grid{grid-template-columns:1fr 1fr;}
      .top-bar-right{gap:4px;}
      .export-btn,.reset-btn{padding:4px 8px;font-size:0.62rem;}
      .hs-bar select,.hs-bar input,.hs-bar .dw-toggle,.hs-pager select,#dfPageSize,#dwPageSize{min-height:44px;font-size:0.8rem;}
      .hs-bar select{flex:1 1 120px;}
      .hs-bar input[type=date]{flex:1 1 140px;}
      .hs-bar input[type=search]{flex:1 1 100%;}
      .hs-pager .copy-btn,#dfPager .copy-btn,#dwPager .copy-btn{min-width:44px;min-height:44px;font-size:0.9rem;}
    }`;
}

// ── Daily Data Files section (server-side paginated) ─────────────────────────
function dailyFilesSectionHTML() {
  return `
    <div id="dailyFilesWrap" style="margin-bottom:16px;">
      <div class="tbar">
        <span class="tbar-label">📁 Daily Data Files</span>
        <span class="tbar-count" id="dailyFilesCnt"></span>
        <button class="dw-toggle" onclick="toggleDailyFiles()" id="dailyFilesToggle" style="margin-left:auto;">Show</button>
      </div>
      <div id="dailyFilesBody" style="overflow-x:auto;display:none;">
        <table id="dailyFilesTbl" class="tbl" data-own-pager style="width:100%;"><thead><tr>
          <th>Date (IST)</th><th>Skip JSONL</th><th>Trade JSONL</th><th>Actions</th>
        </tr></thead><tbody id="dailyFilesRows"><tr><td colspan="4" style="text-align:center;color:var(--muted-1,#8ba1c2);padding:12px;">Loading…</td></tr></tbody></table>
        <div id="dfPager" style="display:flex;align-items:center;gap:6px;margin-top:8px;flex-wrap:wrap;font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:var(--muted-1,#8ba1c2);">
          <label style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);">Rows</label>
          <select id="dfPageSize" style="background:#04090f;border:0.5px solid #0e1e36;color:#e0eaf8;padding:3px 6px;border-radius:5px;font-family:inherit;font-size:0.66rem;outline:none;cursor:pointer;">
            <option value="5" selected>5</option><option value="10">10</option><option value="25">25</option><option value="100">100</option><option value="0">All</option>
          </select>
          <span id="dfPagerInfo" style="margin:0 4px;"></span>
          <button class="copy-btn" id="dfFirst" style="padding:3px 8px;min-width:26px;" title="First">«</button>
          <button class="copy-btn" id="dfPrev"  style="padding:3px 8px;min-width:26px;" title="Prev">‹</button>
          <button class="copy-btn" id="dfNext"  style="padding:3px 8px;min-width:26px;" title="Next">›</button>
          <button class="copy-btn" id="dfLast"  style="padding:3px 8px;min-width:26px;" title="Last">»</button>
        </div>
      </div>
    </div>`;
}

// ── Daily Data Files + JSONL-viewer client runtime (server-side paginated) ───
// `allowDelete` is opt-in per strategy: the Delete button only appears for
// routes that expose POST {prefix}/daily-files/:date. Without the endpoint the
// button would 404, so it stays hidden rather than shipping to every strategy.
function dailyFilesClusterJS(routePrefix, allowDelete) {
  return `
// ── Daily Data Files (skip + trade JSONL, server-side paginated) ─────────────
var _DF_PREFIX = '${routePrefix}';
var _DF_CAN_DELETE = ${allowDelete ? 'true' : 'false'};
var _dfPage = 1, _dfPageSize = 5;
function _dfFmtBytes(n){ if (!n) return '—'; if (n<1024) return n+' B'; if (n<1048576) return (n/1024).toFixed(1)+' KB'; return (n/1048576).toFixed(2)+' MB'; }
async function loadDailyFiles(){
  var tbody = document.getElementById('dailyFilesRows');
  try {
    var res = await fetch(_DF_PREFIX + '/download/daily-files?page=' + _dfPage + '&pageSize=' + _dfPageSize, { cache: 'no-store' });
    var d = await res.json();
    var rows = d.rows || [];
    document.getElementById('dailyFilesCnt').textContent = (d.total||0) + ' day' + ((d.total===1)?'':'s');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--muted-1,#8ba1c2);padding:12px;">No daily files yet — they\\'ll appear after the next paper session runs.</td></tr>';
    } else {
      tbody.innerHTML = rows.map(function(r){
        var sCell = r.skipsSize ? _dfFmtBytes(r.skipsSize) : '<span style="color:var(--muted-1,#8ba1c2);">—</span>';
        var tCell = r.tradesSize ? _dfFmtBytes(r.tradesSize) : '<span style="color:var(--muted-1,#8ba1c2);">—</span>';
        var btns  = '';
        if (r.skipsSize)  btns += '<button class="export-btn" style="margin-right:4px;" onclick="viewJsonl(\\'skips\\',\\''+r.date+'\\')" title="View skip JSONL for '+r.date+'">👁 Skips</button>';
        if (r.tradesSize) btns += '<button class="export-btn" style="margin-right:4px;" onclick="viewJsonl(\\'trades\\',\\''+r.date+'\\')" title="View trade JSONL for '+r.date+'">👁 Trades</button>';
        if (r.tradesSize) btns += '<button class="export-btn" style="background:rgba(16,185,129,0.08);color:#10b981;border-color:rgba(16,185,129,0.3);" onclick="restoreSession(\\''+r.date+'\\')" title="Rebuild session from JSONL — recovers deleted/missing trades">♻ Restore</button>';
        if (_DF_CAN_DELETE && (r.tradesSize || r.skipsSize)) btns += '<button class="export-btn" style="margin-left:4px;background:rgba(233,69,96,0.08);color:#e94560;border-color:rgba(233,69,96,0.3);" onclick="deleteDailyFiles(\\''+r.date+'\\')" title="Delete the raw JSONL file(s) for '+r.date+' — cannot be undone">🗑 Delete</button>';
        if (!btns) btns = '<span style="color:var(--muted-1,#8ba1c2);">—</span>';
        return '<tr><td>'+r.date+'</td><td>'+sCell+'</td><td>'+tCell+'</td><td>'+btns+'</td></tr>';
      }).join('');
    }
    _dfRenderPager(d);
  } catch(e) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#e94560;padding:12px;">Failed to load: '+(e&&e.message||e)+'</td></tr>';
  }
}
function _dfRenderPager(d){
  var ps = _dfPageSize, total = d.total||0, totalPages = d.totalPages||1, page = d.page||1;
  _dfPage = page;
  var info = document.getElementById('dfPagerInfo');
  if (info){
    if (!total) info.textContent = '0 of 0';
    else if (ps === 0) info.textContent = 'All ' + total;
    else { var s=(page-1)*ps+1, e=Math.min(total,page*ps); info.textContent = s+'–'+e+' of '+total+' · pg '+page+'/'+totalPages; }
  }
  var f=document.getElementById('dfFirst'), p=document.getElementById('dfPrev'), n=document.getElementById('dfNext'), l=document.getElementById('dfLast');
  if (f) f.disabled = page<=1;
  if (p) p.disabled = page<=1;
  if (n) n.disabled = page>=totalPages;
  if (l) l.disabled = page>=totalPages;
}
(function wireDfPager(){
  var ps=document.getElementById('dfPageSize');
  if(ps) ps.addEventListener('change', function(e){ _dfPageSize = parseInt(e.target.value,10)||0; _dfPage = 1; loadDailyFiles(); });
  var b;
  b=document.getElementById('dfFirst'); if(b) b.addEventListener('click', function(){ if(_dfPage>1){ _dfPage=1; loadDailyFiles(); } });
  b=document.getElementById('dfPrev');  if(b) b.addEventListener('click', function(){ if(_dfPage>1){ _dfPage--; loadDailyFiles(); } });
  b=document.getElementById('dfNext');  if(b) b.addEventListener('click', function(){ _dfPage++; loadDailyFiles(); });
  b=document.getElementById('dfLast');  if(b) b.addEventListener('click', function(){ _dfPage=999999; loadDailyFiles(); });
})();
function toggleDailyFiles(){
  var b = document.getElementById('dailyFilesBody');
  var t = document.getElementById('dailyFilesToggle');
  if (b.style.display === 'none') { b.style.display = ''; t.textContent = 'Hide'; } else { b.style.display = 'none'; t.textContent = 'Show'; }
}
async function restoreSession(date){
  var ok = await showConfirm({
    icon: '🔄',
    title: 'Rebuild session',
    message: 'Rebuild session for '+date+' from daily JSONL?\\nThis will add any trades found there that are not already in a session.',
    confirmText: 'Rebuild'
  });
  if (!ok) return;
  try {
    var res = await fetch(_DF_PREFIX + '/restore-session/'+date, { method: 'POST', cache: 'no-store' });
    var d = await res.json();
    if (!d.success) { showAlert({icon:'⚠️',title:'Restore failed',message:d.error||'Unknown error',btnClass:'modal-btn-danger'}); return; }
    if (d.restored === 0) { showAlert({icon:'ℹ️',title:'Nothing to restore',message:d.message||'Nothing to restore',btnClass:'modal-btn-primary'}); return; }
    await showAlert({icon:'✅',title:'Restored',message:'Restored ' + d.restored + ' trade(s) — PnL ₹' + (d.sessionPnl || 0),btnClass:'modal-btn-success'});
    location.reload();
  } catch(e) { showAlert({icon:'⚠️',title:'Restore error',message:(e && e.message) || String(e),btnClass:'modal-btn-danger'}); }
}
async function deleteDailyFiles(date){
  var ok = await showConfirm({
    icon: '⚠️',
    title: 'Delete daily files',
    message: 'Delete the trade + skip JSONL file(s) for '+date+'?\\nThis is the raw log Restore rebuilds from — once deleted that day cannot be recovered.',
    confirmText: 'Delete',
    confirmClass: 'modal-btn-danger'
  });
  if (!ok) return;
  try {
    var res = await fetch(_DF_PREFIX + '/daily-files/'+date, { method: 'POST', cache: 'no-store' });
    var d = await res.json();
    if (!d.success) { showAlert({icon:'⚠️',title:'Delete failed',message:d.error||'Unknown error',btnClass:'modal-btn-danger'}); return; }
    loadDailyFiles();
  } catch(e) { showAlert({icon:'⚠️',title:'Delete error',message:(e && e.message) || String(e),btnClass:'modal-btn-danger'}); }
}
loadDailyFiles();

// ── JSONL Table Viewer (modal) ────────────────────────────────────────────
var _JSONL_CURRENT_TEXT = '';
function _jsonlEsc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function _renderJsonlTable(text){
  var lines = text.split(/\\r?\\n/).filter(function(l){ return l.trim(); });
  if (!lines.length) return { html: '<div style="padding:16px;color:var(--muted-1,#8ba1c2);text-align:center;">No data</div>', rows: 0, cols: 0 };
  var rows = [];
  var keys = [];
  var seen = {};
  for (var i=0; i<lines.length; i++){
    try {
      var o = JSON.parse(lines[i]);
      rows.push(o);
      for (var k in o) { if (!seen[k]) { seen[k] = 1; keys.push(k); } }
    } catch(_){ }
  }
  var html = '<div style="overflow:auto;max-height:72vh;border:1px solid #1a2236;border-radius:8px;"><table class="tbl" style="width:100%;font-size:0.68rem;font-family:\\'IBM Plex Mono\\',monospace;">';
  html += '<thead style="position:sticky;top:0;background:#07111f;z-index:1;"><tr>';
  html += '<th style="padding:6px 8px;color:var(--muted-1,#8ba1c2);">#</th>';
  for (var j=0; j<keys.length; j++) html += '<th style="padding:6px 8px;color:#4a9cf5;white-space:nowrap;">' + _jsonlEsc(keys[j]) + '</th>';
  html += '</tr></thead><tbody>';
  for (var r=0; r<rows.length; r++){
    html += '<tr>';
    html += '<td style="padding:4px 8px;color:var(--muted-2,#6d85a8);">' + (r+1) + '</td>';
    for (var c=0; c<keys.length; c++){
      var v = rows[r][keys[c]];
      var disp = (v==null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v)));
      html += '<td style="padding:4px 8px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + _jsonlEsc(disp) + '">' + _jsonlEsc(disp) + '</td>';
    }
    html += '</tr>';
  }
  html += '</tbody></table></div>';
  return { html: html, rows: rows.length, cols: keys.length };
}
async function viewJsonl(type, date){
  var modal = document.getElementById('jsonlModal');
  var body  = document.getElementById('jsonlm-body');
  var title = document.getElementById('jsonlm-title');
  var meta  = document.getElementById('jsonlm-meta');
  title.textContent = (type === 'skips' ? 'Skip' : 'Trade') + ' JSONL — ' + date;
  meta.textContent = 'Loading…';
  body.innerHTML = '<div style="padding:24px;color:var(--muted-1,#8ba1c2);text-align:center;">Loading…</div>';
  _JSONL_CURRENT_TEXT = '';
  modal.style.display = 'flex';
  try {
    var res = await fetch(_DF_PREFIX + '/view/' + type + '/' + date, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var text = await res.text();
    _JSONL_CURRENT_TEXT = text;
    var rendered = _renderJsonlTable(text);
    body.innerHTML = rendered.html;
    meta.textContent = rendered.rows + ' row' + (rendered.rows===1?'':'s') + ' · ' + rendered.cols + ' column' + (rendered.cols===1?'':'s');
  } catch(e) {
    meta.textContent = '';
    body.innerHTML = '<div style="padding:16px;color:#e94560;text-align:center;">Failed to load: ' + _jsonlEsc(e && e.message || e) + '</div>';
  }
}
function copyJsonlViewed(btn){
  if (!_JSONL_CURRENT_TEXT) { showAlert({icon:'\\u26a0\\ufe0f',title:'No Data',message:'Nothing to copy yet',btnClass:'modal-btn-primary'}); return; }
  doCopy(_JSONL_CURRENT_TEXT, btn, 'JSONL');
}
if (document.getElementById('jsonlModal')) {
  document.getElementById('jsonlModal').addEventListener('click', function(e){ if (e.target === this) this.style.display = 'none'; });
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') { var m = document.getElementById('jsonlModal'); if (m && m.style.display !== 'none') m.style.display = 'none'; } });
}
if (typeof doCopy === 'undefined') {
  window.doCopy = function(text,btn,label){
    var orig='\\ud83d\\udccb Copy '+label;
    function onOk(){ btn.classList.add('copied');btn.textContent='\\u2705 Copied!'; setTimeout(function(){ btn.classList.remove('copied');btn.textContent=orig; },2000); }
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(onOk).catch(function(){
        var ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
        document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);onOk();
      });
    } else {
      var ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
      document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);onOk();
    }
  };
}`;
}

// ── JSONL viewer modal markup ────────────────────────────────────────────────
function jsonlModalHTML() {
  return `
<div id="jsonlModal" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.8);backdrop-filter:blur(3px);align-items:center;justify-content:center;padding:16px;">
  <div style="background:#0d1320;border:1px solid #1d3b6e;border-radius:16px;padding:18px 20px;max-width:1400px;width:100%;max-height:92vh;display:flex;flex-direction:column;box-shadow:0 24px 80px rgba(0,0,0,0.9);">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;flex-wrap:wrap;">
      <div>
        <span id="jsonlm-title" style="color:#e0eaf8;font-size:0.85rem;font-weight:600;"></span>
        <span id="jsonlm-meta" style="color:var(--muted-1,#8ba1c2);font-size:0.65rem;margin-left:8px;"></span>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="copy-btn" onclick="copyJsonlViewed(this)" id="jsonlm-copy">📋 Copy</button>
        <button onclick="document.getElementById('jsonlModal').style.display='none';" style="background:none;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);font-size:0.75rem;cursor:pointer;padding:4px 12px;border-radius:6px;font-family:inherit;" onmouseover="this.style.color='#ef4444';this.style.borderColor='#ef4444'" onmouseout="this.style.color='#8ba1c2';this.style.borderColor='#1a2236'">Close</button>
      </div>
    </div>
    <div id="jsonlm-body" style="flex:1;overflow:auto;"></div>
  </div>
</div>`;
}

// ── Trade-detail modal markup ────────────────────────────────────────────────
function tradeModalHTML(modalLabel) {
  return `
<div id="histModal" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.8);backdrop-filter:blur(3px);align-items:center;justify-content:center;padding:16px;">
  <div style="background:#0d1320;border:1px solid #1d3b6e;border-radius:16px;padding:24px 28px;max-width:720px;width:100%;max-height:90vh;overflow-y:auto;box-shadow:0 24px 80px rgba(0,0,0,0.9);position:relative;">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;">
      <div>
        <span id="histm-badge" style="font-size:0.62rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;padding:4px 10px;border-radius:6px;"></span>
        <span style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-left:10px;">${modalLabel} — Trade Details</span>
      </div>
      <button onclick="document.getElementById('histModal').style.display='none';" style="background:none;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);font-size:1rem;cursor:pointer;padding:4px 10px;border-radius:6px;font-family:inherit;" onmouseover="this.style.color='#ef4444';this.style.borderColor='#ef4444'" onmouseout="this.style.color='#8ba1c2';this.style.borderColor='#1a2236'">Close</button>
    </div>
    <div id="histm-body"></div>
  </div>
</div>`;
}

// ── Day View + Analytics section markup ──────────────────────────────────────
function dayViewSectionHTML() {
  return `
    <div id="dayWiseWrap" style="display:none;margin-bottom:16px;">
      <div class="tbar">
        <span class="tbar-label">Day View</span>
        <span class="tbar-count" id="dayCntLabel"></span>
        <button class="copy-btn" onclick="copyDayView(this)" style="margin-left:auto;">📋 Copy Day View</button>
      </div>
      <div style="overflow-x:auto;">
        <table class="tbl" data-own-pager>
          <thead><tr>
            <th>Date</th><th>Trades</th><th>Wins</th><th>Losses</th><th>PnL</th><th>Cumulative PnL</th>
          </tr></thead>
          <tbody id="dayBody"></tbody>
        </table>
      </div>
      <div id="dwPager" style="display:flex;align-items:center;gap:6px;margin-top:8px;flex-wrap:wrap;font-family:'IBM Plex Mono',monospace;font-size:0.66rem;color:var(--muted-1,#8ba1c2);">
        <label style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);">Rows</label>
        <select id="dwPageSize" style="background:#04090f;border:0.5px solid #0e1e36;color:#e0eaf8;padding:3px 6px;border-radius:5px;font-family:inherit;font-size:0.66rem;outline:none;cursor:pointer;">
          <option value="5" selected>5</option><option value="10">10</option><option value="25">25</option><option value="100">100</option><option value="0">All</option>
        </select>
        <span id="dwPagerInfo" style="margin:0 4px;"></span>
        <button class="copy-btn" id="dwFirst" style="padding:3px 8px;min-width:26px;" title="First">«</button>
        <button class="copy-btn" id="dwPrev"  style="padding:3px 8px;min-width:26px;" title="Prev">‹</button>
        <button class="copy-btn" id="dwNext"  style="padding:3px 8px;min-width:26px;" title="Next">›</button>
        <button class="copy-btn" id="dwLast"  style="padding:3px 8px;min-width:26px;" title="Last">»</button>
      </div>
    </div>`;
}

function analyticsSectionHTML(extraTopHTML) {
  return `
    <div id="anaWrap" style="display:none;margin-bottom:16px;" class="ana-panel">
      ${extraTopHTML || ""}
      <div class="ana-row">
        <div class="ana-card"><h3>📈 Equity Curve</h3><div class="ana-chart-wrap"><canvas id="anaEquity"></canvas></div></div>
        <div class="ana-card"><h3>📊 Monthly P&L</h3><div class="ana-chart-wrap"><canvas id="anaMonthly"></canvas></div></div>
      </div>
      <div class="ana-row">
        <div class="ana-card"><h3>📉 Drawdown</h3><div class="ana-chart-wrap"><canvas id="anaDrawdown"></canvas></div></div>
        <div class="ana-card"><h3>⏰ Hourly Performance</h3><div class="ana-chart-wrap"><canvas id="anaHourly"></canvas></div></div>
      </div>
      <div class="ana-row3">
        <div class="ana-mini"><h3>🔥 Win/Loss Streaks</h3><div id="anaStreaks"></div></div>
        <div class="ana-mini"><h3>📥 Entry Reason Breakdown</h3><div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Count</th><th>Wins</th><th>Losses</th><th>WR%</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaEntryBody"></tbody></table></div></div>
        <div class="ana-mini"><h3>🚪 Exit Reason Breakdown</h3><div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Count</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaExitBody"></tbody></table></div></div>
        <div class="ana-mini"><h3>📅 Day of Week</h3><div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Day</th><th>Trades</th><th>WR%</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaDowBody"></tbody></table></div></div>
      </div>
      <div style="border-top:0.5px solid #0e1428;margin:16px 0 12px;padding-top:12px;">
        <div style="font-size:0.6rem;text-transform:uppercase;letter-spacing:1.5px;color:#ef4444;font-weight:700;margin-bottom:12px;font-family:'IBM Plex Mono',monospace;">🔍 Loss Analysis</div>
      </div>
      <div class="ana-row">
        <div class="ana-card"><h3>📊 Loss Distribution</h3><div class="ana-chart-wrap"><canvas id="anaLossDist"></canvas></div></div>
        <div class="ana-card"><h3>🔀 CE vs PE Performance</h3><div class="ana-chart-wrap"><canvas id="anaSidePerf"></canvas></div></div>
      </div>
      <div class="ana-row3">
        <div class="ana-mini"><h3>💀 Top 10 Worst Trades</h3><div style="overflow-x:auto;max-height:280px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Side</th><th>P&L</th><th>Exit</th></tr></thead><tbody id="anaWorstBody"></tbody></table></div></div>
        <div class="ana-mini"><h3>🔥 Consecutive Loss Streaks</h3><div style="overflow-x:auto;max-height:280px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Start</th><th>Trades</th><th>Total Loss</th><th>Avg Loss</th></tr></thead><tbody id="anaLossStreakBody"></tbody></table></div></div>
        <div class="ana-mini"><h3>📊 Risk Metrics</h3><div id="anaRiskMetrics"></div></div>
      </div>
      <div class="ana-row3">
        <div class="ana-mini"><h3>📅 Worst Trading Days</h3><div style="overflow-x:auto;max-height:280px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Trades</th><th>Day P&L</th><th>Losses</th><th>Worst Trade</th></tr></thead><tbody id="anaWorstDayBody"></tbody></table></div></div>
        <div class="ana-mini"><h3>🚪 Loss by Exit Reason</h3><div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Loss Count</th><th>Total Loss</th><th>Avg Loss</th><th>% of Losses</th></tr></thead><tbody id="anaLossReasonBody"></tbody></table></div></div>
        <div class="ana-mini"><h3>⏰ Losing Hours</h3><div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Hour</th><th>Losses</th><th>Loss P&L</th><th>Avg Loss</th><th>Loss%</th></tr></thead><tbody id="anaLossHourBody"></tbody></table></div></div>
      </div>
      <div class="ana-row3">
        <div class="ana-mini" style="grid-column:1 / -1;"><h3>📆 Day-wise Loss</h3><div style="overflow-x:auto;max-height:320px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Trades</th><th>Losing Trades</th><th>Gross Loss</th><th>Day Net</th></tr></thead><tbody id="anaDayLossBody"></tbody></table></div></div>
      </div>
      <div class="ana-row3">
        <div class="ana-mini" style="grid-column:1 / -1;"><h3>🕯️ Losses by Candles Held</h3><div style="overflow-x:auto;max-height:320px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Side</th><th>Candles Held</th><th>Loss</th><th>Exit</th></tr></thead><tbody id="anaLossCandleBody"></tbody></table></div></div>
      </div>
    </div>`;
}

// ── Trade-detail modal + Day View + Analytics client runtime ─────────────────
function tradeModalJS() {
  return `
function histFmt(n){ return (n != null && n !== 0 && n !== '') ? '\\u20b9' + Number(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '\\u2014'; }
function histCell(label, val, color, sub){
  return '<div style="background:#060910;border:1px solid #1a2236;border-radius:8px;padding:11px 13px;">'
    + '<div style="font-size:0.52rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:5px;">' + label + '</div>'
    + '<div style="font-size:0.9rem;font-weight:700;color:' + (color||'#e0eaf8') + ';font-family:monospace;line-height:1.3;word-break:break-word;">' + (val||'\\u2014') + '</div>'
    + (sub ? '<div style="font-size:0.62rem;color:var(--muted-1,#8ba1c2);margin-top:3px;">' + sub + '</div>' : '')
    + '</div>';
}
function showHistoryTradeModal(sessionIdx, tradeIdx){
  var session = ALL_SESSIONS_JSON[sessionIdx]; if (!session || !session.trades) return;
  var t = session.trades[tradeIdx]; if (!t) return;
  var eSpot = t.spotAtEntry || t.entryPrice || null;
  var xSpot = t.spotAtExit  || t.exitPrice  || null;
  var eSl   = t.stopLoss || t.initialStopLoss || null;
  var pc  = t.pnl == null ? '#c8d8f0' : t.pnl >= 0 ? '#10b981' : '#ef4444';
  var sc  = t.side === 'CE' ? '#10b981' : '#ef4444';
  var isFut = !!t.isFutures || t.instrument === 'NIFTY_FUTURES';
  var instLbl = isFut ? 'Futures' : 'Option';
  var optDiff = (t.optionEntryLtp != null && t.optionExitLtp != null) ? parseFloat((t.optionExitLtp - t.optionEntryLtp).toFixed(2)) : null;
  var dc  = optDiff == null ? '#c8d8f0' : optDiff >= 0 ? '#10b981' : '#ef4444';
  var pnlPts = (eSpot && xSpot && t.side) ? parseFloat(((t.side==='PE' ? eSpot - xSpot : xSpot - eSpot)).toFixed(2)) : null;
  var badge = document.getElementById('histm-badge');
  badge.textContent = isFut
    ? ((t.side === 'PE' ? 'SHORT' : 'LONG') + ' FUT')
    : ((t.side || '\\u2014') + (t.optionStrike ? ' \\u00b7 ' + t.optionStrike : '') + (t.optionType ? ' ' + t.optionType : ''));
  badge.style.background = t.side === 'CE' ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)';
  badge.style.color = sc;
  badge.style.border = '1px solid ' + (t.side === 'CE' ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)');

  var contractHtml = '<div style="background:#06100e;border:1px solid #0d3020;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#34d399;margin-bottom:8px;font-weight:700;">' + instLbl + ' Contract</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">'
    + histCell('Symbol', t.symbol || '\\u2014', '#c8d8f0')
    + (isFut ? '' : histCell('Strike', t.optionStrike || '\\u2014', '#e0eaf8'))
    + (isFut ? '' : histCell('Expiry', t.optionExpiry || '\\u2014', '#f59e0b'))
    + histCell(isFut ? 'Direction' : 'Option Type', isFut ? (t.side === 'PE' ? 'SHORT' : 'LONG') : (t.optionType || t.side || '\\u2014'), sc)
    + histCell('Qty', t.qty ? t.qty + ' qty' : '\\u2014', '#c8d8f0')
    + histCell('PnL Mode', t.pnlMode || 'spot-diff', '#8b8bf0')
    + '</div></div>';
  var entryHtml = '<div style="background:#060c18;border:1px solid #0d2040;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#60a5fa;margin-bottom:8px;font-weight:700;">Entry</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">'
    + histCell('Entry Time', t.entryTime || '\\u2014', '#c8d8f0')
    + histCell('NIFTY Spot @ Entry', histFmt(eSpot), '#e0eaf8')
    + (isFut ? '' : histCell('Option LTP @ Entry', histFmt(t.optionEntryLtp), '#60a5fa'))
    + histCell('Initial Stop Loss', histFmt(eSl), '#f59e0b', 'NIFTY spot SL level')
    + histCell('SL Distance', (eSl && eSpot) ? Math.abs(eSpot - eSl).toFixed(2) + ' pts' : '\\u2014', '#f59e0b')
    + histCell('Entry Signal', t.entryReason || '\\u2014', '#c8d8f0')
    + '</div></div>';
  var exitHtml = '<div style="background:#0c0608;border:1px solid #3a0d12;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#f87171;margin-bottom:8px;font-weight:700;">Exit</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">'
    + histCell('Exit Time', t.exitTime || '\\u2014', '#c8d8f0')
    + histCell('NIFTY Spot @ Exit', histFmt(xSpot), '#e0eaf8')
    + (isFut ? '' : histCell('Option LTP @ Exit', histFmt(t.optionExitLtp), '#60a5fa'))
    + histCell('NIFTY Move (pts)', pnlPts != null ? (pnlPts >= 0 ? '+' : '') + pnlPts + ' pts' : '\\u2014', pnlPts != null ? (pnlPts >= 0 ? '#10b981' : '#ef4444') : '#c8d8f0', t.side === 'PE' ? 'Entry-Exit (PE profits on fall)' : 'Exit-Entry (CE profits on rise)')
    + (isFut ? '' : histCell('Option Move (pts)', optDiff != null ? (optDiff >= 0 ? '\\u25b2 +' : '\\u25bc ') + optDiff + ' pts' : '\\u2014', dc))
    + histCell('Net PnL', t.pnl != null ? (t.pnl >= 0 ? '+' : '') + histFmt(t.pnl) : '\\u2014', pc, 'After STT + charges')
    + '</div></div>';
  var reasonHtml = '<div style="background:#060910;border:1px solid #1a2236;border-radius:10px;padding:12px 14px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:var(--muted-2,#6d85a8);margin-bottom:6px;font-weight:700;">Exit Reason</div>'
    + '<div style="font-size:0.82rem;color:#a0b8d0;line-height:1.6;font-family:monospace;word-break:break-word;">' + (t.exitReason || '\\u2014') + '</div>'
    + '</div>';
  document.getElementById('histm-body').innerHTML = contractHtml + entryHtml + exitHtml + reasonHtml;
  document.getElementById('histModal').style.display = 'flex';
}
if (document.getElementById('histModal')) {
  document.getElementById('histModal').addEventListener('click', function(e){ if (e.target === this) this.style.display = 'none'; });
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') { var m = document.getElementById('histModal'); if (m) m.style.display = 'none'; } });
}`;
}

/**
 * Shared helpers (fmt + copy) + Day View + full Analytics runtime.
 * @param {Object} opts { routePrefix, startCap }
 */
function dayViewAnalyticsJS(opts) {
  const routePrefix = opts.routePrefix;
  const startCap = opts.startCap;
  const filter = opts.filter || null; // { field, label } — enables applyHistoryFilter
  return `
async function confirmReset() {
  var ok = await showDoubleConfirm({
    icon: '🗑️',
    title: 'Reset All Paper History?',
    message: 'This will permanently delete all sessions, trades, and reset capital to ₹${Number(startCap).toLocaleString("en-IN")}. This cannot be undone.',
    confirmText: 'Yes, Reset Everything',
    confirmClass: 'modal-btn-danger',
    subject: 'ALL paper sessions, trades & capital',
    secondConfirmText: 'Yes, reset everything'
  });
  if (!ok) return;
  try {
    var r = await secretFetch('${routePrefix}/reset');
    if (!r) return;
    var d;
    try { d = await r.json(); } catch(_) { d = { success: false, error: 'Server error' }; }
    if (d.success) { window.location.reload(); }
    else { showAlert({icon:'⚠️',title:'Error',message:d.error||'Reset failed',btnClass:'modal-btn-primary'}); }
  } catch(e) { showAlert({icon:'⚠️',title:'Error',message:'Network error: ' + e.message,btnClass:'modal-btn-primary'}); }
}
async function deleteSession(idx, label) {
  var ok = await showDoubleConfirm({
    icon: '🗑️',
    title: 'Delete ' + label + '?',
    message: 'This will permanently delete this session and all its trades. Capital and P&L will be recalculated. This cannot be undone.',
    confirmText: 'Yes, Delete',
    confirmClass: 'modal-btn-danger',
    subject: label,
    secondConfirmText: 'Yes, delete session'
  });
  if (!ok) return;
  try {
    var r = await secretFetch('${routePrefix}/session/' + idx, { method: 'DELETE' });
    if (!r) return;
    var d;
    try { d = await r.json(); } catch(_) { d = { success: false, error: 'Server error' }; }
    if (d.success) { window.location.reload(); }
    else { showAlert({icon:'⚠️',title:'Error',message:d.error||'Delete failed',btnClass:'modal-btn-primary'}); }
  } catch(e) { showAlert({icon:'⚠️',title:'Error',message:'Network error: ' + e.message,btnClass:'modal-btn-primary'}); }
}
function copySessionLog(btn, idx) {
  var session = ALL_SESSIONS_JSON[idx];
  if (!session || !session.trades || !session.trades.length) {
    showAlert({icon:'⚠️',title:'No Data',message:'No trades in this session to copy',btnClass:'modal-btn-primary'});
    return;
  }
  var lines = ['Side\\tDate\\tEntry\\tEntry Time\\tExit\\tExit Time\\tSL\\tPnL\\tEntry Reason\\tExit Reason'];
  session.trades.forEach(function(t) {
    var eDate = t.entryTime ? t.entryTime.split(', ')[0] : '';
    var eTime = t.entryTime ? (t.entryTime.split(', ')[1]||'') : '';
    var xTime = t.exitTime ? (t.exitTime.split(', ')[1]||'') : '';
    lines.push((t.side||'')+'\\t'+eDate+'\\t'+(t.spotAtEntry||t.entryPrice||'')+'\\t'+eTime+'\\t'+(t.spotAtExit||t.exitPrice||'')+'\\t'+xTime+'\\t'+(t.stopLoss||'')+'\\t'+(t.pnl!=null?t.pnl.toFixed(2):'')+'\\t'+(t.entryReason||'')+'\\t'+(t.exitReason||''));
  });
  doCopy(lines.join('\\n'), btn, 'Trade Log');
}
function doCopy(text,btn,label){
  var orig='\\ud83d\\udccb Copy '+label;
  function onOk(){ btn.classList.add('copied');btn.textContent='\\u2705 Copied!'; setTimeout(function(){ btn.classList.remove('copied');btn.textContent=orig; },2000); }
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(onOk).catch(function(){
      var ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
      document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);onOk();
    });
  } else {
    var ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);onOk();
  }
}
function fmtAna(v){ return '\\u20b9'+Math.round(Math.abs(v)).toLocaleString('en-IN'); }
function fmtAnaSigned(v){ var n=v||0; var s=n>=0?'+':'-'; return s+'\\u20b9'+Math.round(Math.abs(n)).toLocaleString('en-IN'); }
function fmtAnaShort(v){ return Math.abs(v)>=1000 ? '\\u20b9'+Math.round(v/1000)+'k' : '\\u20b9'+Math.round(v); }
// ── AI-friendly export ──────────────────────────────────────────────────────
// One button, one clipboard payload: a self-describing Markdown report that an
// LLM can reason about with no follow-up prompting. Header explains what the
// data is, then aggregate stats, then a per-day table, then every trade as a
// full-fidelity record (all fields, so strategy-specific columns survive).
function _aiNum(v){ return (v==null||v==='') ? '' : (typeof v==='number' ? (Math.round(v*100)/100) : v); }
function _aiCell(v){
  if (v==null) return '';
  if (typeof v==='number') return String(Math.round(v*100)/100);
  var str;
  if (typeof v==='object') { try { str = JSON.stringify(v); } catch(_) { str = String(v); } }
  else str = String(v);
  // Newlines and pipes would break the Markdown table row, so neutralise both
  // on every value — stringified objects included.
  return str.replace(/[\\r\\n]+/g,' ').replace(/\\|/g,'\\\\|');
}
function buildAiBundle(){
  var trades = (typeof ACTIVE_TRADES !== 'undefined' && ACTIVE_TRADES) ? ACTIVE_TRADES : (ALL_TRADES_JSON||[]);
  var sessions = ALL_SESSIONS_JSON || [];
  var label = (typeof CN_STRAT_LABEL !== 'undefined') ? CN_STRAT_LABEL : 'Strategy';
  var startCap = ${Number(startCap) || 0};
  var scopeNote = ${JSON.stringify(filter ? "filtered subset" : "all sessions")};

  var wins = trades.filter(function(t){ return (t.pnl||0) > 0; });
  var losses = trades.filter(function(t){ return (t.pnl||0) < 0; });
  var net = trades.reduce(function(a,t){ return a + (t.pnl||0); }, 0);
  var grossWin = wins.reduce(function(a,t){ return a + (t.pnl||0); }, 0);
  var grossLoss = Math.abs(losses.reduce(function(a,t){ return a + (t.pnl||0); }, 0));
  var pf = grossLoss > 0 ? (grossWin/grossLoss) : null;
  var wr = trades.length ? (wins.length/trades.length*100) : 0;
  var avgWin = wins.length ? grossWin/wins.length : 0;
  var avgLoss = losses.length ? grossLoss/losses.length : 0;
  var expectancy = trades.length ? net/trades.length : 0;
  var best = trades.reduce(function(a,t){ return (a==null||(t.pnl||0)>(a.pnl||0))?t:a; }, null);
  var worst = trades.reduce(function(a,t){ return (a==null||(t.pnl||0)<(a.pnl||0))?t:a; }, null);

  // Per-day aggregation + equity curve / max drawdown on the daily series.
  var dayMap = Object.create(null), order = [];
  trades.forEach(function(t){
    var d = t.date || 'Unknown';
    if(!dayMap[d]){ dayMap[d] = {date:d,n:0,w:0,l:0,pnl:0}; order.push(d); }
    dayMap[d].n++; dayMap[d].pnl += (t.pnl||0);
    if((t.pnl||0) > 0) dayMap[d].w++; else if((t.pnl||0) < 0) dayMap[d].l++;
  });
  order.sort();
  var cum = 0, peak = 0, maxDD = 0, dayLines = [];
  order.forEach(function(d){
    var r = dayMap[d];
    cum += r.pnl;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
    dayLines.push('| ' + d + ' | ' + r.n + ' | ' + r.w + ' | ' + r.l + ' | ' + _aiNum(r.pnl) + ' | ' + _aiNum(cum) + ' |');
  });

  // Union of every field across all trades, so strategy-specific columns are kept.
  // Skip internal/derived fields that are noise for an LLM: _cn is the
  // contract-note cache the Report modal uses (a nested charges blob).
  // Object.create(null) so a trade field named "toString"/"constructor" is not
  // silently dropped by a truthy hit on the prototype chain.
  var SKIP = { _cn: 1 };
  var seen = Object.create(null), cols = [];
  trades.forEach(function(t){
    Object.keys(t||{}).forEach(function(k){
      if(!seen[k] && !Object.prototype.hasOwnProperty.call(SKIP, k)){ seen[k]=1; cols.push(k); }
    });
  });
  var preferred = ['date','side','entryTime','exitTime','entryPrice','exitPrice','spotAtEntry','spotAtExit','stopLoss','target','qty','lots','pnl','pnlPct','exitReason','entryReason'];
  cols.sort(function(a,b){
    var ia = preferred.indexOf(a), ib = preferred.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  var L = [];
  L.push('# ' + label + ' — Trade History Export');
  L.push('');
  L.push('You are given the complete trade history of an intraday NIFTY options algo-trading');
  L.push('strategy. Every row is a CLOSED trade. P&L values are in INR, already net of the');
  L.push('per-trade cost model where the engine applied one. Times are IST (Asia/Kolkata).');
  L.push('"CE" = call option (bullish trade), "PE" = put option (bearish trade).');
  L.push('');
  L.push('- Strategy / page: ' + label);
  L.push('- Scope: ' + scopeNote);
  L.push('- Exported at: ' + new Date().toLocaleString('en-IN'));
  L.push('- Sessions: ' + sessions.length + ' · Trading days with trades: ' + order.length);
  L.push('- Starting capital: ' + startCap);
  L.push('');
  L.push('## Summary statistics');
  L.push('');
  L.push('| Metric | Value |');
  L.push('| --- | --- |');
  L.push('| Total trades | ' + trades.length + ' |');
  L.push('| Wins / Losses | ' + wins.length + ' / ' + losses.length + ' |');
  L.push('| Win rate | ' + wr.toFixed(1) + '% |');
  L.push('| Net P&L | ' + _aiNum(net) + ' |');
  L.push('| Gross profit | ' + _aiNum(grossWin) + ' |');
  L.push('| Gross loss | ' + _aiNum(grossLoss) + ' |');
  L.push('| Profit factor | ' + (pf==null ? 'n/a (no losses)' : pf.toFixed(2)) + ' |');
  L.push('| Expectancy per trade | ' + _aiNum(expectancy) + ' |');
  L.push('| Average win | ' + _aiNum(avgWin) + ' |');
  L.push('| Average loss | ' + _aiNum(avgLoss) + ' |');
  L.push('| Max drawdown (daily equity) | ' + _aiNum(maxDD) + ' |');
  L.push('| Best trade | ' + (best ? _aiNum(best.pnl) + ' on ' + (best.date||'?') : 'n/a') + ' |');
  L.push('| Worst trade | ' + (worst ? _aiNum(worst.pnl) + ' on ' + (worst.date||'?') : 'n/a') + ' |');
  L.push('');

  // Exit-reason breakdown — usually the highest-signal cut for tuning.
  var byExit = Object.create(null);
  trades.forEach(function(t){
    var r = (t.exitReason || 'Unknown').toString().trim() || 'Unknown';
    if(!byExit[r]) byExit[r] = {n:0,w:0,pnl:0};
    byExit[r].n++; byExit[r].pnl += (t.pnl||0);
    if((t.pnl||0) > 0) byExit[r].w++;
  });
  var exitKeys = Object.keys(byExit).sort(function(a,b){ return byExit[b].n - byExit[a].n; });
  if (exitKeys.length) {
    L.push('## Breakdown by exit reason');
    L.push('');
    L.push('| Exit reason | Trades | Wins | Win rate | Net P&L |');
    L.push('| --- | --- | --- | --- | --- |');
    exitKeys.forEach(function(k){
      var r = byExit[k];
      L.push('| ' + _aiCell(k) + ' | ' + r.n + ' | ' + r.w + ' | ' + (r.n ? (r.w/r.n*100).toFixed(1) : '0') + '% | ' + _aiNum(r.pnl) + ' |');
    });
    L.push('');
  }

  if (dayLines.length) {
    L.push('## Day-wise performance');
    L.push('');
    L.push('| Date | Trades | Wins | Losses | Day P&L | Cumulative P&L |');
    L.push('| --- | --- | --- | --- | --- | --- |');
    L.push.apply(L, dayLines);
    L.push('');
  }

  L.push('## All trades (' + trades.length + ' rows, full field capture)');
  L.push('');
  if (!trades.length) {
    L.push('_No trades in this scope._');
  } else {
    L.push('| # | ' + cols.join(' | ') + ' |');
    L.push('| --- | ' + cols.map(function(){ return '---'; }).join(' | ') + ' |');
    trades.forEach(function(t, i){
      L.push('| ' + (i+1) + ' | ' + cols.map(function(c){ return _aiCell(t[c]); }).join(' | ') + ' |');
    });
  }
  L.push('');
  L.push('---');
  L.push('End of export. When analysing: treat win rate and profit factor together (a high');
  L.push('win rate with profit factor below 1 means losers are too large), check whether net');
  L.push('P&L depends on a small number of outlier trades, and look at the exit-reason table');
  L.push('to see which exit rule is actually producing the results.');
  return L.join('\\n');
}
function copyAiBundle(btn){
  var orig = btn.innerHTML;
  try {
    var text = buildAiBundle();
    function onOk(){
      btn.classList.add('copied'); btn.textContent = '✅ Copied!';
      setTimeout(function(){ btn.classList.remove('copied'); btn.innerHTML = orig; }, 2000);
    }
    function fallback(){
      var ta = document.createElement('textarea'); ta.value = text;
      ta.style.position='fixed'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta); onOk();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onOk).catch(fallback);
    } else fallback();
  } catch(e) {
    btn.innerHTML = orig;
    showAlert({icon:'❌',title:'Copy Failed',message:(e && e.message) || String(e),btnClass:'modal-btn-danger'});
  }
}
function copyDayView(btn){
  var days=window._dayData||[];
  var lines=['Date\\tTrades\\tWins\\tLosses\\tPnL\\tCumulative PnL'];
  var cumPnl=0;
  days.forEach(function(dy){
    cumPnl+=dy.pnl;
    lines.push(dy.date+'\\t'+dy.trades+'\\t'+dy.wins+'\\t'+dy.losses+'\\t'+(dy.pnl!=null?dy.pnl.toFixed(2):'\\u2014')+'\\t'+cumPnl.toFixed(2));
  });
  doCopy(lines.join('\\n'),btn,'Day View');
}

// Active dataset for Day View + Analytics (narrowed by the optional filter).
var ACTIVE_TRADES = ALL_TRADES_JSON;

// ── Day View ──────────────────────────────────────────────────────────────
var dwVisible = false;
function toggleDayWise(){
  dwVisible = !dwVisible;
  document.getElementById('dayWiseWrap').style.display = dwVisible ? 'block' : 'none';
  document.getElementById('dwToggle').classList.toggle('active', dwVisible);
  if(dwVisible) buildDayView();
}
var dwPage = 1, dwPageSize = 5;
function buildDayView(){
  var dayMap={};
  ACTIVE_TRADES.forEach(function(t){
    var d = t.date || 'Unknown';
    if(!dayMap[d]) dayMap[d]={date:d,trades:0,wins:0,losses:0,pnl:0};
    dayMap[d].trades++;
    dayMap[d].pnl += (t.pnl||0);
    if(t.pnl > 0) dayMap[d].wins++; else if(t.pnl < 0) dayMap[d].losses++;
  });
  var days = Object.values(dayMap).sort(function(a,b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  var cumAll=0;
  for(var k=0;k<days.length;k++){ cumAll+=days[k].pnl; days[k]._cum=cumAll; }
  window._dayData = days;

  var totalPages = dwPageSize === 0 ? 1 : Math.max(1, Math.ceil(days.length / dwPageSize));
  if(dwPage > totalPages) dwPage = totalPages;
  if(dwPage < 1) dwPage = 1;
  var start = dwPageSize === 0 ? 0 : (dwPage - 1) * dwPageSize;
  var end = dwPageSize === 0 ? days.length : Math.min(start + dwPageSize, days.length);
  var slice = days.slice(start, end);

  var rows='';
  for(var i=0;i<slice.length;i++){
    var dy=slice[i];
    var pc=dy.pnl>=0?'#10b981':'#ef4444';
    var cc=dy._cum>=0?'#10b981':'#ef4444';
    var pbg=dy.pnl>=0?'rgba(16,185,129,0.12)':'rgba(239,68,68,0.12)';
    var cbg=dy._cum>=0?'rgba(16,185,129,0.12)':'rgba(239,68,68,0.12)';
    rows+='<tr><td style="color:#c8d8f0;">'+dy.date+'</td><td>'+dy.trades+'</td>'
      +'<td style="color:#10b981;">'+dy.wins+'</td><td style="color:#ef4444;">'+dy.losses+'</td>'
      +'<td style="color:'+pc+';font-weight:700;background:'+pbg+';">'+fmtAnaSigned(dy.pnl)+'</td>'
      +'<td style="color:'+cc+';font-weight:700;background:'+cbg+';">'+fmtAnaSigned(dy._cum)+'</td></tr>';
  }
  document.getElementById('dayBody').innerHTML = rows || '<tr><td colspan="6" style="text-align:center;padding:20px;color:var(--muted-1,#8ba1c2);">No data.</td></tr>';
  document.getElementById('dayCntLabel').textContent = days.length+' days';

  var info=document.getElementById('dwPagerInfo');
  if(info){
    if(!days.length) info.textContent='0 of 0';
    else if(dwPageSize===0) info.textContent='All '+days.length;
    else info.textContent=(start+1)+'–'+end+' of '+days.length+' · pg '+dwPage+'/'+totalPages;
  }
  var fb=document.getElementById('dwFirst'), pb=document.getElementById('dwPrev'), nb=document.getElementById('dwNext'), lb=document.getElementById('dwLast');
  if(fb) fb.disabled=dwPage<=1;
  if(pb) pb.disabled=dwPage<=1;
  if(nb) nb.disabled=dwPage>=totalPages;
  if(lb) lb.disabled=dwPage>=totalPages;
}
(function wireDwPager(){
  var ps=document.getElementById('dwPageSize');
  if(ps) ps.addEventListener('change', function(e){ dwPageSize = parseInt(e.target.value,10)||0; dwPage = 1; buildDayView(); });
  var b;
  b=document.getElementById('dwFirst'); if(b) b.addEventListener('click', function(){ if(dwPage>1){ dwPage=1; buildDayView(); } });
  b=document.getElementById('dwPrev');  if(b) b.addEventListener('click', function(){ if(dwPage>1){ dwPage--; buildDayView(); } });
  b=document.getElementById('dwNext');  if(b) b.addEventListener('click', function(){ var d=window._dayData||[]; var tp=dwPageSize===0?1:Math.max(1,Math.ceil(d.length/dwPageSize)); if(dwPage<tp){ dwPage++; buildDayView(); } });
  b=document.getElementById('dwLast');  if(b) b.addEventListener('click', function(){ var d=window._dayData||[]; var tp=dwPageSize===0?1:Math.max(1,Math.ceil(d.length/dwPageSize)); if(dwPage<tp){ dwPage=tp; buildDayView(); } });
})();

// ── Analytics Panel ───────────────────────────────────────────────────────
var anaVisible = false;
var anaCharts = {};
function spGetHour(t){ var ts = t.entryTime || ''; var m = ts.match(/(\\d{1,2}):(\\d{2})/); return m ? parseInt(m[1]) : 9; }
function spGetDow(t){ var d = t.date ? new Date(t.date) : new Date(); return isNaN(d) ? 1 : d.getDay(); }
function spGetMonth(t){ var d = t.date ? new Date(t.date) : null; if(!d || isNaN(d)) return '2025-01'; return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); }
function spGetDateStr(t){ return t.date || 'Unknown'; }
function toggleAnalytics(){
  anaVisible = !anaVisible;
  document.getElementById('anaWrap').style.display = anaVisible ? 'block' : 'none';
  document.getElementById('anaToggle').classList.toggle('active', anaVisible);
  if(anaVisible) renderAnalytics();
}
function renderAnalytics(){
  if (typeof renderExtraAnalytics === 'function') renderExtraAnalytics();
  var trades = ACTIVE_TRADES.slice();
  if(!trades.length){
    Object.keys(anaCharts).forEach(function(k){ if(anaCharts[k] && anaCharts[k].destroy){ anaCharts[k].destroy(); delete anaCharts[k]; } });
    ['anaEntryBody','anaExitBody','anaDowBody','anaWorstBody','anaLossStreakBody','anaWorstDayBody','anaLossReasonBody','anaLossHourBody','anaDayLossBody','anaLossCandleBody'].forEach(function(id){ var el=document.getElementById(id); if(el) el.innerHTML=''; });
    var _st=document.getElementById('anaStreaks'); if(_st) _st.innerHTML='';
    var _rm=document.getElementById('anaRiskMetrics'); if(_rm) _rm.innerHTML='';
    return;
  }
  var _gc = '#0e1428';
  var _tc = '#3a5070';

  var cumPnl=[], labels=[], equity=0;
  trades.forEach(function(t,i){ equity+=(t.pnl||0); cumPnl.push(equity); labels.push(i+1); });
  if(anaCharts.equity) anaCharts.equity.destroy();
  anaCharts.equity = new Chart(document.getElementById('anaEquity'),{
    type:'line',data:{labels:labels,datasets:[{label:'Cumulative P&L',data:cumPnl,borderColor:'#3b82f6',borderWidth:1.5,backgroundColor:'rgba(59,130,246,0.08)',fill:true,pointRadius:0,tension:0.3}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:function(ctx){return 'P&L: '+fmtAna(ctx.raw);}}}},scales:{x:{display:false},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return fmtAnaShort(v);}}}}}
  });

  var monthMap={};
  trades.forEach(function(t){ var key=spGetMonth(t); if(!monthMap[key])monthMap[key]=0; monthMap[key]+=(t.pnl||0); });
  var monthKeys=Object.keys(monthMap).sort();
  var monthLabels=monthKeys.map(function(k){ var p=k.split('-'); var mn=['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return mn[parseInt(p[1])]+" '"+p[0].slice(2); });
  var monthVals=monthKeys.map(function(k){return Math.round(monthMap[k]);});
  var monthColors=monthVals.map(function(v){return v>=0?'#10b981':'#ef4444';});
  if(anaCharts.monthly) anaCharts.monthly.destroy();
  anaCharts.monthly = new Chart(document.getElementById('anaMonthly'),{
    type:'bar',data:{labels:monthLabels,datasets:[{data:monthVals,backgroundColor:monthColors,borderRadius:4,barPercentage:0.7}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:function(ctx){return fmtAna(ctx.raw);}}}},scales:{x:{grid:{display:false},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'}}},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return fmtAnaShort(v);}}}}}
  });

  var eq2=0,peak=0,ddArr=[];
  trades.forEach(function(t){ eq2+=(t.pnl||0); if(eq2>peak)peak=eq2; ddArr.push(eq2-peak); });
  if(anaCharts.dd) anaCharts.dd.destroy();
  anaCharts.dd = new Chart(document.getElementById('anaDrawdown'),{
    type:'line',data:{labels:labels,datasets:[{label:'Drawdown',data:ddArr,borderColor:'#ef4444',borderWidth:1.5,backgroundColor:'rgba(239,68,68,0.12)',fill:true,pointRadius:0,tension:0.3}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:function(ctx){return 'DD: '+fmtAna(ctx.raw);}}}},scales:{x:{display:false},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return fmtAnaShort(v);}}}}}
  });

  var hourMap={};
  trades.forEach(function(t){ var h=spGetHour(t); if(!hourMap[h])hourMap[h]={pnl:0,cnt:0,wins:0}; hourMap[h].pnl+=(t.pnl||0); hourMap[h].cnt++; if(t.pnl>0)hourMap[h].wins++; });
  var hours=Object.keys(hourMap).map(Number).sort(function(a,b){return a-b;});
  var hourLabels=hours.map(function(h){return h+':00';});
  var hourPnl=hours.map(function(h){return Math.round(hourMap[h].pnl);});
  var hourBarColors=hourPnl.map(function(v){return v>=0?'rgba(16,185,129,0.7)':'rgba(239,68,68,0.7)';});
  if(anaCharts.hourly) anaCharts.hourly.destroy();
  anaCharts.hourly = new Chart(document.getElementById('anaHourly'),{
    type:'bar',data:{labels:hourLabels,datasets:[{data:hourPnl,backgroundColor:hourBarColors,borderRadius:4,barPercentage:0.7}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{title:function(ctx){var h=hours[ctx[0].dataIndex];return h+':00 - '+(h+1)+':00 ('+hourMap[h].cnt+' trades, '+((hourMap[h].wins/hourMap[h].cnt)*100).toFixed(0)+'% WR)';},label:function(ctx){return fmtAna(ctx.raw);}}}},scales:{x:{grid:{display:false},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'}}},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return fmtAnaShort(v);}}}}}
  });

  var maxWS=0,maxLS=0,curWS=0,curLS=0,avgWS=[],avgLS=[];
  trades.forEach(function(t){
    if(t.pnl>0){ curWS++; if(curLS>0)avgLS.push(curLS); curLS=0; if(curWS>maxWS)maxWS=curWS; }
    else if(t.pnl<0){ curLS++; if(curWS>0)avgWS.push(curWS); curWS=0; if(curLS>maxLS)maxLS=curLS; }
  });
  if(curWS>0)avgWS.push(curWS); if(curLS>0)avgLS.push(curLS);
  var avgW=avgWS.length>0?(avgWS.reduce(function(a,b){return a+b;},0)/avgWS.length).toFixed(1):'0';
  var avgL=avgLS.length>0?(avgLS.reduce(function(a,b){return a+b;},0)/avgLS.length).toFixed(1):'0';
  var dayPnlMap={};
  trades.forEach(function(t){ var d=spGetDateStr(t); if(!dayPnlMap[d])dayPnlMap[d]=0; dayPnlMap[d]+=(t.pnl||0); });
  var profDays=0,lossDays=0;
  Object.values(dayPnlMap).forEach(function(v){if(v>=0)profDays++;else lossDays++;});
  var totalDays=profDays+lossDays;
  document.getElementById('anaStreaks').innerHTML=
    '<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+maxWS+'</span><span class="ana-stat-label">Best win streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+maxLS+'</span><span class="ana-stat-label">Worst loss streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#60a5fa;">'+avgW+'</span><span class="ana-stat-label">Avg win streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#f59e0b;">'+avgL+'</span><span class="ana-stat-label">Avg loss streak</span></div>'
    +'<div style="border-top:0.5px solid #0e1428;margin:8px 0;padding-top:8px;">'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+profDays+'</span><span class="ana-stat-label">Profitable days ('+(totalDays>0?((profDays/totalDays)*100).toFixed(0):'0')+'%)</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+lossDays+'</span><span class="ana-stat-label">Losing days ('+(totalDays>0?((lossDays/totalDays)*100).toFixed(0):'0')+'%)</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#c8d8f0;">'+fmtAna(totalDays>0?Object.values(dayPnlMap).reduce(function(a,b){return a+b;},0)/totalDays:0)+'</span><span class="ana-stat-label">Avg daily P&L</span></div>'
    +'</div>';

  var entryReasonMap={};
  trades.forEach(function(t){
    var r = t.entryReason || 'Unknown';
    if(r.length>50) r=r.substring(0,50)+'…';
    if(!entryReasonMap[r]) entryReasonMap[r]={cnt:0,wins:0,losses:0,pnl:0};
    entryReasonMap[r].cnt++;
    if(t.pnl>0) entryReasonMap[r].wins++;
    else if(t.pnl<0) entryReasonMap[r].losses++;
    entryReasonMap[r].pnl+=(t.pnl||0);
  });
  var entryReasons=Object.keys(entryReasonMap).sort(function(a,b){return entryReasonMap[b].cnt-entryReasonMap[a].cnt;});
  var entryHtml='';
  entryReasons.forEach(function(r){
    var d=entryReasonMap[r];
    var pc=d.pnl>=0?'#10b981':'#ef4444';
    var wr=d.cnt>0?((d.wins/d.cnt)*100).toFixed(0):'0';
    var avgPnl=d.cnt>0?Math.round(d.pnl/d.cnt):0;
    entryHtml+='<tr><td style="color:#c8d8f0;max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="'+r+'">'+r+'</td><td>'+d.cnt+'</td>'
      +'<td style="color:#10b981;">'+d.wins+'</td><td style="color:#ef4444;">'+d.losses+'</td>'
      +'<td>'+wr+'%</td>'
      +'<td style="color:'+pc+';font-weight:700;">'+fmtAna(d.pnl)+'</td>'
      +'<td style="color:'+pc+';">'+fmtAna(avgPnl)+'</td></tr>';
  });
  document.getElementById('anaEntryBody').innerHTML=entryHtml;

  var reasonMap={};
  trades.forEach(function(t){ var r=t.exitReason||'Unknown'; if(!reasonMap[r])reasonMap[r]={cnt:0,pnl:0}; reasonMap[r].cnt++; reasonMap[r].pnl+=(t.pnl||0); });
  var reasons=Object.keys(reasonMap).sort(function(a,b){return reasonMap[b].pnl-reasonMap[a].pnl;});
  var exitHtml='';
  reasons.forEach(function(r){ var d=reasonMap[r]; var pc=d.pnl>=0?'#10b981':'#ef4444'; exitHtml+='<tr><td style="color:#c8d8f0;">'+r+'</td><td>'+d.cnt+'</td><td style="color:'+pc+';font-weight:700;">'+fmtAna(d.pnl)+'</td><td style="color:'+pc+';">'+fmtAna(Math.round(d.pnl/d.cnt))+'</td></tr>'; });
  document.getElementById('anaExitBody').innerHTML=exitHtml;

  var dowMap={0:{n:'Sun',t:0,w:0,p:0},1:{n:'Mon',t:0,w:0,p:0},2:{n:'Tue',t:0,w:0,p:0},3:{n:'Wed',t:0,w:0,p:0},4:{n:'Thu',t:0,w:0,p:0},5:{n:'Fri',t:0,w:0,p:0},6:{n:'Sat',t:0,w:0,p:0}};
  trades.forEach(function(t){ var dow=spGetDow(t); dowMap[dow].t++; if(t.pnl>0)dowMap[dow].w++; dowMap[dow].p+=(t.pnl||0); });
  var dowHtml='';
  [1,2,3,4,5].forEach(function(d){ var dd=dowMap[d]; if(dd.t===0)return; var wr=((dd.w/dd.t)*100).toFixed(0); var pc=dd.p>=0?'#10b981':'#ef4444'; dowHtml+='<tr><td style="color:#c8d8f0;font-weight:600;">'+dd.n+'</td><td>'+dd.t+'</td><td style="color:'+(parseFloat(wr)>=55?'#10b981':'#ef4444')+';">'+wr+'%</td><td style="color:'+pc+';font-weight:700;">'+fmtAna(dd.p)+'</td><td style="color:'+pc+';">'+fmtAna(Math.round(dd.p/dd.t))+'</td></tr>'; });
  document.getElementById('anaDowBody').innerHTML=dowHtml;

  var lossTrades=trades.filter(function(t){return t.pnl<0;});
  var winTrades=trades.filter(function(t){return t.pnl>0;});

  (function(){
    if(!lossTrades.length) return;
    var lossVals=lossTrades.map(function(t){return Math.abs(t.pnl);}).sort(function(a,b){return a-b;});
    var maxVal=lossVals[lossVals.length-1];
    var bucketCount=Math.min(12,Math.max(5,Math.ceil(Math.sqrt(lossVals.length))));
    var step=Math.ceil(maxVal/bucketCount/100)*100; if(step<1)step=1;
    var buckets=[],bucketLabels=[];
    for(var i=0;i<bucketCount;i++){buckets.push(0);bucketLabels.push(fmtAnaShort(i*step)+'-'+fmtAnaShort((i+1)*step));}
    lossVals.forEach(function(v){var idx=Math.min(Math.floor(v/step),bucketCount-1);buckets[idx]++;});
    if(anaCharts.lossDist) anaCharts.lossDist.destroy();
    anaCharts.lossDist = new Chart(document.getElementById('anaLossDist'),{
      type:'bar',data:{labels:bucketLabels,datasets:[{data:buckets,backgroundColor:'rgba(239,68,68,0.6)',borderRadius:4,barPercentage:0.85}]},
      options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:function(ctx){return ctx.raw+' trades ('+((ctx.raw/lossTrades.length)*100).toFixed(0)+'%)';}}}},scales:{x:{grid:{display:false},ticks:{color:_tc,font:{size:9,family:'IBM Plex Mono'},maxRotation:45}},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},stepSize:1}}}}
    });
  })();

  (function(){
    if(!trades.length) return;
    var sides={CE:{wins:0,losses:0,winPnl:0,lossPnl:0,total:0},PE:{wins:0,losses:0,winPnl:0,lossPnl:0,total:0}};
    trades.forEach(function(t){ var s=t.side||'CE'; if(!sides[s])return; sides[s].total++; if(t.pnl>0){sides[s].wins++;sides[s].winPnl+=t.pnl;} else if(t.pnl<0){sides[s].losses++;sides[s].lossPnl+=t.pnl;} });
    var sLabels=['CE','PE'];
    var sWinPnl=sLabels.map(function(s){return Math.round(sides[s].winPnl);});
    var sLossPnl=sLabels.map(function(s){return Math.round(sides[s].lossPnl);});
    var sNet=sLabels.map(function(s){return Math.round(sides[s].winPnl+sides[s].lossPnl);});
    if(anaCharts.sidePerf) anaCharts.sidePerf.destroy();
    anaCharts.sidePerf = new Chart(document.getElementById('anaSidePerf'),{
      type:'bar',data:{labels:sLabels.map(function(s){return s+' ('+sides[s].total+' trades, '+((sides[s].wins/Math.max(sides[s].total,1))*100).toFixed(0)+'% WR)';}),datasets:[
        {label:'Win P&L',data:sWinPnl,backgroundColor:'rgba(16,185,129,0.65)',borderRadius:4,barPercentage:0.6},
        {label:'Loss P&L',data:sLossPnl,backgroundColor:'rgba(239,68,68,0.65)',borderRadius:4,barPercentage:0.6},
        {label:'Net P&L',data:sNet,backgroundColor:sNet.map(function(v){return v>=0?'rgba(59,130,246,0.65)':'rgba(245,158,11,0.65)';}),borderRadius:4,barPercentage:0.6}
      ]},
      options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{labels:{color:_tc,font:{size:9,family:'IBM Plex Mono'}}}},scales:{x:{grid:{display:false},ticks:{color:_tc,font:{size:9,family:'IBM Plex Mono'}}},y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return fmtAnaShort(v);}}}}}
    });
  })();

  (function(){
    var worst=lossTrades.slice().sort(function(a,b){return a.pnl-b.pnl;}).slice(0,10);
    var html='';
    worst.forEach(function(t){ html+='<tr><td style="color:#c8d8f0;">'+spGetDateStr(t)+'</td><td style="color:'+(t.side==='CE'?'#10b981':'#ef4444')+';font-weight:700;">'+(t.side||'\\u2014')+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAna(t.pnl)+'</td><td style="font-size:0.65rem;">'+(t.exitReason||'\\u2014')+'</td></tr>'; });
    document.getElementById('anaWorstBody').innerHTML=html||'<tr><td colspan="4" style="text-align:center;color:var(--muted-2,#6d85a8);">No losses</td></tr>';
  })();

  (function(){
    var streaks=[],cur=[];
    trades.forEach(function(t,i){ if(t.pnl<0){cur.push({trade:t,idx:i});} else {if(cur.length>=2)streaks.push({items:cur.slice(),startIdx:cur[0].idx});cur=[];} });
    if(cur.length>=2)streaks.push({items:cur.slice(),startIdx:cur[0].idx});
    streaks.sort(function(a,b){ return a.items.reduce(function(s,c){return s+c.trade.pnl;},0)-b.items.reduce(function(s,c){return s+c.trade.pnl;},0); });
    var html='';
    streaks.slice(0,10).forEach(function(streak){
      var totalLoss=streak.items.reduce(function(s,c){return s+c.trade.pnl;},0);
      var avgLoss=totalLoss/streak.items.length;
      html+='<tr><td style="color:#c8d8f0;">'+spGetDateStr(streak.items[0].trade)+'</td><td>'+streak.items.length+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAna(totalLoss)+'</td><td style="color:#ef4444;">'+fmtAna(avgLoss)+'</td></tr>';
    });
    document.getElementById('anaLossStreakBody').innerHTML=html||'<tr><td colspan="4" style="text-align:center;color:var(--muted-2,#6d85a8);">No consecutive loss streaks (2+)</td></tr>';
  })();

  (function(){
    var maxConsLoss=0,curCons=0;
    trades.forEach(function(t){if(t.pnl<0){curCons++;if(curCons>maxConsLoss)maxConsLoss=curCons;}else{curCons=0;}});
    var sortedPnl=trades.map(function(t){return t.pnl||0;}).sort(function(a,b){return a-b;});
    var p5Idx=Math.floor(sortedPnl.length*0.05);
    var p95Idx=Math.floor(sortedPnl.length*0.95);
    var p5=sortedPnl[p5Idx]||0;
    var p95=sortedPnl[p95Idx]||0;
    var grossProfit=winTrades.reduce(function(s,t){return s+t.pnl;},0);
    var grossLoss=lossTrades.reduce(function(s,t){return s+t.pnl;},0);
    var profitFactor=grossLoss!==0?(grossProfit/Math.abs(grossLoss)).toFixed(2):'\\u221e';
    var avgWinVal=winTrades.length>0?Math.round(grossProfit/winTrades.length):0;
    var avgLossVal=lossTrades.length>0?Math.round(grossLoss/lossTrades.length):0;
    var lossAfterLoss=0,totalAfterLoss=0;
    for(var i=1;i<trades.length;i++){if((trades[i-1].pnl||0)<0){totalAfterLoss++;if((trades[i].pnl||0)<0)lossAfterLoss++;}}
    var lossAfterLossPct=totalAfterLoss>0?((lossAfterLoss/totalAfterLoss)*100).toFixed(0):'\\u2014';
    document.getElementById('anaRiskMetrics').innerHTML=
      '<div class="ana-stat"><span class="ana-stat-val" style="color:'+(parseFloat(profitFactor)>=1.5?'#10b981':parseFloat(profitFactor)>=1?'#f59e0b':'#ef4444')+';">'+profitFactor+'</span><span class="ana-stat-label">Profit Factor</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+fmtAna(avgWinVal)+'</span><span class="ana-stat-label">Avg Win</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+fmtAna(avgLossVal)+'</span><span class="ana-stat-label">Avg Loss</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+maxConsLoss+'</span><span class="ana-stat-label">Max consecutive losses</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:'+(parseFloat(lossAfterLossPct)>=50?'#ef4444':'#10b981')+';">'+lossAfterLossPct+'%</span><span class="ana-stat-label">Loss after loss probability</span></div>'
      +'<div style="border-top:0.5px solid #0e1428;margin:8px 0;padding-top:8px;">'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+fmtAna(Math.abs(p5))+'</span><span class="ana-stat-label">5th percentile (worst case)</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+fmtAna(p95)+'</span><span class="ana-stat-label">95th percentile (best case)</span></div>'
      +'</div>';
  })();

  (function(){
    var dayTrades={};
    trades.forEach(function(t){ var d=spGetDateStr(t); if(!dayTrades[d])dayTrades[d]={trades:[],pnl:0,losses:0,worstTrade:0}; dayTrades[d].trades.push(t); dayTrades[d].pnl+=(t.pnl||0); if(t.pnl<0)dayTrades[d].losses++; if(t.pnl<dayTrades[d].worstTrade)dayTrades[d].worstTrade=t.pnl; });
    var days=Object.keys(dayTrades).filter(function(d){return dayTrades[d].pnl<0;});
    days.sort(function(a,b){return dayTrades[a].pnl-dayTrades[b].pnl;});
    var html='';
    days.slice(0,10).forEach(function(d){ var dd=dayTrades[d]; html+='<tr><td style="color:#c8d8f0;">'+d+'</td><td>'+dd.trades.length+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAna(dd.pnl)+'</td><td>'+dd.losses+'</td><td style="color:#ef4444;">'+fmtAna(dd.worstTrade)+'</td></tr>'; });
    document.getElementById('anaWorstDayBody').innerHTML=html||'<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No losing days</td></tr>';
  })();

  (function(){
    var lrMap={};
    lossTrades.forEach(function(t){ var r=t.exitReason||'Unknown'; if(!lrMap[r])lrMap[r]={cnt:0,pnl:0}; lrMap[r].cnt++; lrMap[r].pnl+=t.pnl; });
    var reasons2=Object.keys(lrMap).sort(function(a,b){return lrMap[a].pnl-lrMap[b].pnl;});
    var totalLossCnt=lossTrades.length;
    var html='';
    reasons2.forEach(function(r){ var d=lrMap[r]; var pct=((d.cnt/totalLossCnt)*100).toFixed(0); html+='<tr><td style="color:#c8d8f0;">'+r+'</td><td>'+d.cnt+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAna(d.pnl)+'</td><td style="color:#ef4444;">'+fmtAna(Math.round(d.pnl/d.cnt))+'</td><td style="font-weight:600;">'+pct+'%</td></tr>'; });
    document.getElementById('anaLossReasonBody').innerHTML=html;
  })();

  (function(){
    var lhMap={};
    trades.forEach(function(t){ var h=spGetHour(t); if(!lhMap[h])lhMap[h]={total:0,losses:0,lossPnl:0}; lhMap[h].total++; if(t.pnl<0){lhMap[h].losses++;lhMap[h].lossPnl+=t.pnl;} });
    var hrs=Object.keys(lhMap).map(Number).sort(function(a,b){return a-b;});
    var html='';
    hrs.forEach(function(h){ var d=lhMap[h]; if(d.losses===0)return; var lossPct=((d.losses/d.total)*100).toFixed(0); var dangerColor=parseFloat(lossPct)>=60?'#ef4444':parseFloat(lossPct)>=45?'#f59e0b':'#10b981'; html+='<tr><td style="color:#c8d8f0;font-weight:600;">'+h+':00</td><td>'+d.losses+' / '+d.total+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAna(d.lossPnl)+'</td><td style="color:#ef4444;">'+fmtAna(Math.round(d.lossPnl/d.losses))+'</td><td style="color:'+dangerColor+';font-weight:700;">'+lossPct+'%</td></tr>'; });
    document.getElementById('anaLossHourBody').innerHTML=html;
  })();

  (function(){
    var dlMap={};
    trades.forEach(function(t){ var d=spGetDateStr(t); if(!dlMap[d])dlMap[d]={trades:0,losses:0,grossLoss:0,net:0}; dlMap[d].trades++; dlMap[d].net+=(t.pnl||0); if(t.pnl<0){dlMap[d].losses++; dlMap[d].grossLoss+=t.pnl;} });
    var days=Object.keys(dlMap).sort();
    var html='';
    days.forEach(function(d){ var dd=dlMap[d]; var nc=dd.net>=0?'#10b981':'#ef4444'; html+='<tr><td style="color:#c8d8f0;">'+d+'</td><td>'+dd.trades+'</td><td style="color:#ef4444;">'+dd.losses+'</td><td style="color:#ef4444;font-weight:700;">'+(dd.grossLoss<0?'-'+fmtAna(dd.grossLoss):'—')+'</td><td style="color:'+nc+';font-weight:700;">'+fmtAnaSigned(dd.net)+'</td></tr>'; });
    document.getElementById('anaDayLossBody').innerHTML=html||'<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No data</td></tr>';
  })();

  (function(){
    var rows=lossTrades.map(function(t){ var ch=(typeof t.candlesHeld==='number')?t.candlesHeld:null; return {t:t,ch:ch}; });
    rows.sort(function(a,b){ return (b.ch==null?-1:b.ch)-(a.ch==null?-1:a.ch); });
    var html='';
    rows.forEach(function(r){ var t=r.t; var sc=t.side==='CE'?'#10b981':'#ef4444'; var chTxt=r.ch==null?'—':r.ch; html+='<tr><td style="color:#c8d8f0;">'+spGetDateStr(t)+'</td><td style="color:'+sc+';font-weight:600;">'+(t.side||'—')+'</td><td style="color:#c8d8f0;font-weight:700;">'+chTxt+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAnaSigned(t.pnl)+'</td><td style="color:#7a90b0;font-size:0.65rem;">'+(t.exitReason||'—')+'</td></tr>'; });
    document.getElementById('anaLossCandleBody').innerHTML=html||'<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No losing trades</td></tr>';
  })();
}
${filter ? `
// ── History filter (narrows Day View + Analytics + session cards) ───────────
var FILTER_FIELD = ${JSON.stringify(filter.field)};
var FILTER_LABEL = ${JSON.stringify(filter.label || "filter")};
var ACTIVE_FILTER = 'ALL';
function applyHistoryFilter(g){
  ACTIVE_FILTER = g || 'ALL';
  ACTIVE_TRADES = (ACTIVE_FILTER === 'ALL')
    ? ALL_TRADES_JSON.slice()
    : ALL_TRADES_JSON.filter(function(t){ return String(t[FILTER_FIELD]==null?'Unknown':t[FILTER_FIELD]) === ACTIVE_FILTER; });

  // Session cards are paged on the server — ask it for page 1 of this group.
  hsSet({ group: ACTIVE_FILTER });

  var tn = ACTIVE_TRADES.length;
  var tw = ACTIVE_TRADES.filter(function(t){ return (t.pnl||0) > 0; }).length;
  var tl = ACTIVE_TRADES.filter(function(t){ return (t.pnl||0) < 0; }).length;
  var tp = ACTIVE_TRADES.reduce(function(s,t){ return s + (t.pnl||0); }, 0);
  var sumPnl = document.getElementById('sumPnl');
  if (sumPnl){ sumPnl.style.color = tp >= 0 ? '#10b981' : '#ef4444'; sumPnl.textContent = fmtAnaSigned(tp); }
  var sumWr = document.getElementById('sumWr'); if (sumWr) sumWr.textContent = tn ? ((tw/tn)*100).toFixed(1) + '%' : '—';
  var sumWrSub = document.getElementById('sumWrSub'); if (sumWrSub) sumWrSub.textContent = tw + 'W · ' + tl + 'L · ' + tn + ' trades';
  var suffix = ACTIVE_FILTER === 'ALL' ? '' : ' (' + ACTIVE_FILTER + ')';
  var sumPnlLabel = document.getElementById('sumPnlLabel'); if (sumPnlLabel) sumPnlLabel.textContent = 'All-Time PnL' + suffix;
  var sumWrLabel = document.getElementById('sumWrLabel'); if (sumWrLabel) sumWrLabel.textContent = 'Win Rate' + suffix;
  var sumSessionsSub = document.getElementById('sumSessionsSub');
  if (sumSessionsSub){
    var visS = (ALL_SESSIONS_JSON || []).filter(function(s){
      return (s.trades || []).some(function(t){ return String(t[FILTER_FIELD]==null?'Unknown':t[FILTER_FIELD]) === ACTIVE_FILTER; });
    }).length;
    sumSessionsSub.textContent = ACTIVE_FILTER === 'ALL' ? 'across all time' : visS + ' session(s) with this ' + FILTER_LABEL.toLowerCase();
  }

  if (typeof dwVisible !== 'undefined' && dwVisible) buildDayView();
  if (typeof anaVisible !== 'undefined' && anaVisible) renderAnalytics();
}
(function(){
  try {
    var u = new URLSearchParams(window.location.search);
    var g = u.get('filter') || u.get('pattern');
    if (g){ var sel = document.getElementById('historyFilter'); if (sel) sel.value = g; applyHistoryFilter(g); }
  } catch(_){}
})();` : ""}`;
}

// ── Session cards (canonical BB_RSI column layout) ────────────────────────────
function buildSessionCards(sessions, opts) {
  opts = opts || {};
  // opts.filterField — rows carry data-filter-group; opts.replayMode — the "View chart" /replay mode.
  const emptyLabel = opts.emptyLabel || "Start paper trading to record your first session.";
  if (!sessions || sessions.length === 0) {
    return `<div style="text-align:center;padding:60px 24px;background:#07111f;border:0.5px solid #0e1e36;border-radius:12px;">
        <div style="font-size:3rem;margin-bottom:16px;">📭</div>
        <div style="font-size:1rem;font-weight:600;color:#e0eaf8;margin-bottom:8px;">No sessions yet</div>
        <div style="font-size:0.82rem;color:var(--muted-1,#8ba1c2);">${emptyLabel}</div>
       </div>`;
  }
  return sessions.slice().reverse().map((s, idx) => sessionCardHTML(s, sessions.length - 1 - idx, opts)).join("");
}

// Session PnL field name varies by strategy (bb_rsi/pa/orb: pnl, ema_rsi_st: sessionPnl);
// fall back to summing trade PnL so the header always shows a number.
function _sessionPnl(s) {
  const trades = s.trades || [];
  return (typeof s.pnl === "number") ? s.pnl
       : (typeof s.sessionPnl === "number") ? s.sessionPnl
       : trades.reduce((a, t) => a + (typeof t.pnl === "number" ? t.pnl : 0), 0);
}

/**
 * One session card. `actualIdx` is the session's index in the full book (what
 * Delete / Report / the trade modal address). `shownIdxs` (optional) lists the
 * trade indices to render — a filtered view; the header then counts only those,
 * and each row keeps its ORIGINAL index so the 👁 View modal opens the right trade.
 */
function sessionCardHTML(s, actualIdx, opts, shownIdxs) {
  opts = opts || {};
  const filterField = opts.filterField || null;
  const replayMode = opts.replayMode || "";
  const sIdx = actualIdx + 1;
  const all = s.trades || [];
  const picked = Array.isArray(shownIdxs) ? shownIdxs.map(ti => [all[ti], ti]) : all.map((t, ti) => [t, ti]);
  const trades = picked.map(p => p[0]);
  const sessionWins   = trades.filter(t => t.pnl > 0).length;
  const sessionLosses = trades.filter(t => t.pnl < 0).length;
  const winRate = trades.length ? ((sessionWins / trades.length) * 100).toFixed(1) + "%" : "—";
  const sPnl = Array.isArray(shownIdxs)
    ? trades.reduce((a, t) => a + (typeof t.pnl === "number" ? t.pnl : 0), 0)
    : _sessionPnl(s);
  {
    const tradeRows = picked.map(([t, ti]) => {
      const badgeCls = t.side === "CE" ? "badge-ce" : "badge-pe";
      const entrySpot = inr(t.spotAtEntry || t.entryPrice);
      const exitSpot = inr(t.spotAtExit || t.exitPrice);
      const pnlStr = `<span style="font-weight:800;color:${pnlColor(t.pnl)};">${t.pnl >= 0 ? "+" : ""}${inr(t.pnl)}</span>`;
      const entryDate = t.entryTime ? String(t.entryTime).split(', ')[0] : '—';
      const entryTimeOnly = t.entryTime ? (String(t.entryTime).split(', ')[1] || '—') : '—';
      const exitTimeOnly = t.exitTime ? (String(t.exitTime).split(', ')[1] || '—') : '—';
      const entryReasonShort = (t.entryReason||'—').substring(0,25) + ((t.entryReason||'').length>25?'…':'');
      const exitReasonShort = (t.exitReason||'—').substring(0,25) + ((t.exitReason||'').length>25?'…':'');
      const grp = filterField ? String(t[filterField] == null ? 'Unknown' : t[filterField]) : '';
      return `<tr data-filter-group="${grp.replace(/"/g,'&quot;')}" data-pnl="${typeof t.pnl === 'number' ? t.pnl : 0}">
        <td><span class="badge ${badgeCls}">${t.side}</span></td>
        <td style="color:#c8d8f0;font-size:0.75rem;">${entryDate}</td>
        <td style="color:#c8d8f0;">${entrySpot}</td>
        <td style="color:#c8d8f0;font-size:0.75rem;">${entryTimeOnly}</td>
        <td style="color:#c8d8f0;">${exitSpot}</td>
        <td style="color:#c8d8f0;font-size:0.75rem;">${exitTimeOnly}</td>
        <td style="color:#f59e0b;">${t.stopLoss ? inr(parseFloat(t.stopLoss)) : '—'}</td>
        <td>${pnlStr}</td>
        <td style="font-size:0.7rem;max-width:140px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" data-rtip="${(t.entryReason||'').replace(/"/g,'&quot;')}">${entryReasonShort}</td>
        <td style="font-size:0.7rem;max-width:140px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" data-rtip="${(t.exitReason||'').replace(/"/g,'&quot;')}">${exitReasonShort}</td>
        <td style="text-align:center;padding:4px 8px;"><button onclick="event.stopPropagation();showHistoryTradeModal(${actualIdx}, ${ti})" class="copy-btn" style="padding:3px 10px;font-size:0.75rem;" title="View full details">\u{1F441} View</button></td>
      </tr>`;
    }).join("");

    return `
    <div class="session-card" data-session-date="${istDayFromAny(s.date)}">
      <div class="session-head" onclick="this.parentElement.classList.toggle('open')">
        <div>
          <div class="session-meta">Session ${sIdx} &middot; ${istDayFromAny(s.date)} &middot; ${s.strategy || "—"}</div>
          <div style="margin-top:4px;display:flex;gap:10px;font-size:0.7rem;color:var(--muted-1,#8ba1c2);">
            <span class="sc-trade-count">${trades.length} trade${trades.length !== 1 ? "s" : ""}</span>
            <span class="sc-wins" style="color:#10b981;">${sessionWins}W</span>
            <span class="sc-losses" style="color:#ef4444;">${sessionLosses}L</span>
            <span class="sc-wr">WR ${winRate}</span>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          ${replayMode && s.date ? `<a class="copy-btn" href="/replay?from=${istDayFromAny(s.date)}&to=${istDayFromAny(s.date)}&mode=${replayMode}&settings=snapshot&run=1" target="_blank" rel="noopener" onclick="event.stopPropagation();" title="Open this session's candlestick chart + trade markers in Replay" style="text-decoration:none;">📈 View chart</a>` : ""}
          <button class="copy-btn" onclick="event.stopPropagation();openContractNote('session',${actualIdx})" title="Contract note (gross, charges, net P&L) for this day">📄 Report</button>
          <button class="copy-btn" onclick="event.stopPropagation();copySessionLog(this,${actualIdx})">📋 Copy Trade Log</button>
          <button class="reset-btn" onclick="event.stopPropagation();deleteSession(${actualIdx}, 'Session ${sIdx} (${istDayFromAny(s.date)})')">🗑 Delete Session</button>
        </div>
        <div>
          <div class="session-pnl session-pnl-val" style="color:${pnlColor(sPnl)};">${sPnl >= 0 ? "+" : ""}${inr(sPnl)}</div>
          <div class="session-wl session-wl-val">${sessionWins}W / ${sessionLosses}L</div>
        </div>
      </div>
      <div class="session-body">
      ${trades.length > 0 ? `
      <div style="overflow-x:auto;">
        <div class="tbl-wrap"><table class="tbl enh-table-sort-filter">
          <thead><tr>
            <th>Side</th><th>Date</th><th>Entry</th><th>Entry Time</th><th>Exit</th><th>Exit Time</th><th>SL</th><th>PnL</th><th>Entry Reason</th><th>Exit Reason</th><th data-no-sort="1" style="text-align:center;">Action</th>
          </tr></thead>
          <tbody>${tradeRows}</tbody>
        </table></div>
      </div>` : `<div style="padding:14px 20px;color:var(--muted-1,#8ba1c2);font-size:0.82rem;">No trades in this session.</div>`}
      </div>
    </div>`;
  }
}

// ── Sessions list, server-side (filter → sort → page) ────────────────────────
// renderHistoryPage registers the exact session array it embeds (same order,
// same indices as ALL_SESSIONS_JSON, so Delete / Report / 👁 View keep
// addressing the right session) and the page fetches one page of cards at a
// time through /consolidation/data?table=history&prefix=<routePrefix>&…
// Bounded: the most recent few pages only, dropped after 30 idle minutes —
// a miss just asks the reader to reload the page.
const _HIST_REG = new Map();
const _HIST_REG_MAX = 8;
const _HIST_REG_TTL_MS = 30 * 60 * 1000;
function _registerHistory(prefix, entry) {
  _HIST_REG.delete(prefix);
  _HIST_REG.set(prefix, Object.assign({}, entry, { at: Date.now() }));
  while (_HIST_REG.size > _HIST_REG_MAX) _HIST_REG.delete(_HIST_REG.keys().next().value);
}
function _lookupHistory(prefix) {
  const e = _HIST_REG.get(prefix);
  if (!e) return null;
  if (Date.now() - e.at > _HIST_REG_TTL_MS) { _HIST_REG.delete(prefix); return null; }
  e.at = Date.now();
  return e;
}

const _HIST_SORTS = new Set(["date", "pnl", "trades", "wr"]);
const _YMD = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Filter, sort and page a session book.
 * query: page, pageSize (5/10/25/100; 0 or "all" = All; default 5),
 *        sort (date|pnl|trades|wr, default date), dir (asc|desc, default desc),
 *        side (CE|PE), result (win|loss), from / to (IST YYYY-MM-DD, on the
 *        session day), q (text in side/symbol/strike/reasons/times),
 *        group (value of cfg.filter.field; "ALL" = none).
 * A trade-level filter (side/result/q/group) keeps only sessions with a
 * matching trade, and those cards show only the matching trades.
 */
function historySessionsQuery(sessions, query, opts) {
  sessions = Array.isArray(sessions) ? sessions : [];
  query = query || {};
  opts = opts || {};
  const filterField = opts.filterField || null;
  const side = String(query.side || "").toUpperCase();
  const result = String(query.result || "").toLowerCase();
  const from = _YMD.test(String(query.from || "")) ? String(query.from) : "";
  const to = _YMD.test(String(query.to || "")) ? String(query.to) : "";
  const text = String(query.q || "").trim().toLowerCase().slice(0, 200);
  const group = (filterField && query.group && query.group !== "ALL") ? String(query.group) : "";
  const sort = _HIST_SORTS.has(String(query.sort)) ? String(query.sort) : "date";
  const dir = query.dir === "asc" ? "asc" : "desc";
  const tradeLevel = !!((side === "CE" || side === "PE") || result === "win" || result === "loss" || text || group);

  const matchTrade = (t) => {
    if ((side === "CE" || side === "PE") && String(t.side || "").toUpperCase() !== side) return false;
    if (result === "win" && !(t.pnl > 0)) return false;
    if (result === "loss" && !(t.pnl < 0)) return false;
    if (group && String(t[filterField] == null ? "Unknown" : t[filterField]) !== group) return false;
    if (text) {
      const hay = [t.side, t.symbol, t.optionStrike, t.entryReason, t.exitReason, t.entryTime, t.exitTime]
        .map(v => (v == null ? "" : String(v))).join(" ").toLowerCase();
      if (hay.indexOf(text) === -1) return false;
    }
    return true;
  };

  const items = [];
  sessions.forEach((s, idx) => {
    const day = s.istDay || istDayFromAny(s.date) || "";
    if (from && !(day && day >= from)) return;
    if (to && !(day && day <= to)) return;
    const trades = s.trades || [];
    let shown = null, pnl, n, wins;
    if (tradeLevel) {
      shown = [];
      trades.forEach((t, ti) => { if (matchTrade(t)) shown.push(ti); });
      if (!shown.length) return;
      pnl = shown.reduce((a, ti) => a + (typeof trades[ti].pnl === "number" ? trades[ti].pnl : 0), 0);
      n = shown.length;
      wins = shown.filter(ti => trades[ti].pnl > 0).length;
    } else {
      pnl = _sessionPnl(s);
      n = trades.length;
      wins = trades.filter(t => t.pnl > 0).length;
    }
    items.push({ idx, day, shown, pnl, n, wr: n ? wins / n : -1 });
  });

  const sign = dir === "asc" ? 1 : -1;
  const keyOf = { date: it => it.day, pnl: it => it.pnl, trades: it => it.n, wr: it => it.wr }[sort];
  items.sort((a, b) => {
    const x = keyOf(a), y = keyOf(b);
    const r = (typeof x === "number" && typeof y === "number") ? x - y : String(x).localeCompare(String(y));
    return sign * (r || (a.idx - b.idx));
  });

  const pg = dailyFilesPaginate(items, { page: query.page, pageSize: query.pageSize === undefined ? 5 : query.pageSize });
  let html;
  if (!sessions.length) html = buildSessionCards([], { emptyLabel: opts.emptyLabel });
  else if (!pg.rows.length) html = `<div class="hs-empty">No sessions match these filters.</div>`;
  else html = pg.rows.map(it => sessionCardHTML(sessions[it.idx], it.idx, opts, it.shown)).join("");
  return { success: true, html, total: pg.total, page: pg.page, pageSize: pg.pageSize,
           totalPages: pg.totalPages, sessionsTotal: sessions.length, sort, dir };
}

function _hsInfo(d) {
  if (!d.total) return "0 of 0";
  const ps = d.pageSize || 0;
  const s = ps ? (d.page - 1) * ps + 1 : 1;
  const e = ps ? Math.min(d.total, d.page * ps) : d.total;
  return `${s}–${e} of ${d.total}` + (ps ? ` · pg ${d.page}/${d.totalPages}` : "");
}

// Filters + sort above the session cards, pager below. First page is server-rendered.
function sessionsToolbarHTML(first) {
  const dis = (b) => (b ? " disabled" : "");
  return `
    <div class="tbar hs-bar" id="hsBar">
      <select id="hsSide" aria-label="Side"><option value="">All sides</option><option value="CE">CE</option><option value="PE">PE</option></select>
      <select id="hsResult" aria-label="Result"><option value="">Wins + losses</option><option value="win">Wins</option><option value="loss">Losses</option></select>
      <input type="date" id="hsFrom" aria-label="From date" title="From (session day)"/>
      <input type="date" id="hsTo" aria-label="To date" title="To (session day)"/>
      <input type="search" id="hsQ" placeholder="Search symbol / reason…" aria-label="Search trades"/>
      <select id="hsSort" aria-label="Sort sessions by"><option value="date">Date</option><option value="pnl">P&amp;L</option><option value="trades">Trades</option><option value="wr">Win rate</option></select>
      <button type="button" class="dw-toggle" id="hsDir" aria-label="Sort direction">↓ Desc</button>
      <button type="button" class="dw-toggle" id="hsClear">Clear</button>
    </div>
    <div id="hsList">${first.html}</div>
    <div class="hs-pager" id="hsPager">
      <label for="hsPageSize">Rows</label>
      <select id="hsPageSize"><option value="5" selected>5</option><option value="10">10</option><option value="25">25</option><option value="100">100</option><option value="0">All</option></select>
      <span id="hsInfo">${_hsInfo(first)}</span>
      <button type="button" class="copy-btn" id="hsFirst" title="First"${dis(first.page <= 1)}>«</button>
      <button type="button" class="copy-btn" id="hsPrev" title="Prev"${dis(first.page <= 1)}>‹</button>
      <button type="button" class="copy-btn" id="hsNext" title="Next"${dis(first.page >= first.totalPages)}>›</button>
      <button type="button" class="copy-btn" id="hsLast" title="Last"${dis(first.page >= first.totalPages)}>»</button>
    </div>`;
}

// Client runtime for the server-paged session list. Must be emitted BEFORE
// dayViewAnalyticsJS: its ?filter= handler calls hsSet() while the page loads.
function sessionsClientJS(routePrefix, first) {
  return `
// ── Sessions list (server-side page / filter / sort) ────────────────────────
var HS_PREFIX = ${JSON.stringify(String(routePrefix || ""))};
var HS = { page: 1, pageSize: 5, sort: 'date', dir: 'desc', side: '', result: '', from: '', to: '', q: '', group: 'ALL',
           totalPages: ${Number(first.totalPages) || 1} };
var _hsSeq = 0, _hsReady = false, _hsDirty = false, _hsOpenDate = '';
function _hsQuery(){
  var p = new URLSearchParams();
  p.set('table', 'history'); p.set('prefix', HS_PREFIX);
  p.set('page', String(HS.page)); p.set('pageSize', String(HS.pageSize));
  p.set('sort', HS.sort); p.set('dir', HS.dir);
  ['side','result','from','to','q'].forEach(function(k){ if (HS[k]) p.set(k, HS[k]); });
  if (HS.group && HS.group !== 'ALL') p.set('group', HS.group);
  return p.toString();
}
function _hsRenderPager(d){
  var total = d.total || 0, page = d.page || 1, tp = d.totalPages || 1, ps = HS.pageSize;
  HS.page = page; HS.totalPages = tp;
  var info = document.getElementById('hsInfo');
  if (info){
    if (!total) info.textContent = '0 of 0';
    else if (!ps) info.textContent = '1\\u2013' + total + ' of ' + total;
    else info.textContent = ((page-1)*ps+1) + '\\u2013' + Math.min(total, page*ps) + ' of ' + total + ' \\u00b7 pg ' + page + '/' + tp;
  }
  var set = function(id, off){ var b = document.getElementById(id); if (b) b.disabled = off; };
  set('hsFirst', page <= 1); set('hsPrev', page <= 1); set('hsNext', page >= tp); set('hsLast', page >= tp);
}
function _hsOpenDeepLink(){
  if (!_hsOpenDate) return;
  var want = _hsOpenDate; _hsOpenDate = '';
  var cards = Array.prototype.filter.call(document.querySelectorAll('#hsList .session-card'), function(c){ return c.getAttribute('data-session-date') === want; });
  if (!cards.length) return;
  cards.forEach(function(c){ c.classList.add('open'); });
  cards[0].scrollIntoView({ behavior: 'smooth', block: 'start' });
  cards[0].style.outline = '2px solid #3b82f6';
  cards[0].style.outlineOffset = '2px';
}
async function loadHistSessions(){
  if (!_hsReady){ _hsDirty = true; return; }
  var seq = ++_hsSeq;
  var list = document.getElementById('hsList');
  if (!list) return;
  list.style.opacity = '0.5';
  try {
    var r = await fetch('/consolidation/data?' + _hsQuery(), { cache: 'no-store' });
    var d = await r.json();
    if (seq !== _hsSeq) return;
    if (!d || !d.success){
      list.innerHTML = '<div class="hs-empty">' + ((d && d.error) || 'Could not load sessions.')
        + ' <button type="button" class="copy-btn" onclick="location.reload()">Reload</button></div>';
      _hsRenderPager({ total: 0, page: 1, totalPages: 1 });
      return;
    }
    list.innerHTML = d.html;
    _hsRenderPager(d);
    _hsOpenDeepLink();
  } catch(e) {
    if (seq === _hsSeq) list.innerHTML = '<div class="hs-empty">Failed to load sessions: ' + ((e && e.message) || e) + '</div>';
  } finally {
    if (seq === _hsSeq) list.style.opacity = '';
  }
}
// Change any of page/pageSize/sort/dir/filters; every change except paging goes back to page 1.
function hsSet(patch){
  var paging = Object.keys(patch).every(function(k){ return k === 'page'; });
  for (var k in patch) HS[k] = patch[k];
  if (!paging) HS.page = 1;
  loadHistSessions();
}
function _hsSyncDir(){ var b = document.getElementById('hsDir'); if (b) b.textContent = HS.dir === 'asc' ? '\\u2191 Asc' : '\\u2193 Desc'; }
(function wireHs(){
  var on = function(id, ev, fn){ var el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
  on('hsSide', 'change', function(e){ hsSet({ side: e.target.value }); });
  on('hsResult', 'change', function(e){ hsSet({ result: e.target.value }); });
  on('hsFrom', 'change', function(e){ hsSet({ from: e.target.value }); });
  on('hsTo', 'change', function(e){ hsSet({ to: e.target.value }); });
  var qt = null;
  on('hsQ', 'input', function(e){ clearTimeout(qt); var v = e.target.value.trim(); qt = setTimeout(function(){ hsSet({ q: v }); }, 300); });
  on('hsSort', 'change', function(e){ hsSet({ sort: e.target.value }); });
  on('hsDir', 'click', function(){ hsSet({ dir: HS.dir === 'asc' ? 'desc' : 'asc' }); _hsSyncDir(); });
  on('hsClear', 'click', function(){
    ['hsSide','hsResult','hsFrom','hsTo','hsQ'].forEach(function(id){ var el = document.getElementById(id); if (el) el.value = ''; });
    hsSet({ side: '', result: '', from: '', to: '', q: '' });
  });
  on('hsPageSize', 'change', function(e){ hsSet({ pageSize: parseInt(e.target.value, 10) || 0 }); });
  on('hsFirst', 'click', function(){ if (HS.page > 1) hsSet({ page: 1 }); });
  on('hsPrev', 'click', function(){ if (HS.page > 1) hsSet({ page: HS.page - 1 }); });
  on('hsNext', 'click', function(){ if (HS.page < HS.totalPages) hsSet({ page: HS.page + 1 }); });
  on('hsLast', 'click', function(){ if (HS.page < HS.totalPages) hsSet({ page: HS.totalPages }); });
  // Deep link from the Consolidation Report: ?date=YYYY-MM-DD narrows the list
  // to that day and opens its session card(s).
  try {
    var want = new URLSearchParams(location.search).get('date');
    if (want && want.length === 10){
      HS.from = want; HS.to = want; _hsOpenDate = want; _hsDirty = true;
      var f = document.getElementById('hsFrom'), t = document.getElementById('hsTo');
      if (f) f.value = want; if (t) t.value = want;
    }
  } catch(_){}
})();`;
}

/** One page of a registered history page's sessions (see _registerHistory). */
function historySessionsPage(prefix, query) {
  const e = _lookupHistory(String(prefix || ""));
  if (!e) return { success: false, stale: true, error: "This history page has expired on the server — reload the page." };
  return historySessionsQuery(e.sessions, query, e.opts);
}

/**
 * Render the complete Paper Trade History page.
 * @param {Object} cfg
 *   routePrefix   e.g. '/orb-paper'
 *   sidebarKey    e.g. 'orbHistory'
 *   pageTitle     e.g. '🎯 ORB Paper Trade History'
 *   modalLabel    e.g. 'ORB Paper'
 *   pageDocTitle  e.g. 'ORB Paper — History'
 *   sessions      array of session objects
 *   capital       current capital (number)
 *   totalPnl      all-time net PnL (number)
 *   startCap      starting capital (number)
 *   emptyLabel    empty-state hint
 *   filter        OPTIONAL { field, label } — adds a top-bar dropdown that
 *                 narrows session cards + stat cards + Day View + Analytics by
 *                 a per-trade field (e.g. PA's patternGroup). Groups are
 *                 auto-derived from the data.
 *   extraAnalyticsHTML / extraAnalyticsJS  OPTIONAL — injected at the top of
 *                 the Analytics panel; the JS may define renderExtraAnalytics()
 *                 (called whenever Analytics renders, always on full data).
 *   replayMode    OPTIONAL — the /replay mode for "View chart"; defaults to the
 *                 route prefix. "" hides the button (a page Replay can't run).
 *   contractRow   OPTIONAL — (trade) => contract-note row, for a page whose
 *                 charges aren't the NSE schedule (the MCX commodity pages).
 */
function renderHistoryPage(cfg) {
  // Attach a contract-note row (_cn) to every trade so the Report modal can be
  // built entirely client-side from the embedded data — broker is derived from
  // the route prefix (ema_rsi_st → Zerodha rates, others → Fyers).
  const cnBroker = (cfg.broker !== undefined) ? cfg.broker : brokerForRoute(cfg.routePrefix);
  const sessions = (cfg.sessions || []).map(s => ({
    ...s,
    // A session date is written either as the ISO instant from Start or, after a
    // restart, as a trade's en-IN "4/9/2026, 09:20:15". Resolve it to the IST day
    // ONCE here so no browser has to re-parse a shape — the one place that did
    // read it as US month/day and filed a September session under April.
    istDay: istDayFromAny(s.date),
    trades: cfg.contractRow
      ? (s.trades || []).map(t => ({ ...t, _cn: cfg.contractRow(t) }))
      : attachContractNotes(s.trades || [], cnBroker),
  }));
  const allTrades = sessions.flatMap(s => (s.trades || []).map(t => ({ ...t, date: s.istDay })));
  const totalWins   = allTrades.filter(t => t.pnl > 0).length;
  const totalLosses = allTrades.filter(t => t.pnl < 0).length;
  const startCap = cfg.startCap;
  const capital  = (typeof cfg.capital === "number") ? cfg.capital : (startCap + (cfg.totalPnl || 0));
  const totalPnl = (typeof cfg.totalPnl === "number") ? cfg.totalPnl : allTrades.reduce((a, t) => a + (t.pnl || 0), 0);

  const filter = cfg.filter || null;
  // Distinct filter groups, ordered by trade count (desc), for the dropdown.
  let filterSelectHTML = "";
  if (filter && filter.field) {
    const counts = new Map();
    for (const t of allTrades) {
      const g = (t[filter.field] == null) ? "Unknown" : String(t[filter.field]);
      counts.set(g, (counts.get(g) || 0) + 1);
    }
    const groups = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    filterSelectHTML = `
      <label style="display:flex;align-items:center;gap:6px;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-2,#6d85a8);font-weight:700;font-family:'IBM Plex Mono',monospace;">
        ${esc(filter.label || "Filter")}
        <select id="historyFilter" onchange="applyHistoryFilter(this.value)" style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.7rem;font-family:'IBM Plex Mono',monospace;cursor:pointer;outline:none;">
          <option value="ALL">All (${allTrades.length})</option>
          ${groups.map(([g, n]) => `<option value="${esc(g)}">${esc(g)} (${n})</option>`).join("")}
        </select>
      </label>`;
  }

  const cardOpts = { emptyLabel: cfg.emptyLabel, filterField: filter && filter.field, replayMode: cfg.replayMode !== undefined ? cfg.replayMode : (cfg.routePrefix || "").replace(/^\//, "") };
  // Sessions are paged on the server: register this exact array (indices match
  // ALL_SESSIONS_JSON) and render page 1 inline so the first paint needs no fetch.
  _registerHistory(String(cfg.routePrefix || ""), { sessions, opts: cardOpts });
  const firstPage = historySessionsQuery(sessions, { page: 1, pageSize: 5, sort: "date", dir: "desc" }, cardOpts);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  ${faviconLink()}
  <title>${cfg.pageDocTitle || cfg.modalLabel + " — History"}</title>
  ${themeInitScript()}
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;600&display=swap" rel="stylesheet"/>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js"></script>
  <style>${historyCSS()}${historyLightCSS()}</style>
</head>
<body>
<div class="app-shell">
${buildSidebar(cfg.sidebarKey, false)}
<div class="main-content">
  <div class="top-bar">
    <div>
      <div class="top-bar-title">${cfg.pageTitle}</div>
      <div class="top-bar-meta">${sessions.length} sessions · ${allTrades.length} total trades</div>
    </div>
    <div class="top-bar-right">
      ${filterSelectHTML}
      <button id="dwToggle" class="dw-toggle" onclick="toggleDayWise()" title="Day-wise P&L summary">👁 Day P&L</button>
      <button id="anaToggle" class="dw-toggle" onclick="toggleAnalytics()" title="Performance Analytics">📊 Analytics</button>
      <button onclick="openContractNote('all')" class="export-btn" title="Contract note (gross, charges breakdown, net P&L) for all sessions">📄 Report</button>
      <button onclick="copyAiBundle(this)" class="export-btn" title="Copy an AI-ready report (context + stats + every trade) to paste into an LLM">🤖 Copy All Data</button>
      <button onclick="confirmReset()" class="reset-btn">🗑 Reset</button>
      <a href="${cfg.routePrefix}/status" style="background:#07111f;border:0.5px solid #0e1e36;color:var(--muted-1,#8ba1c2);padding:5px 11px;border-radius:6px;font-size:0.68rem;font-weight:600;text-decoration:none;cursor:pointer;">← Status</a>
    </div>
  </div>

  <div class="page">

    <div class="stat-grid" style="margin-bottom:22px;">
      <div class="sc">
        <div class="sc-label">Starting Capital</div>
        <div class="sc-val">${inr(startCap)}</div>
      </div>
      <div class="sc">
        <div class="sc-label">Current Capital</div>
        <div class="sc-val" style="color:${pnlColor(capital - startCap)};">${inr(capital)}</div>
        <div class="sc-sub">${(capital - startCap) >= 0 ? '▲' : '▼'} ${inr(Math.abs(capital - startCap))} vs start</div>
      </div>
      <div class="sc">
        <div class="sc-label" id="sumPnlLabel">All-Time PnL</div>
        <div class="sc-val" id="sumPnl" style="color:${pnlColor(totalPnl)};">${totalPnl >= 0 ? '+' : ''}${inr(totalPnl)}</div>
      </div>
      <div class="sc">
        <div class="sc-label" id="sumWrLabel">Overall Win Rate</div>
        <div class="sc-val" id="sumWr">${allTrades.length ? ((totalWins / allTrades.length) * 100).toFixed(1) + '%' : '—'}</div>
        <div class="sc-sub" id="sumWrSub">${totalWins}W · ${totalLosses}L · ${allTrades.length} trades</div>
      </div>
      <div class="sc">
        <div class="sc-label">Sessions</div>
        <div class="sc-val">${sessions.length}</div>
        <div class="sc-sub" id="sumSessionsSub">across all time</div>
      </div>
    </div>

    ${dailyFilesSectionHTML()}

    ${dayViewSectionHTML()}

    ${analyticsSectionHTML(cfg.extraAnalyticsHTML)}

    <div class="section-title">Sessions</div>
    ${sessionsToolbarHTML(firstPage)}

  </div>
</div>
</div>

${tradeModalHTML(cfg.modalLabel)}
${jsonlModalHTML()}
${contractNoteModalHTML()}

<script>${modalJS()}</script>
<script id="trades-data" type="application/json">${JSON.stringify(allTrades).replace(/<\/script>/gi, "<\\/script>")}</script>
<script id="sessions-data" type="application/json">${JSON.stringify(sessions).replace(/<\/script>/gi, "<\\/script>")}</script>
<script>
var ALL_TRADES_JSON = JSON.parse(document.getElementById('trades-data').textContent);
var ALL_SESSIONS_JSON = JSON.parse(document.getElementById('sessions-data').textContent);
var CN_STRAT_LABEL = ${JSON.stringify(cfg.modalLabel || "Contract")};
${contractNoteClientJS()}
// Resolve the trade set for a Report click and open the contract-note modal.
function openContractNote(scope, idx){
  var trades, sub, file;
  if(scope==='session'){
    var s=(ALL_SESSIONS_JSON||[])[idx]||{}; trades=s.trades||[];
    var d=s.istDay||'';
    sub='Session '+(idx+1)+(d?(' · '+d):'')+' · '+trades.length+' trade'+(trades.length!==1?'s':'');
    file=CN_STRAT_LABEL.replace(/\\s+/g,'-').toLowerCase()+'-'+(d||('session-'+(idx+1)));
  } else {
    trades=ALL_TRADES_JSON||[];
    sub='All sessions · '+trades.length+' trade'+(trades.length!==1?'s':'');
    file=CN_STRAT_LABEL.replace(/\\s+/g,'-').toLowerCase()+'-all-sessions';
  }
  openContractNoteFor(CN_STRAT_LABEL+' — Contract Note', sub, trades, file);
}
${sessionsClientJS(cfg.routePrefix, firstPage)}
${tradeModalJS()}
${dayViewAnalyticsJS({ routePrefix: cfg.routePrefix, startCap, filter })}
${cfg.extraAnalyticsJS || ""}
${dailyFilesClusterJS(cfg.routePrefix, cfg.allowDailyFileDelete)}
${tableEnhancerJS()}
// Instant hover tooltip for the entry/exit reason cells (the native title= one waits ~1s).
(function(){
  var tip = document.createElement('div');
  tip.className = 'rtip'; tip.setAttribute('role','tooltip'); tip.hidden = true;
  document.body.appendChild(tip);
  function show(td){
    var txt = td.getAttribute('data-rtip'); if (!txt) return;
    tip.textContent = txt; tip.hidden = false;
    var r = td.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    var x = Math.max(8, Math.min(r.left, innerWidth - w - 8));
    var y = r.bottom + 6; if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 6);
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  }
  function hide(){ tip.hidden = true; }
  document.addEventListener('mouseover', function(e){ var td = e.target.closest && e.target.closest('[data-rtip]'); if (td) show(td); });
  document.addEventListener('mouseout', function(e){ var td = e.target.closest && e.target.closest('[data-rtip]'); if (td && !td.contains(e.relatedTarget)) hide(); });
  addEventListener('scroll', hide, true);
})();
// Everything above is wired — fetch the session list now if a ?date= deep link
// (Consolidation Report → this day's cards, opened) or ?filter= changed it.
_hsReady = true;
if (_hsDirty) loadHistSessions();
</script>
</body>
</html>`;
}

module.exports = {
  renderHistoryPage,
  buildSessionCards,
  dailyFilesSectionHTML,
  dailyFilesClusterJS,
  jsonlModalHTML,
  dailyFilesPaginate,
  historySessionsQuery,
  historySessionsPage,
  themeInitScript,
  historyLightCSS,
};
