/**
 * PREV ORB SCALP PAPER — /prev-orb-scalp-paper
 * ─────────────────────────────────────────────────────────────────────────────
 * CANONICAL surface. Every decision / fill / exit semantic for PREV_ORB_SCALP
 * lives here; the backtest must match THIS, never the
 * reverse (see feedback_paper_logic_untouchable).
 *
 * The day in one paragraph: yesterday's NIFTY high and low are marked. If the
 * 09:15 15-minute candle CLOSES below yesterday's low it is a PE day (above
 * yesterday's high → CE day); otherwise nothing trades. On a PE day the FIRST
 * 3-minute candle that closes below the 09:15 candle's low is bought (ITM PE)
 * at its close. CE is the mirror. One trade a day.
 *
 * Exits: the global premium profit lock (tradeGuards.checkProfitLock) is the
 * ONLY automatic exit, tested per tick. Otherwise a trade closes on the manual
 * exit, /stop, or the global TRADE_STOP_TIME session auto-stop. There is no
 * stop loss, target, trail or early square-off.
 *
 * Signal engine: src/strategies/prev_orb_scalp.js (shared by paper, backtest
 * and replay — no rule is re-implemented in this file).
 *
 * PERFORMANCE (runs on a t3.micro next to every other engine): the decision
 * series is one 3-min history fetch per bar, levels are recomputed once per
 * bar-set change (not per tick or per poll), the per-tick path is a handful of
 * number compares, and the chart feed only ships yesterday + today.
 *
 * Uses LIVE data but SIMULATES orders locally.
 *
 * MARKETS. This file is a create(pair) builder (see utils/pairRuntime.js and
 * routes/emaRsiStV2Paper.js, the pilot). The default export is the NIFTY
 * instance: /prev-orb-scalp-paper, the same files, keys, logs and decisions.
 * forMarket(key) builds the same engine for every other market pairs.js offers
 * it on (SENSEX, BANKNIFTY, NIFTY futures, SAIL — not MCX: the setup needs the
 * 09:15 index open), each with its own route /<modeKey>-paper, trades file,
 * logs, crash snapshot, socket slot and capital book, its yesterday's range and
 * 09:15 candle read from THAT market's spot history. Every per-market fact
 * (spot, strike grid, lot, option symbol, expiry, session, futures, fills)
 * comes from pairRuntime; the rules never branch on the market. Pair-only
 * behaviour sits behind `!rt.home`: its own ON switch (<PAIR>_MODE_ENABLED,
 * default off), <PAIR>_EXPIRY_DAY_ONLY on that market's expiry, the spread
 * limit and fill at the ask / bid of a fresh quote (<PAIR>_PAPER_FILL_AT_QUOTE,
 * default on off NIFTY), that exchange's charges, futures P&L for NIFTY_FUT.
 */

const express = require("express");
const { trackPath, pathFields } = require("../utils/tradePath");
const fs      = require("fs");
const path    = require("path");

const strat              = require("../strategies/prev_orb_scalp");
const instrumentConfig   = require("../config/instrument");
const sharedSocketState  = require("../utils/sharedSocketState");
const socketManager      = require("../utils/socketManager");
const tickRecorder       = require("../utils/tickRecorder");
const optionFeed         = require("../utils/optionFeed");
const tradeGuards        = require("../utils/tradeGuards");
const vixFilter          = require("../services/vixFilter");
const { verifyFyersToken } = require("../services/marketData");
const { buildSidebar, sidebarCSS, faviconLink, modalCSS, modalJS } = require("../utils/sharedNav");
const { renderHistoryPage, dailyFilesPaginate } = require("../utils/paperHistoryUI");
const { bbRsiStyleCSS, bbRsiTopBar, bbRsiCapitalStrip, bbRsiStatGrid, bbRsiCurrentBar, bbRsiActivityLog, inr } = require("../utils/bbRsiStyleUI");
const { isTradingAllowed } = require("../services/marketData");
const tradeLogger = require("../utils/tradeLogger");
const aiExport    = require("../utils/aiExport");
const fyers       = require("../config/fyers");
const { notifyEntry, notifyExit, notifyStarted, notifyDayReport } = require("../utils/notify");
const instrumentMode = require("../utils/instrumentMode");
const { istDayFromAny, istIsoFromAny, getISTMinutes, getBucketStart } = require("../utils/tradeUtils");
const skipLogger = require("../utils/skipLogger");
const { freshSpot, DEFAULT_MAX_AGE_MS: SPOT_MAX_AGE_MS } = require("../utils/freshSpot");
const capitalPool = require("../utils/capitalPool");
const optionChart = require("../utils/optionChart");
const { getCharges } = require("../utils/charges");
const pairs        = require("../config/pairs");
const pairRuntime  = require("../utils/pairRuntime");
const tradeJournal = require("../utils/tradeJournal");
const chartBackfill = require("../utils/chartBackfill");

const NIFTY_INDEX_SYMBOL = "NSE:NIFTY50-INDEX";
const MAX_CANDLES        = 900;                  // ~7 sessions of 3-min bars — only yesterday + today are read

const _HOME    = require("os").homedir();
const DATA_DIR = path.join(_HOME, "trading-data");

// ═══════════════════════════════════════════════════════════════════════════════
// BUILDER: one paper engine per (strategy, market) pair. create(pair) returns an
// Express router holding ALL of that pair's state. See the MARKETS note above.
// ═══════════════════════════════════════════════════════════════════════════════
function create(pair) {
const rt     = pairRuntime.forPair(pair);
// Guards for THIS run: the strategy's own Common Rules on NIFTY when its toggle is ON, else the common set.
const tradeGuards = rt.guards();
const router = express.Router();
const MODE    = rt.modeKey;      // "prev_orb_scalp" on NIFTY: tradeLogger / skipLogger / capitalPool key
const PREFIX      = rt.envPrefix;    // "PREV_ORB_SCALP" on NIFTY
const ROUTE       = rt.paperPath;    // "/prev-orb-scalp-paper" on NIFTY
const OWNER       = rt.ownerId;      // "prev-orb-scalp-paper" on NIFTY: option feed, recorder tag, session id
const CALLBACK_ID = rt.home ? "prevOrbScalpPaper" : OWNER;   // socketManager callback id
const TAG         = rt.home ? "[PREV-ORB-SCALP-PAPER]" : `[${rt.tag}-PAPER]`;
const OPTION_FEED_OWNER = OWNER;
const NOTIFY_MODE = rt.home ? "PREV-ORB-SCALP-PAPER" : rt.notifyMode;
const TITLE       = rt.home ? "Prev ORB Scalp" : `${rt.market().label} · Prev ORB Scalp`;
// What the page / logs call the decision chart ("NIFTY 50" on NIFTY, as always).
const SPOT_LABEL  = rt.home ? "NIFTY 50" : rt.market().label;
// A non-home pair's own value of one of PREV_ORB_SCALP's keys (else NIFTY's —
// pairs.envGet); undefined on NIFTY, so `PV(k) || <the literal NIFTY read> || d`
// is the old read there.
const PV = (k) => (rt.home ? undefined : pairs.envGet(`${PREFIX}_${k}`));
// Spot symbol the bars are fetched for and the levels measured on.
let _spotSym = null;
const SPOT = () => (rt.home ? NIFTY_INDEX_SYMBOL : (_spotSym || rt.spotSymbol()));
// Starting capital: NIFTY's Zerodha book as always; another market draws on the Fyers pool.
const CAP_ENV = "FYERS_INV_AMOUNT";   // one paper money pool (Fyers) for every strategy
rt.registerCapital();
const PT_FILE  = path.join(DATA_DIR, rt.tradesFile);

// ── Config readers (Settings mutates process.env live — never cache) ──────────
/**
 * The engine's config. NIFTY: getConfig() exactly as before (and engine calls
 * pass the cfg they always did). Another market: its own keys with inheritance.
 */
function _cfg() {
  if (rt.home) return strat.getConfig();
  return strat.getConfig(PREFIX);
}
/** Engine opts: unchanged on NIFTY; another market adds its own cfg. */
const ENG = (o) => (rt.home ? o : Object.assign({ cfg: _cfg() }, o));
function _resMin() { return _cfg().resolutionMins; }
// One trade a day by rule: only the FIRST break candle can ever enter.
function _maxDailyTrades() { return 1; }
function _pollMs() {
  const v = parseInt(PV("POLL_MS") || process.env.PREV_ORB_SCALP_POLL_MS || "2000", 10);
  return Number.isFinite(v) && v >= 500 && v <= 30000 ? v : 2000;
}
/**
 * Calendar days of history to preload. Only the PREVIOUS SESSION is needed, but
 * a long weekend plus a holiday can put it four calendar days back, so the
 * default 7 always reaches it.
 */
function _warmupDays() {
  const v = parseInt(PV("WARMUP_DAYS") || process.env.PREV_ORB_SCALP_WARMUP_DAYS || "7", 10);
  return Number.isFinite(v) && v >= 2 && v <= 30 ? v : 7;
}
/** Delay after a bar closes before asking the history endpoint for it. */
function _historyLagMs() {
  const v = parseInt(PV("HISTORY_LAG_MS") || process.env.PREV_ORB_SCALP_HISTORY_LAG_MS || "5000", 10);
  return Number.isFinite(v) && v >= 0 && v <= 60000 ? v : 5000;
}

/** Position size — the one common Lot Multiplier (Settings → Common Rules), on this market's lot. */
function lotQty() {
  return rt.home ? instrumentConfig.getLotQty(undefined, undefined, rt.commonPrefix) : rt.lotQty();
}

// ── Instrument maths. NIFTY: instrumentMode exactly as before (options, or the
//    global futures switch). Another market: its own instrument (NIFTY_FUT
//    trades the month future at the index level) and its exchange's charges
//    (BSE for SENSEX). ──────────────────────────────────────────────────────
function _dir(side) { return side === "PE" ? -1 : 1; }
function _r2(x) { return parseFloat(x.toFixed(2)); }
function _computePnl(o) {
  if (rt.home) return instrumentMode.computePnl(o);
  const qty = o.qty || 0;
  const exchange = rt.market().exchange;
  if (rt.isFutures) {
    const gross = (o.exitSpot - o.entrySpot) * _dir(o.side) * qty;
    const charges = getCharges({ broker: o.broker, isFutures: rt.isFutures, exchange, entryPremium: o.entrySpot, exitPremium: o.exitSpot, qty });
    return { gross: _r2(gross), charges, pnl: _r2(gross - charges), pnlMode: `futures: entry ₹${o.entrySpot} → exit ₹${o.exitSpot} (${_dir(o.side) > 0 ? "LONG" : "SHORT"})`, isFutures: rt.isFutures };
  }
  const gross = (o.exitPremium - o.entryPremium) * qty;
  const charges = getCharges({ broker: o.broker, isFutures: rt.isFutures, exchange, entryPremium: o.entryPremium, exitPremium: o.exitPremium, qty });
  return { gross: _r2(gross), charges, pnl: _r2(gross - charges), pnlMode: `option premium: entry ₹${o.entryPremium} → exit ₹${o.exitPremium}`, isFutures: rt.isFutures };
}
function _unrealisedPnl(o) {
  if (rt.home || !rt.isFutures) return instrumentMode.unrealisedPnl(o);
  return _r2((o.currentSpot - o.entrySpot) * _dir(o.side) * (o.qty || 0));
}
function _capitalRequired(qty, price) {
  if (rt.home || !rt.isFutures) return instrumentMode.capitalRequired(qty, price);
  const pct = instrumentConfig.underlyingOf(rt.underlyingKey).marginPct;
  return _r2((qty || 0) * (price || 0) * (pct / 100));
}
/**
 * Another market's entry contract. Options keep PREV_ORB_SCALP's ITM strike on
 * THIS market's grid (<PAIR>_ITM_STEPS, else PREV_ORB_SCALP_ITM_STEPS, default
 * 1); futures take the month contract.
 */
async function _resolvePairEntry(spot, side) {
  if (rt.isFutures || rt.isMcx) return rt.resolveEntrySymbol(spot, side);
  return instrumentConfig.validateAndGetOptionSymbol(spot, side, "PREV_ORB_SCALP", { underlying: rt.underlyingKey, itmSteps: PV("ITM_STEPS") });
}
/** Another market: the bid/ask of `sym` out of a getQuotes response (null if absent). */
function _quoteOf(resp, sym, ltp) {
  try {
    const rows = (resp && Array.isArray(resp.d)) ? resp.d : [];
    const row = rows.find(x => x && (x.n || x.symbol) === sym) || (rows.length === 1 ? rows[0] : null);
    const v = (row && row.v) || {};
    return { symbol: sym, ltp, bid: Number(v.bid || v.bid_price || 0), ask: Number(v.ask || v.ask_price || 0), at: Date.now() };
  } catch (_) { return null; }
}
/** The live exit level the profit lock / premium stop holds (journal only). */
function _stopLevel(pos) {
  if (pos.isFutures) return tradeGuards.futuresStopLevel(pos.side, pos.entrySpot, pos.mfeSpotPts || 0);
  return tradeGuards.exitLevelLtp(pos.optionEntryLtp, pos.peakPremium);
}
function _exitKind(reason) {
  const r = String(reason || "");
  if (/^Manual/i.test(r)) return "manual";
  if (/stopped|Auto-stop|Shutdown/i.test(r)) return "eod";
  if (/Profit lock/i.test(r)) return "trail";
  return "sl";
}

function ensureDir() { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); }

let _dataCache = null;
function _initData() { return { capital: parseFloat(process.env[CAP_ENV] || "100000"), totalPnl: 0, sessions: [] }; }
function loadData() {
  if (_dataCache) return _dataCache;
  ensureDir();
  if (!fs.existsSync(PT_FILE)) {
    _dataCache = _initData();
    fs.writeFileSync(PT_FILE, JSON.stringify(_dataCache, null, 2));
    return _dataCache;
  }
  try { _dataCache = JSON.parse(fs.readFileSync(PT_FILE, "utf-8")); }
  catch (e) {
    console.error(`${TAG} ${rt.tradesFile} corrupt — resetting: ${e.message}`);
    _dataCache = _initData();
    fs.writeFileSync(PT_FILE, JSON.stringify(_dataCache, null, 2));
  }
  if (!Array.isArray(_dataCache.sessions)) _dataCache.sessions = [];
  return _dataCache;
}
function saveData(d) {
  ensureDir();
  _dataCache = d;
  fs.writeFileSync(PT_FILE, JSON.stringify(d, null, 2));
}

// ── State ────────────────────────────────────────────────────────────────────
let state = _freshState();
function _freshState() {
  return {
    running:        false,
    sessionStart:   null,
    sessionTrades:  [],
    sessionPnl:     0,
    // True while sessionPnl holds closed trades NOT yet in the paper-trades file's
    // totalPnl — the capital pool adds sessionPnl only then (see trackSession below).
    _unsaved:       false,
    tradesTaken:    0,
    candles:        [],     // CLOSED 3-min spot bars — the only decision series
    lastClosedBarTime: null,
    formingBar:     null,   // display-only
    tickCount:      0,
    lastTickTime:   null,
    lastTickPrice:  null,
    position:       null,
    optionLtp:      null,
    optionLtpUpdatedAt: null,
    log:            [],
    _sessionId:     null,
    lastSignal:     null,
    levels:         null,   // strat.dayLevels() for the newest bar — recomputed once per bar-set change
    setupSide:      null,
    optionChart:    null,
    dayClosed:      false,
    dayClosedReason: null,
    _histInFlight:  false,
    _histBucket:    null,
    _histFailures:  0,
    _histNextTryMs: null,
    _entryInFlight: false,
    _lastEntryAttemptMs: null,
    _pendingEntry:  null,
    _incompleteLogged: false,
    _reentryBlockUntil: tradeGuards.dayCapUntil(MODE),  // wait-after-any-exit cooldown (epoch ms), see simulateSell
    optionQuote:    null,   // another market: latest bid/ask of the held contract (fill at the bid)
    _expiryDayBlocked: false, // another market: <PAIR>_EXPIRY_DAY_ONLY on a non-expiry day
  };
}

function log(msg) {
  const stamp = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hourCycle: "h23" });
  const line = `[${stamp}] ${msg}`;
  state.log.push(line);
  if (state.log.length > 200) state.log.shift();
  console.log(line);
}

function istNow() { return new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hourCycle: "h23" }); }
function _persist() {
  try { rt.persist.save(state.position, { sessionPnl: state.sessionPnl }); } catch (_) {}
}

// ── Crash/restart recovery: rehydrate today's in-memory session from JSONL ─────
function rehydrateSessionFromJsonl() {
  try {
    const data = loadData();
    const keyOf = (t) => String(t.entryBarTime || t.entryTime || `${t.symbol}@${t.entryPrice}@${t.entryTime}`);
    const today = tradeLogger.istDateString(Date.now());
    const all = tradeLogger.readDailyTrades(MODE, today)
      .filter(t => t && !t.type && (t.side || t.entryTime || t.entryBarTime || t.symbol));
    const seen = new Set();
    for (const s of (data.sessions || [])) for (const t of (s.trades || [])) seen.add(keyOf(t));
    let trades = all.filter(t => !seen.has(keyOf(t)));
    let source = "today's live session";
    let stale  = false;
    if (!trades.length) {
      const saved = (data.sessions || []).filter(s => Array.isArray(s.trades) && s.trades.length);
      if (saved.length) {
        const last = saved.reduce((a, b) => (istDayFromAny(b.date) > istDayFromAny(a.date) ? b : a));
        trades = last.trades;
        source = `last session (${last.date || "?"})`;
        stale  = all.length === 0;
      }
    }
    if (!trades.length) return;
    state._staleSession = stale;
    state._unsaved      = false;   // rehydrated trades are not counted: they may have been deleted from History, and the pool must not resurrect them
    state.sessionTrades = trades;
    state.tradesTaken   = trades.length;
    state.sessionPnl = parseFloat(trades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0).toFixed(2));
    if (!state.sessionStart) state.sessionStart = istIsoFromAny(trades[0].entryTime || trades[0].loggedAt);
    console.log(`♻️ ${TAG} Restart recovery — loaded ${trades.length} trade(s) from ${source} (PnL ₹${state.sessionPnl})`);
  } catch (err) {
    console.warn(`${TAG} session rehydrate failed: ${err.message}`);
  }
}
rehydrateSessionFromJsonl();
require("../utils/staleSessionGate").clearStaleSessionOnTradingDay(() => state, TAG);

// Capital pool realized P&L = file totalPnl + this session's unsaved closed trades.
// A replay re-requires this module — it must not replace the live instance's getter.
let _replayLoad = false;
try { _replayLoad = require("../services/tickReplay").isReplayInProgress(); } catch (_) {}
if (!_replayLoad) capitalPool.trackSession(MODE, () => (state._unsaved ? state.sessionPnl : 0));

/**
 * Realised P&L for the current ISO week (Mon → today) from the per-day JSONL
 * logs. Today's in-memory session substitutes for today's file ONLY while
 * running — an idle page may hold a rehydrated older session.
 */
function weeklyPnl() {
  try {
    const nowIst = new Date(Date.now() + 19800000);
    const dow = nowIst.getUTCDay();
    const backToMon = dow === 0 ? 6 : dow - 1;
    const todayStr = tradeLogger.istDateString(Date.now());
    let total = 0;
    for (let i = backToMon; i >= 0; i--) {
      const d = new Date(nowIst.getTime() - i * 86400000);
      const ds = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      if (ds === todayStr && state.running) { total += state.sessionPnl; continue; }
      const trades = tradeLogger.readDailyTrades(MODE, ds) || [];
      for (const t of trades) if (t && !t.type && typeof t.pnl === "number") total += t.pnl;
    }
    return parseFloat(total.toFixed(2));
  } catch (_) {
    return state.running ? state.sessionPnl : 0;
  }
}

// ── Option premium poll ───────────────────────────────────────────────────────
// Spot arrives on the shared tick feed; only the held option's premium is
// polled, and only while a position is open — a flat session costs no quote
// calls at all.
let _pollTimer = null;
let _pollStopped = true;

/**
 * Pull the OPTION premium out of a getQuotes response, attributed STRICTLY by
 * symbol (an unidentifiable row is dropped, except a single-row answer to a
 * single-symbol request). Exported for the offline test harness.
 */
function attributeQuotes(resp, symbols, optSym) {
  const out = { optLtp: null };
  if (!resp || resp.s !== "ok" || !Array.isArray(resp.d)) return out;
  for (const row of resp.d) {
    const v = (row && row.v) || {};
    const ltp = v.lp || v.ltp;
    if (typeof ltp !== "number" || !Number.isFinite(ltp) || !(ltp > 0)) continue;
    let sym = row && (row.n || row.symbol);
    if (!sym && resp.d.length === 1 && Array.isArray(symbols) && symbols.length === 1) sym = symbols[0];
    if (!sym) continue;
    if (optSym && sym === optSym) out.optLtp = ltp;
  }
  return out;
}

function startPolling() {
  stopPolling();
  _pollStopped = false;
  const poll = async () => {
    if (_pollStopped) return;
    try {
      if (state.position && state.position.isFutures) {
        // Futures trade AT the index level — mirror spot into the premium slot.
        if (state.lastTickPrice > 0) {
          state.optionLtp = state.lastTickPrice;
          state.optionChart = optionChart.pushLtp(state.optionChart, state.position.symbol, state.lastTickPrice);
          state.optionLtpUpdatedAt = Date.now();
        }
      }
      const optSym = (state.position && !state.position.isFutures) ? state.position.symbol : null;
      if (optSym) {
        // Socket-first: the held contract streams on the shared websocket, and
        // REST is asked only when that price is not fresh.
        optionFeed.track(OPTION_FEED_OWNER, optSym, null);
        const streamed = optionFeed.getFresh(optSym);
        // Another market filling at the quote also needs a fresh bid/ask for its
        // exit, which the stream does not carry: one REST quote at most ~5 s old.
        const _q = state.optionQuote;
        const _needQuote = !rt.home && rt.fillAtQuote() && !(_q && _q.symbol === optSym && Date.now() - _q.at <= 5000);
        const _rest = !streamed || _needQuote;
        let ltp = streamed ? streamed.ltp : null;
        let _fromRest = false;
        if (_rest) {
          const symbols = [optSym];
          try {
            const r = await require("../services/marketData").getQuotes(symbols);
            const restLtp = attributeQuotes(r, symbols, optSym).optLtp;
            if (restLtp != null) {
              ltp = restLtp;
              _fromRest = true;
              if (!rt.home && state.position && state.position.symbol === optSym) state.optionQuote = _quoteOf(r, optSym, restLtp);
            }
          } catch (e) { if (!streamed) throw e; }
        }
        // The position may have closed while the quote was in flight.
        if (ltp != null && state.position && state.position.symbol === optSym) {
          state.optionLtp = ltp;
          state.optionChart = optionChart.pushLtp(state.optionChart, optSym, ltp);
          state.optionLtpUpdatedAt = _fromRest ? Date.now() : streamed.at;
          // A streamed price is already recorded by optionFeed.
          if (_fromRest) { try { tickRecorder.recordOptionLtp(optSym, ltp, OWNER); } catch (_) {} }
        }
      }
    } catch (_) {}

    // Exits first (a profit-lock hit must not wait on a history round-trip), then bar work.
    try { if (state.position) _checkExits(state.lastTickPrice); } catch (e) { console.error(`🚨 ${TAG} exit-check error: ${e.message}`); }
    _maybeRefreshHistory().catch(e => console.error(`🚨 ${TAG} history refresh error: ${e.message}`));
    if (!state.position && state._pendingEntry) {
      _retryPendingEntry().catch(e => console.error(`🚨 ${TAG} entry-retry error: ${e.message}`));
    }
    if (!_pollStopped) _pollTimer = setTimeout(poll, _pollMs());
  };
  _pollTimer = setTimeout(poll, 250);
}

function stopPolling() {
  _pollStopped = true;
  if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null; }
  try { optionFeed.release(OPTION_FEED_OWNER); } catch (_) {}
}

/** Display-only forming bar. */
function _updateFormingBar(price) {
  const bucketSec = Math.floor(getBucketStart(Date.now(), _resMin()) / 1000);
  if (!state.formingBar || state.formingBar.time !== bucketSec) {
    state.formingBar = { time: bucketSec, open: price, high: price, low: price, close: price, volume: 0 };
    return;
  }
  if (price > state.formingBar.high) state.formingBar.high = price;
  if (price < state.formingBar.low)  state.formingBar.low = price;
  state.formingBar.close = price;
}

// ── Spot history — the ONLY source of the closed bars decisions read ───────
// Before the bell an empty answer is correct; asking again every 30 s spent
// ~2 Fyers history calls a minute per strategy for nothing. Wait until the
// session opens instead (never sooner than 30 s, so a clock edge can't spin).
function _preOpenNextTryMs(sessionStartMin) {
  const now = Date.now();
  const istMidnightUtcMs = now - ((now + 19800000) % 86400000);
  return Math.max(now + 30_000, istMidnightUtcMs + sessionStartMin * 60000);
}

async function _maybeRefreshHistory() {
  if (!state.running || state._histInFlight) return;
  const resMin = _resMin();
  const bucketMs = getBucketStart(Date.now(), resMin);
  if (state._histBucket === bucketMs) return;
  if (Date.now() - bucketMs < _historyLagMs()) return;
  if (state._histNextTryMs && Date.now() < state._histNextTryMs) return;

  state._histInFlight = true;
  try {
    const bars = await _fetchSpotToday();
    if (Array.isArray(bars) && bars.length) {
      state._histBucket = bucketMs;
      state._histFailures = 0;
      state._histNextTryMs = null;
      _mergeBars(bars);
    } else if (getISTMinutes() < _cfg().sessionStartMin) {
      // Before the bell an empty answer is correct, not a failure.
      state._histNextTryMs = _preOpenNextTryMs(_cfg().sessionStartMin);
    } else {
      _noteHistoryFailure(null);
    }
  } catch (e) {
    _noteHistoryFailure(e && e.message);
  } finally {
    state._histInFlight = false;
  }
}

/** Back off after a failed history fetch — 5s per failure, capped at one bar / 60s. */
function _noteHistoryFailure(why) {
  state._histFailures++;
  const backoffMs = Math.min(_resMin() * 60_000, 60_000, 5000 * Math.min(state._histFailures, 12));
  state._histNextTryMs = Date.now() + backoffMs;
  if (state._histFailures === 3 || state._histFailures % 20 === 0) {
    log(`⚠️ ${TAG} Spot history unavailable ${state._histFailures}× ${why ? `(${why}) ` : ""}— retrying in ${Math.round(backoffMs / 1000)}s. An expired Fyers token returns 0 candles.`);
  }
}

function _todayIst() { return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); }

/** Today's spot bars at the strategy resolution — fetched fresh each bar, shared within it. */
async function _fetchSpotToday() {
  // Shared with any other strategy on the same symbol + bar size: one download per bar.
  const { fetchCandlesOncePerBar } = require("../services/marketData");
  const today = _todayIst();
  return fetchCandlesOncePerBar(SPOT(), String(_resMin()), today, today, { lagMs: _historyLagMs() });
}

/** Enough history to hold the previous session, ending today. */
async function _fetchWarmupBars() {
  const { fetchCandles } = require("../services/marketData");
  const from = new Date(Date.now() - _warmupDays() * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return fetchCandles(SPOT(), String(_resMin()), from, _todayIst());
}

/** Recompute yesterday's range + today's analysis candle — once per bar-set change. */
function _recomputeLevels() {
  try {
    const cfg = _cfg();
    // Anchored to the real calendar day: before today's first bar, the newest
    // bar is yesterday's, and must not be read as today's 09:15 candle.
    state.levels = strat.dayLevels(state.candles, { cfg, day: strat._istDayOf(Math.floor(Date.now() / 1000)) });
    state.setupSide = strat.setupSide(state.levels);
  } catch (e) {
    console.error(`🚨 ${TAG} level recompute error: ${e.message}`);
  }
}

/**
 * Merge freshly fetched bars and act on each genuinely NEW closed bar, oldest
 * first. Fyers history includes the still-forming bar, so any bar whose bucket
 * has not closed is dropped.
 */
function _mergeBars(bars) {
  const nowBucketSec = Math.floor(getBucketStart(Date.now(), _resMin()) / 1000);
  const closed = bars
    .filter(b => b && typeof b.time === "number" && b.time < nowBucketSec)
    .sort((a, b) => a.time - b.time);
  if (!closed.length) return;

  const byTime = new Map();
  for (const c of state.candles) byTime.set(c.time, c);
  const fresh = [];
  for (const c of closed) {
    if (!byTime.has(c.time)) fresh.push(c);
    byTime.set(c.time, c);
  }
  state.candles = Array.from(byTime.values()).sort((a, b) => a.time - b.time).slice(-MAX_CANDLES);
  _recomputeLevels();
  if (!fresh.length) return;

  const newest = fresh[fresh.length - 1];
  state.lastClosedBarTime = newest.time;
  for (const c of fresh) {
    try { onCandleClose(c, c.time !== newest.time); }
    catch (e) { console.error(`🚨 ${TAG} onCandleClose error: ${e.message}`); }
  }
}

// ── Trade simulation ─────────────────────────────────────────────────────────
async function simulateBuy(side, sig) {
  if (!side) return;
  const _sid = state._sessionId;
  // A silent feed leaves lastTickPrice at the last tick it ever saw (on
  // 2026-10-08, the previous close) — decide on a direct quote instead.
  // NIFTY asks for the NIFTY quote exactly as before; another market its own spot.
  const _spot = await freshSpot(rt.home
    ? { tickPrice: state.lastTickPrice, tickAt: state.lastTickTime }
    : { tickPrice: state.lastTickPrice, tickAt: state.lastTickTime, underlying: rt.underlyingKey });
  if (_spot.source === "quote") log(`📡 ${TAG} Live feed stale (${_spot.ageMs == null ? "no tick yet" : Math.round(_spot.ageMs / 1000) + "s old"}) — using quoted spot ${_spot.spot}`);
  if (state._sessionId !== _sid) return;
  const spotPrice = _spot.spot;
  if (typeof spotPrice !== "number" || !(spotPrice > 0)) {
    log(`⚠️ ${TAG} No ${rt.home ? "NIFTY" : SPOT_LABEL} spot price yet — entry deferred`);
    return;
  }
  // NIFTY: the global futures switch, as always. Another market: its own kind.
  const _isFut = rt.home ? instrumentMode.isFutures() : rt.isFutures;

  let optInfo;
  try {
    optInfo = rt.home
      ? (_isFut
        ? await instrumentMode.resolveEntryInstrument(spotPrice, side, "PREV_ORB_SCALP")
        : await instrumentConfig.validateAndGetOptionSymbol(spotPrice, side, "PREV_ORB_SCALP"))
      : await _resolvePairEntry(spotPrice, side);
  } catch (e) {
    log(`❌ ${TAG} Symbol resolve failed: ${e.message}`);
    return;
  }
  if (!optInfo || optInfo.invalid) {
    log(`❌ ${TAG} No valid ${_isFut ? "futures contract" : "expiry"} — skip ${side} entry`);
    skipLogger.appendSkipLog(MODE, { gate: "expiry", reason: _isFut ? "no valid futures contract" : "no valid option expiry", side, spot: spotPrice });
    return;
  }

  let optionEntryLtp = null;
  let _entryQuote = null;   // another market: the quote its spread limit and ask fill read
  if (_isFut) {
    optionEntryLtp = spotPrice;
  } else {
    try {
      const r = await require("../services/marketData").getQuotes([optInfo.symbol]);
      const q = attributeQuotes(r, [optInfo.symbol], optInfo.symbol);
      if (q.optLtp != null) {
        optionEntryLtp = q.optLtp;
        try { tickRecorder.recordOptionLtp(optInfo.symbol, q.optLtp, OWNER); } catch (_) {}
        if (!rt.home) _entryQuote = _quoteOf(r, optInfo.symbol, q.optLtp);
      }
    } catch (e) {
      log(`⚠️ ${TAG} Option LTP fetch failed: ${e.message} — entry blocked`);
      return;
    }
    if (!optionEntryLtp) {
      log(`❌ ${TAG} Option LTP not available — entry skipped`);
      skipLogger.appendSkipLog(MODE, { gate: "option_ltp", reason: "no option LTP", symbol: optInfo.symbol, side, spot: spotPrice });
      return;
    }
    // Another market: its bid-ask spread limit (<PAIR>_MAX_SPREAD_PTS) on this
    // quote. A refusal is a failed fill, so the pending setup retries it until
    // the next candle closes; the skip is logged once per bar.
    if (!rt.home && _entryQuote) {
      const _sp = tradeGuards.checkSpread(_entryQuote.bid, _entryQuote.ask, rt.maxSpreadPts());
      if (!_sp.ok) {
        const _bar = getBucketStart(Date.now(), _resMin());
        if (state._spreadSkipBar !== _bar) {
          state._spreadSkipBar = _bar;
          log(`⏭️ ${TAG} SKIP ${side} entry — spread too wide (${_sp.reason}, limit ${rt.maxSpreadPts()}pt)`);
          skipLogger.appendSkipLog(MODE, { gate: "spread", reason: _sp.reason, symbol: optInfo.symbol, side, spot: spotPrice, spread: _sp.spread, limit: rt.maxSpreadPts() });
        }
        return;
      }
    }
  }
  // Another market fills at the ASK of a fresh quote (<PAIR>_PAPER_FILL_AT_QUOTE,
  // default on there); NIFTY fills at the LTP as it always did.
  const _ltpAtEntry = optionEntryLtp;
  let _askFill = null;
  if (!rt.home && !_isFut && _entryQuote) {
    const f = rt.entryFill(optionEntryLtp, _entryQuote, Date.now());
    if (f.source === "ask") { _askFill = f.price; optionEntryLtp = f.price; }
  }

  // Re-read spot AFTER the awaits — the quote round-trip took real time.
  // A tick that arrived during the awaits is the freshest price; a stale one
  // must not override the quote we just decided on.
  const _tickFresh = typeof state.lastTickPrice === "number" && state.lastTickPrice > 0
    && typeof state.lastTickTime === "number" && Date.now() - state.lastTickTime <= SPOT_MAX_AGE_MS;
  const fillSpot = (_tickFresh || _spot.source !== "quote") && state.lastTickPrice > 0 ? state.lastTickPrice : spotPrice;
  // Every abort path above can still be retried; a position is about to exist,
  // so re-check that nothing else opened one while we awaited.
  if (state.position || !state.running || state._sessionId !== _sid) return;

  const qty = lotQty();

  const _cap = capitalPool.gate(MODE, _capitalRequired(qty, optionEntryLtp), { side, symbol: optInfo.symbol, qty });
  if (!_cap.ok) {
    if (!_cap.muted) {
      log(`❌ ${TAG} Entry REFUSED — ${_cap.reason}`);
      skipLogger.appendSkipLog(MODE, { gate: "capital", reason: _cap.reason, spot: fillSpot, side, symbol: optInfo.symbol, qty, cost: _cap.cost, available: _cap.available });
    }
    return;
  }

  const pos = {
    isFutures:      _isFut,
    side,
    symbol:         optInfo.symbol,
    optionStrike:   optInfo.strike,
    optionExpiry:   optInfo.expiry,
    qty,
    entrySpot:      fillSpot,
    entryPrice:     fillSpot,
    indexAtEntry:   fillSpot,
    spotSymbol:     SPOT(),
    optionEntryLtp,
    entryTime:      istNow(),
    entryTimeMs:    Date.now(),
    vixAtEntry:     vixFilter.getCachedVix(),   // observer-only
    entryUnixSec:   Math.floor(Date.now() / 1000),
    entryBarTime:   Math.floor(getBucketStart(Date.now(), _resMin()) / 1000),
    candleSize:     sig.candleSize,
    signalSpot:     sig.entrySpot,
    signalBarTime:  sig.signalBarTime,
    breakLevel:     sig.breakLevel,
    prevHigh:       sig.prevHigh,
    prevLow:        sig.prevLow,
    prevDate:       sig.prevDate,
    orHigh:         sig.orHigh,
    orLow:          sig.orLow,
    orClose:        sig.orClose,
    signalRawHigh:  sig.rawHigh,
    signalRawLow:   sig.rawLow,
    peakPremium:    optionEntryLtp,
    signalStrength: sig.signalStrength,
    mfeSpotPts: 0, mfePnl: 0, maeSpotPts: 0, maePnl: 0, secsToMFE: 0, secsToMAE: 0,
    entryReason:    sig.reason,
  };
  // Another market: the position names its market and instrument, and how its
  // entry was filled. NIFTY's position is exactly as above.
  if (!rt.home) {
    Object.assign(pos, {
      market: rt.marketKey, instrument: rt.instrumentName(),
      optionEntryFill: _isFut ? null : (_askFill ? "ask" : "ltp"),
      entryQuote: _entryQuote ? { bid: _entryQuote.bid, ask: _entryQuote.ask, ltp: _entryQuote.ltp } : null,
    });
  }

  state.position = pos;
  // Trade journal (observer only — utils/tradeJournal.js).
  tradeJournal.onEntry(pos, {
    reason: pos.entryReason, signal: `BUY_${side}`,
    indicators: {
      prevHigh: sig.prevHigh, prevLow: sig.prevLow, orHigh: sig.orHigh, orLow: sig.orLow, orClose: sig.orClose,
      breakLevel: sig.breakLevel, candleSize: sig.candleSize,
    },
    spot: fillSpot, optionLtp: _isFut ? null : optionEntryLtp,
    bid: _entryQuote ? _entryQuote.bid : null, ask: _entryQuote ? _entryQuote.ask : null,
    vix: pos.vixAtEntry,
    expiry: optInfo.expiryDate || optInfo.expiry || null,
    market: rt.marketKey, strategy: rt.strategy.key,
    isFutures: _isFut, qty, sl: _stopLevel(pos), target: null,
    expectedPrice: _isFut ? sig.entrySpot : _ltpAtEntry,
    candles: state.candles,
    nowMs: Date.now(),
  });
  state.tradesTaken++;
  capitalPool.block(MODE, _capitalRequired(qty, optionEntryLtp), { side, symbol: optInfo.symbol, qty, premium: optionEntryLtp });
  _persist();
  state.optionLtp = optionEntryLtp;
  if (!_isFut && optionEntryLtp > 0) state.optionChart = optionChart.pushLtp(state.optionChart, optInfo.symbol, optionEntryLtp);
  state.optionLtpUpdatedAt = Date.now();

  const cfg = sig.cfg || _cfg();
  log(`🟢 ${TAG} ${_isFut ? (side === "CE" ? "LONG" : "SHORT") + " FUT" : "BUY_" + side} ${optInfo.symbol} qty=${qty} @ spot=${fillSpot}${_isFut ? "" : ` optLtp=₹${optionEntryLtp}`}`);
  if (_askFill) log(`📌 ${TAG} Entry filled at the ASK ₹${_askFill} (LTP ₹${_ltpAtEntry}, bid ₹${_entryQuote.bid}) — ${rt.fillAtQuoteKey}`);
  log(`   ├─ Setup  : ${strat._fmtMins(cfg.sessionStartMin)} candle closed ${pos.orClose} ${side === "PE" ? `below yesterday's LOW ${pos.prevLow}` : `above yesterday's HIGH ${pos.prevHigh}`}`);
  log(`   ├─ Break  : first ${cfg.resolutionMins}-min close ${side === "PE" ? "below" : "above"} ${pos.breakLevel} → ${sig.entrySpot}`);
  log(`   └─ Exit   : global profit lock — no stop, target or trail`);

  notifyEntry({
    mode: NOTIFY_MODE,
    side, symbol: optInfo.symbol,
    spotAtEntry: fillSpot, optionEntryLtp,
    qty, stopLoss: null, target: null,
    entryTime: pos.entryTime,
    entryReason: pos.entryReason,
    ...(rt.home ? {} : { isFutures: _isFut, instrument: rt.instrumentName() }),
  });

  try {
    tickRecorder.recordEntry({
      mode: OWNER, sessionId: state._sessionId, ts: Date.now(),
      side, symbol: optInfo.symbol, qty,
      spotEntry: fillSpot, optionEntry: optionEntryLtp,
      stopLoss: null, target: null,
      reason: pos.entryReason,
    });
  } catch (_) {}
}

function simulateSell(reason) {
  if (!state.position) return;
  const pos = state.position;
  let exitOptLtp = state.optionLtp || pos.optionEntryLtp;
  const exitSpot = state.lastTickPrice || pos.entrySpot;
  const qty = pos.qty;
  // Another market SELLS AT THE BID of a fresh quote of the held contract when
  // <PAIR>_PAPER_FILL_AT_QUOTE is on (pairRuntime.exitFill); NIFTY unchanged.
  const _ltpAtExit = exitOptLtp;
  let _exitFill = null, _exitQ = null;
  if (!rt.home && !pos.isFutures) {
    _exitQ = state.optionQuote && state.optionQuote.symbol === pos.symbol ? state.optionQuote : null;
    const f = rt.exitFill(exitOptLtp, _exitQ, Date.now());
    _exitFill = f.source;
    if (f.source === "bid") exitOptLtp = f.price;
  }
  const _pnlRes = _computePnl({
    side: pos.side, entrySpot: pos.entrySpot, exitSpot,
    entryPremium: pos.optionEntryLtp, exitPremium: exitOptLtp,
    qty, broker: rt.home ? "zerodha" : pair.broker,
  });
  const charges = _pnlRes.charges;
  const pnl     = _pnlRes.pnl;

  // Clear the position FIRST so a re-entrant tick can never double-sell it.
  state.position = null;
  // Global wait-after-any-exit cooldown — no entry on either side for N candles.
  state._reentryBlockUntil = tradeGuards.reentryCooldownUntil(Date.now(), _resMin(), MODE);
  // ...which means a throw anywhere below (trade log, persistence) would leave the
  // position cleared with NO notifyExit. The finally guarantees it.
  let _exitNotified = false;
  try {
  state.sessionPnl = parseFloat((state.sessionPnl + pnl).toFixed(2));
  // Release the block now, before the logging/notify calls below can throw.
  capitalPool.release(MODE, pnl);

  // Trade journal (observer only): the exit, before the trade object is built.
  {
    const _kind = _exitKind(reason);
    const _lvl = _kind === "trail" || _kind === "sl" ? _stopLevel(pos) : null;
    tradeJournal.onExit(pos, {
      reason, kind: _kind,
      spot: exitSpot, optionLtp: pos.isFutures ? null : exitOptLtp,
      bid: _exitQ ? _exitQ.bid : null, ask: _exitQ ? _exitQ.ask : null,
      expectedPrice: _lvl != null ? _lvl : (pos.isFutures ? exitSpot : _ltpAtExit),
      fillPrice: pos.isFutures ? exitSpot : exitOptLtp,
      favPts: (exitSpot - pos.entrySpot) * (pos.side === "CE" ? 1 : -1),
      pnlRs: _pnlRes.gross,
      nowMs: Date.now(),
    });
  }

  const trade = {
    side:           pos.side,
    symbol:         pos.symbol,
    qty,
    entryPrice:     pos.entrySpot,
    exitPrice:      exitSpot,
    spotAtEntry:    pos.entrySpot,
    spotAtExit:     exitSpot,
    indexAtEntry:   pos.indexAtEntry,
    spotSymbol:     pos.spotSymbol,
    optionEntryLtp: pos.isFutures ? null : pos.optionEntryLtp,
    optionExitLtp:  pos.isFutures ? null : exitOptLtp,
    bestOptionLtp:  pos.isFutures ? null : (pos.peakPremium || null),
    entryTime:      pos.entryTime,
    exitTime:       istNow(),
    entryBarTime:   pos.entryBarTime,
    exitBarTime:    Math.floor(getBucketStart(Date.now(), _resMin()) / 1000),
    pnl,
    pnlMode:        rt.home
      ? `option premium: entry ₹${pos.optionEntryLtp} → exit ₹${exitOptLtp} (levels measured on NIFTY 50 spot)`
      : (pos.isFutures ? _pnlRes.pnlMode : `option premium: entry ₹${pos.optionEntryLtp} → exit ₹${exitOptLtp} (levels measured on ${SPOT_LABEL} spot)`),
    exitReason:     reason,
    entryReason:    pos.entryReason,
    stopLoss:       null,
    target:         null,
    optionStrike:   pos.optionStrike,
    optionExpiry:   pos.optionExpiry,
    optionType:     pos.side,
    optionEntrySymbol: pos.symbol,
    signalStrength: pos.signalStrength,
    candleSize:     pos.candleSize,
    breakLevel:     pos.breakLevel,
    prevHigh:       pos.prevHigh,
    prevLow:        pos.prevLow,
    prevDate:       pos.prevDate,
    orHigh:         pos.orHigh,
    orLow:          pos.orLow,
    orClose:        pos.orClose,
    signalRawHigh:  pos.signalRawHigh,
    signalRawLow:   pos.signalRawLow,
    signalBarTime:  pos.signalBarTime,
    mfeSpotPts:     pos.mfeSpotPts || 0,
    mfePnl:         pos.mfePnl || 0,
    maeSpotPts:     pos.maeSpotPts || 0,
    maePnl:         pos.maePnl || 0,
    secsToMFE:      pos.secsToMFE || 0,
    secsToMAE:      pos.secsToMAE || 0,
    ...pathFields(pos),
    vixAtEntry:     pos.vixAtEntry ?? null,
    vixAtExit:      vixFilter.getCachedVix(),
    durationMs:     Date.now() - pos.entryTimeMs,
    charges,
    isSpot:         false,
    isFutures:      !!pos.isFutures,
    instrument:     pos.isFutures ? "NIFTY_FUTURES" : "NIFTY_OPTIONS",
    ...tradeJournal.fields(pos),
  };
  // Another market: the record names its market, strategy, spot and instrument
  // (consolidation, post-exit tracking and the MCP read them) and how each leg filled.
  if (!rt.home) {
    Object.assign(trade, {
      market:          rt.marketKey,
      strategyId:      rt.strategy.key,
      spotSymbol:      pos.spotSymbol,
      instrument:      rt.instrumentName(),
      optionEntryFill: pos.isFutures ? null : (pos.optionEntryFill || "ltp"),
      optionExitFill:  pos.isFutures ? null : _exitFill,
      entryQuote:      pos.entryQuote || null,
      exitQuote:       _exitFill === "bid" && _exitQ ? { bid: _exitQ.bid, ask: _exitQ.ask, ltp: _exitQ.ltp } : null,
    });
  }
  state.sessionTrades.push(trade);
  tradeLogger.appendTradeLog(MODE, trade);

  log(`🔴 ${TAG} EXIT ${pos.side} ${pos.symbol} @ optLtp=₹${exitOptLtp} spot=${exitSpot} | PnL=₹${pnl} (${reason})`);

  _exitNotified = true;
  notifyExit({
    mode: NOTIFY_MODE,
    side: pos.side, symbol: pos.symbol,
    spotAtEntry: pos.entrySpot, spotAtExit: exitSpot,
    optionEntryLtp: pos.optionEntryLtp, optionExitLtp: exitOptLtp,
    pnl, sessionPnl: state.sessionPnl,
    exitReason: reason, entryReason: pos.entryReason,
    entryTime: pos.entryTime, exitTime: trade.exitTime, qty,
    peakPremium: trade.bestOptionLtp, peakPnl: trade.mfePnl,
    maxDrawdown: trade.maePnl, heldMs: trade.durationMs,
    ...(rt.home ? {} : { isFutures: !!pos.isFutures, instrument: rt.instrumentName() }),
  });
  } finally {
    if (!_exitNotified) {
      try {
        notifyExit({
          mode: NOTIFY_MODE,
          side: pos.side, symbol: pos.symbol,
          spotAtEntry: pos.entrySpot, spotAtExit: exitSpot,
          optionEntryLtp: pos.optionEntryLtp, optionExitLtp: exitOptLtp,
          pnl, sessionPnl: state.sessionPnl,
          exitReason: reason + " (exit bookkeeping failed)", entryReason: pos.entryReason,
          entryTime: pos.entryTime, qty,
        });
      } catch (e) { console.error(`${TAG} fallback notifyExit failed: ${e.message}`); }
    }
  }

  try {
    tickRecorder.recordExit({
      mode: OWNER, sessionId: state._sessionId, ts: Date.now(),
      side: pos.side, symbol: pos.symbol, qty,
      spotExit: exitSpot, optionExit: exitOptLtp, pnl, reason,
    });
  } catch (_) {}

  try { rt.persist.clear(); } catch (_) {}
  state.optionQuote = null;
  state.optionLtp = null;
  state.optionLtpUpdatedAt = null;

  if (state.tradesTaken >= _maxDailyTrades()) _closeDay(`Daily trade budget spent (${state.tradesTaken}/${_maxDailyTrades()})`);
}

function _closeDay(reason, opts) {
  if (state.dayClosed) return;
  state.dayClosed = true;
  state.dayClosedReason = reason;
  log(`⏸️ ${TAG} ${reason} — no more entries today`);
  if (!(opts && opts.skipLogged)) {
    skipLogger.appendSkipLog(MODE, { gate: "day_closed", reason, sessionPnl: state.sessionPnl, spot: state.lastTickPrice });
  }
}

// ── Exits ────────────────────────────────────────────────────────────────────
// Per tick: the global premium profit lock — the ONLY automatic exit. This also
// keeps the peak premium and the MFE/MAE bookkeeping current.
function _checkExits(spotPrice) {
  const pos = state.position;
  if (!pos) return;
  if (typeof spotPrice !== "number" || !Number.isFinite(spotPrice) || spotPrice <= 0) return;
  const optLtp = state.optionLtp || pos.optionEntryLtp;

  const _peakBefore = pos.peakPremium, _mfeBefore = pos.mfeSpotPts;
  if (optLtp > pos.peakPremium) pos.peakPremium = optLtp;
  const favPts = (spotPrice - pos.entrySpot) * (pos.side === "CE" ? 1 : -1);
  // NIFTY: premium × qty exactly as always. Another market's future is
  // direction-aware (a PE is a SHORT).
  const curPnl = rt.home ? (optLtp - pos.optionEntryLtp) * pos.qty : _unrealisedPnl({
    side: pos.side, entrySpot: pos.entrySpot, currentSpot: spotPrice,
    entryPremium: pos.optionEntryLtp, currentPremium: optLtp, qty: pos.qty,
  });
  if (favPts > pos.mfeSpotPts) { pos.mfeSpotPts = parseFloat(favPts.toFixed(2)); pos.secsToMFE = parseFloat(((Date.now() - pos.entryTimeMs) / 1000).toFixed(1)); }
  if (curPnl > pos.mfePnl) pos.mfePnl = parseFloat(curPnl.toFixed(2));
  if (favPts < pos.maeSpotPts) { pos.maeSpotPts = parseFloat(favPts.toFixed(2)); pos.secsToMAE = parseFloat(((Date.now() - pos.entryTimeMs) / 1000).toFixed(1)); }
  trackPath(pos, favPts, Date.now());
  if (curPnl < pos.maePnl) pos.maePnl = parseFloat(curPnl.toFixed(2));
  // Trade journal (observer only): this tick, and the exit level whenever the
  // peak moved it (the profit lock / premium stop trails the peak).
  tradeJournal.onTick(pos, { favPts, pnlRs: curPnl, spot: spotPrice, ltp: pos.isFutures ? null : optLtp, nowMs: Date.now() });
  if (pos.peakPremium !== _peakBefore || pos.mfeSpotPts !== _mfeBefore) {
    const _lvl = _stopLevel(pos);
    if (_lvl != null) {
      const _locked = pos.isFutures ? (_lvl - pos.entrySpot) * (pos.side === "PE" ? -1 : 1) > 0 : _lvl > pos.optionEntryLtp;
      tradeJournal.onStopChange(pos, {
        to: _lvl, kind: _locked ? "lock" : "trail",
        reason: _locked ? "profit lock floor trails the peak" : "premium stop trails the peak",
        spot: spotPrice, ltp: pos.isFutures ? null : optLtp, nowMs: Date.now(),
      });
    }
  }

  // Global profit lock — option premium only (in futures optLtp mirrors spot).
  if (!pos.isFutures && pos.optionEntryLtp && state.optionLtp) {
    const plMsg = tradeGuards.checkProfitLock(pos.optionEntryLtp, state.optionLtp, pos.peakPremium);
    if (plMsg) {
      log(`🔒 ${TAG} ${plMsg}`);
      simulateSell(plMsg);
    }
  }
  // Futures: the same common stop mapped to index points (entry = fill spot).
  if (pos.isFutures) {
    const fsMsg = tradeGuards.checkFuturesStop(pos.side, pos.entrySpot, spotPrice, pos.mfeSpotPts);
    if (fsMsg) {
      log(`🔒 ${TAG} ${fsMsg}`);
      simulateSell(fsMsg);
    }
  }
}

// ── Entry evaluation (on candle close — CLOSED bars only) ────────────────────
const ENTRY_RETRY_MS = 5000;
// A break candle that closed within this many seconds is still "now" — the
// normal path fetches history HISTORY_LAG_MS (5s) after the close anyway.
const FRESH_BREAK_SEC = 60;

function _skipGate(sig) {
  const r = String(sig.skipReason || sig.reason || "");
  if (/inside yesterday's range/.test(r)) return "no_setup_inside_range";
  if (/incomplete/.test(r))               return "data_incomplete";
  if (/already used/.test(r))             return "setup_spent";
  if (/cut-off/.test(r))                  return "outside_window";
  if (/waiting for/.test(r))              return "waiting_for_break";
  return "no_setup";
}

async function evaluateEntry(opts) {
  const o = opts || {};
  // Synchronous guards before the first await — concurrent polls can never
  // open two positions.
  if (state.position || state._entryInFlight || state.dayClosed) return;
  // Another market: <PAIR>_EXPIRY_DAY_ONLY on a day that is not its expiry.
  if (!rt.home && state._expiryDayBlocked) return;
  if (state.tradesTaken >= _maxDailyTrades()) { _closeDay(`Daily trade budget spent (${state.tradesTaken}/${_maxDailyTrades()})`); return; }

  {
    const pf = require("../utils/portfolioRisk").checkPortfolioCap();
    if (pf.blocked) { _closeDay(pf.reason); return; }
  }

  const series = o.series || state.candles;
  const sig = strat.getSignal(series, ENG({ silent: true }));
  state.lastSignal = sig;

  if (sig.signal === "NONE" || !sig.side) {
    // The day's answer is FINAL once the first break is used/missed, or the
    // COMPLETE 09:15 candle closed inside yesterday's range — log it once and
    // close the day. An incomplete 09:15 candle is NOT final (a later history
    // fetch can still fill it), so it is only noted once and left open.
    const final = sig.spent || (sig.dayDead && sig.orClose != null);
    if (!sig.warmup && final) {
      skipLogger.appendSkipLog(MODE, {
        gate: _skipGate(sig), reason: sig.skipReason || sig.reason, spot: state.lastTickPrice,
        prevHigh: sig.prevHigh, prevLow: sig.prevLow, orHigh: sig.orHigh, orLow: sig.orLow, orClose: sig.orClose,
        setupSide: sig.setupSide, barTime: sig.signalBarTime,
      });
      log(`ℹ️ ${TAG} ${sig.skipReason || sig.reason}`);
      _closeDay(sig.skipReason || sig.reason, { skipLogged: true });
    } else if (sig.dayDead && !state._incompleteLogged) {
      state._incompleteLogged = true;
      log(`⚠️ ${TAG} ${sig.skipReason || sig.reason} — will re-check on the next candle`);
    }
    return;
  }

  // A break candle that only arrived in a late batch is NOT filled at a price
  // printed minutes after its close — and, being the day's only valid break,
  // the setup is then spent.
  if (o.late) {
    const why = `Break candle ${strat._fmtMins(strat._utcSecToIstMins(sig.signalBarTime))} arrived late (batched history) — not filled at a stale price; setup spent`;
    log(`⚠️ ${TAG} ${why}`);
    skipLogger.appendSkipLog(MODE, { gate: "late_bar", reason: why, side: sig.side, spot: state.lastTickPrice, barTime: sig.signalBarTime });
    _closeDay(why);
    return;
  }

  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES). There is
  // no manual entry on this page, so every entry is automatic. Logged once per
  // cooldown; no retry is queued, exactly as the gates above return.
  if (state._reentryBlockUntil > Date.now()) {
    if (state._reentryBlockLogged !== state._reentryBlockUntil) {
      state._reentryBlockLogged = state._reentryBlockUntil;
      log(`⏸️ ${TAG} Wait-after-exit cooldown — no new entry until ~${new Date(state._reentryBlockUntil).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })} (${sig.side} rejected)`);
    }
    return;
  }

  log(`🎯 ${TAG} SETUP: ${sig.reason}`);
  state._entryInFlight = true;
  state._lastEntryAttemptMs = Date.now();
  try {
    await simulateBuy(sig.side, sig);
  } finally {
    state._entryInFlight = false;
    if (state.position) {
      state._pendingEntry = null;
    } else if (!state.dayClosed) {
      // A failed FILL is infrastructure, not a decision — retry until the next bar.
      state._pendingEntry = { side: sig.side, sig, lastAttemptMs: Date.now() };
      log(`⚠️ ${TAG} Entry attempt failed — retrying every ${ENTRY_RETRY_MS / 1000}s until the next candle closes`);
    }
  }
}

async function _retryPendingEntry() {
  const p = state._pendingEntry;
  if (!p) return;
  if (state.position || state._entryInFlight) return;
  if (state.dayClosed || state.tradesTaken >= _maxDailyTrades()) { state._pendingEntry = null; return; }
  if (state._reentryBlockUntil > Date.now()) { state._pendingEntry = null; return; } // wait-after-exit cooldown
  if (Date.now() - p.lastAttemptMs < ENTRY_RETRY_MS) return;

  state._entryInFlight = true;
  p.lastAttemptMs = Date.now();
  try {
    await simulateBuy(p.side, p.sig);
  } finally {
    state._entryInFlight = false;
    if (state.position) state._pendingEntry = null;
  }
}

/**
 * One CLOSED bar. `late` = this bar arrived in a batch behind a newer one.
 * An open position ignores it; a flat engine evaluates the entry on the
 * series ending AT this bar, so a batch is judged one bar at a time exactly as
 * the backtest judges it.
 */
function onCandleClose(bar, late) {
  if (!bar || typeof bar.time !== "number") return;
  if (!late) state._pendingEntry = null;

  // Trade journal: a completed 1-minute bar while holding (only at a 1-min resolution).
  if (state.position && _resMin() === 1) tradeJournal.onCandle(state.position, { candle: bar, nowMs: Date.now() });
  if (state.position) return;
  if (state.dayClosed) return;
  const idx = state.candles.findIndex(c => c.time === bar.time);
  if (idx < 0) return;
  const series = late ? state.candles.slice(0, idx + 1) : state.candles;
  evaluateEntry({ series, late: !!late }).catch(e => console.error(`🚨 ${TAG} entry-eval error: ${e.message}`));
}

// ── onTick — NIFTY 50 spot. Drives no entry; owns the per-tick profit lock. ──
function onTick(tick) {
  if (!state.running) return;
  const price = tick && tick.ltp;
  if (typeof price !== "number" || !(price > 0)) return;
  state.tickCount++;
  state.lastTickTime  = Date.now();
  state.lastTickPrice = price;
  _updateFormingBar(price);
  if (state.position) {
    try { _checkExits(price); } catch (e) { require("../utils/throttledLog").throttledError(`${TAG}:exit-check`, `🚨 ${TAG} tick exit-check error: ${e.message}`); }
  }
}

// ── Preload ─────────────────────────────────────────────────────────────────
async function preloadHistory() {
  try {
    const bars = await _fetchWarmupBars();
    if (Array.isArray(bars) && bars.length) {
      const resMin = _resMin();
      const nowBucketSec = Math.floor(getBucketStart(Date.now(), resMin) / 1000);
      state.candles = bars
        .filter(b => b && typeof b.time === "number" && b.time < nowBucketSec)
        .sort((a, b) => a.time - b.time)
        .slice(-MAX_CANDLES);
      state._histBucket = getBucketStart(Date.now(), resMin);
      state.lastClosedBarTime = state.candles.length ? state.candles[state.candles.length - 1].time : null;
      _recomputeLevels();
      const lv = state.levels || {};
      log(`📊 ${TAG} Preloaded ${state.candles.length} closed ${resMin}-min ${rt.home ? "" : SPOT() + " "}candles`);
      if (lv.prevDay) log(`📏 ${TAG} Yesterday (${lv.prevDay.date}) HIGH ${lv.prevDay.high} · LOW ${lv.prevDay.low}${lv.prevDay.complete ? "" : " — INCOMPLETE session, no trade until it is"}`);
      else log(`⏳ ${TAG} No previous session in the preload — raise ${PREFIX}_WARMUP_DAYS if this persists`);
      if (lv.or && lv.or.complete) log(`📏 ${TAG} 09:15 candle O ${lv.or.open} H ${lv.or.high} L ${lv.or.low} C ${lv.or.close} → ${state.setupSide ? state.setupSide + " day" : "inside yesterday's range, no trade today"}`);

      // Already past the analysis candle at start: judge the newest bar once so
      // the status card says what the day is (a missed first break is reported
      // as spent — never filled late).
      const lastBar = state.candles[state.candles.length - 1];
      if (lastBar && strat._istDayOf(lastBar.time) === strat._istDayOf(Math.floor(Date.now() / 1000))) {
        const sig = strat.getSignal(state.candles, ENG({ silent: true }));
        state.lastSignal = sig;
        if (sig.signal !== "NONE") {
          // The newest closed bar IS the break. If it closed moments ago this is
          // the same fill the live poll would have made; any older and the
          // price has moved on, so it is not chased.
          const closedAgoSec = Date.now() / 1000 - (sig.signalBarTime + resMin * 60);
          if (closedAgoSec <= FRESH_BREAK_SEC) {
            log(`🎯 ${TAG} Break candle closed ${Math.round(closedAgoSec)}s ago — entering now`);
            evaluateEntry().catch(e => console.error(`🚨 ${TAG} entry-eval error: ${e.message}`));
          } else {
            const why = `Started after the break candle ${strat._fmtMins(strat._utcSecToIstMins(sig.signalBarTime))} closed — not filled late; setup spent`;
            log(`⚠️ ${TAG} ${why}`);
            _closeDay(why);
          }
        } else {
          // Same path as a live candle close: logs and closes a day whose
          // answer is already final (setup spent / inside yesterday's range).
          evaluateEntry().catch(e => console.error(`🚨 ${TAG} entry-eval error: ${e.message}`));
        }
      }
    } else {
      log(`📊 ${TAG} No spot history — Fyers returned an empty series. An expired token returns 0 candles.`);
    }
  } catch (e) {
    log(`⚠️ ${TAG} Spot preload failed: ${e.message}`);
  }
}

// ── Auto-stop at TRADE_STOP_TIME ─────────────────────────────────────────────
let _autoStopTimer = null;
// A session started after its stop time (e.g. a 16:00 start) used to get no
// timer at all and held its socket slot all night. Hard-stop it this long after
// start instead. Never in replay — replay runs at any wall-clock hour.
const LATE_START_GRACE_MIN = 30;
function _lateStartStopMins() {
  try { if (require("../services/tickReplay").isReplayInProgress()) return 0; } catch (_) {}
  const t = (getISTMinutes() + LATE_START_GRACE_MIN) % 1440;
  const hhmm = String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0");
  log(`⏰ ${TAG} Session started after its stop time — will stop at ${hhmm} IST`);
  return LATE_START_GRACE_MIN;
}

function scheduleAutoStop() {
  if (_autoStopTimer) clearTimeout(_autoStopTimer);
  // NIFTY: TRADE_STOP_TIME as always. Another market: its session end
  // (NSE / BSE: TRADE_STOP_TIME).
  const raw = rt.home ? (process.env.TRADE_STOP_TIME || "15:30") : rt.stopTimeLabel();
  const stopMin = strat._parseHHMM(raw, 15 * 60 + 30);
  let minsLeft = stopMin - getISTMinutes();
  if (minsLeft <= 0) { minsLeft = _lateStartStopMins(); if (!minsLeft) return; }
  _autoStopTimer = setTimeout(() => { log(`⏰ ${TAG} Auto-stop @ ${raw} IST`); stopSession(); }, minsLeft * 60 * 1000);
}

// ── Session lifecycle ────────────────────────────────────────────────────────
router.get("/start", async (req, res) => {
  if (state.running) return res.redirect(`${ROUTE}/status`);

  if (rt.home) {
    if (String(process.env.PREV_ORB_SCALP_MODE_ENABLED || "true").toLowerCase() !== "true") {
      return res.status(403).send(_errorPage("Prev ORB Scalp Disabled", "Enable Prev ORB Scalp Mode in Settings first", "/settings", "Go to Settings"));
    }
    if (String(process.env.PREV_ORB_SCALP_PAPER_ENABLED || "true").toLowerCase() !== "true") {
      return res.status(403).send(_errorPage("Prev ORB Scalp Paper Disabled", "Enable Prev ORB Scalp Paper Trading in Settings first", "/settings", "Go to Settings"));
    }
  } else {
    // Every non-home pair ships OFF: its own switch, then the strategy's paper
    // switch (its own value, else NIFTY's — config/pairs.js).
    if (!rt.enabled()) {
      return res.status(403).send(_errorPage(`${TITLE} Disabled`, `Turn on ${pair.enabledKey} in Settings → ${rt.market().label} first`, `/settings#pair-${pair.slug}`, "Go to Settings"));
    }
    if (!rt.paperEnabled()) {
      return res.status(403).send(_errorPage(`${TITLE} Paper Disabled`, `${pairs.pairKey(pair, rt.strategy.paperEnabled.key)} (or PREV_ORB_SCALP_PAPER_ENABLED) is off`, `/settings#pair-${pair.slug}`, "Go to Settings"));
    }
  }
  const check = rt.socketSlot.canStart();
  if (!check.allowed) return res.status(409).send(_errorPage("Cannot Start", check.reason, `${ROUTE}/status`, "← Back"));

  const auth = await verifyFyersToken();
  if (!auth.ok) return res.status(401).send(_errorPage("Not Authenticated", auth.message, "/auth/login", "Login with Fyers"));

  // This market's exchange calendar (NSE / BSE holidays).
  const holiday = rt.home ? await isTradingAllowed() : await rt.isTradingAllowed();
  if (!holiday.allowed) return res.status(400).send(_errorPage("Trading Not Allowed", holiday.reason, `${ROUTE}/status`, "← Back"));

  if (getISTMinutes() >= _cfg().entryEndMin) {
    return res.status(400).send(_errorPage("Session Closed", `Past ${strat._fmtMins(_cfg().entryEndMin)} IST — ${TITLE} takes no new entries after this`, `${ROUTE}/status`, "← Back"));
  }
  // Another market's spot the bars are fetched for and the levels measured on.
  if (!rt.home) {
    let sym = rt.spotSymbol();
    if (rt.isMcx) {
      try { sym = await rt.resolveSpotSymbol(); }
      catch (e) { return res.status(400).send(_errorPage("Cannot Start", `${TITLE}: no ${rt.market().label} future resolved — ${e.message}`, `${ROUTE}/status`, "← Back")); }
    }
    if (!sym) return res.status(400).send(_errorPage("Cannot Start", `${TITLE}: no spot symbol for ${rt.market().label}`, `${ROUTE}/status`, "← Back"));
    _spotSym = sym;
  }
  // Re-check after the awaits: a second click may have started it meanwhile.
  if (state.running) return res.redirect(`${ROUTE}/status`);

  state = _freshState();
  state.running = true;
  state._unsaved = true;
  state.sessionStart = new Date().toISOString();
  state._sessionId = `${rt.replayMode}:${Date.now()}`;
  rt.socketSlot.set();

  const cfg = _cfg();
  log(`🟢 ${TAG} Session started — ${strat.NAME}`);
  log(`⚙️ ${TAG} Setup : ${strat._fmtMins(cfg.sessionStartMin)} ${cfg.orMins}-min candle closes below yesterday's LOW → PE day / above yesterday's HIGH → CE day`);
  log(`⚙️ ${TAG} Entry : first ${cfg.resolutionMins}-min close beyond that candle's low/high, entered at the close · ITM ${PV("ITM_STEPS") || process.env.PREV_ORB_SCALP_ITM_STEPS || "1"} strike(s)`);
  log(`⚙️ ${TAG} Exits : global profit lock only — no stop, target or trail`);
  log(`⚙️ ${TAG} Limits: entries until ${strat._fmtMins(cfg.entryEndMin)} · max ${_maxDailyTrades()} trade(s)/day · qty ${lotQty()}`);
  // Another market's trade days: <PAIR>_EXPIRY_DAY_ONLY against THAT market's
  // expiry calendar. NIFTY has no expiry-day rule here.
  if (!rt.home) {
    log(`🌐 ${TAG} ${rt.market().label} · ${SPOT()} · ${rt.instrumentName()} · lot ${lotQty()}`);
    if (rt.expiryDayOnly()) {
      const isExpiry = rt.isExpiryDay();
      if (!isExpiry) state._expiryDayBlocked = true;
      log(`📅 ${TAG} Expiry-only mode (${rt.market().label}): ${isExpiry ? "✅ Today is expiry — trading allowed" : "❌ Not this market's expiry day — entries blocked"}`);
    }
  }

  await preloadHistory();
  startPolling();

  try {
    tickRecorder.recordSessionStart({
      mode: OWNER,
      sessionId: state._sessionId,
      settings: tickRecorder.snapshotSettings ? tickRecorder.snapshotSettings() : {},
      warmup: state.candles.map(c => ({ ...c })),
      meta: {
        instrument: rt.home ? instrumentConfig.INSTRUMENT : rt.instrumentName(),
        resolutionMin: cfg.resolutionMins,
        spotSymbol: SPOT(),
        decisionSymbol: SPOT(),
        sessionStartISO: state.sessionStart,
        recordsOptionLtps: true,
      },
    });
  } catch (_) {}

  if (rt.home) {
    if (socketManager.isRunning()) {
      socketManager.addCallback(CALLBACK_ID, onTick, log);
      log(`📡 ${TAG} Piggybacking on the existing NIFTY 50 WebSocket`);
    } else {
      socketManager.start(NIFTY_INDEX_SYMBOL, () => {}, log);
      socketManager.addCallback(CALLBACK_ID, onTick, log);
      log(`📡 ${TAG} Started the NIFTY 50 WebSocket`);
    }
  } else {
    // Bound to this market's spot: the shared socket adds it beside NIFTY.
    const _wasRunning = socketManager.isRunning();
    if (!_wasRunning) socketManager.start(SPOT(), () => {}, log);
    socketManager.addCallback(CALLBACK_ID, onTick, log, SPOT());
    log(`📡 ${TAG} ${_wasRunning ? "Piggybacking on existing WebSocket" : "Started WebSocket"} — ${SPOT()}`);
  }

  scheduleAutoStop();

  notifyStarted({
    mode: NOTIFY_MODE,
    text: [
      `📄 ${rt.home ? "PREV ORB SCALP" : rt.title} PAPER — STARTED`,
      ``,
      `📅 ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "2-digit", month: "short", year: "numeric" })}`,
      `🕐 ${new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST`,
      ``,
      `Setup     : 09:15 15m candle closes beyond yesterday's high/low`,
      `Entry     : first ${cfg.resolutionMins}m close beyond that candle (ITM)`,
      `Exit      : global profit lock`,
      `Max trades: ${_maxDailyTrades()}/day · entries till ${strat._fmtMins(cfg.entryEndMin)}`,
    ].join("\n"),
  });

  res.redirect(`${ROUTE}/status`);
});

function stopSession() {
  if (!state.running) return;
  if (state.position) simulateSell("Session stopped");
  state.running = false;
  stopPolling();

  try { tickRecorder.recordSessionStop({ mode: OWNER, sessionId: state._sessionId || null, reason: "user_stop" }); } catch (_) {}

  socketManager.removeCallback(CALLBACK_ID);
  rt.socketSlot.clear();   // clear OWN mode first (else the socket never stops)
  if (!sharedSocketState.isAnyActive() && socketManager.isRunning()) socketManager.stop();

  if (_autoStopTimer) { clearTimeout(_autoStopTimer); _autoStopTimer = null; }

  if (state.sessionTrades.length > 0) {
    try {
      const data = loadData();
      data.sessions.push({ date: state.sessionStart, strategy: strat.NAME, pnl: state.sessionPnl, trades: state.sessionTrades });
      data.totalPnl = parseFloat((data.totalPnl + state.sessionPnl).toFixed(2));
      data.capital  = parseFloat((parseFloat(process.env[CAP_ENV] || "100000") + data.totalPnl).toFixed(2));
      saveData(data);
      state._unsaved = false;   // now inside totalPnl — the pool must not add it twice
      capitalPool.sessionSaved(MODE);
      log(`💾 ${TAG} Session saved — ${state.sessionTrades.length} trade(s), PnL ₹${state.sessionPnl}`);
    } catch (e) {
      log(`⚠️ ${TAG} Save failed: ${e.message}`);
    }
  }

  const wins = state.sessionTrades.filter(t => t.pnl > 0).length;
  log(`📋 ${TAG} Day summary — ${state.sessionTrades.length} trade(s), ${wins}W/${state.sessionTrades.length - wins}L, net ₹${state.sessionPnl}, week ₹${weeklyPnl()}`);
  log(`🔴 ${TAG} Session stopped`);

  notifyDayReport({
    mode: NOTIFY_MODE,
    sessionTrades: state.sessionTrades,
    sessionPnl: state.sessionPnl,
    sessionStart: state.sessionStart,
  });
}

router.get("/stop", (req, res) => { stopSession(); res.redirect(`${ROUTE}/status`); });
router.get("/exit", (req, res) => { if (state.position) simulateSell("Manual exit"); res.redirect(`${ROUTE}/status`); });

// ── /status/chart-data — yesterday + today only (small payload) ──────────────
router.get("/status/chart-data", async (req, res) => {
  try {
    const cfg = _cfg();
    let lv = state.levels || {};
    let srcCandles = state.candles;
    // After a restart the Session Trades are restored but the candle series is
    // not. When stopped with restored trades, backfill that day's spot candles
    // (display only — engine state is untouched; /start preloads its own).
    if (!state.running && srcCandles.length === 0 && (state.sessionTrades || []).length > 0) {
      srcCandles = await chartBackfill.candlesForRestoredTrades(SPOT(), _resMin(), state.sessionTrades);
      // Levels for the backfilled day itself (its last bar), not the calendar day.
      if (srcCandles.length) lv = strat.dayLevels(srcCandles, { cfg }) || {};
    }
    const fromDay = lv.prevDay ? lv.prevDay.day : (lv.day != null ? lv.day : null);
    const candles = [];
    for (const c of srcCandles) {
      if (fromDay != null && strat._istDayOf(c.time) < fromDay) continue;
      candles.push({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close });
    }
    const markers = [];
    for (const t of state.sessionTrades) {
      if (t.signalBarTime) markers.push({ time: t.signalBarTime, position: t.side === "CE" ? "belowBar" : "aboveBar", color: t.side === "CE" ? "#10b981" : "#ef4444", shape: t.side === "CE" ? "arrowUp" : "arrowDown", text: `${t.side} ${t.entryPrice}` });
      if (t.exitBarTime)   markers.push({ time: t.exitBarTime, position: t.side === "CE" ? "aboveBar" : "belowBar", color: (t.pnl || 0) >= 0 ? "#10b981" : "#ef4444", shape: "circle", text: `${(t.pnl || 0) >= 0 ? "+" : ""}${Math.round(t.pnl || 0)}` });
    }
    const pos = state.position;
    res.json({
      candles, markers,
      optionChart: optionChart.buildPayload({ store: state.optionChart, position: state.position, trades: state.sessionTrades }),
      prevHigh:   lv.prevDay ? lv.prevDay.high : null,
      prevLow:    lv.prevDay ? lv.prevDay.low : null,
      prevDate:   lv.prevDay ? lv.prevDay.date : null,
      orHigh:     lv.or && lv.or.complete ? lv.or.high : null,
      orLow:      lv.or && lv.or.complete ? lv.or.low : null,
      setupSide:  state.setupSide,
      entryPrice: pos ? pos.entrySpot : null,
      spotSymbol: SPOT(),
      resMin:     cfg.resolutionMins,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/status/data", (req, res) => {
  const pos = state.position;
  const optAge = state.optionLtpUpdatedAt ? Math.round((Date.now() - state.optionLtpUpdatedAt) / 1000) : null;
  const tickAge = state.lastTickTime ? Math.round((Date.now() - state.lastTickTime) / 1000) : null;
  const data = loadData();
  const cfg = _cfg();
  const lv = state.levels || {};

  let livePnl = null;
  if (pos && state.optionLtp != null) {
    livePnl = _unrealisedPnl({
      side: pos.side, entrySpot: pos.entrySpot, currentSpot: state.lastTickPrice,
      entryPremium: pos.optionEntryLtp, currentPremium: state.optionLtp, qty: pos.qty || lotQty(),
    });
  }
  const cumPnl = []; let cum = 0;
  for (const t of state.sessionTrades) { cum += (t.pnl || 0); cumPnl.push({ t: t.exitTime || t.entryTime, pnl: parseFloat(cum.toFixed(2)) }); }
  const wins = state.sessionTrades.filter(t => t.pnl > 0).length;
  const losses = state.sessionTrades.filter(t => t.pnl < 0).length;
  const n = state.sessionTrades.length;
  const s = state.lastSignal;

  res.json({
    running: state.running, sessionPnl: state.sessionPnl, tradesTaken: state.tradesTaken,
    sessionTrades: state.sessionTrades.slice(-50), log: state.log.slice(-100),
    tickCount: state.tickCount, lastTickPrice: state.lastTickPrice,
    candles: state.candles.length, currentBar: state.formingBar, sessionStart: state.sessionStart,
    optionLtp: state.optionLtp, optionLtpAgeSec: optAge,
    wins, losses, winRate: n ? ((wins / n) * 100).toFixed(1) : null,
    bestTrade: n ? Math.max(...state.sessionTrades.map(t => t.pnl || 0)) : null,
    worstTrade: n ? Math.min(...state.sessionTrades.map(t => t.pnl || 0)) : null,
    cumPnl, livePnl, weeklyPnl: weeklyPnl(),
    spotSymbol: SPOT(), tickAgeSec: tickAge,
    prevHigh: lv.prevDay ? lv.prevDay.high : null,
    prevLow:  lv.prevDay ? lv.prevDay.low : null,
    prevDate: lv.prevDay ? lv.prevDay.date : null,
    orOpen:  lv.or && lv.or.complete ? lv.or.open : null,
    orHigh:  lv.or && lv.or.complete ? lv.or.high : null,
    orLow:   lv.or && lv.or.complete ? lv.or.low : null,
    orClose: lv.or && lv.or.complete ? lv.or.close : null,
    setupSide: state.setupSide,
    dayClosed: state.dayClosed, dayClosedReason: state.dayClosedReason,
    maxDailyTrades: _maxDailyTrades(),
    lastSkipReason: s && s.signal === "NONE" ? (s.skipReason || s.reason) : null,
    cfg: {
      resMin: cfg.resolutionMins, orMins: cfg.orMins,
      entryStart: strat._fmtMins(cfg.entryStartMin), entryEnd: strat._fmtMins(cfg.entryEndMin),
    },
    position: pos ? {
      side: pos.side, isFutures: !!pos.isFutures, symbol: pos.symbol, entrySpot: pos.entrySpot, optionEntryLtp: pos.optionEntryLtp,
      candleSize: pos.candleSize,
      optionStrike: pos.optionStrike, optionExpiry: pos.optionExpiry,
      peakPremium: pos.peakPremium, entryTime: pos.entryTime, signalStrength: pos.signalStrength,
      qty: pos.qty, currentOptLtp: state.optionLtp,
      heldSec: Math.round((Date.now() - pos.entryTimeMs) / 1000),
    } : null,
    totalPnl: data.totalPnl, capital: data.capital,
  });
});

router.get("/status", (req, res) => {
  const liveActive = false;
  const data = loadData();
  const pos  = state.position;
  const cfg  = _cfg();
  const wins   = state.sessionTrades.filter(t => t.pnl > 0).length;
  const losses = state.sessionTrades.filter(t => t.pnl < 0).length;
  const startCap = parseFloat(process.env[CAP_ENV] || "100000");
  const lv = state.levels || {};

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<title>${TITLE} — Paper</title>${faviconLink()}
<style>${sidebarCSS()}${modalCSS()}${bbRsiStyleCSS()}
.po-card{background:#0a1020;border:1px solid #1a2236;border-radius:10px;padding:14px 16px;margin-bottom:18px;}
.po-row{display:flex;gap:20px;flex-wrap:wrap;font-size:0.78rem;color:#e2e8f0;margin-top:8px;}
.po-row .k{color:var(--muted-1,#8ba1c2);margin-right:5px;}
.po-pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:0.7rem;font-weight:600;letter-spacing:0.03em;}
.po-ce{background:rgba(16,185,129,0.15);color:#10b981;}
.po-pe{background:rgba(239,68,68,0.15);color:#ef4444;}
.po-none{background:rgba(148,163,184,0.15);color:#94a3b8;}
.brk{font-size:0.72rem;color:#f59e0b;margin-top:8px;}
.chart-box{background:#0a0f1c;border:1px solid #1a2236;border-radius:12px;overflow:hidden;position:relative;}
.rule-list{margin:8px 0 0;padding-left:18px;color:var(--muted-1,#8ba1c2);font-size:0.73rem;line-height:1.7;}
.rule-list b{color:#cbd5e1;font-weight:600;}
.legend{position:absolute;top:10px;left:12px;font-size:0.68rem;color:var(--muted-1,#8ba1c2);pointer-events:none;z-index:2;display:flex;gap:10px;flex-wrap:wrap;max-width:calc(100% - 90px);}
@media (max-width: 640px) {
  .po-row{gap:10px 14px;font-size:0.74rem;}
  .po-card{padding:12px;border-radius:9px;}
  .chart-box{border-radius:9px;}
  .rule-list{font-size:0.71rem;padding-left:16px;}
  .legend{font-size:0.62rem;gap:6px;}
}
</style>
<script src="/vendor/lightweight-charts.standalone.production.js"></script>
</head><body>
${buildSidebar(rt.sidebarKey, liveActive)}
<div class="main-content">
${bbRsiTopBar({
  title: `📐 ${TITLE} — Paper`,
  metaLine: `${SPOT_LABEL} · 09:15 ${cfg.orMins}m candle vs yesterday's high/low · first ${cfg.resolutionMins}m close beyond it enters · exit = global profit lock`,
  running: state.running,
  primaryAction: { href: `${ROUTE}/start`, label: "▶ Start", color: "#0369a1" },
  stopAction:    { href: `${ROUTE}/stop`,  label: "■ Stop" },
  historyHref: `${ROUTE}/history`,
})}

${bbRsiCapitalStrip({ starting: startCap, current: startCap + (data.totalPnl || 0), allTime: data.totalPnl || 0 })}

<div class="po-card">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
    <div style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:0.05em;font-weight:600;">Today — what the engine sees</div>
    <div style="font-size:0.8rem;color:#94a3b8;" id="spot-sym">${SPOT_LABEL}</div>
  </div>
  <div class="po-row" id="po-row"><div>Waiting for candles…</div></div>
  <div id="po-skip" style="font-size:0.72rem;color:var(--muted-1,#8ba1c2);margin-top:8px;"></div>
  ${state.dayClosed ? `<div class="brk">⏸️ ${state.dayClosedReason}</div>` : ""}
  <ul class="rule-list">
    <li><b>Setup:</b> the ${strat._fmtMins(cfg.sessionStartMin)} ${cfg.orMins}-min candle closes below yesterday's LOW → PE day; above yesterday's HIGH → CE day. Otherwise no trade.</li>
    <li><b>Entry:</b> the first ${cfg.resolutionMins}-min candle that closes beyond the ${strat._fmtMins(cfg.sessionStartMin)} candle's low (PE) / high (CE), at its close. ITM strike. Until ${strat._fmtMins(cfg.entryEndMin)}, 1 trade a day.</li>
    <li><b>Exit:</b> only through the global profit lock (or a manual exit / session stop). There is no stop, target or trail.</li>
  </ul>
</div>

${bbRsiStatGrid([
  { label: "Session P&L", value: inr(state.sessionPnl), color: state.sessionPnl >= 0 ? "#10b981" : "#ef4444" },
  { label: "Trades", value: `${state.tradesTaken}/${_maxDailyTrades()}` },
  { label: "W / L", value: `${wins} / ${losses}` },
  { label: "Yday High", value: lv.prevDay ? String(lv.prevDay.high) : "—" },
  { label: "Yday Low", value: lv.prevDay ? String(lv.prevDay.low) : "—" },
  { label: "Day", value: state.setupSide ? state.setupSide + " day" : "—" },
])}

${bbRsiCurrentBar({ bar: state.formingBar, resMin: cfg.resolutionMins })}

<div style="margin-bottom:18px;">
  <div style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;font-weight:600;">${SPOT_LABEL} — ${cfg.resolutionMins}m candles, yesterday + today</div>
  <div class="chart-box" style="height:420px;">
    <div id="chart" style="width:100%;height:100%;"></div>
    <div class="legend">
      <span style="color:#3b82f6;">── Yday H/L</span><span style="color:#f59e0b;">┄ 09:15 H/L</span>
    </div>
  </div>
</div>

${optionChart.optionChartHtml('po-opt-chart')}

<div id="pos-card" style="margin-bottom:18px;">${_positionCardHtml(pos, state.optionLtp)}</div>

${bbRsiActivityLog({ logsJSON: JSON.stringify(state.log.slice(-200)) })}
</div>
<script>
${modalJS()}
async function poRefresh() {
  try {
    const r = await fetch('${ROUTE}/status/data', { cache: 'no-store' });
    const d = await r.json();
    var row = document.getElementById('po-row');
    if (row) {
      var cells = [];
      var cls = d.setupSide === 'CE' ? 'po-ce' : d.setupSide === 'PE' ? 'po-pe' : 'po-none';
      cells.push('<div><span class="k">Day</span><span class="po-pill ' + cls + '">' + (d.setupSide ? d.setupSide + ' day' : (d.orClose != null ? 'no trade' : 'waiting')) + '</span></div>');
      cells.push('<div><span class="k">Yday' + (d.prevDate ? ' (' + d.prevDate + ')' : '') + '</span>H ' + (d.prevHigh != null ? d.prevHigh : '—') + ' · L ' + (d.prevLow != null ? d.prevLow : '—') + '</div>');
      cells.push('<div><span class="k">09:15 candle</span>' + (d.orClose != null ? ('H ' + d.orHigh + ' · L ' + d.orLow + ' · C ' + d.orClose) : 'not closed yet') + '</div>');
      row.innerHTML = cells.join('');
    }
    var sk = document.getElementById('po-skip');
    if (sk) sk.textContent = d.lastSkipReason || '';
    var fs = document.getElementById('spot-sym');
    if (fs) fs.textContent = ${JSON.stringify(SPOT_LABEL)} + (d.lastTickPrice != null ? '  ·  ' + d.lastTickPrice : '');
  } catch (e) {}
}
poRefresh();
setInterval(poRefresh, 4000);
</script>
<script>
(function() {
  if (typeof LightweightCharts === 'undefined' || '${process.env.CHART_ENABLED}' === 'false') return;
  var container = document.getElementById('chart');
  if (!container) return;
  var chart = LightweightCharts.createChart(container, {
    width: container.clientWidth, height: container.clientHeight,
    layout:{ background:{type:'solid',color:'#0a0f1c'}, textColor:'#8ba1c2', fontSize:11, fontFamily:"'IBM Plex Mono', monospace" },
    grid:{ vertLines:{color:'#111827'}, horzLines:{color:'#111827'} },
    crosshair:{ mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale:{ borderColor:'#1a2236' },
    timeScale:{ borderColor:'#1a2236', timeVisible:true, secondsVisible:false,
      tickMarkFormatter:function(t){ var d=new Date((t+19800)*1000); return ('0'+d.getUTCHours()).slice(-2)+':'+('0'+d.getUTCMinutes()).slice(-2); } },
    localization:{ timeFormatter:function(t){ var d=new Date((t+19800)*1000); return ('0'+d.getUTCDate()).slice(-2)+'/'+('0'+(d.getUTCMonth()+1)).slice(-2)+' '+('0'+d.getUTCHours()).slice(-2)+':'+('0'+d.getUTCMinutes()).slice(-2); } },
  });
  var cs = chart.addCandlestickSeries({ upColor:'#10b981', downColor:'#ef4444', borderUpColor:'#10b981', borderDownColor:'#ef4444', wickUpColor:'#10b981', wickDownColor:'#ef4444' });
  var lines = [], _zoomed = false, _lastN = -1, _lastT = null;
  function addLine(price, color, title, style) {
    if (price == null || !isFinite(price)) return;
    lines.push(cs.createPriceLine({ price: price, color: color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title: title }));
  }
  async function fetchChart(){
    try {
      var r = await fetch('${ROUTE}/status/chart-data', { cache:'no-store' });
      var d = await r.json();
      var c = d.candles || [];
      if (c.length) {
        var lt = c[c.length-1].time;
        if (c.length !== _lastN || lt !== _lastT) { cs.setData(c); _lastN = c.length; _lastT = lt; }
        if (!_zoomed) { try { chart.timeScale().setVisibleRange({ from: c[Math.max(0, c.length-160)].time, to: lt }); _zoomed = true; } catch(_){} }
      }
      cs.setMarkers((d.markers || []).slice().sort(function(a,b){return a.time-b.time;}));
      lines.forEach(function(l){ try { cs.removePriceLine(l); } catch(_){} });
      lines = [];
      addLine(d.prevHigh, '#3b82f6', 'Yday H', LightweightCharts.LineStyle.Solid);
      addLine(d.prevLow,  '#3b82f6', 'Yday L', LightweightCharts.LineStyle.Solid);
      addLine(d.orHigh,   '#f59e0b', '09:15 H', LightweightCharts.LineStyle.Dashed);
      addLine(d.orLow,    '#f59e0b', '09:15 L', LightweightCharts.LineStyle.Dashed);
      addLine(d.entryPrice, '#94a3b8', 'Entry', LightweightCharts.LineStyle.Dotted);
    } catch(e) {}
  }
  fetchChart();
  setInterval(fetchChart, 5000);
  window.addEventListener('resize', function(){ chart.applyOptions({ width: container.clientWidth }); });
})();
</script>
${optionChart.optionChartScript({ dataUrl: `${ROUTE}/status/chart-data`, id: 'po-opt-chart' })}
</body></html>`;
  res.send(html);
});

function _positionCardHtml(pos, optLtp) {
  if (!pos) {
    return `<div style="background:#0a1020;border:1px solid #1a2236;border-radius:10px;padding:14px 16px;color:var(--muted-1,#8ba1c2);font-size:0.78rem;">No open position.</div>`;
  }
  // Another market's future is direction-aware (a PE is a SHORT); NIFTY as always.
  const live = optLtp == null ? "—" : (rt.home
    ? ((optLtp - pos.optionEntryLtp) * pos.qty).toFixed(0)
    : _unrealisedPnl({ side: pos.side, entrySpot: pos.entrySpot, currentSpot: state.lastTickPrice || pos.entrySpot,
        entryPremium: pos.optionEntryLtp, currentPremium: optLtp, qty: pos.qty }).toFixed(0));
  return `<div style="background:#0a1020;border:1px solid #1a2236;border-radius:10px;padding:14px 16px;">
  <div style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:0.05em;font-weight:600;margin-bottom:8px;">Open position</div>
  <div style="display:flex;gap:20px;flex-wrap:wrap;font-size:0.8rem;color:#e2e8f0;">
    <div><span style="color:var(--muted-1,#8ba1c2);">Side</span> ${pos.side}</div>
    <div><span style="color:var(--muted-1,#8ba1c2);">Symbol</span> ${pos.symbol}</div>
    <div><span style="color:var(--muted-1,#8ba1c2);">Entry (spot)</span> ${pos.entrySpot}</div>
    <div><span style="color:var(--muted-1,#8ba1c2);">Candle size</span> ${pos.candleSize}pt</div>
    <div><span style="color:var(--muted-1,#8ba1c2);">Live P&L</span> ₹${live}</div>
  </div>
</div>`;
}

// ── History + daily-file viewers + restore + reset ────────────────────────────
router.get("/history", (req, res) => {
  const data = loadData();
  const liveActive = false;
  res.send(renderHistoryPage({
    routePrefix: ROUTE,
    sidebarKey: rt.historySidebarKey,
    pageTitle: `📐 ${TITLE} Paper Trade History`,
    pageDocTitle: `${TITLE} Paper — History`,
    modalLabel: `${TITLE} Paper`,
    liveActive,
    sessions: data.sessions || [],
    totalPnl: data.totalPnl,
    startCap: parseFloat(process.env[CAP_ENV] || "100000"),
    emptyLabel: `Start ${TITLE} paper trading to record your first session.`,
  }));
});

const _DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.get("/download/daily-files", (req, res) => {
  const skips  = skipLogger.listDates(MODE);
  const trades = tradeLogger.listDailyDates(MODE);
  const byDate = new Map();
  for (const s of skips)  byDate.set(s.date, { date: s.date, skipsSize: s.size, tradesSize: 0 });
  for (const t of trades) { const row = byDate.get(t.date) || { date: t.date, skipsSize: 0, tradesSize: 0 }; row.tradesSize = t.size; byDate.set(t.date, row); }
  const rows = Array.from(byDate.values()).sort((a, b) => b.date.localeCompare(a.date));
  res.json(dailyFilesPaginate(rows, req.query));
});

router.get("/download/skips-all", (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${MODE}_paper_skips_all_${today}.txt"`);
  const dates = skipLogger.listDates(MODE).map(d => d.date).sort();
  let body = "";
  for (const d of dates) { try { const p = skipLogger.filePathFor(MODE, d); if (fs.existsSync(p)) body += fs.readFileSync(p, "utf8"); } catch (_) {} }
  res.send(body);
});

function _dayFile(kind, date) {
  return kind === "skips" ? skipLogger.filePathFor(MODE, date) : tradeLogger.dailyFilePathFor(MODE, date);
}
for (const kind of ["skips", "trades"]) {
  router.get(`/download/${kind}/:date`, (req, res) => {
    const date = req.params.date;
    if (!_DATE_RE.test(date)) return res.status(400).send("bad date");
    const p = _dayFile(kind, date);
    if (!fs.existsSync(p)) return res.status(404).send("not found");
    res.download(p, `${MODE}_paper_${kind}_${date}.txt`);
  });
  router.get(`/view/${kind}/:date`, (req, res) => {
    const date = req.params.date;
    if (!_DATE_RE.test(date)) return res.status(400).send("bad date");
    const p = _dayFile(kind, date);
    if (!fs.existsSync(p)) return res.status(404).send("not found");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", "inline");
    res.sendFile(p);
  });
}

router.delete("/session/:index", (req, res) => {
  if (state.running) return res.status(400).json({ success: false, error: `Stop ${TITLE} paper trading first before deleting a session.` });
  const data = loadData();
  const idx = parseInt(req.params.index, 10);
  if (isNaN(idx) || idx < 0 || idx >= (data.sessions || []).length) return res.status(400).json({ success: false, error: "Invalid session index." });
  data.sessions.splice(idx, 1);
  data.totalPnl = parseFloat(data.sessions.reduce((s, x) => s + (x.pnl || 0), 0).toFixed(2));
  data.capital  = parseFloat((parseFloat(process.env[CAP_ENV] || "100000") + data.totalPnl).toFixed(2));
  saveData(data);
  return res.json({ success: true, message: "Session deleted successfully." });
});

router.post("/restore-session/:date", (req, res) => {
  if (state.running) return res.status(400).json({ success: false, error: `Stop ${TITLE} paper trading before restoring.` });
  const date = String(req.params.date || "").trim();
  if (!_DATE_RE.test(date)) return res.status(400).json({ success: false, error: "Invalid date — expected YYYY-MM-DD." });
  const allTrades = tradeLogger.readDailyTrades(MODE, date).filter(t => t && !t.type);
  if (!allTrades.length) return res.status(404).json({ success: false, error: "No trades found in daily JSONL for that date." });
  const data = loadData();
  const keyOf = (t) => String(t.entryBarTime || t.entryTime || `${t.symbol}@${t.entryPrice}@${t.entryTime}`);
  const seen = new Set();
  for (const s of (data.sessions || [])) for (const t of (s.trades || [])) seen.add(keyOf(t));
  const missing = allTrades.filter(t => !seen.has(keyOf(t)));
  if (!missing.length) return res.json({ success: true, restored: 0, message: "Nothing to restore — all trades already in sessions." });
  const sessionPnl = parseFloat(missing.reduce((s, t) => s + (Number(t.pnl) || 0), 0).toFixed(2));
  data.sessions.push({ date, strategy: strat.NAME, pnl: sessionPnl, trades: missing, restoredFromJsonl: true });
  data.sessions.sort((a, b) => istDayFromAny(a.date).localeCompare(istDayFromAny(b.date)));
  data.totalPnl = parseFloat(data.sessions.reduce((s, x) => s + (x.pnl || 0), 0).toFixed(2));
  data.capital  = parseFloat((parseFloat(process.env[CAP_ENV] || "100000") + data.totalPnl).toFixed(2));
  saveData(data);
  // Today's restored trades are the ones a restart rehydrated as unsaved — now in totalPnl.
  if (date === tradeLogger.istDateString(Date.now())) state._unsaved = false;
  capitalPool.sessionSaved(MODE);   // drop the pool's file-P&L memo now
  return res.json({ success: true, restored: missing.length, sessionPnl, message: `Restored ${missing.length} trade(s).` });
});

router.get("/reset", (req, res) => {
  if (state.running) return res.status(400).json({ success: false, error: `Stop ${TITLE} paper trading before resetting.` });
  const fresh = parseFloat(process.env[CAP_ENV] || "100000");
  saveData({ capital: fresh, totalPnl: 0, sessions: [] });
  require("../utils/paperReset").clearTodayFiles(MODE); // else restart rehydrates today's session
  state._unsaved = false;   // the rehydrated unsaved trades were just wiped with the history
  capitalPool.sessionSaved(MODE);
  return res.json({ success: true, message: `${TITLE} paper trade history cleared. Capital reset to ₹${fresh.toLocaleString("en-IN")}` });
});

router.get("/download/trades.jsonl", (req, res) => {
  try {
    const data = loadData();
    const records = [];
    for (const s of (data.sessions || [])) for (const t of (s.trades || [])) records.push(Object.assign({ date: s.date, mode: MODE, strategy: s.strategy }, t));
    const today = new Date().toISOString().slice(0, 10);
    const ai = String(req.query.format || "").toLowerCase() === "ai" || req.query.ai === "1";
    if (ai) {
      const md = aiExport.buildMarkdown(records, { title: `${TITLE} paper trades (full log)`, source: OWNER });
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${MODE}_paper_trades_AI_${today}.md"`);
      return res.send(md);
    }
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Content-Disposition", `attachment; filename="${MODE}_paper_trades_${today}.jsonl"`);
    res.send(records.map(r => JSON.stringify(r)).join("\n"));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function _errorPage(title, message, backHref, backLabel) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>${faviconLink()}<title>${title}</title>
<style>body{font-family:Inter,sans-serif;background:#040c18;color:#e0eaf8;padding:40px;text-align:center;}
h2{color:#ef4444;margin-bottom:12px;}p{color:#94a3b8;margin-bottom:18px;}
a{color:#3b82f6;text-decoration:none;border:0.5px solid #0e1e36;padding:8px 14px;border-radius:6px;display:inline-block;min-height:44px;line-height:28px;}</style>
</head><body><h2>${title}</h2><p>${message}</p><a href="${backHref}">${backLabel}</a></body></html>`;
}

router.stopSession = stopSession;
router.pairRuntime = rt;
// Exposed for offline unit-testing.
router.attributeQuotes = attributeQuotes;
router._test = {
  getState: () => state,
  setState: (s) => { state = s; },
  freshState: _freshState,
  checkExits: _checkExits,
  onCandleClose,
  mergeBars: _mergeBars,
};
return router;
}   // ── end create(pair) ──

// One instance per pair, built on first use — the NIFTY one at load.
const _instances = new Map();
function forPairInstance(p) {
  if (!p) return null;
  if (!_instances.has(p.id)) _instances.set(p.id, create(p));
  return _instances.get(p.id);
}
/** The router of this strategy on `marketKey` ("BANKNIFTY", "SENSEX", …), or null when not offered. */
function forMarket(marketKey) { return forPairInstance(pairs.get("prevOrbScalp", marketKey)); }

const home = forMarket("NIFTY");
home.create    = create;
home.forMarket = forMarket;
home.forPair   = forPairInstance;
module.exports = home;
