/**
 * manualStTracker.js — SuperTrend stop for MANUAL Zerodha trades
 * ─────────────────────────────────────────────────────────────────────────────
 * You take a NIFTY option BUY yourself in Kite (app or web). This engine:
 *
 *   1. Auto-detects every open LONG NIFTY CE/PE in your Zerodha net positions.
 *   2. Places a SAFETY stop at Kite — an SL (stop-limit) SELL at
 *      entry premium − MANUAL_ST_SAFETY_SL_PTS — so you stay protected even if
 *      this server dies. (Kite blocks SL-M on options, hence SL-limit.)
 *   3. Computes SuperTrend(period, mult) on the NIFTY 50 SPOT chart at
 *      MANUAL_ST_TIMEFRAME minutes. The stop is a CANDLE CLOSE beyond the line:
 *        CE → exit when a candle closes below ST (ST turns red)
 *        PE → exit when a candle closes above ST (ST turns green)
 *      Entered AGAINST the SuperTrend? Nothing happens until ST turns in your
 *      favour — only the safety stop protects you until then.
 *   4. On the exit signal: cancel the safety stop, then SELL at market.
 *   5. You exited yourself in Kite? The position disappears from the book and
 *      the safety stop is cancelled, so it can never fire later and open a
 *      short.
 *
 * Real orders are double-gated: MANUAL_ST_ENABLED (whole feature) AND
 * MANUAL_ST_REAL_ORDERS (off = dry run: log + Telegram what it WOULD do).
 * Turning MANUAL_ST_ENABLED off hands back control: every safety stop this
 * engine placed is cancelled.
 *
 * State survives restarts in ~/trading-data/.manual_st_state.json (atomic
 * write). Orders carry tag MANUAL_ST, so a lost state file re-adopts the open
 * safety stop instead of placing a duplicate.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs   = require("fs");
const os   = require("os");
const path = require("path");
const { computeSuperTrend } = require("./supertrend");
const { sendTelegram } = require("./notify");

const STATE_FILE  = path.join(os.homedir(), "trading-data", ".manual_st_state.json");
const SPOT_SYMBOL = "NSE:NIFTY50-INDEX";
const ORDER_TAG   = "MANUAL_ST";
const LOOP_MS     = 5000;
const TICK        = 0.05;               // NSE option tick size
const CANDLE_SETTLE_SEC = 2;            // wait after a candle closes before reading it
const ST_REFETCH_SEC    = 15;           // retry cadence while Fyers lags the closed candle
const EXIT_CONFIRM_SEC  = 60;           // exit sent but position still open → alert
const MAX_LOG = 300, MAX_CLOSED = 30;
const TERMINAL = new Set(["COMPLETE", "CANCELLED", "REJECTED"]);
const ALLOWED_TF = [1, 3, 5, 15];

// ── Config (read live — a Settings save mutates process.env) ────────────────
function _num(v, def, min) { const n = parseFloat(v); return Number.isFinite(n) && n >= min ? n : def; }
function cfg() {
  const tf = parseInt(process.env.MANUAL_ST_TIMEFRAME || "3", 10);
  return {
    enabled:    (process.env.MANUAL_ST_ENABLED || "false").toLowerCase() === "true",
    realOrders: (process.env.MANUAL_ST_REAL_ORDERS || "false").toLowerCase() === "true",
    period:     Math.round(_num(process.env.MANUAL_ST_PERIOD || "10", 10, 2)),
    mult:       _num(process.env.MANUAL_ST_MULTIPLIER || "3", 3, 0.1),
    tfMin:      ALLOWED_TF.includes(tf) ? tf : 3,
    safetyPts:  _num(process.env.MANUAL_ST_SAFETY_SL_PTS || "30", 30, 1),
    limitBuf:   _num(process.env.MANUAL_ST_SAFETY_LIMIT_BUFFER || "5", 5, 0.05),
  };
}

// ── Pure helpers (unit-tested) ──────────────────────────────────────────────
const roundTick = (p) => Math.round(Math.floor(p / TICK + 1e-9) * TICK * 100) / 100;

/** NIFTY 50 option (weekly or monthly) on NFO — not BANKNIFTY/FINNIFTY/NIFTYNXT50. */
function isNiftyOption(p) {
  return !!p && p.exchange === "NFO" && /^NIFTY\d{2}[0-9A-Z]+(CE|PE)$/.test(String(p.tradingsymbol || ""));
}

/** Safety stop prices from entry premium and current LTP. null = premium too low. */
function safetyPrices(avgPrice, ltp, safetyPts, limitBuf) {
  const base = Math.min(avgPrice, ltp > 0 ? ltp : avgPrice);
  const trigger = roundTick(base - safetyPts);
  if (!(trigger >= TICK * 2)) return null;
  return { trigger, limit: Math.max(TICK, roundTick(trigger - limitBuf)) };
}

/**
 * What a closed-candle SuperTrend reading means for one position.
 *   'arm'  — ST is in your favour: start (or keep) trailing on the ST line
 *   'exit' — you were trailing and this candle closed beyond ST
 *   'wait' — entered against ST: do nothing until it turns in your favour
 */
function stAction(side, trend, armed) {
  const favourable = side === "CE" ? 1 : -1;
  if (trend === favourable) return "arm";
  return armed ? "exit" : "wait";
}

// ── State ────────────────────────────────────────────────────────────────────
let state = { positions: {}, closed: [], log: [] };
let stCache = null;      // { key, candleTime, value, trend, close, fetchedAt }
let timer = null, busy = false, lastLoopAt = null, lastError = null;
const _once = new Set();

function nowSec() { return Math.floor(Date.now() / 1000); }
function istStr(d = new Date()) { return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }); }
function todayIST() { return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); }

function log(msg) {
  console.log(`[MANUAL-ST] ${msg}`);
  state.log.push(`[${istStr()}] ${msg}`);
  if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
}
function alert(msg) { log(msg); try { sendTelegram(`[MANUAL ST] ${msg}`); } catch (_) {} }
function alertOnce(key, msg) { if (_once.has(key)) return; _once.add(key); alert(msg); }

function load() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    state = { positions: s.positions || {}, closed: s.closed || [], log: s.log || [] };
    const n = Object.keys(state.positions).length;
    if (n) log(`♻️ Restored ${n} tracked position(s) from disk — reconciling with Zerodha`);
  } catch (err) {
    console.error(`[MANUAL-ST] state load failed (${err.message}) — starting empty; open MANUAL_ST orders will be re-adopted`);
  }
}
function save() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state), "utf-8");
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) { console.error(`[MANUAL-ST] state save failed: ${err.message}`); }
}

function inMarketHours() {
  const d = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const day = d.getDay(), m = d.getHours() * 60 + d.getMinutes();
  return day >= 1 && day <= 5 && m >= 9 * 60 + 15 && m < 15 * 60 + 30;
}

const zerodha = () => require("../services/zerodhaBroker");

// ── SuperTrend on NIFTY spot, last CLOSED candle ────────────────────────────
// One loader for both the exit decision and the chart, so the line you see is
// the line that decides. SuperTrend runs on CLOSED candles only; `all` also
// holds the forming candle (chart only).
async function loadSeries(c) {
  const tfSec = c.tfMin * 60, now = nowSec();
  const { fetchCandles } = require("../services/backtestEngine");
  const { fetchCandlesCached } = require("./candleCache");
  const from = new Date(Date.now() - (c.tfMin >= 15 ? 12 : 6) * 86400000)
    .toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const all = (await fetchCandlesCached(SPOT_SYMBOL, String(c.tfMin), from, todayIST(), fetchCandles)) || [];
  const closed = all.filter(k => k.time + tfSec <= now);
  return { all, closed, st: computeSuperTrend(closed, c.period, c.mult) };
}

async function refreshSt(c) {
  const tfSec = c.tfMin * 60, now = nowSec();
  const key = `${c.tfMin}/${c.period}/${c.mult}`;
  const lastClosedStart = (Math.floor(now / tfSec) - 1) * tfSec;
  if (stCache && stCache.key === key) {
    if (stCache.candleTime >= lastClosedStart) return;
    if (now - stCache.fetchedAt < ST_REFETCH_SEC) return;
  }
  if (now < lastClosedStart + tfSec + CANDLE_SETTLE_SEC) return;

  const { closed, st } = await loadSeries(c);
  if (closed.length < c.period + 1) throw new Error(`only ${closed.length} closed ${c.tfMin}m candles — Fyers token expired?`);
  const last = closed[closed.length - 1], r = st[st.length - 1];
  if (!r || r.value == null) throw new Error("SuperTrend not ready");
  const prev = stCache;
  stCache = { key, candleTime: last.time, value: r.value, trend: r.trend, close: last.close, fetchedAt: now };
  if (!prev || prev.candleTime !== last.time) {
    console.log(`[MANUAL-ST] ST(${c.period},${c.mult}) ${c.tfMin}m @ ${istStr(new Date(last.time * 1000))}: ${r.trend === 1 ? "GREEN" : "RED"} ${r.value} | close ${last.close}`);
  }
}

// ── Safety stop (SL-limit at Kite) ──────────────────────────────────────────
function findOurOpenStop(orders, symbol) {
  return (orders || []).find(o =>
    o.tradingsymbol === symbol && o.transaction_type === "SELL" && !TERMINAL.has(o.status) &&
    (o.tag === ORDER_TAG || (Array.isArray(o.tags) && o.tags.includes(ORDER_TAG))) &&
    (o.order_type === "SL" || o.order_type === "SL-M"));
}
// A DAY order from a previous session has expired at Kite — never "live".
const stopIsLive = (s) => !!(s && s.orderId && !s.dryRun && !TERMINAL.has(s.status) && s.day === todayIST());

async function placeSafety(pos, c) {
  const px = safetyPrices(pos.avgPrice, pos.ltp, c.safetyPts, c.limitBuf);
  const day = todayIST();
  if (!px) {
    pos.safety = { status: "SKIPPED", note: "premium too low for a safety stop", day };
    alert(`⚠️ ${pos.symbol}: premium ₹${pos.avgPrice} too low for a ${c.safetyPts}-pt safety stop — none placed`);
    return;
  }
  if (!c.realOrders) {
    pos.safety = { dryRun: true, status: "DRY RUN", ...px, day };
    log(`🧪 DRY RUN — would place SL SELL ${pos.qty} × ${pos.symbol} trigger ₹${px.trigger} limit ₹${px.limit} (${pos.product})`);
    return;
  }
  const r = await zerodha().placeStopLimitOrder({
    tradingsymbol: pos.symbol, exchange: pos.exchange, side: -1, qty: pos.qty,
    triggerPrice: px.trigger, limitPrice: px.limit, product: pos.product, tag: ORDER_TAG,
  });
  if (r.success) {
    pos.safety = { orderId: r.orderId, status: "TRIGGER PENDING", ...px, day };
    alert(`🛡️ Safety stop placed: SELL ${pos.qty} × ${pos.symbol} trigger ₹${px.trigger} / limit ₹${px.limit} (order ${r.orderId})`);
  } else if (r.uncertain) {
    pos.safety = { uncertain: true, status: "UNKNOWN", ...px, day };
    alert(`⚠️ Safety stop for ${pos.symbol}: Kite did not answer — will look for it in the order book. Check Kite.`);
  } else {
    const why = (r.raw && (r.raw.error || r.raw.message)) || "rejected";
    pos.safety = { status: "FAILED", note: why, ...px, day };
    alert(`🚨 Safety stop REJECTED for ${pos.symbol}: ${why}. Only the SuperTrend exit protects this trade — set an SL in Kite yourself.`);
  }
}

async function cancelSafety(pos, why) {
  const s = pos.safety;
  if (!stopIsLive(s)) return true;
  const r = await zerodha().cancelOrder(s.orderId, { isExit: true });
  if (r.success) { s.status = "CANCELLED"; log(`🧹 Safety stop ${s.orderId} cancelled (${why})`); return true; }
  return false;
}

/** Sync the safety stop with the live order book. Real-order mode only. */
async function syncSafety(pos, orders, c) {
  const s = pos.safety;
  if (!c.realOrders) return;
  if (!s || s.dryRun || s.day !== todayIST()) {
    // first real placement after a dry-run → real switch, or yesterday's DAY order expired
    if (s && s.day !== todayIST()) log(`📅 ${pos.symbol}: new day — placing today's safety stop`);
    const adopt = findOurOpenStop(orders, pos.symbol);
    if (adopt) { pos.safety = { orderId: adopt.order_id, status: adopt.status, trigger: adopt.trigger_price, limit: adopt.price, day: todayIST() }; return; }
    return placeSafety(pos, c);
  }
  if (s.uncertain) {
    const adopt = findOurOpenStop(orders, pos.symbol);
    if (adopt) { pos.safety = { orderId: adopt.order_id, status: adopt.status, trigger: adopt.trigger_price, limit: adopt.price, day: s.day }; log(`🛡️ Found safety stop ${adopt.order_id} in the order book`); }
    else { s.uncertain = false; s.status = "FAILED"; s.note = "not in order book"; alert(`🚨 Safety stop for ${pos.symbol} is NOT in Kite. Set an SL in Kite yourself.`); }
    return;
  }
  if (!s.orderId) return;
  const o = (orders || []).find(x => x.order_id === s.orderId);
  if (!o || o.status === s.status) return;
  s.status = o.status;
  if (o.status === "COMPLETE") alert(`🛑 Safety stop FILLED for ${pos.symbol} @ ₹${o.average_price || s.limit}`);
  else if (o.status === "CANCELLED" || o.status === "REJECTED") {
    alert(`⚠️ Safety stop for ${pos.symbol} is ${o.status}${o.status_message ? ` (${o.status_message})` : ""}. Not re-placing — set an SL in Kite if you want one.`);
  }
}

// ── Exit on SuperTrend ───────────────────────────────────────────────────────
async function doExit(pos, c, st) {
  const why = `NIFTY ${c.tfMin}m close ${st.close} ${pos.side === "CE" ? "below" : "above"} SuperTrend ${st.value}`;
  if (!c.realOrders) {
    pos.status = "exit_signal_dry";
    alert(`🧪 DRY RUN — EXIT SIGNAL ${pos.side} ${pos.symbol}: ${why}. Would SELL ${pos.qty} at market. Exit in Kite yourself.`);
    return;
  }
  // Cancel the resting stop FIRST: a market sell on top of a live stop could sell twice → naked short.
  if (!(await cancelSafety(pos, "SuperTrend exit"))) {
    pos.status = "exit_failed";
    alert(`🚨 ${pos.symbol}: could not cancel the safety stop, so the exit was NOT sent (avoids a double sell). EXIT IN KITE NOW. ${why}`);
    return;
  }
  const r = await zerodha().placeMarketOrder(pos.symbol, -1, pos.qty, ORDER_TAG, { isExit: true, product: pos.product });
  pos.exit = { at: nowSec(), reason: why, orderId: r.orderId || null };
  if (r.success) {
    pos.status = "exit_sent";
    alert(`🛑 SuperTrend EXIT sent: SELL ${pos.qty} × ${pos.symbol} at market (order ${r.orderId}). ${why}`);
  } else if (r.uncertain) {
    pos.status = "exit_sent";
    alert(`⚠️ ${pos.symbol}: exit sent but Kite did not answer — checking the position. ${why}`);
  } else {
    pos.status = "exit_failed";
    alert(`🚨 EXIT REJECTED for ${pos.symbol}: ${(r.raw && r.raw.error) || "unknown"}. EXIT IN KITE NOW. Re-placing the safety stop.`);
    await placeSafety(pos, c);
  }
}

function applySt(pos, c) {
  if (!stCache || stCache.key !== `${c.tfMin}/${c.period}/${c.mult}`) return null;
  const st = stCache;
  pos.stLevel = st.value; pos.stTrend = st.trend;
  if (pos.lastStCandle === st.candleTime && pos.status !== "new") return null;
  pos.lastStCandle = st.candleTime;
  if (pos.status === "exit_sent") return null;
  const act = stAction(pos.side, st.trend, pos.armed || pos.status === "exit_failed");
  if (act === "arm") {
    if (!pos.armed || pos.status === "exit_signal_dry") log(`✅ ${pos.symbol}: SuperTrend in your favour — trailing SL on NIFTY ${st.value}`);
    else if (pos.lastLoggedSt !== st.value) log(`📐 ${pos.symbol}: trail SL → NIFTY ${st.value}`);
    pos.armed = true; pos.status = "trailing"; pos.lastLoggedSt = st.value;
    return null;
  }
  if (act === "wait") {
    if (pos.status === "new") log(`⏳ ${pos.symbol}: entered against SuperTrend (${st.trend === 1 ? "green" : "red"} ${st.value}) — waiting for it to turn; safety stop only`);
    pos.status = "waiting";
    return null;
  }
  if (pos.status === "exit_signal_dry") return null;   // already told you once
  return "exit";
}

// ── Reconciliation ───────────────────────────────────────────────────────────
function newPos(p) {
  return {
    symbol: p.tradingsymbol, exchange: p.exchange, product: p.product,
    side: p.tradingsymbol.endsWith("CE") ? "CE" : "PE",
    qty: Number(p.quantity), avgPrice: Number(p.average_price) || 0, ltp: Number(p.last_price) || 0,
    pnl: Number(p.pnl) || 0, detectedAt: istStr(),
    armed: false, status: "new", safety: null, exit: null,
  };
}

async function onNew(p, orders, c) {
  const pos = newPos(p);
  state.positions[pos.symbol] = pos;
  alert(`📥 Tracking ${pos.side} ${pos.symbol} · qty ${pos.qty} · avg ₹${pos.avgPrice} · SL = SuperTrend(${c.period},${c.mult}) on NIFTY ${c.tfMin}m close${c.realOrders ? "" : " · DRY RUN"}`);
  const adopt = c.realOrders && findOurOpenStop(orders, pos.symbol);
  if (adopt) {
    pos.safety = { orderId: adopt.order_id, status: adopt.status, trigger: adopt.trigger_price, limit: adopt.price, day: todayIST() };
    log(`🛡️ Re-adopted open safety stop ${adopt.order_id} for ${pos.symbol}`);
  } else {
    await placeSafety(pos, c);
  }
}

async function onUpdate(pos, p, orders, c) {
  pos.ltp = Number(p.last_price) || pos.ltp; pos.pnl = Number(p.pnl) || 0;
  const qty = Number(p.quantity);
  if (pos.status === "exit_sent" && pos.exit && nowSec() - pos.exit.at > EXIT_CONFIRM_SEC) {
    pos.status = "exit_failed";
    alert(`🚨 ${pos.symbol}: exit was sent ${EXIT_CONFIRM_SEC}s ago but the position is still open. CHECK KITE. Re-placing the safety stop.`);
    pos.safety = null;
    await syncSafety(pos, orders, c);
    return;
  }
  const avg = Number(p.average_price) || pos.avgPrice;
  if (qty !== pos.qty || Math.abs(avg - pos.avgPrice) > 0.001) {
    log(`✏️ ${pos.symbol}: qty ${pos.qty} → ${qty}, avg ₹${pos.avgPrice} → ₹${avg} — resizing safety stop`);
    pos.qty = qty; pos.avgPrice = avg;
    if (pos.status === "exit_sent") return;
    if (!(await cancelSafety(pos, "quantity changed"))) {
      alert(`⚠️ ${pos.symbol}: could not resize the safety stop — check it in Kite`);
      return;
    }
    pos.safety = null;
    await placeSafety(pos, c);
    return;
  }
  await syncSafety(pos, orders, c);
}

async function onClosed(pos, orders) {
  const s = pos.safety;
  let removed = false;
  if (stopIsLive(s)) {
    const o = (orders || []).find(x => x.order_id === s.orderId);
    if (o) s.status = o.status;
    if (stopIsLive(s) && !(await cancelSafety(pos, "position closed"))) {
      alertOnce(`orphan:${s.orderId}`, `🚨 ${pos.symbol} is closed but its safety stop ${s.orderId} could NOT be cancelled — CANCEL IT IN KITE or it may open a short. Retrying.`);
      return;   // keep tracking; retry next loop
    }
    removed = s.status === "CANCELLED";
  }
  const how = pos.exit ? "SuperTrend exit" : (s && s.status === "COMPLETE") ? "safety stop hit" : "closed by you in Kite";
  delete state.positions[pos.symbol];
  state.closed.unshift({ symbol: pos.symbol, side: pos.side, qty: pos.qty, avgPrice: pos.avgPrice, how, at: istStr() });
  if (state.closed.length > MAX_CLOSED) state.closed.length = MAX_CLOSED;
  alert(`✅ ${pos.symbol} closed (${how})${removed ? " — safety stop removed" : ""}`);
}

/** MANUAL_ST_ENABLED turned off: cancel every safety stop we placed, then forget. */
async function handOff() {
  const z = zerodha();
  if (!z.isAuthenticated()) { alertOnce("handoff-auth", "⚠️ Turned off, but Zerodha is logged out — the safety stops are still in Kite. Cancel them there if you want."); return; }
  for (const pos of Object.values(state.positions)) {
    if (stopIsLive(pos.safety) && inMarketHours() && !(await cancelSafety(pos, "tracker turned off"))) {
      alertOnce(`handoff:${pos.symbol}`, `⚠️ Could not cancel safety stop for ${pos.symbol} — cancel it in Kite. Retrying.`);
      continue;
    }
    delete state.positions[pos.symbol];
    log(`⏹️ Stopped tracking ${pos.symbol} (tracker turned off)`);
  }
}

async function step() {
  const c = cfg();
  if (!c.enabled) { if (Object.keys(state.positions).length) { await handOff(); save(); } return; }
  if (!inMarketHours()) return;
  const z = zerodha();
  if (!z.isAuthenticated()) {
    if (Object.keys(state.positions).length) alertOnce(`auth:${todayIST()}`, "⚠️ Zerodha is logged out — tracking paused. Safety stops already in Kite stay there. Log in to resume.");
    return;
  }
  const book = await z.getPositionsStrict();
  if (!book || !Array.isArray(book.net)) throw new Error("positions response unreadable");
  lastLoopAt = istStr();   // a real check: market open, Zerodha read OK
  const live = new Map();
  for (const p of book.net) {
    if (!isNiftyOption(p) || Number(p.quantity) === 0) continue;
    if (Number(p.quantity) < 0) {
      if (!_once.has(`short:${p.tradingsymbol}`)) { _once.add(`short:${p.tradingsymbol}`); log(`ℹ️ ${p.tradingsymbol} is a SHORT — not tracked (buy-side only)`); }
      continue;
    }
    live.set(p.tradingsymbol, p);
  }
  const tracked = Object.values(state.positions);
  if (!live.size && !tracked.length) return;
  const orders = c.realOrders || tracked.some(t => t.safety && t.safety.orderId) ? await z.getOrdersStrict() : [];
  try { await refreshSt(c); lastError = null; }
  catch (err) { lastError = `SuperTrend: ${err.message}`; alertOnce(`st:${err.message}`, `⚠️ SuperTrend unavailable: ${err.message}`); }

  for (const pos of tracked) if (!live.has(pos.symbol)) await onClosed(pos, orders);
  for (const [sym, p] of live) {
    if (!state.positions[sym]) await onNew(p, orders, c);
    else await onUpdate(state.positions[sym], p, orders, c);
  }
  for (const pos of Object.values(state.positions)) {
    if (applySt(pos, c) === "exit") await doExit(pos, c, stCache);
  }
  save();
}

async function loop() {
  if (busy) return;
  busy = true;
  try { await step(); }
  catch (err) {
    lastError = err.message;
    alertOnce(`loop:${err.message}:${todayIST()}`, `⚠️ Tracker error: ${err.message} — retrying every ${LOOP_MS / 1000}s`);
  } finally { busy = false; }
}

function start() {
  if (timer) return;
  load();
  timer = setInterval(loop, LOOP_MS);
  if (timer.unref) timer.unref();
  console.log(`[MANUAL-ST] started — ${cfg().enabled ? "ENABLED" : "disabled (MANUAL_ST_ENABLED=false)"}`);
}
function stop() { if (timer) clearInterval(timer); timer = null; save(); }

// The ST card's value. The tracker's own reading when it has one; otherwise
// (market closed, or nothing tracked) the chart's last CLOSED-candle point,
// which is the same SuperTrend on the same candles. Display only — exits
// decide on stCache alone.
function displaySt(c) {
  const key = `${c.tfMin}/${c.period}/${c.mult}`;
  if (stCache && stCache.key === key) return { ...stCache, candleAt: istStr(new Date(stCache.candleTime * 1000)) };
  if (!chartCache || chartCache.key !== key) return null;
  const pts = chartCache.data.supertrend, last = pts[pts.length - 1];
  if (!last) return null;
  const candle = chartCache.data.candles.find(k => k.time === last.time);
  return { value: last.value, trend: last.trend, close: candle ? candle.close : null,
    candleTime: last.time, candleAt: istStr(new Date(last.time * 1000)) };
}

function snapshot() {
  const c = cfg();
  const z = zerodha();
  return {
    cfg: c, inMarketHours: inMarketHours(), zerodhaAuth: z.isAuthenticated(),
    st: displaySt(c),
    positions: Object.values(state.positions),
    closed: state.closed, log: state.log.slice(-150).reverse(),
    lastLoopAt, lastError,
  };
}

// ── Chart: latest session's NIFTY candles + the SuperTrend trail line ────────
const CHART_CACHE_MS        = 15000;        // market open: refresh every 15 s
const CHART_CACHE_CLOSED_MS = 30 * 60000;   // market closed: the last session never changes
let chartCache = null;
async function chartData() {
  const c = cfg();
  const key = `${c.tfMin}/${c.period}/${c.mult}`;
  const maxAge = inMarketHours() ? CHART_CACHE_MS : CHART_CACHE_CLOSED_MS;
  if (!chartCache || chartCache.key !== key || Date.now() - chartCache.at > maxAge) {
    const { all, closed, st } = await loadSeries(c);
    const IST_OFFSET = 19800;   // +05:30 in seconds — trims to the last IST trading day
    const dayOf = (t) => Math.floor((t + IST_OFFSET) / 86400);
    const lastDay = all.length ? dayOf(all[all.length - 1].time) : null;
    const candles = all.filter(k => dayOf(k.time) === lastDay)
      .map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close }));
    const cut = candles.length ? candles[0].time : Infinity;
    const supertrend = [];
    closed.forEach((k, i) => { if (k.time >= cut && st[i] && st[i].value != null) supertrend.push({ time: k.time, value: st[i].value, trend: st[i].trend }); });
    chartCache = { key, at: Date.now(), data: { candles, supertrend } };
  }
  const trailLines = Object.values(state.positions)
    .filter(p => p.armed && p.stLevel != null && p.status !== "exit_sent")
    .map(p => ({ symbol: p.symbol, side: p.side, value: p.stLevel }));
  return { ...chartCache.data, trailLines, tfMin: c.tfMin, period: c.period, mult: c.mult };
}

module.exports = {
  start, stop, snapshot, chartData,
  _test: { stAction, safetyPrices, isNiftyOption, roundTick, findOurOpenStop },
};
