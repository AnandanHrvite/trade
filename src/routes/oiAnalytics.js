/**
 * oiAnalytics.js — OI ANALYTICS PAGE (read-only)
 * ─────────────────────────────────────────────────────────────────────────────
 * GET /oi-analytics        → the page
 * GET /oi-analytics/data   → JSON { ok, analysis, recorder, fyers, days, serverTime }
 *
 * Shows what services/oiAnalytics computes from the once-a-minute Fyers
 * option-chain call: support / resistance, PCR + VIX arrows, OI change over a
 * window, trending OI per slot and the scalp pick. Analysis only — it places
 * no orders, gates no entry and changes no strategy. It never fetches either:
 * getAnalysis() only reads what the recorder has already saved.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const express = require("express");
const router  = express.Router();

const oiAnalytics = require("../services/oiAnalytics");
const optionChainRecorder = require("../utils/optionChainRecorder");
const { buildSidebar, sidebarCSS, faviconLink, modalCSS, modalJS } = require("../utils/sharedNav");

function _paceStats() {
  try {
    const f = require("../config/fyers");
    return typeof f.getPaceStats === "function" ? f.getPaceStats() : null;
  } catch (_) { return null; }
}

// ── JSON ─────────────────────────────────────────────────────────────────────
router.get("/data", (req, res) => {
  try {
    const q = req.query || {};
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(q.day || "")) ? String(q.day) : undefined;
    const iv = parseInt(q.interval, 10);
    const interval = oiAnalytics.TREND_INTERVALS.includes(iv) ? iv : 5;
    let stats = {};
    try { stats = optionChainRecorder.getStats() || {}; } catch (_) {}
    res.json({
      ok: true,
      analysis: oiAnalytics.getAnalysis({ day, interval }),
      recorder: stats.oia || {},
      fyers: _paceStats(),
      days: oiAnalytics.listDays(),
      serverTime: oiAnalytics.istHhMm(Date.now()),
    });
  } catch (err) {
    console.warn(`[oiAnalytics] /data failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Page ─────────────────────────────────────────────────────────────────────
router.get("/", (req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1.0,viewport-fit=cover"/>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  ${faviconLink()}
  <title>OI Analytics — Trading BOT</title>
  <style>
    *, *::before, *::after { box-sizing:border-box; margin:0; padding:0; }
    html, body { height:100%; }
    body { font-family:'IBM Plex Sans',sans-serif; background:#080c14; color:#c8d8f0; }
    ${sidebarCSS()}
    ${modalCSS()}
    .wrap { padding:16px 20px 40px; max-width:1180px; }
    h1 { font-size:1.05rem; font-weight:700; margin-bottom:2px; }
    .sub { font-size:0.72rem; color:#6d85a8; margin-bottom:14px; line-height:1.5; }
    .banner { background:#1a1200; border:1px solid #403000; color:#fbbf24; font-size:0.72rem;
              padding:9px 13px; border-radius:6px; margin-bottom:10px; line-height:1.5; }
    .banner.err { background:#200708; border-color:#401018; color:#f87171; }
    .ctrl { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin:6px 0 14px; }
    .ctrl label { font-size:0.62rem; text-transform:uppercase; letter-spacing:0.6px; color:#6d85a8; display:flex; flex-direction:column; gap:3px; }
    select, .wbtn { min-height:44px; background:#0d1320; color:#c8d8f0; border:1px solid #1a2236; border-radius:6px;
                    font-family:'IBM Plex Mono',monospace; font-size:0.78rem; padding:0 12px; }
    .wbtns { display:flex; gap:6px; flex-wrap:wrap; }
    .wbtn { cursor:pointer; min-width:44px; }
    .wbtn.on { background:#12305a; border-color:#3b82f6; color:#fff; }
    .strip { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:16px; }
    .stat { background:#0d1320; border:1px solid #1a2236; border-radius:7px; padding:9px 14px; min-width:120px; }
    .stat .k { font-size:0.58rem; text-transform:uppercase; letter-spacing:0.7px; color:#6d85a8; margin-bottom:3px; }
    .stat .v { font-size:0.95rem; font-weight:700; font-family:'IBM Plex Mono',monospace; }
    .stat .s { font-size:0.62rem; color:#6d85a8; font-family:'IBM Plex Mono',monospace; }
    .sect { font-size:0.62rem; text-transform:uppercase; letter-spacing:0.8px; color:#6d85a8; font-weight:700; margin:22px 0 8px; }
    .card { background:#0d1320; border:1px solid #1a2236; border-radius:7px; padding:10px 14px; font-size:0.74rem; line-height:1.6; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:10px; }
    table { width:100%; border-collapse:collapse; font-family:'IBM Plex Mono',monospace; font-size:0.72rem; }
    th { background:#0d1320; color:#6d85a8; font-size:0.58rem; text-transform:uppercase; letter-spacing:0.6px;
         font-weight:600; padding:7px 9px; text-align:right; border-bottom:1px solid #1a2236; white-space:nowrap; }
    td { padding:6px 9px; text-align:right; border-bottom:1px solid #121a2a; white-space:nowrap; }
    th.l, td.l { text-align:left; }
    tr.atm td { background:#0d1526; } tr.atm td.l { color:#60a5fa; font-weight:700; }
    .tscroll { overflow-x:auto; -webkit-overflow-scrolling:touch; }
    .tscroll table.wide { min-width:720px; }
    .up, .bullish, .Bullish { color:#34d399; } .down, .bearish, .Bearish { color:#f87171; }
    .Sideways, .neutral, .flat { color:#fbbf24; } .dim { color:#4a5b75; }
    .badge { font-size:0.58rem; padding:2px 6px; border-radius:3px; background:#1a0f20; border:1px solid #3a2050; color:#c084fc; }
    .empty { padding:14px; color:#4a5b75; font-size:0.72rem; text-align:center; }
    svg text { font-family:'IBM Plex Mono',monospace; font-size:10px; fill:#6d85a8; }
    @media (max-width:640px) {
      .wrap { padding:12px 12px 40px; }
      .strip { gap:7px; }
      .stat { min-width:calc(50% - 4px); flex:1 1 calc(50% - 4px); padding:8px 11px; }
      .ctrl label { flex:1 1 calc(50% - 5px); } .ctrl select { width:100%; }
    }
  </style>
</head>
<body>
${buildSidebar('oi-analytics', false)}
<div class="main-content">
  <div class="wrap">
    <h1>OI Analytics</h1>
    <div class="sub">Analysis only — places no orders and changes no strategy. One Fyers option-chain call a minute in market hours.</div>
    <div id="banners"></div>
    <div class="ctrl">
      <label>Day <select id="day"></select></label>
      <label>Trend interval <select id="iv">
        <option value="3">3 min</option><option value="5" selected>5 min</option><option value="15">15 min</option>
        <option value="30">30 min</option><option value="60">60 min</option></select></label>
      <label>OI-change window <span class="wbtns" id="wbtns"></span></label>
    </div>
    <div class="strip" id="strip"></div>

    <div class="sect">OI change</div>
    <div id="change"></div>
    <div class="tscroll" style="margin-top:10px"><table style="max-width:520px">
      <thead><tr><th class="l">Reading</th><th class="l">Meaning</th></tr></thead>
      <tbody>
        <tr><td class="l">Put writing</td><td class="l up">▲ bullish</td></tr>
        <tr><td class="l">Put unwinding</td><td class="l down">▼ bearish</td></tr>
        <tr><td class="l">Call writing</td><td class="l down">▼ bearish</td></tr>
        <tr><td class="l">Call unwinding</td><td class="l up">▲ bullish</td></tr>
      </tbody></table></div>
    <div class="tscroll" style="margin-top:10px"><table>
      <thead><tr><th class="l">Strike</th><th>Call Δ</th><th>Put Δ</th></tr></thead>
      <tbody id="strikes"><tr><td colspan="3" class="empty">loading…</td></tr></tbody></table></div>

    <div class="sect">Trending OI</div>
    <div class="card" id="chart"><div class="empty">loading…</div></div>
    <div class="tscroll" style="margin-top:10px"><table class="wide">
      <thead><tr><th class="l">Time</th><th>Call Δ</th><th>Put Δ</th><th>Diff</th><th>Diff %</th>
        <th class="l">Strength</th><th class="l">Signal</th><th>PCR</th><th>Spot</th><th class="l"></th></tr></thead>
      <tbody id="trend"><tr><td colspan="10" class="empty">loading…</td></tr></tbody></table></div>

    <div class="sect">Scalp pick</div>
    <div id="scalp"></div>
  </div>
</div>
<script>${modalJS()}</script>
<script>
  var WINS = [5, 15, 30, 60, 'day'], win = 15, last = null, timer = null;
  var TODAY = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
  function $(id){ return document.getElementById(id); }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function num(v){ return v == null || !isFinite(v) ? null : Number(v); }
  function grp(v){ return v == null ? '—' : Number(v).toLocaleString('en-IN'); }
  function sgn(v){ v = num(v); return v == null ? '—' : (v > 0 ? '+' : '') + v.toLocaleString('en-IN'); }
  function compact(v){
    v = num(v); if (v == null) return '—';
    var a = Math.abs(v), s = v < 0 ? '-' : '';
    if (a >= 1e7) return s + (a / 1e7).toFixed(2) + 'Cr';
    if (a >= 1e5) return s + (a / 1e5).toFixed(1) + 'L';
    return s + a.toLocaleString('en-IN');
  }
  function csgn(v){ v = num(v); return v == null ? '—' : (v > 0 ? '+' : '') + compact(v); }
  function tone(v){ return v > 0 ? 'up' : v < 0 ? 'down' : 'dim'; }
  function hhmm(ms){
    if (!ms) return '—';
    try { return new Date(ms).toLocaleTimeString('en-GB', { timeZone:'Asia/Kolkata', hour:'2-digit', minute:'2-digit', hour12:false }); }
    catch (e) { var d = new Date(ms + 19800000); return ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2); }
  }
  function arrow(a){ return a === 'up' ? '<span class="up">▲</span>' : a === 'down' ? '<span class="down">▼</span>' : a === 'flat' ? '<span class="dim">◆</span>' : ''; }
  function stat(k, v, sub, cls){ return '<div class="stat"><div class="k">' + esc(k) + '</div><div class="v ' + (cls || '') + '">' + v + '</div>' + (sub ? '<div class="s">' + sub + '</div>' : '') + '</div>'; }

  function renderWins(){
    $('wbtns').innerHTML = WINS.map(function(w){
      return '<button type="button" class="wbtn' + (w === win ? ' on' : '') + '" data-w="' + w + '">' + (w === 'day' ? 'Full day' : w + 'm') + '</button>';
    }).join('');
  }
  $('wbtns').addEventListener('click', function(e){
    var b = e.target.closest ? e.target.closest('.wbtn') : null; if (!b) return;
    var w = b.getAttribute('data-w'); win = w === 'day' ? 'day' : Number(w);
    renderWins(); if (last) renderChange(last.analysis);
  });

  function renderDays(days){
    var sel = $('day'), cur = sel.value || TODAY, list = (days || []).slice();
    if (list.indexOf(TODAY) < 0) list.unshift(TODAY);
    if (list.indexOf(cur) < 0) list.push(cur);
    var html = list.map(function(d){ return '<option value="' + esc(d) + '"' + (d === cur ? ' selected' : '') + '>' + esc(d) + (d === TODAY ? ' (today)' : '') + '</option>'; }).join('');
    if (sel.getAttribute('data-h') !== html) { sel.innerHTML = html; sel.setAttribute('data-h', html); sel.value = cur; }
  }

  function renderBanners(d){
    var a = d.analysis || {}, r = d.recorder || {}, out = '';
    if (!a.ok) {
      out += '<div class="banner">' + esc(a.reason || 'No analysis available.') +
        (r.enabled === false ? ' — Turn on OI Analytics in Settings → OI Analytics.' : '') + '</div>';
    }
    if (r.lastError) out += '<div class="banner err">Last chain fetch failed' + (r.failStreak ? ' (' + esc(r.failStreak) + '× in a row)' : '') + ': ' + esc(r.lastError) + '</div>';
    $('banners').innerHTML = out;
  }

  function renderStrip(d){
    var a = d.analysis || {}, f = d.fyers || {};
    var pcr = a.pcr || {}, vix = a.vix || {}, s = a.support, r = a.resistance;
    $('strip').innerHTML = [
      stat('Spot', a.spot == null ? '—' : esc(Number(a.spot).toFixed(2))),
      stat('ATM', a.atm == null ? '—' : esc(a.atm)),
      stat('Support (max Put OI)', s ? esc(s.strike) : '—', s ? 'OI ' + esc(compact(s.oi)) : '', 'up'),
      stat('Resistance (max Call OI)', r ? esc(r.strike) : '—', r ? 'OI ' + esc(compact(r.oi)) : '', 'down'),
      stat('PCR', pcr.value == null ? '—' : esc(Number(pcr.value).toFixed(2)) + ' ' + arrow(pcr.arrow)),
      stat('VIX', vix.value == null ? '—' : esc(Number(vix.value).toFixed(2)) + ' ' + arrow(vix.arrow)),
      stat('Expiry', esc(a.expiry || '—')),
      stat('Updated', esc(a.asOfIst || '—'), 'server ' + esc(d.serverTime || '')),
      stat('Fyers calls', d.fyers ? esc(f.lastMinute == null ? '—' : f.lastMinute) + '/min · ' + esc(f.today == null ? '—' : grp(f.today)) + ' today' : '—',
           d.fyers && (f.perMin || f.perDay) ? 'limit ' + esc(f.perMin || '—') + '/min · ' + esc(grp(f.perDay)) + '/day' : '')
    ].join('');
  }

  function moveHtml(title, m){
    if (!m) return '<div><b>' + esc(title) + '</b>: <span class="dim">no change</span></div>';
    return '<div><b>' + esc(title) + '</b>: ' + esc(m.strike) + ' <span class="' + tone(m.delta) + '">' + esc(csgn(m.delta)) + '</span> — <span class="' + esc(m.tone) + '">' + esc(m.label) + '</span></div>';
  }
  function renderChange(a){
    var ch = a && a.ok && a.change ? a.change[win] : null;
    if (!ch) { $('change').innerHTML = '<div class="card dim">No OI change for this window yet.</div>';
      $('strikes').innerHTML = '<tr><td colspan="3" class="empty">no data</td></tr>'; return; }
    var b = ch.bias || {}, bg = ch.biggest || {};
    var span = win === 'day' ? 'vs previous close → ' + hhmm(ch.to) : hhmm(ch.from) + ' → ' + hhmm(ch.to);
    $('change').innerHTML = '<div class="grid">'
      + '<div class="card"><div class="dim">' + esc(span) + (ch.partial ? ' · <span class="Sideways">partial — window started after a gap</span>' : '') + '</div>'
      + moveHtml('Biggest Put move', bg.put) + moveHtml('Biggest Call move', bg.call) + '</div>'
      + '<div class="card"><div class="dim">Bias (ΣΔPut − ΣΔCall, ±15% of total)</div>'
      + '<div style="font-size:1rem;font-weight:700" class="' + esc(b.verdict) + '">' + esc(String(b.verdict || '—').toUpperCase()) + '</div>'
      + '<div>net <span class="' + tone(b.net) + '">' + esc(csgn(b.net)) + '</span> · total ' + esc(compact(b.tot)) + '</div></div></div>';
    var rows = (ch.strikes || []).slice().sort(function(x, y){ return y.strike - x.strike; });
    $('strikes').innerHTML = rows.length ? rows.map(function(x){
      return '<tr class="' + (x.strike === a.atm ? 'atm' : '') + '"><td class="l">' + esc(x.strike) + (x.strike === a.atm ? ' ATM' : '') + '</td>'
        + '<td class="' + tone(-x.dCall) + '">' + esc(sgn(x.dCall)) + '</td><td class="' + tone(x.dPut) + '">' + esc(sgn(x.dPut)) + '</td></tr>';
    }).join('') : '<tr><td colspan="3" class="empty">window too short — needs at least two saved points</td></tr>';
  }

  function renderChart(rows){
    if (!rows || rows.length < 2) { $('chart').innerHTML = '<div class="empty">Chart needs at least two trend rows.</div>'; return; }
    var W = 640, H = 220, L = 52, R = 10, T = 22, B = 24, pw = W - L - R, ph = H - T - B;
    var lo = 0, hi = 0; rows.forEach(function(r){ lo = Math.min(lo, r.c, r.p); hi = Math.max(hi, r.c, r.p); });
    if (hi === lo) { hi += 1; lo -= 1; }
    var pad = (hi - lo) * 0.08; hi += pad; lo -= pad;
    function x(i){ return L + (rows.length === 1 ? 0 : i * pw / (rows.length - 1)); }
    function y(v){ return T + (hi - v) * ph / (hi - lo); }
    function line(k){ return rows.map(function(r, i){ return (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(r[k]).toFixed(1); }).join(' '); }
    var g = '';
    for (var i = 0; i <= 4; i++) { var v = lo + (hi - lo) * i / 4, yy = y(v).toFixed(1);
      g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="#121a2a"/><text x="' + (L - 4) + '" y="' + yy + '" text-anchor="end" dy="3">' + esc(compact(Math.round(v))) + '</text>'; }
    var step = Math.max(1, Math.ceil(rows.length / 6));
    for (var j = 0; j < rows.length; j += step) g += '<text x="' + x(j).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(rows[j].time) + '</text>';
    var z = y(0).toFixed(1);
    $('chart').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Call and Put OI change over time" style="display:block">' + g
      + '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + z + '" y2="' + z + '" stroke="#4a5b75" stroke-dasharray="3 3"/>'
      + '<path d="' + line('c') + '" fill="none" stroke="#f87171" stroke-width="2"/><path d="' + line('p') + '" fill="none" stroke="#34d399" stroke-width="2"/>'
      + '<rect x="' + L + '" y="5" width="10" height="3" fill="#f87171"/><text x="' + (L + 14) + '" y="10">Call Δ</text>'
      + '<rect x="' + (L + 70) + '" y="5" width="10" height="3" fill="#34d399"/><text x="' + (L + 84) + '" y="10">Put Δ</text></svg>';
  }

  function dots(n){ n = Math.max(0, Math.min(4, n | 0)); return new Array(n + 1).join('●') + new Array(5 - n).join('○'); }
  function renderTrend(a){
    var rows = a && a.ok ? (a.trend || []) : [];
    renderChart(rows);
    var sig = { Bullish:'▲ Bullish', Bearish:'▼ Bearish', Sideways:'◆ Sideways' };
    $('trend').innerHTML = rows.length ? rows.slice().reverse().map(function(r){
      return '<tr><td class="l">' + esc(r.time) + '</td><td class="' + tone(-r.c) + '">' + esc(csgn(r.c)) + '</td>'
        + '<td class="' + tone(r.p) + '">' + esc(csgn(r.p)) + '</td><td class="' + tone(r.diff) + '">' + esc(csgn(r.diff)) + '</td>'
        + '<td>' + esc(num(r.diffPct) == null ? '—' : Number(r.diffPct).toFixed(0) + '%') + '</td>'
        + '<td class="l ' + esc(r.signal) + '" title="' + esc(r.level) + '">' + dots(r.dots) + '</td>'
        + '<td class="l ' + esc(r.signal) + '">' + esc(sig[r.signal] || r.signal) + '</td>'
        + '<td>' + esc(r.pcr == null ? '—' : Number(r.pcr).toFixed(2)) + '</td><td>' + esc(r.spot == null ? '—' : Number(r.spot).toFixed(1)) + '</td>'
        + '<td class="l">' + (r.crossed ? '<span class="badge">⇄ crossed</span>' : '') + '</td></tr>';
    }).join('') : '<tr><td colspan="10" class="empty">no trend rows yet</td></tr>';
  }

  function sideCard(side, s){
    var p = s && s.pick, c = (s && s.candidates) || [], cls = side === 'CE' ? 'down' : 'up';
    if (!p) return '<div class="card"><b class="' + cls + '">' + side + '</b> <span class="dim">— no strike passes the liquidity / delta / gap filters</span></div>';
    var others = c.slice(1, 6).map(function(o){ return esc(o.strike) + ' (score ' + esc(o.score) + ', gap ' + esc(o.gap) + ')'; }).join(' · ');
    return '<div class="card"><div><b class="' + cls + '">' + side + ' ' + esc(p.strike) + '</b> <span class="dim">score ' + esc(p.score) + '</span></div>'
      + '<div>bid ' + esc(p.bid) + ' / ask ' + esc(p.ask) + ' · gap ' + esc(p.gap) + ' (' + esc(Number(p.gapPct).toFixed(2)) + '%)</div>'
      + '<div>|delta| ' + esc(p.delta == null ? '— (0.5 assumed)' : Math.abs(p.delta).toFixed(2)) + ' · volume ' + esc(compact(p.volume)) + '</div>'
      + (others ? '<div class="dim">others: ' + others + '</div>' : '') + '</div>';
  }
  function renderScalp(a){
    var s = a && a.ok ? a.scalp : null;
    $('scalp').innerHTML = s ? '<div class="grid">' + sideCard('CE', s.CE) + sideCard('PE', s.PE) + '</div>'
      : '<div class="card dim">Scalp pick is available only while today\\'s chain is live.</div>';
  }

  function render(d){
    last = d; renderDays(d.days); renderBanners(d); renderStrip(d);
    renderChange(d.analysis); renderTrend(d.analysis); renderScalp(d.analysis);
  }
  function load(){
    var day = $('day').value || TODAY;
    fetch('/oi-analytics/data?day=' + encodeURIComponent(day) + '&interval=' + encodeURIComponent($('iv').value))
      .then(function(r){ return r.json(); })
      .then(function(d){ if (d.ok) render(d); else $('banners').innerHTML = '<div class="banner err">' + esc(d.error || 'load failed') + '</div>'; })
      .catch(function(){ /* transient — the next poll retries */ });
  }
  function schedule(){
    if (timer) { clearInterval(timer); timer = null; }
    if (($('day').value || TODAY) === TODAY) timer = setInterval(load, 30000);
  }
  $('day').addEventListener('change', function(){ load(); schedule(); });
  $('iv').addEventListener('change', load);
  renderWins(); renderDays([]); load(); schedule();
</script>
</body>
</html>`);
});

module.exports = router;
