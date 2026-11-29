// Broker chips (Zerodha / Fyers status + re-login + Sync) and the Theme picker
// + live IST clock, for the Real-Time Monitor. Same look and endpoints as the
// Dashboard's toolbar copies (routes/dashboard.js): re-login → /auth/*/login,
// Sync → POST /pnl-history/manual/sync, Theme → POST /settings/save UI_THEME.
// All classes are prefixed bk- so nothing collides with the host page.
const zerodha  = require("../services/zerodhaBroker");
const demoMode = require("./demoMode");

const inr0 = (n) => (n < 0 ? '-' : '') + '₹' + Math.abs(Math.round(n)).toLocaleString('en-IN');

function css() {
  return `
  .bk-tools { display:flex; align-items:center; gap:8px 14px; flex-wrap:wrap; margin-bottom:12px; }
  .bk-pair { display:flex; gap:6px; flex-wrap:wrap; min-width:0; }
  .bk-row { display:flex; align-items:center; gap:8px; flex-wrap:nowrap; min-height:30px; padding:0 10px; border-radius:7px; box-sizing:border-box; border:1px solid #1a2236; background:#0d1320; }
  .bk-row.ok { border-color:#0d3a1e; background:#04100a; }
  .bk-row.ok.blue { border-color:#0d2545; background:#030b18; }
  .bk-row.bad { border-color:#3a0f1c; background:#100408; }
  .bk-row.muted { border-color:#1e1e36; background:#0a0a12; }
  .bk-dot { width:8px; height:8px; border-radius:50%; background:#4a5878; flex-shrink:0; }
  .bk-row.ok .bk-dot { background:#10b981; } .bk-row.ok.blue .bk-dot { background:#3b82f6; } .bk-row.bad .bk-dot { background:#ef4444; }
  .bk-name { font-size:0.76rem; font-weight:700; color:#e0eaf8; }
  .bk-wallet { display:flex; flex-direction:column; align-items:flex-end; line-height:1.1; }
  .bk-wallet-remain { font-size:0.8rem; font-weight:800; color:#e0eaf8; font-variant-numeric:tabular-nums; }
  .bk-wallet-sub { font-size:0.58rem; color:#8ba1c2; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .bk-wallet-sub .pos { color:#34d399; } .bk-wallet-sub .neg { color:#f87171; } .bk-wallet-sub .zero { color:#7d8aa3; }
  .bk-state { font-size:0.66rem; color:#8ba1c2; white-space:nowrap; }
  .bk-act { font-size:0.7rem; font-weight:600; text-decoration:none; padding:3px 8px; border-radius:6px; white-space:nowrap; }
  .bk-act.relogin { color:#8ba1c2; } .bk-act.relogin:hover { color:#60a5fa; }
  .bk-act.login { color:#fff; border:1px solid; }
  .bk-act.login.fyers { background:#0d3a18; border-color:#1a6030; } .bk-act.login.zerodha { background:#1a4a8a; border-color:#2a6aaa; }
  .bk-act.sync { font-family:inherit; cursor:pointer; background:transparent; border:1px solid currentColor; color:#60a5fa; padding:3px 0; width:2.4em; text-align:center; box-sizing:border-box; }
  .bk-act.sync:disabled { opacity:0.6; cursor:wait; }
  .bk-right { display:flex; align-items:center; gap:8px 14px; flex-wrap:wrap; margin-left:auto; }
  .bk-theme { display:inline-flex; align-items:center; gap:6px; }
  .bk-theme label { font-size:0.58rem; text-transform:uppercase; letter-spacing:1px; color:#6d85a8; font-family:'IBM Plex Mono',monospace; }
  .bk-theme select { background:#07111f; border:1px solid #1a2236; color:#e0eaf8; padding:5px 8px; border-radius:4px; font-family:'IBM Plex Mono',monospace; font-size:0.7rem; }
  .bk-clock { font-family:'IBM Plex Mono',monospace; font-size:0.7rem; color:#8ba1c2; white-space:nowrap; font-variant-numeric:tabular-nums; }
  @media (max-width:640px) {
    .bk-tools { flex-direction:column; align-items:stretch; }
    .bk-pair > .bk-row { flex:1 1 100%; min-height:44px; }
    .bk-row .bk-wallet { margin-left:auto; }
    .bk-act.login, .bk-act.sync { min-height:36px; } .bk-act.sync { width:44px; }
    .bk-right { margin-left:0; justify-content:space-between; }
    .bk-theme select { min-height:36px; }
  }
  :root[data-theme="light"] .bk-row { background:#fff; border-color:#e0e4ea; }
  :root[data-theme="light"] .bk-row.ok { background:#f0fdf4; border-color:#bbf7d0; }
  :root[data-theme="light"] .bk-row.ok.blue { background:#eff6ff; border-color:#bfdbfe; }
  :root[data-theme="light"] .bk-row.bad { background:#fef2f2; border-color:#fecaca; }
  :root[data-theme="light"] .bk-row.muted { background:#f8fafc; border-color:#e2e8f0; }
  :root[data-theme="light"] .bk-name, :root[data-theme="light"] .bk-wallet-remain { color:#1e293b; }
  :root[data-theme="light"] .bk-act.sync { color:#2563eb; }
  :root[data-theme="light"] .bk-theme select { background:#f8fafc; border-color:#e0e4ea; color:#334155; }
  :root[data-theme="light"] .bk-clock { color:#475569; }`;
}

// sessionActive: hide re-login / Login / Sync while a strategy runs, the same
// reason the Dashboard hides its chips then — a re-login mid-trade swaps the
// token the running engines use. The connection status still shows.
function html({ sessionActive = false } = {}) {
  const fyersOk = !!process.env.ACCESS_TOKEN;
  const zOk     = zerodha.isAuthenticated();
  const zConf   = !!process.env.ZERODHA_API_KEY;
  const inv     = parseFloat(process.env.FYERS_INV_AMOUNT || "100000");
  let pool = null;
  try { pool = require("./capitalPool").snapshot().fyers; } catch (_) {}
  const pnl = pool ? pool.realized : 0;
  const pnlCls = pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : 'zero';
  const fyersWallet = `<span class="bk-wallet" title="Free to trade: investment + all paper P&L − money in open positions">`
    + `<span class="bk-wallet-remain" id="bk-remain-fyers">${inr0(pool ? pool.available : inv)}</span>`
    + `<span class="bk-wallet-sub">of <span id="bk-base-fyers">${inr0(pool ? pool.base : inv)}</span> · <span class="${pnlCls}" id="bk-pnl-fyers">${pnl > 0 ? '▲ ' : pnl < 0 ? '▼ ' : ''}${inr0(Math.abs(pnl))}</span></span></span>`;
  const sync = (b, label) => `<button type="button" class="bk-act sync" onclick="bkSync('${b}',this)" title="Sync — pull today's ${label} trades into P&L History" aria-label="Sync ${label} trades">⟳</button>`;
  const zAct = sessionActive ? '' : zOk
    ? `<a href="/auth/zerodha/login" class="bk-act relogin">re-login</a>${sync('kite', 'Zerodha')}`
    : zConf ? `<a href="/auth/zerodha/login" class="bk-act login zerodha">🔐 Login</a>`
            : `<span class="bk-state" title="Set ZERODHA_API_KEY in .env">not set</span>`;
  const fAct = sessionActive ? '' : fyersOk
    ? `<a href="/auth/login" class="bk-act relogin">re-login</a>${sync('fyers', 'Fyers')}`
    : `<a href="/auth/login" class="bk-act login fyers">🔐 Login</a>`;
  return `<div class="bk-pair">
      <div class="bk-row ${zOk ? 'ok blue' : zConf ? 'bad' : 'muted'}" title="Zerodha — ${zOk ? 'connected' : zConf ? 'disconnected' : 'not configured'}">
        <span class="bk-dot"></span><span class="bk-name">Zerodha</span>${zAct}
      </div>
      <div class="bk-row ${fyersOk ? 'ok' : 'bad'}" title="Fyers — ${fyersOk ? 'connected' : 'disconnected'}">
        <span class="bk-dot"></span><span class="bk-name">Fyers</span>${fyersWallet}${fAct}
      </div>
    </div>`;
}

function themeClockHTML() {
  const theme = demoMode.isDemo() ? '' : (() => {
    const cur = String(process.env.UI_THEME || 'dark').toLowerCase();
    const opt = (v, l) => `<option value="${v}"${cur === v ? ' selected' : ''}>${l}</option>`;
    return `<span class="bk-theme" title="Colour theme for every page (same as Settings → UI_THEME)"><label for="bkThemeSel">Theme</label><select id="bkThemeSel" onchange="bkSaveTheme(this)">${opt('dark', 'Dark')}${opt('light', 'Light')}${opt('auto', 'Auto')}</select></span>`;
  })();
  return `<div class="bk-right">${theme}<span class="bk-clock" id="bkClock" title="Current date and time (IST)"></span></div>`;
}

// Needs secretFetch + showAlert (sharedNav modalJS) on the page.
function js() {
  return `
(function(){var el=document.getElementById('bkClock');if(!el)return;
  var f=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',weekday:'short',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true});
  function t(){el.textContent=f.format(new Date())+' IST';}t();setInterval(t,1000);})();
async function bkSync(broker, btn){
  var old = btn.textContent; btn.disabled = true; btn.textContent = '…';
  try {
    var r = await secretFetch('/pnl-history/manual/sync', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ broker: broker }) });
    if (!r) { btn.textContent = old; btn.disabled = false; return; }
    var j = await r.json();
    if (!j.success) { btn.textContent = '✕'; btn.title = j.error || 'Sync failed'; alert((broker === 'kite' ? 'Zerodha' : 'Fyers') + ' sync failed: ' + (j.error || 'unknown error')); }
    else { btn.textContent = '✓'; btn.title = 'Synced: ' + (j.imported || 0) + ' new, ' + (j.updated || 0) + ' updated'; }
  } catch (e) { btn.textContent = '✕'; btn.title = e.message; }
  btn.disabled = false;
  setTimeout(function(){ btn.textContent = old; }, 4000);
}
async function bkSaveTheme(sel){
  var prevOpt = sel.querySelector('option[selected]');
  var prev = prevOpt ? prevOpt.value : null;
  sel.disabled = true;
  try {
    var res = await secretFetch('/settings/save', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ updates: { UI_THEME: sel.value }, note: 'realtime: theme quick-switch' }) });
    var d = res ? await res.json() : null;
    if (d && d.success) { location.reload(); return; }
    if (d) await showAlert({ icon:'⚠️', title:'Theme not saved', message:(d.error || 'unknown error'), btnClass:'modal-btn-danger' });
  } catch (e) {
    await showAlert({ icon:'⚠️', title:'Theme not saved', message:String(e && e.message || e), btnClass:'modal-btn-danger' });
  }
  if (prev) sel.value = prev;
  sel.disabled = false;
}`;
}

module.exports = { css, html, themeClockHTML, js };
