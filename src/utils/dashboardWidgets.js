/**
 * dashboardWidgets.js — the Dashboard's performance panel (KPI tiles beside the
 * session table) and the widget grid below the cumulative curve.
 * ─────────────────────────────────────────────────────────────────────────────
 * Everything is computed client-side from the paper trade list the Dashboard
 * already fetched (/consolidation/data?enabledOnly=1) after the page's own Range
 * and market filters — so it adds no broker or status calls. Two extra polls:
 * /health (uptime, memory, broker + Telegram + circuit-breaker state) and
 * /api/market-snapshot (NIFTY / BANK NIFTY / VIX — the ticker in the toolbar
 * and the Market card; 5 s in session, 60 s outside, server-cached).
 *
 * Gated by UI_DASHBOARD_WIDGETS (Settings → Menu Visibility).
 * Client code is a real function serialised with toString(), so it needs no
 * escaping inside the page's template literal.
 * ─────────────────────────────────────────────────────────────────────────────
 */

function enabled() {
  return String(process.env.UI_DASHBOARD_WIDGETS || "true").toLowerCase() === "true";
}

function widgetsCSS() {
  return `
  /* Session table + KPI panel side by side on wide screens. */
  .dw-top { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; align-items:stretch; }
  @media (min-width:1100px) { .dw-top.dw-two { grid-template-columns:minmax(0,1fr) minmax(0,1.1fr); } }
  .dw-top + .dw-grid { margin-top:10px; }
  .dw-col { display:flex; flex-direction:column; gap:10px; min-width:0; }
  .dw-col > .dw-mkt { flex:1 1 auto; }

  /* Live ticker — sits in the toolbar row left of the quick links. */
  .mk-strip { display:flex; gap:6px; flex:0 1 auto; min-width:0; }
  .mk-chip { flex:0 0 auto; min-width:0; display:flex; align-items:center; gap:8px; min-height:30px; padding:0 10px; box-sizing:border-box; border-radius:7px; border:1px solid var(--dh-border); background:var(--dh-card); text-decoration:none; }
  .mk-top { display:flex; align-items:center; gap:6px; min-width:0; }
  .mk-l { font-size:0.6rem; font-weight:700; letter-spacing:0.6px; color:var(--dh-muted); white-space:nowrap; }
  .mk-v { font-size:0.8rem; font-weight:700; color:var(--dh-text); font-variant-numeric:tabular-nums; white-space:nowrap; }
  .mk-c { font-size:0.66rem; font-weight:600; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .mk-live { width:6px; height:6px; border-radius:50%; background:var(--dh-zero); flex-shrink:0; align-self:center; }
  .mk-live.on { background:var(--dh-pos); animation:dwpulse 1.6s infinite; }

  /* Market card — one column per index. */
  .mk-grid { display:grid; grid-template-columns:repeat(3, minmax(0,1fr)); gap:8px; }
  .mk-q { background:var(--dh-inset); border:1px solid var(--dh-line); border-radius:8px; padding:8px 10px; min-width:0; display:flex; flex-direction:column; gap:4px; }
  .mk-q .mk-big { font-size:1.2rem; font-weight:700; color:var(--dh-text); font-variant-numeric:tabular-nums; white-space:nowrap; }
  .mk-ohlc { display:grid; grid-template-columns:auto 1fr; gap:2px 8px; font-size:0.68rem; font-variant-numeric:tabular-nums; }
  .mk-ohlc span:nth-child(odd) { color:var(--dh-dim); }
  .mk-ohlc span:nth-child(even) { text-align:right; color:var(--dh-text); }
  .mk-rng { position:relative; height:6px; border-radius:3px; background:linear-gradient(90deg, rgba(239,68,68,0.35), rgba(16,185,129,0.35)); margin:4px 0 0; }
  .mk-rng > i { position:absolute; top:-3px; width:3px; height:12px; border-radius:2px; background:var(--dh-text); transform:translateX(-50%); }
  .mk-rngl { display:flex; justify-content:space-between; font-size:0.6rem; color:var(--dh-dim); font-variant-numeric:tabular-nums; }
  .mk-qh { display:flex; align-items:center; justify-content:space-between; gap:6px; min-height:18px; }
  .mk-reg { flex-shrink:0; font-size:0.6rem; font-weight:700; letter-spacing:0.5px; padding:2px 7px; border-radius:4px; border:1px solid currentColor; }
  .mk-msg { font-size:0.72rem; color:var(--dh-dim); padding:10px 4px; text-align:center; }
  @media (max-width:640px) {
    .mk-strip { flex:0 0 auto; width:100%; gap:6px; }
    .mk-chip { flex:1 1 0; flex-direction:column; align-items:stretch; gap:1px; padding:6px 8px; min-height:44px; justify-content:center; }
    .mk-top { flex-wrap:wrap; gap:0 4px; }
    .mk-v { margin-left:0; flex-basis:100%; font-size:0.86rem; }
    .mk-grid { grid-template-columns:minmax(0,1fr); }
  }
  .dw-card { background:var(--dh-card); border:1px solid var(--dh-border); border-radius:9px; padding:10px 12px 12px; min-width:0; display:flex; flex-direction:column; }
  .dw-hd { display:flex; align-items:center; gap:8px; padding-bottom:6px; margin-bottom:8px; border-bottom:1px solid var(--dh-line); }
  .dw-t { font-size:0.66rem; font-weight:700; text-transform:uppercase; letter-spacing:1.2px; color:var(--dh-muted); }
  .dw-note { margin-left:auto; font-size:0.66rem; color:var(--dh-dim); font-family:'IBM Plex Mono',monospace; text-align:right; }
  .dw-kpis { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:8px; }
  .dw-k { background:var(--dh-inset); border:1px solid var(--dh-line); border-radius:8px; padding:7px 10px; min-width:0; }
  .dw-kl { font-size:0.6rem; font-weight:700; letter-spacing:0.6px; text-transform:uppercase; color:var(--dh-dim); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .dw-kv { font-size:1.05rem; font-weight:700; color:var(--dh-text); font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:2px; }
  .dw-ks { font-size:0.64rem; color:var(--dh-dim); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:1px; }
  .dw-bar { height:4px; border-radius:2px; background:var(--dh-neg); margin-top:5px; overflow:hidden; }
  .dw-bar > i { display:block; height:100%; background:var(--dh-pos); }
  .dw-empty { padding:16px 8px; text-align:center; color:var(--dh-dim); font-size:0.74rem; }

  /* Widget grid — 3 across on desktop, 2 on laptop/tablet, 1 on phones. */
  .dw-grid { display:grid; grid-template-columns:repeat(3, minmax(0,1fr)); gap:10px; }
  @media (max-width:1279px) { .dw-grid { grid-template-columns:repeat(2, minmax(0,1fr)); } }
  @media (min-width:1280px) { .dw-grid.dw-grid-4 { grid-template-columns:repeat(4, minmax(0,1fr)); } }
  @media (max-width:760px)  { .dw-grid, .dw-grid.dw-grid-4 { grid-template-columns:minmax(0,1fr); } }
  .dw-link { font-size:0.66rem; font-weight:600; color:var(--dh-blue); text-decoration:none; padding:3px 8px; border:1px solid var(--dh-border); border-radius:5px; font-family:inherit; }
  .dw-link:hover { border-color:var(--dh-focus); }
  @keyframes dwpulse { 0%,100% { opacity:1; } 50% { opacity:0.3; } }
  /* Every widget body is the same height so a row of cards lines up; long
     lists scroll inside their card instead of stretching the whole row. */
  .dw-chart { position:relative; height:230px; }
  .dw-scroll { overflow:auto; -webkit-overflow-scrolling:touch; max-height:230px; }
  /* sharedNav turns every <table> into display:block on phones; these sit in
     their own scroll box already, so keep them real tables that fill the card. */
  .dw-scroll > .dw-tbl { display:table; max-width:none; overflow:visible; }
  .dw-scroll .dw-tbl thead th { position:sticky; top:0; background:var(--dh-card); z-index:1; }
  .dw-tbl .l { text-align:left !important; }
  .dw-tbl .c { text-align:center !important; }
  .dw-tbl { width:100%; border-collapse:collapse; font-size:0.74rem; color:var(--dh-text); font-variant-numeric:tabular-nums; }
  .dw-tbl th { font-size:0.6rem; font-weight:700; letter-spacing:0.5px; text-transform:uppercase; color:var(--dh-dim); text-align:right; padding:4px 6px; border-bottom:1px solid var(--dh-line); white-space:nowrap; }
  .dw-tbl td { padding:5px 6px; text-align:right; border-bottom:1px solid var(--dh-line); white-space:nowrap; }
  .dw-tbl th:first-child, .dw-tbl td:first-child { text-align:left; }
  .dw-tbl tr:last-child td { border-bottom:none; }
  .dw-tbl .dw-sub { display:block; font-size:0.62rem; color:var(--dh-dim); max-width:190px; overflow:hidden; text-overflow:ellipsis; }
  .dw-dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px; background:var(--acc,#3b82f6); vertical-align:middle; }
  .dw-side { display:inline-block; font-size:0.6rem; font-weight:700; padding:1px 5px; border-radius:3px; border:1px solid var(--dh-line); color:var(--dh-muted); }
  .dw-side.ce { color:var(--dh-pos); border-color:rgba(16,185,129,0.35); }
  .dw-side.pe { color:var(--dh-neg); border-color:rgba(239,68,68,0.35); }
  .dw-hbar { position:relative; height:6px; background:var(--dh-inset); border-radius:3px; min-width:50px; }
  .dw-hbar > i { position:absolute; top:0; bottom:0; border-radius:3px; }
  .dw-rows { display:flex; flex-direction:column; gap:6px; }
  .dw-row { display:grid; grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) auto; gap:8px; align-items:center; font-size:0.74rem; color:var(--dh-text); }
  .dw-row .dw-rl { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .dw-row .dw-rv { font-variant-numeric:tabular-nums; white-space:nowrap; text-align:right; }
  .dw-split { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .dw-hl { display:grid; grid-template-columns:1fr 1fr; gap:6px 12px; font-size:0.74rem; }
  .dw-hl > div { display:flex; justify-content:space-between; gap:8px; padding:5px 0; border-bottom:1px solid var(--dh-line); }
  .dw-hl span:first-child { color:var(--dh-dim); }
  .dw-hl b { font-weight:600; color:var(--dh-text); font-variant-numeric:tabular-nums; }
  .dw-ok { color:var(--dh-pos) !important; } .dw-bad { color:var(--dh-neg) !important; } .dw-warn { color:#f59e0b !important; }
  @media (max-width:640px) {
    .dw-kpis { grid-template-columns:repeat(2, minmax(0,1fr)); }
    .dw-kv { font-size:1rem; }
    .dw-tbl td { padding:8px 6px; }
  }`;
}

function perfHTML() {
  return `
  <section class="dw-card" id="dwPerf" aria-label="Performance">
    <div class="dw-hd"><span class="dw-t">Performance</span><span class="dw-note" id="dwPerfNote">—</span></div>
    <div id="dwKpis" class="dw-kpis"><div class="dw-empty" style="grid-column:1/-1;">Loading…</div></div>
  </section>`;
}
function marketHTML() {
  return `
  <section class="dw-card dw-mkt" id="dwMkt" aria-label="Market — NIFTY, BANK NIFTY, India VIX">
    <div class="dw-hd"><span class="dw-t">Market</span><span class="dw-note" id="dwMktNote">—</span></div>
    <div id="dwMktBody"><div class="mk-msg">Loading prices…</div></div>
  </section>`;
}
// Dashboard: Performance over Market, as one column beside the session table.
function panelHTML() {
  return `<div class="dw-col">${perfHTML()}${marketHTML()}</div>`;
}

// Compact live ticker for the toolbar row (NIFTY · BANK NIFTY · VIX).
function tickerHTML() {
  const chip = (k, l) => `<div class="mk-chip" id="mkChip-${k}" title="${l}"><div class="mk-top"><span class="mk-live" id="mkLive-${k}"></span><span class="mk-l">${l}</span><span class="mk-v" id="mkV-${k}">—</span></div><span class="mk-c dh-zero" id="mkC-${k}">&nbsp;</span></div>`;
  return `<div class="mk-strip" id="mkStrip" aria-live="polite">${chip("NIFTY", "NIFTY 50")}${chip("BANKNIFTY", "BANK NIFTY")}${chip("VIX", "INDIA VIX")}</div>`;
}

// opts.only — card ids to include, in that order (default: all nine).
// opts.cols4 — 4-across on wide screens (an 8-card set lines up as 4 + 4).
// opts.head === false — no section heading (the page writes its own).
function gridHTML(opts = {}) {
  const card = (id, title, body, note) => `
    <section class="dw-card" id="${id}" aria-label="${title}">
      <div class="dw-hd"><span class="dw-t">${title}</span><span class="dw-note" id="${id}Note">${note || ""}</span></div>
      ${body}
    </section>`;
  const chart = (id) => `<div class="dw-chart"><canvas id="${id}"></canvas></div><div class="dw-empty" id="${id}Empty" style="display:none;">No trades in this range</div>`;
  const cards = {
    dwDaily:  () => card("dwDaily", opts.dailyTitle || "Daily P&amp;L", chart("dwDailyChart")),
    dwDD:     () => card("dwDD", "Drawdown", chart("dwDDChart")),
    dwHour:   () => card("dwHour", "P&amp;L by entry hour", chart("dwHourChart")),
    dwBoard:  () => card("dwBoard", "Strategy leaderboard", `<div class="dw-scroll" id="dwBoardBody"></div>`),
    dwRecent: () => card("dwRecent", "Recent trades", `<div class="dw-scroll" id="dwRecentBody"></div>`, `<a href="/consolidation" class="dw-link">All →</a>`),
    dwDow:    () => card("dwDow", "P&amp;L by weekday", chart("dwDowChart")),
    dwSide:   () => card("dwSide", "CE vs PE", `<div id="dwSideBody"></div>`),
    dwExit:   () => card("dwExit", "Exit reasons", `<div id="dwExitBody"></div>`),
    dwHealth: () => card("dwHealth", "System health", `<div id="dwHealthBody"><div class="dw-empty">Loading…</div></div>`),
  };
  const ids = (opts.only || Object.keys(cards)).filter((k) => cards[k]);
  const head = opts.head === false ? "" : `
  <div class="dh-h"><h2>${opts.title || "Trading analytics"}</h2><span class="dh-h-note">${opts.note || "Paper trades · uses the Range and market filter above"}</span></div>`;
  return `${head}
  <div class="dw-grid${opts.cols4 ? " dw-grid-4" : ""}" id="dwGrid">${ids.map((k) => cards[k]()).join("")}
  </div>`;
}

// ── Client code (serialised) ────────────────────────────────────────────────
function client() {
  var CFG = window.DW_CFG || { labels: {}, accents: {} };
  var charts = {};

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function inr(n, dp) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    var s = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: dp || 0, maximumFractionDigits: dp || 0 });
    return (n < 0 ? '-₹' : '₹') + s;
  }
  function sinr(n) { return (n > 0 ? '+' : '') + inr(n); }
  function cls(n) { return n > 0 ? 'dh-pos' : (n < 0 ? 'dh-neg' : 'dh-zero'); }
  function isLight() { return document.documentElement.getAttribute('data-theme') === 'light'; }
  function label(mode) { var k = String(mode || '').toUpperCase(); return CFG.labels[k] || k || '—'; }
  function accent(mode) { return CFG.accents[String(mode || '').toUpperCase()] || '#3b82f6'; }
  // entryTime is "DD/MM/YYYY, HH:MM:SS" — the clock part sorts and buckets.
  function clock(t) { var m = /(\d{1,2}):(\d{2})/.exec(String((t && t.entryTime) || '').split(',').pop()); return m ? (m[1].length < 2 ? '0' + m[1] : m[1]) + ':' + m[2] : ''; }
  function sortKey(t) { return (t.date || '') + ' ' + clock(t); }
  function sorted(trades) { return trades.slice().sort(function (a, b) { return sortKey(a).localeCompare(sortKey(b)); }); }
  function exitCat(t) {
    var r = String(t.exitCategory || t.exitReason || '').trim();
    if (!r) return 'Unknown';
    r = r.split(/\s[—–-]\s|\(|\||:\s/)[0].trim();
    return r.length > 30 ? r.slice(0, 29) + '…' : (r || 'Unknown');
  }

  function stats(trades) {
    var s = { n: trades.length, net: 0, w: 0, l: 0, gw: 0, gl: 0, maxW: 0, maxL: 0, dd: 0, days: {}, streak: '' };
    var cum = 0, peak = 0;
    sorted(trades).forEach(function (t) {
      var p = +t.pnl || 0;
      s.net += p; cum += p;
      if (p > 0) { s.w++; s.gw += p; if (p > s.maxW) s.maxW = p; }
      else if (p < 0) { s.l++; s.gl += -p; if (p < s.maxL) s.maxL = p; }
      if (cum > peak) peak = cum;
      if (peak - cum > s.dd) s.dd = peak - cum;
      s.days[t.date] = (s.days[t.date] || 0) + p;
    });
    var seq = sorted(trades).filter(function (t) { return (+t.pnl || 0) !== 0; });
    if (seq.length) {
      var last = (+seq[seq.length - 1].pnl) > 0, k = 0;
      for (var i = seq.length - 1; i >= 0 && ((+seq[i].pnl) > 0) === last; i--) k++;
      s.streak = k + (last ? 'W' : 'L');
    }
    var dk = Object.keys(s.days);
    s.dayCount = dk.length;
    s.greenDays = dk.filter(function (d) { return s.days[d] > 0; }).length;
    s.best = null; s.worst = null;
    dk.forEach(function (d) {
      if (!s.best || s.days[d] > s.best.v) s.best = { d: d, v: s.days[d] };
      if (!s.worst || s.days[d] < s.worst.v) s.worst = { d: d, v: s.days[d] };
    });
    s.wr = (s.w + s.l) ? Math.round(100 * s.w / (s.w + s.l)) : 0;
    s.pf = s.gl ? s.gw / s.gl : (s.gw ? Infinity : 0);
    s.avgW = s.w ? s.gw / s.w : 0;
    s.avgL = s.l ? -s.gl / s.l : 0;
    s.exp = s.n ? s.net / s.n : 0;
    s.rr = s.avgL ? s.avgW / -s.avgL : 0;
    return s;
  }

  function tile(lbl, val, sub, valCls, extra) {
    return '<div class="dw-k"><div class="dw-kl">' + lbl + '</div><div class="dw-kv ' + (valCls || '') + '">' + val + '</div>'
      + (sub ? '<div class="dw-ks">' + sub + '</div>' : '') + (extra || '') + '</div>';
  }
  function fmtPF(pf) { return pf === Infinity ? '∞' : pf.toFixed(2); }
  function dm(d) { if (!d) return ''; var p = d.split('-'); return p[2] + '/' + p[1]; }

  function renderKpis(s) {
    var el = document.getElementById('dwKpis');
    if (!el) return;
    if (!s.n) { el.innerHTML = '<div class="dw-empty" style="grid-column:1/-1;">No paper trades in this range</div>'; return; }
    el.innerHTML = [
      tile('Net P&amp;L', sinr(s.net), s.n + ' trades · ' + s.dayCount + ' day' + (s.dayCount === 1 ? '' : 's'), cls(s.net)),
      tile('Win rate', s.wr + '%', s.w + 'W / ' + s.l + 'L', s.wr >= 50 ? 'dh-pos' : 'dh-neg',
        '<div class="dw-bar" title="Wins vs losses"><i style="width:' + s.wr + '%"></i></div>'),
      tile('Profit factor', fmtPF(s.pf), 'gross win ÷ gross loss', s.pf >= 1 ? 'dh-pos' : 'dh-neg'),
      tile('Expectancy', sinr(Math.round(s.exp)), 'avg P&amp;L per trade', cls(s.exp)),
      tile('Avg win', inr(s.avgW), 'best ' + inr(s.maxW), 'dh-pos'),
      tile('Avg loss', inr(s.avgL), 'worst ' + inr(s.maxL), 'dh-neg'),
      tile('Reward : risk', s.rr ? s.rr.toFixed(2) : '—', 'avg win ÷ avg loss', s.rr >= 1 ? 'dh-pos' : (s.rr ? 'dh-neg' : '')),
      tile('Max drawdown', s.dd ? '-' + inr(s.dd) : '₹0', s.dd && s.net > 0 ? 'net ÷ DD = ' + (s.net / s.dd).toFixed(2) : 'peak to trough', s.dd ? 'dh-neg' : 'dh-zero'),
      tile('Best day', s.best ? sinr(s.best.v) : '—', s.best ? dm(s.best.d) : '', s.best ? cls(s.best.v) : ''),
      tile('Worst day', s.worst ? sinr(s.worst.v) : '—', s.worst ? dm(s.worst.d) : '', s.worst ? cls(s.worst.v) : ''),
      tile('Green days', s.greenDays + ' / ' + s.dayCount, s.dayCount ? Math.round(100 * s.greenDays / s.dayCount) + '% of days' : '', s.greenDays * 2 >= s.dayCount ? 'dh-pos' : 'dh-neg'),
      tile('Streak', s.streak || '—', 'current run', /W$/.test(s.streak) ? 'dh-pos' : (s.streak ? 'dh-neg' : '')),
    ].join('');
  }

  function themeCols() {
    var light = isLight();
    return { grid: light ? '#e0e4ea' : '#1a2236', tick: light ? '#64748b' : '#6b7f9e',
      pos: light ? '#059669' : '#10b981', neg: light ? '#dc2626' : '#ef4444' };
  }
  function showChart(id, has) {
    var c = document.getElementById(id), e = document.getElementById(id + 'Empty');
    if (c && c.parentElement) c.parentElement.style.display = has ? '' : 'none';
    if (e) e.style.display = has ? 'none' : 'block';
  }
  function bar(id, labels, values, tipLabels) {
    if (!document.getElementById(id)) return;   // card not on this page
    if (charts[id]) { charts[id].destroy(); charts[id] = null; }
    var has = values.some(function (v) { return v !== 0; });
    showChart(id, has);
    if (!has || typeof Chart === 'undefined') return;
    var c = themeCols();
    charts[id] = new Chart(document.getElementById(id), {
      type: 'bar',
      data: { labels: labels, datasets: [{ data: values, borderRadius: 3, maxBarThickness: 28,
        backgroundColor: values.map(function (v) { return v >= 0 ? c.pos : c.neg; }) }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: {
          title: function (it) { return tipLabels ? tipLabels[it[0].dataIndex] : it[0].label; },
          label: function (ctx) { return sinr(ctx.parsed.y); } } } },
        scales: {
          x: { ticks: { color: c.tick, font: { size: 9 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 10 }, grid: { display: false } },
          y: { ticks: { color: c.tick, font: { size: 9 }, callback: function (v) { return inr(v); } }, grid: { color: c.grid } },
        },
      },
    });
  }

  function renderDaily(s) {
    var days = Object.keys(s.days).sort();
    bar('dwDailyChart', days.map(dm), days.map(function (d) { return Math.round(s.days[d]); }), days);
    var n = document.getElementById('dwDailyNote');
    if (n) n.textContent = days.length ? s.greenDays + ' green · ' + (days.length - s.greenDays) + ' red' : '';
  }

  function renderDD(trades) {
    var id = 'dwDDChart';
    if (!document.getElementById(id)) return;
    if (charts[id]) { charts[id].destroy(); charts[id] = null; }
    var cum = 0, peak = 0, lbl = [], dd = [], tip = [], max = 0;
    sorted(trades).forEach(function (t) {
      cum += +t.pnl || 0; if (cum > peak) peak = cum;
      var d = cum - peak; if (d < max) max = d;
      lbl.push(dm(t.date)); tip.push(t.date + ' ' + clock(t) + ' · ' + label(t.mode)); dd.push(Math.round(d));
    });
    showChart(id, trades.length > 0);
    var n = document.getElementById('dwDDNote');
    if (n) n.textContent = trades.length ? 'max ' + inr(max) + ' · now ' + inr(dd[dd.length - 1] || 0) : '';
    if (!trades.length || typeof Chart === 'undefined') return;
    var c = themeCols();
    charts[id] = new Chart(document.getElementById(id), {
      type: 'line',
      data: { labels: lbl, datasets: [{ data: dd, borderColor: c.neg, backgroundColor: 'rgba(239,68,68,0.15)',
        fill: true, borderWidth: 1.5, pointRadius: 0, tension: 0.15 }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { display: false }, tooltip: { callbacks: {
          title: function (it) { return tip[it[0].dataIndex]; },
          label: function (ctx) { return 'Drawdown ' + inr(ctx.parsed.y); } } } },
        scales: {
          x: { ticks: { display: false }, grid: { display: false } },
          y: { max: 0, ticks: { color: c.tick, font: { size: 9 }, callback: function (v) { return inr(v); } }, grid: { color: c.grid } },
        },
      },
    });
  }

  function renderBoard(trades) {
    var el = document.getElementById('dwBoardBody');
    if (!el) return;
    var by = {};
    trades.forEach(function (t) {
      var k = String(t.mode || '').toUpperCase();
      var b = by[k] || (by[k] = { k: k, net: 0, n: 0, w: 0, l: 0, gw: 0, gl: 0 });
      var p = +t.pnl || 0; b.net += p; b.n++;
      if (p > 0) { b.w++; b.gw += p; } else if (p < 0) { b.l++; b.gl -= p; }
    });
    var rows = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b.net - a.net; });
    if (!rows.length) { el.innerHTML = '<div class="dw-empty">No trades in this range</div>'; return; }
    var max = rows.reduce(function (m, r) { return Math.max(m, Math.abs(r.net)); }, 0) || 1;
    el.innerHTML = '<table class="dw-tbl"><thead><tr><th>Strategy</th><th>Net</th><th>Trades</th><th>WR</th><th>PF</th></tr></thead><tbody>'
      + rows.map(function (r) {
        var wr = (r.w + r.l) ? Math.round(100 * r.w / (r.w + r.l)) : 0;
        var pf = r.gl ? r.gw / r.gl : (r.gw ? Infinity : 0);
        var w = Math.round(100 * Math.abs(r.net) / max);
        return '<tr><td><span class="dw-dot" style="--acc:' + esc(accent(r.k)) + '"></span>' + esc(label(r.k))
          + '<span class="dw-hbar" style="display:block;margin-top:3px;"><i style="left:0;width:' + w + '%;background:' + (r.net >= 0 ? 'var(--dh-pos)' : 'var(--dh-neg)') + ';opacity:0.6"></i></span></td>'
          + '<td class="' + cls(r.net) + '">' + sinr(Math.round(r.net)) + '</td><td>' + r.n + '</td>'
          + '<td class="' + (wr >= 50 ? 'dh-pos' : 'dh-neg') + '">' + wr + '%</td><td>' + fmtPF(pf) + '</td></tr>';
      }).join('') + '</tbody></table>';
    var n = document.getElementById('dwBoardNote');
    if (n) n.textContent = rows.length + ' strateg' + (rows.length === 1 ? 'y' : 'ies');
  }

  function renderRecent(trades) {
    var el = document.getElementById('dwRecentBody');
    if (!el) return;
    var last = sorted(trades).slice(-8).reverse();
    if (!last.length) { el.innerHTML = '<div class="dw-empty">No trades in this range</div>'; return; }
    el.innerHTML = '<table class="dw-tbl"><thead><tr><th>Time</th><th class="l">Strategy</th><th class="c">Side</th><th>P&amp;L</th></tr></thead><tbody>'
      + last.map(function (t) {
        var side = String(t.optionType || t.side || '').toUpperCase();
        var sc = /CE|BUY|LONG/.test(side) ? 'ce' : (/PE|SELL|SHORT/.test(side) ? 'pe' : '');
        var p = +t.pnl || 0;
        return '<tr><td>' + esc(dm(t.date)) + ' <span style="color:var(--dh-dim)">' + esc(clock(t)) + '</span></td>'
          + '<td class="l"><span class="dw-dot" style="--acc:' + esc(accent(t.mode)) + '"></span>' + esc(label(t.mode))
          + '<span class="dw-sub" title="' + esc(t.exitReason) + '">' + esc(exitCat(t)) + '</span></td>'
          + '<td class="c"><span class="dw-side ' + sc + '">' + esc(side || '—') + '</span></td>'
          + '<td class="' + cls(p) + '">' + sinr(Math.round(p)) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderHour(trades) {
    var hrs = [9, 10, 11, 12, 13, 14, 15], v = {}, n = {};
    hrs.forEach(function (h) { v[h] = 0; n[h] = 0; });
    trades.forEach(function (t) {
      var c = clock(t); if (!c) return;
      var h = parseInt(c, 10); if (!(h in v)) return;
      v[h] += +t.pnl || 0; n[h]++;
    });
    bar('dwHourChart', hrs.map(function (h) { return h + ':00'; }), hrs.map(function (h) { return Math.round(v[h]); }),
      hrs.map(function (h) { return h + ':00–' + h + ':59 · ' + n[h] + ' trade' + (n[h] === 1 ? '' : 's'); }));
    var best = hrs.slice().sort(function (a, b) { return v[b] - v[a]; })[0];
    var note = document.getElementById('dwHourNote');
    if (note) note.textContent = trades.length && v[best] > 0 ? 'best ' + best + ':00' : '';
  }

  function renderDow(trades) {
    var names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], v = [0, 0, 0, 0, 0], n = [0, 0, 0, 0, 0];
    trades.forEach(function (t) {
      if (!t.date) return;
      var d = new Date(t.date + 'T00:00:00Z').getUTCDay() - 1;
      if (d < 0 || d > 4) return;
      v[d] += +t.pnl || 0; n[d]++;
    });
    bar('dwDowChart', names, v.map(Math.round), names.map(function (x, i) { return x + ' · ' + n[i] + ' trade' + (n[i] === 1 ? '' : 's'); }));
  }

  function renderSide(trades) {
    var el = document.getElementById('dwSideBody');
    if (!el) return;
    var g = { CE: [], PE: [] };
    trades.forEach(function (t) {
      var s = String(t.optionType || t.side || '').toUpperCase();
      if (/CE|BUY|LONG/.test(s)) g.CE.push(t); else if (/PE|SELL|SHORT/.test(s)) g.PE.push(t);
    });
    if (!g.CE.length && !g.PE.length) { el.innerHTML = '<div class="dw-empty">No trades in this range</div>'; return; }
    function col(key, title) {
      var s = stats(g[key]);
      return '<div class="dw-k"><div class="dw-kl">' + title + '</div><div class="dw-kv ' + cls(s.net) + '">' + sinr(Math.round(s.net)) + '</div>'
        + '<div class="dw-ks">' + s.n + ' trades · WR ' + s.wr + '%</div>'
        + '<div class="dw-ks">PF ' + fmtPF(s.pf) + ' · exp ' + sinr(Math.round(s.exp)) + '</div>'
        + '<div class="dw-bar"><i style="width:' + s.wr + '%"></i></div></div>';
    }
    var tot = g.CE.length + g.PE.length;
    el.innerHTML = '<div class="dw-split">' + col('CE', 'CE · bullish') + col('PE', 'PE · bearish') + '</div>'
      + '<div class="dw-ks" style="margin-top:8px;">Mix: ' + Math.round(100 * g.CE.length / tot) + '% CE / ' + Math.round(100 * g.PE.length / tot) + '% PE</div>';
  }

  function renderExit(trades) {
    var el = document.getElementById('dwExitBody');
    if (!el) return;
    var by = {};
    trades.forEach(function (t) { var k = exitCat(t); var b = by[k] || (by[k] = { k: k, n: 0, net: 0 }); b.n++; b.net += +t.pnl || 0; });
    var rows = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 7);
    if (!rows.length) { el.innerHTML = '<div class="dw-empty">No trades in this range</div>'; return; }
    var maxN = rows[0].n;
    el.innerHTML = '<div class="dw-rows">' + rows.map(function (r) {
      return '<div class="dw-row"><span class="dw-rl" title="' + esc(r.k) + '">' + esc(r.k) + ' <span style="color:var(--dh-dim)">×' + r.n + '</span></span>'
        + '<span class="dw-hbar"><i style="left:0;width:' + Math.round(100 * r.n / maxN) + '%;background:' + (r.net >= 0 ? 'var(--dh-pos)' : 'var(--dh-neg)') + ';opacity:0.7"></i></span>'
        + '<span class="dw-rv ' + cls(r.net) + '">' + sinr(Math.round(r.net)) + '</span></div>';
    }).join('') + '</div>';
  }

  // opts.note — Performance header note (default: the Range select's label).
  // opts.daily — trades for the Daily P&L chart when it should cover more than
  // `trades` (the Real-Time page charts recent sessions around today's numbers).
  function render(trades, opts) {
    trades = trades || [];
    opts = opts || {};
    var s = stats(trades);
    var sel = document.getElementById('dashRangeSel');
    var rl = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
    var note = document.getElementById('dwPerfNote');
    if (note) note.textContent = opts.note || ((rl || 'All') + ' · paper');
    renderKpis(s);
    renderDaily(opts.daily ? stats(opts.daily) : s);
    renderDD(trades);
    renderBoard(trades);
    renderRecent(trades);
    renderHour(trades);
    renderDow(trades);
    renderSide(trades);
    renderExit(trades);
  }

  // ── System health (/health) — every 30 s while visible ───────────────────
  function fmtUp(sec) {
    sec = +sec || 0;
    var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    return (d ? d + 'd ' : '') + (d || h ? h + 'h ' : '') + m + 'm';
  }
  var _hLast = null;
  function renderHealth(h, err) {
    var el = document.getElementById('dwHealthBody');
    if (!el) return;
    if (!h) {
      // Keep the last good values on screen; just flag that the poll failed.
      var note = document.getElementById('dwHealthNote');
      if (note) { note.textContent = err || 'could not load'; note.className = 'dw-note dw-bad'; }
      if (!_hLast) el.innerHTML = '<div class="dw-empty">Could not load health</div>';
      return;
    }
    _hLast = h;
    function row(k, v, c) { return '<div><span>' + k + '</span><b class="' + (c || '') + '">' + v + '</b></div>'; }
    var tg = h.telegram || {};
    var br = h.breakers || {};
    var open = Object.keys(br).filter(function (k) { return br[k] && br[k].state && br[k].state !== 'CLOSED'; });
    el.innerHTML = '<div class="dw-hl">'
      + row('Server', h.status === 'ok' ? 'Online' : esc(h.status), h.status === 'ok' ? 'dw-ok' : 'dw-bad')
      + row('Uptime', fmtUp(h.uptime))
      + row('Heap memory', (+h.memoryMB || 0) + ' MB', h.memoryMB > 800 ? 'dw-warn' : '')
      + row('Fyers', h.fyers ? 'Connected' : 'Disconnected', h.fyers ? 'dw-ok' : 'dw-bad')
      + row('Zerodha', h.zerodha ? 'Connected' : 'Disconnected', h.zerodha ? 'dw-ok' : 'dw-bad')
      + row('Telegram', !tg.configured ? 'Off' : (tg.ok ? 'OK' : 'Failing (' + (tg.failCount || 0) + ')'), !tg.configured ? '' : (tg.ok ? 'dw-ok' : 'dw-bad'))
      + row('Breakers', open.length ? esc(open.join(', ')) + ' open' : 'All closed', open.length ? 'dw-bad' : 'dw-ok')
      + row('Checked', new Date(h.timestamp || Date.now()).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' }))
      + '</div>';
    var n = document.getElementById('dwHealthNote');
    if (n) { n.textContent = 'every 30s'; n.className = 'dw-note'; }
  }
  function pollHealth() {
    if (document.hidden) return;
    fetch('/health', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (h) { renderHealth(h); })
      .catch(function (e) { renderHealth(null, (e && e.message) || 'offline'); });
  }
  if (document.getElementById('dwHealth')) {
    pollHealth();
    setInterval(pollHealth, 30000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) pollHealth(); });
  }

  // ── Market: NIFTY / BANK NIFTY / VIX (/api/market-snapshot) ────────────
  // 5 s while the market is open, 60 s otherwise; a failed poll keeps the last
  // prices on screen and says so rather than blanking them.
  function px(n) { return typeof n === 'number' && isFinite(n) ? n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'; }
  function chg(q) {
    if (!q || typeof q.ch !== 'number') return '';
    return (q.ch > 0 ? '▲ +' : (q.ch < 0 ? '▼ ' : '')) + px(q.ch) + ' (' + (q.chp > 0 ? '+' : '') + (typeof q.chp === 'number' ? q.chp.toFixed(2) : '—') + '%)';
  }
  // VIX bands come from the EMA_RSI_ST / global VIX keys (VIX_STRONG_ONLY,
  // VIX_MAX_ENTRY); other strategies may use their own thresholds.
  function vixRegime(v, b) {
    if (typeof v !== 'number') return null;
    b = b || {};
    if (v > (b.maxEntry || 20)) return { t: 'HIGH', c: 'dw-bad', d: 'above entry cap ' + (b.maxEntry || 20) };
    if (v > (b.strongOnly || 16)) return { t: 'ELEVATED', c: 'dw-warn', d: 'strong signals only above ' + (b.strongOnly || 16) };
    if (v < 12) return { t: 'CALM', c: 'dw-ok', d: 'low volatility — small moves' };
    return { t: 'NORMAL', c: 'dw-ok', d: 'below ' + (b.strongOnly || 16) };
  }
  function paintTicker(d) {
    (d.quotes || []).forEach(function (q) {
      var v = document.getElementById('mkV-' + q.key), c = document.getElementById('mkC-' + q.key), l = document.getElementById('mkLive-' + q.key);
      if (!v) return;
      v.textContent = q.ok ? px(q.ltp) : '—';
      if (c) { c.textContent = q.ok ? (chg(q) || ' ') : 'no quote'; c.className = 'mk-c ' + (q.ok ? cls(q.ch) : 'dh-zero'); }
      if (l) { l.className = 'mk-live' + (d.open && !d.stale ? ' on' : ''); l.title = d.open && !d.stale ? 'Live' : 'Market closed / last price'; }
    });
  }
  function paintCard(d) {
    var body = document.getElementById('dwMktBody'), note = document.getElementById('dwMktNote');
    if (!body) return;
    var qs = (d.quotes || []).filter(function (q) { return q.ok; });
    if (!qs.length) { body.innerHTML = '<div class="mk-msg">' + esc(d.error || 'No prices available') + '</div>'; }
    else {
      body.innerHTML = '<div class="mk-grid">' + d.quotes.map(function (q) {
        if (!q.ok) return '<div class="mk-q"><div class="dw-kl">' + esc(q.label) + '</div><div class="mk-msg">no quote</div></div>';
        var rngOk = typeof q.high === 'number' && typeof q.low === 'number' && q.high > q.low;
        var pos = rngOk ? Math.max(0, Math.min(100, 100 * (q.ltp - q.low) / (q.high - q.low))) : 50;
        var reg = q.key === 'VIX' ? vixRegime(q.ltp, d.vix) : null;
        return '<div class="mk-q"><div class="mk-qh"><span class="dw-kl">' + esc(q.label) + '</span>'
          + (reg ? '<span class="mk-reg ' + reg.c + '" title="' + esc(reg.d) + '">' + reg.t + '</span>' : '') + '</div>'
          + '<div class="mk-big">' + px(q.ltp) + '</div>'
          + '<div class="mk-c ' + cls(q.ch) + '">' + (chg(q) || '&nbsp;') + '</div>'
          + '<div class="mk-ohlc"><span>Open</span><span>' + px(q.open) + '</span><span>Prev close</span><span>' + px(q.prevClose) + '</span></div>'
          + (rngOk ? '<div class="mk-rng" title="Day range — marker is the current price"><i style="left:' + pos.toFixed(1) + '%"></i></div>'
            + '<div class="mk-rngl"><span>L ' + px(q.low) + '</span><span>H ' + px(q.high) + '</span></div>' : '')
          + '</div>';
      }).join('') + '</div>';
    }
    if (note) {
      var when = d.at ? new Date(d.at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
      note.textContent = d.stale ? 'stale · ' + (d.error || '') : (d.open ? 'live · ' + when : 'market closed · last price');
      note.className = 'dw-note' + (d.stale || d.success === false ? ' dw-bad' : '');
    }
  }
  var _mkTimer = null, _mkLast = null;
  function pollMarket() {
    if (document.hidden) return;
    fetch('/api/market-snapshot', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (d) {
        if (d && d.success === false && _mkLast) d = Object.assign({}, _mkLast, { stale: true, error: d.error });
        else if (d && d.success !== false) _mkLast = d;
        paintTicker(d); paintCard(d); schedule(d && d.open);
      })
      .catch(function (e) {
        var d = _mkLast ? Object.assign({}, _mkLast, { stale: true, error: (e && e.message) || 'offline' })
                        : { success: false, quotes: [], error: 'Could not load prices' };
        paintTicker(d); paintCard(d); schedule(false);
      });
  }
  function schedule(open) {
    if (_mkTimer) clearTimeout(_mkTimer);
    _mkTimer = setTimeout(pollMarket, open ? 5000 : 60000);
  }
  if (document.getElementById('mkStrip') || document.getElementById('dwMkt')) {
    pollMarket();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) pollMarket(); });
  }

  window.dwRender = render;
}

function widgetsJS(rows) {
  const labels = {}, accents = {};
  for (const r of rows || []) { labels[r.key] = r.label; accents[r.key] = r.accent; }
  const cfg = JSON.stringify({ labels, accents }).replace(/</g, "\\u003c");
  return `window.DW_CFG = ${cfg};\n(${client.toString()})();`;
}

module.exports = { enabled, widgetsCSS, panelHTML, perfHTML, marketHTML, tickerHTML, gridHTML, widgetsJS };
