/**
 * manualSt.js — Manual → ST Tracker page (read-only).
 *
 * Shows what src/utils/manualStTracker.js is doing with your manual Zerodha
 * NIFTY option buys: live SuperTrend on NIFTY spot, each tracked position, its
 * safety stop at Kite, and the activity log. Everything is automatic and
 * controlled from Settings → Manual ST Tracker; this page has no write action.
 */

const express = require("express");
const router  = express.Router();
const tracker = require("../utils/manualStTracker");
const { buildSidebar, sidebarCSS, toastJS, faviconLink, modalCSS, modalJS } = require("../utils/sharedNav");

router.get("/data", (req, res) => res.json({ ok: true, ...tracker.snapshot() }));

router.get("/chart-data", async (req, res) => {
  try { res.json({ ok: true, ...(await tracker.chartData()) }); }
  catch (err) { res.json({ ok: false, error: `Chart unavailable: ${err.message}` }); }
});

router.get("/", (req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1.0,viewport-fit=cover"/>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  ${faviconLink()}
  <title>Manual ST Tracker — Trading BOT</title>
  <style>
    *, *::before, *::after { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:'IBM Plex Sans',sans-serif; background:#080c14; color:#c8d8f0; overflow-x:hidden; }
    ${sidebarCSS()}
    ${modalCSS()}
    .wrap { padding:16px 20px 40px; padding-bottom:calc(40px + env(safe-area-inset-bottom)); width:100%; min-width:0; }
    h1 { font-size:1.05rem; font-weight:700; margin-bottom:2px; }
    .sub { font-size:0.72rem; color:#6d85a8; margin-bottom:14px; line-height:1.5; }
    .banner { border-radius:6px; padding:9px 13px; font-size:0.74rem; line-height:1.5; margin-bottom:12px; }
    .banner.warn { background:#1a1200; border:1px solid #403000; color:#fbbf24; }
    .banner.dry  { background:#0b1a2e; border:1px solid #1e3a5f; color:#93c5fd; }
    .banner.real { background:#1a0505; border:1px solid #7f1d1d; color:#fca5a5; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; margin-bottom:16px; }
    .card { background:#0b1220; border:1px solid #16233a; border-radius:8px; padding:11px 13px; min-width:0; }
    .k { font-size:0.6rem; text-transform:uppercase; letter-spacing:1px; color:#6d85a8; margin-bottom:5px; }
    .v { font-family:'IBM Plex Mono',monospace; font-size:1rem; font-weight:600; overflow-wrap:anywhere; }
    .s { font-size:0.66rem; color:#6d85a8; margin-top:3px; }
    .green { color:#10b981; } .red { color:#ef4444; } .amber { color:#f59e0b; } .dim { color:#6d85a8; }
    .sec { font-size:0.62rem; font-weight:700; text-transform:uppercase; letter-spacing:1.5px; color:#6d85a8; margin:18px 0 8px; }
    .pos { background:#0b1220; border:1px solid #16233a; border-radius:8px; padding:12px 14px; margin-bottom:10px; }
    .pos-head { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px; }
    .sym { font-family:'IBM Plex Mono',monospace; font-weight:700; font-size:0.9rem; overflow-wrap:anywhere; }
    .pill { font-size:0.62rem; font-weight:700; padding:3px 9px; border-radius:999px; border:1px solid currentColor; white-space:nowrap; }
    .pos .grid { margin-bottom:0; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); }
    .empty { font-size:0.78rem; color:#6d85a8; padding:18px; text-align:center; background:#0b1220; border:1px dashed #16233a; border-radius:8px; }
    .log { background:#0b1220; border:1px solid #16233a; border-radius:8px; padding:10px 12px; max-height:340px; overflow-y:auto; }
    .log div { font-family:'IBM Plex Mono',monospace; font-size:0.7rem; padding:3px 0; border-bottom:1px solid #0f1a2c; line-height:1.4; overflow-wrap:anywhere; }
    .closed div { font-size:0.74rem; padding:6px 0; border-bottom:1px solid #0f1a2c; overflow-wrap:anywhere; }
    .chart-box { position:relative; background:#0a0f1c; border:1px solid #16233a; border-radius:8px; overflow:hidden; }
    #chart { width:100%; height:clamp(300px, 55vh, 640px); }
    .chart-msg { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:0.76rem; color:#6d85a8; pointer-events:none; text-align:center; padding:12px; }
    .chart-msg.hide { display:none; }
    @media (max-width:480px) { #chart { height:clamp(260px, 45vh, 360px); } }
    a.btn { display:inline-flex; align-items:center; min-height:44px; padding:0 16px; border-radius:8px; border:1px solid #3b82f6; color:#60a5fa; text-decoration:none; font-size:0.8rem; font-weight:600; }
    @media (max-width:480px) { .wrap { padding:12px 12px 32px; } .grid { grid-template-columns:1fr 1fr; } }
  </style>
</head>
<body>
${buildSidebar("manualSt", false)}
<div class="main-content">
  <div class="wrap">
    <h1>🎯 Manual ST Tracker</h1>
    <div class="sub">Take a NIFTY option <b>buy</b> in Kite. This page finds it on its own, keeps a safety stop in Kite, and exits when a NIFTY spot candle closes beyond SuperTrend.</div>
    <div id="banners"></div>
    <div class="grid" id="st"></div>
    <div class="sec">NIFTY chart · SuperTrend trail SL</div>
    <div class="chart-box"><div id="chart"></div><div class="chart-msg" id="chart-msg">Loading chart…</div></div>
    <div class="sec">Tracked positions</div>
    <div id="positions"></div>
    <div class="sec">Closed today</div>
    <div class="closed" id="closed"></div>
    <div class="sec">Activity</div>
    <div class="log" id="log"></div>
    <div style="margin-top:16px;"><a class="btn" href="/settings#manual-st">⚙️ Manual ST settings</a></div>
  </div>
</div>
<script src="/vendor/lightweight-charts.standalone.production.js"></script>
<script>
${modalJS()}
${toastJS()}
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
function card(k, v, s, cls){ return '<div class="card"><div class="k">'+esc(k)+'</div><div class="v '+(cls||'')+'">'+esc(v)+'</div>'+(s?'<div class="s">'+esc(s)+'</div>':'')+'</div>'; }
function inr(n){ return n == null || isNaN(n) ? '—' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }); }
var STATUS = {
  'new':             ['Starting',             'dim'],
  'waiting':         ['Waiting — against ST', 'amber'],
  'trailing':        ['Trailing on ST',       'green'],
  'exit_sent':       ['Exit sent',            'red'],
  'exit_failed':     ['EXIT FAILED — check Kite', 'red'],
  'exit_signal_dry': ['Exit signal (dry run)','red']
};
function render(d){
  var c = d.cfg, b = '';
  if (!c.enabled) b += '<div class="banner warn">Tracker is OFF. Turn on <b>Manual ST Tracker</b> in Settings.</div>';
  else if (!c.realOrders) b += '<div class="banner dry">🧪 DRY RUN: it only logs and Telegrams what it would do. Turn on <b>Place real orders</b> in Settings when you are happy.</div>';
  else b += '<div class="banner real">🔴 REAL ORDERS: it places the safety stop and exit orders in your Zerodha account.</div>';
  if (c.enabled && !d.zerodhaAuth) b += '<div class="banner warn">Zerodha is logged out. Log in to start tracking.</div>';
  if (c.enabled && !d.inMarketHours) b += '<div class="banner warn">Market closed: tracking runs 09:15 to 15:30 IST, Mon to Fri.</div>';
  if (d.lastError) b += '<div class="banner warn">⚠️ ' + esc(d.lastError) + '</div>';
  document.getElementById('banners').innerHTML = b;

  var st = d.st;
  document.getElementById('st').innerHTML =
    card('SuperTrend', 'ST ' + c.period + ', ' + c.mult, 'NIFTY spot · ' + c.tfMin + ' min · candle close') +
    card('ST line', st ? st.value : '—', st ? ('candle ' + st.candleAt) : 'waiting for a closed candle', st ? (st.trend === 1 ? 'green' : 'red') : '') +
    card('Trend', st ? (st.trend === 1 ? 'GREEN ▲' : 'RED ▼') : '—', st ? ('close ' + st.close) : '', st ? (st.trend === 1 ? 'green' : 'red') : '') +
    card('Safety stop', c.safetyPts + ' pts', 'below entry premium · limit −' + c.limitBuf) +
    card('Last check', d.lastLoopAt || '—', d.inMarketHours ? 'every 5 s' : 'market closed — paused');

  var ph = d.positions.map(function(p){
    var s = STATUS[p.status] || [p.status, 'dim'];
    var sf = p.safety;
    var safety = !sf ? '—' : (sf.trigger ? ('trig ' + inr(sf.trigger) + ' / lmt ' + inr(sf.limit)) : '—');
    var gap = (st && d.st) ? (p.side === 'CE' ? (st.close - st.value) : (st.value - st.close)) : null;
    return '<div class="pos"><div class="pos-head"><span class="sym ' + (p.side === 'CE' ? 'green' : 'red') + '">' + esc(p.side) + ' · ' + esc(p.symbol) + '</span>' +
      '<span class="pill ' + s[1] + '">' + esc(s[0]) + '</span></div><div class="grid">' +
      card('Qty · Product', p.qty + ' · ' + p.product) +
      card('Avg / LTP', inr(p.avgPrice) + ' / ' + inr(p.ltp)) +
      card('P&L', inr(p.pnl), '', p.pnl >= 0 ? 'green' : 'red') +
      card('SL (NIFTY ST)', p.armed ? (p.stLevel != null ? p.stLevel : '—') : 'not yet', gap != null && p.armed ? ('cushion ' + gap.toFixed(1) + ' pts') : (p.armed ? '' : 'starts when ST turns ' + (p.side === 'CE' ? 'green' : 'red')), p.armed ? 'amber' : 'dim') +
      card('Safety stop', safety, sf ? (sf.status + (sf.orderId ? ' · ' + sf.orderId : '') + (sf.note ? ' · ' + sf.note : '')) : '') +
      '</div></div>';
  }).join('');
  document.getElementById('positions').innerHTML = ph || '<div class="empty">No open NIFTY option buy in Zerodha.</div>';
  document.getElementById('closed').innerHTML = (d.closed || []).map(function(x){
    return '<div><b>' + esc(x.side) + ' ' + esc(x.symbol) + '</b> · qty ' + esc(x.qty) + ' · ' + esc(x.how) + ' · <span class="dim">' + esc(x.at) + '</span></div>';
  }).join('') || '<div class="dim">None.</div>';
  document.getElementById('log').innerHTML = (d.log || []).map(function(l){
    var col = /🚨|REJECTED|FAILED/.test(l) ? '#ef4444' : /🛑|⚠️/.test(l) ? '#f59e0b' : /✅|🛡️/.test(l) ? '#10b981' : '#8ba1c2';
    return '<div style="color:' + col + '">' + esc(l) + '</div>';
  }).join('') || '<div class="dim">No activity yet.</div>';
}
// ── NIFTY chart: candles + SuperTrend line (green = CE trail SL, red = PE trail SL)
// + a dashed "Trail SL" line at the live stop of each tracked position.
(function(){
  var box = document.getElementById('chart'), msg = document.getElementById('chart-msg');
  if (typeof LightweightCharts === 'undefined' || !box) { if (msg) msg.textContent = 'Chart library not loaded.'; return; }
  var two = function(n){ return ('0' + n).slice(-2); };
  var hhmm = function(t){ var d = new Date(t * 1000); return two(d.getHours()) + ':' + two(d.getMinutes()); };
  var chart = LightweightCharts.createChart(box, {
    width: box.clientWidth, height: box.clientHeight,
    layout: { background: { type: 'solid', color: '#0a0f1c' }, textColor: '#8ba1c2', fontSize: 11, fontFamily: "'IBM Plex Mono', monospace" },
    grid: { vertLines: { color: '#111827' }, horzLines: { color: '#111827' } },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale: { borderColor: '#1a2236', scaleMargins: { top: 0.08, bottom: 0.06 } },
    timeScale: { borderColor: '#1a2236', timeVisible: true, secondsVisible: false, tickMarkFormatter: hhmm },
    localization: { timeFormatter: hhmm },
  });
  var candles = chart.addCandlestickSeries({ upColor:'#10b981', downColor:'#ef4444', borderUpColor:'#10b981', borderDownColor:'#ef4444', wickUpColor:'#10b981', wickDownColor:'#ef4444' });
  var stLine = chart.addLineSeries({ color:'#22c55e', lineWidth:2, priceLineVisible:false, lastValueVisible:true, crosshairMarkerVisible:false, title:'ST' });
  var trailLines = [];
  new ResizeObserver(function(){ chart.applyOptions({ width: box.clientWidth, height: box.clientHeight }); }).observe(box);
  var first = true;
  function load(){
    fetch('/manual-st/chart-data', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      if (!d.ok) { msg.textContent = d.error || 'Chart unavailable'; msg.classList.remove('hide'); return; }
      if (!d.candles || !d.candles.length) { msg.textContent = 'No NIFTY candles yet (Fyers login needed).'; msg.classList.remove('hide'); return; }
      msg.classList.add('hide');
      stLine.applyOptions({ title: 'ST ' + d.period + ',' + d.mult });
      candles.setData(d.candles);
      stLine.setData(d.supertrend.map(function(p){ return { time:p.time, value:p.value, color: p.trend === -1 ? '#ef4444' : '#22c55e' }; }));
      trailLines.forEach(function(l){ candles.removePriceLine(l); });
      trailLines = (d.trailLines || []).map(function(t){
        return candles.createPriceLine({ price: t.value, color: '#f59e0b', lineWidth: 2, lineStyle: LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: true, title: 'Trail SL ' + t.side + ' ' + t.symbol.slice(-7) });
      });
      if (first) { chart.timeScale().fitContent(); first = false; }
    }).catch(function(){});
  }
  load(); setInterval(load, 15000);
})();
function poll(){ fetch('/manual-st/data').then(function(r){ return r.json(); }).then(function(d){ if (d.ok) render(d); }).catch(function(){}); }
poll(); setInterval(poll, 3000);
</script>
</body>
</html>`);
});

module.exports = router;
