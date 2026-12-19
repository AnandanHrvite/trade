/**
 * RSI_PIVOT_ST PAPER — /rsi-pivot-st-paper
 * ─────────────────────────────────────────────────────────────────────────────
 * CANONICAL surface. Every decision / fill / exit semantic for RSI_PIVOT_ST
 * lives here; the backtest must match THIS, never the
 * reverse (see feedback_paper_logic_untouchable).
 *
 * The day in one paragraph: before the open, yesterday's daily high/low/close
 * fix today's Standard Pivot levels — R1 above, S1 below. They never move. The
 * engine then watches closed 5-minute NIFTY candles. When one CROSSES AND
 * CLOSES above R1 while RSI(14) is above 70 that ARMS a CE; the entry is taken
 * on the NEXT candle, and only if it closes above the breakout candle's high
 * (the mirror for PE: cross and close below S1 with RSI under 40, then a close
 * below the breakout candle's low). That confirmation candle is the default and
 * can be switched off in Settings, which restores entry on the crossing candle
 * itself. The strike is 1% of spot away from the money (ATM/ITM/OTM chosen in
 * Settings).
 *
 * SuperTrend(10,2) on the 5-min spot chart is an ENTRY filter on the sides
 * RSI_PIVOT_ST_ST_SIDES covers (CE by default) — it must agree with the trade.
 *
 * ONE INSTRUMENT: NIFTY 50 INDEX. Closed 5-min bars come from the Fyers HISTORY
 * endpoint (the same one the backtest and replay read, which is what makes the
 * modes agree). Daily bars for the pivots come from the same endpoint, fetched
 * once at session start and frozen. The option LTP is polled for the profit
 * lock and for P&L.
 *
 * Exits: the global profit lock (tradeGuards.checkProfitLock) is the ONLY
 * automatic exit, tested on every poll/tick. Otherwise a trade closes on the
 * manual exit, /stop, or the global TRADE_STOP_TIME session auto-stop. There is
 * no stop loss, trail, target, breakeven, time stop or day-loss breaker.
 *
 * Signal engine: src/strategies/rsi_pivot_st.js (shared by paper, backtest
 * and replay — no rule is re-implemented in this file).
 *
 * Uses LIVE data but SIMULATES orders locally.
 * Endpoints: /start /stop /exit /status /status/data /status/chart-data
 *            /history /reset /session/:i /download/... /view/...
 *
 * MARKETS. This file is a create(pair) builder (see utils/pairRuntime.js and
 * routes/emaRsiStV2Paper.js, the pilot). The default export is the NIFTY
 * instance: /rsi-pivot-st-paper, the same files, keys, logs and decisions.
 * forMarket(key) builds the same engine for every other market pairs.js offers
 * it on (SENSEX, BANKNIFTY, NIFTY futures, MCX, SAIL), each with its own route,
 * trades file, logs, crash snapshot, socket slot and capital book. BANKNIFTY
 * keeps the identity of the retired BN_PIVOT_RSI_ST copy (/bn-pivot-rsi-st-paper,
 * bn_pivot_rsi_st_paper_trades.json, BN_PIVOT_RSI_ST_* keys). Every per-market
 * fact (spot, strike grid, lot, option symbol, expiry, session, futures, fills)
 * comes from pairRuntime; the rules never branch on the market. Pair-only
 * behaviour sits behind `!rt.home`: its own ON switch (<PAIR>_MODE_ENABLED,
 * default off), <PAIR>_EXPIRY_DAY_ONLY on that market's expiry, the spread
 * limit and fill at the ask / bid of a fresh quote (<PAIR>_PAPER_FILL_AT_QUOTE,
 * default on off NIFTY).
 */

const express = require("express");
const { trackPath, pathFields } = require("../utils/tradePath");
const fs      = require("fs");
const path    = require("path");

const rsiPivotStrategy   = require("../strategies/rsi_pivot_st");
const instrumentConfig   = require("../config/instrument");
const sharedSocketState  = require("../utils/sharedSocketState");
const optionChart  = require("../utils/optionChart");
const socketManager      = require("../utils/socketManager");
const tradeGuards        = require("../utils/tradeGuards");
const vixFilter          = require("../services/vixFilter");
const tickRecorder       = require("../utils/tickRecorder");
const optionFeed         = require("../utils/optionFeed");
const { verifyFyersToken } = require("../services/marketData");
const { buildSidebar, sidebarCSS, faviconLink, modalCSS, modalJS } = require("../utils/sharedNav");
const { renderHistoryPage, dailyFilesPaginate } = require("../utils/paperHistoryUI");
const { bbRsiStyleCSS, bbRsiTopBar, bbRsiCapitalStrip, bbRsiStatGrid, bbRsiCurrentBar, bbRsiActivityLog, inr } = require("../utils/bbRsiStyleUI");
const { isTradingAllowed } = require("../services/marketData");
const tradeLogger = require("../utils/tradeLogger");
const aiExport    = require("../utils/aiExport");
const fyers       = require("../config/fyers");
const { notifyEntry, notifyExit, notifyStarted, notifyDayReport } = require("../utils/notify");
const { getCharges } = require("../utils/charges");
const instrumentMode = require("../utils/instrumentMode");
const { istDayFromAny, fmtISTDateTime, istIsoFromAny, getISTMinutes, getBucketStart } = require("../utils/tradeUtils");
const skipLogger = require("../utils/skipLogger");
const capitalPool = require("../utils/capitalPool");
const pairs        = require("../config/pairs");
const pairRuntime  = require("../utils/pairRuntime");
const tradeJournal = require("../utils/tradeJournal");
const chartBackfill = require("../utils/chartBackfill");

const NIFTY_INDEX_SYMBOL = "NSE:NIFTY50-INDEX";

// ═══════════════════════════════════════════════════════════════════════════════
// BUILDER: one paper engine per (strategy, market) pair. create(pair) returns an
// Express router holding ALL of that pair's state. See the MARKETS note above.
// ═══════════════════════════════════════════════════════════════════════════════
function create(pair) {
const rt     = pairRuntime.forPair(pair);
// Guards for THIS run: the strategy's own Common Rules on NIFTY when its toggle is ON, else the common set.
const tradeGuards = rt.guards();
const router = express.Router();
const MODE        = rt.modeKey;      // "rsi_pivot_st" on NIFTY: tradeLogger / skipLogger / capitalPool key
const PREFIX      = rt.envPrefix;    // "RSI_PIVOT_ST" on NIFTY ("BN_PIVOT_RSI_ST" on BANKNIFTY)
const ROUTE       = rt.paperPath;    // "/rsi-pivot-st-paper" on NIFTY
const OWNER       = rt.ownerId;      // "rsi-pivot-st-paper" on NIFTY: recorder mode, session id
const OPTION_FEED_OWNER = OWNER;
const CALLBACK_ID = rt.home ? "rsiPivotStPaper" : OWNER;   // socketManager callback id
const TAG         = `[${rt.tag}-PAPER]`;                    // "[RSI_PIVOT_ST-PAPER]" on NIFTY
const NOTIFY_MODE = rt.notifyMode;   // "RSI_PIVOT_ST-PAPER" on NIFTY
const TITLE       = rt.home ? "RSI Pivot ST" : `${rt.market().label} · RSI Pivot ST`;
const SPOT_LABEL  = rt.spotLabel;    // "NIFTY" on NIFTY
const BROKER      = rt.home ? "zerodha" : pair.broker;     // charges + capital pool (pairs: Fyers)
// A non-home pair's own keys read with pair inheritance (its value, else NIFTY's);
// NIFTY reads process.env exactly as it always did.
const _env = (k) => (rt.home ? process.env[k] : pairs.envGet(k));
// Spot symbol the candles and pivots are built from: resolved at /start (MCX:
// the series' future). NIFTY keeps its literal index symbol.
let _spotSym = null;
const SPOT = () => (rt.home ? NIFTY_INDEX_SYMBOL : (_spotSym || rt.spotSymbol()));
rt.registerCapital();

const _HOME    = require("os").homedir();
const DATA_DIR = path.join(_HOME, "trading-data");
const PT_FILE  = path.join(DATA_DIR, rt.tradesFile);

// ── Config readers (Settings mutates process.env live — never cache) ──────────
/**
 * The engine's config. NIFTY: getConfig() exactly as before. Another market:
 * its own keys with inheritance, plus that market's strike grid (the engine's
 * 1%-of-spot strike is rounded to it).
 */
function _cfg() {
  if (rt.home) return rsiPivotStrategy.getConfig();
  const c = rsiPivotStrategy.getConfig(PREFIX);
  c.strikeStep = rt.strikeStep();
  return c;
}
/** Engine opts: unchanged on NIFTY; another market adds its own cfg and log tag. */
const ENG = (o) => (rt.home ? o : Object.assign({ cfg: _cfg(), tag: rt.tag }, o));
function _resMin() { return _cfg().resolutionMins; }
function _envStr(key, fallback) { return String(_env(key) || fallback); }
function _pollMs() {
  const v = rt.home ? parseInt(process.env.RSI_PIVOT_ST_POLL_MS || "2000", 10) : parseInt(_env(`${PREFIX}_POLL_MS`) || "2000", 10);
  return Number.isFinite(v) && v >= 500 && v <= 30000 ? v : 2000;
}
/**
 * How long after a bar closes before the Fyers history endpoint is asked for it.
 * Fetching the instant the clock ticks over often returns the bar still one
 * short, which would silently delay every decision by a whole bar.
 */
function _historyLagMs() {
  const v = rt.home ? parseInt(process.env.RSI_PIVOT_ST_HISTORY_LAG_MS || "5000", 10) : parseInt(_env(`${PREFIX}_HISTORY_LAG_MS`) || "5000", 10);
  return Number.isFinite(v) && v >= 0 && v <= 60000 ? v : 5000;
}
/** Paper capital of this pair's broker (NIFTY: Zerodha, else Fyers; other markets: Fyers). */
function _startCap() {
  if (rt.home) return parseFloat(process.env.FYERS_INV_AMOUNT || "100000");
  return parseFloat(process.env.FYERS_INV_AMOUNT || "100000");
}

/** Position size — the one common Lot Multiplier (Settings → Common Rules), on this market's lot. */
function _lotQty() {
  return rt.home ? instrumentConfig.getLotQty(undefined, undefined, rt.commonPrefix) : rt.lotQty();
}

// ── Instrument maths. NIFTY: instrumentMode exactly as before (options, or the
//    global futures mode). Another market: its own instrument (NIFTY_FUT trades
//    the month future at the index level) and its exchange's charges (BSE for
//    SENSEX). ───────────────────────────────────────────────────────────────────
// Another market's instrument: only the NIFTY_FUT pair answers futures (its home
// instance never reads this — NIFTY keeps instrumentMode).
const _isFutPair = rt.instrumentName() === "NIFTY_FUTURES";
function _dir(side) { return side === "PE" ? -1 : 1; }
function _r2(x) { return parseFloat(x.toFixed(2)); }
function _computePnl(o) {
  if (rt.home) return instrumentMode.computePnl(o);
  const qty = o.qty || 0;
  const exchange = rt.market().exchange;
  if (_isFutPair) {
    const gross = (o.exitSpot - o.entrySpot) * _dir(o.side) * qty;
    const charges = getCharges({ broker: o.broker, isFutures: true, exchange, entryPremium: o.entrySpot, exitPremium: o.exitSpot, qty });
    return { gross: _r2(gross), charges, pnl: _r2(gross - charges), pnlMode: `futures: entry ₹${o.entrySpot} → exit ₹${o.exitSpot} (${_dir(o.side) > 0 ? "LONG" : "SHORT"})`, isFutures: true };
  }
  const gross = (o.exitPremium - o.entryPremium) * qty;
  const charges = getCharges({ broker: o.broker, isFutures: false, exchange, entryPremium: o.entryPremium, exitPremium: o.exitPremium, qty });
  return { gross: _r2(gross), charges, pnl: _r2(gross - charges), pnlMode: `option premium: entry ₹${o.entryPremium} → exit ₹${o.exitPremium}`, isFutures: false };
}
function _unrealisedPnl(o) {
  if (rt.home || !_isFutPair) return instrumentMode.unrealisedPnl(o);
  return _r2(((o.currentSpot || o.entrySpot) - o.entrySpot) * _dir(o.side) * (o.qty || 0));
}
function _capitalRequired(qty, price) {
  if (rt.home || !_isFutPair) return instrumentMode.capitalRequired(qty, price);
  const pct = instrumentConfig.underlyingOf(rt.underlyingKey).marginPct;
  return _r2((qty || 0) * (price || 0) * (pct / 100));
}
/**
 * Another market's entry contract: the strategy's own strike (1% of spot on
 * that market's grid) on its option chain and expiry (BSE weekly for SENSEX,
 * MONTHLY only for BANKNIFTY); NIFTY_FUT the month future; MCX its series'
 * option nearest that strike.
 */
async function _resolvePairEntry(spot, side, strikeInfo) {
  if (_isFutPair) return rt.resolveEntrySymbol(spot, side);
  if (rt.isMcx) return rt.resolveEntrySymbol(strikeInfo.strike, side);
  return instrumentConfig.validateAndGetOptionSymbol(spot, side, PREFIX, { underlying: rt.U().key, strikeOverride: strikeInfo.strike });
}
/** The live exit level the profit lock / futures stop holds (journal only). */
function _stopLevel(pos) {
  try {
    if (pos.isFutures) return tradeGuards.futuresStopLevel(pos.side, pos.entrySpot, pos.mfeSpotPts || 0);
    return tradeGuards.exitLevelLtp(pos.optionEntryLtp, pos.peakPremium);
  } catch (_) { return null; }
}
function _exitKind(reason) {
  const r = String(reason || "");
  if (/^Manual/i.test(r)) return "manual";
  if (/stopped|Auto-stop|Shutdown/i.test(r)) return "eod";
  if (/Profit lock/i.test(r)) return "trail";
  return "sl";
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

let _dataCache = null;
function loadData() {
  if (_dataCache) return _dataCache;
  ensureDir();
  if (!fs.existsSync(PT_FILE)) {
    const init = { capital: _startCap(), totalPnl: 0, sessions: [] };
    fs.writeFileSync(PT_FILE, JSON.stringify(init, null, 2));
    _dataCache = init;
    return init;
  }
  try { _dataCache = JSON.parse(fs.readFileSync(PT_FILE, "utf-8")); }
  catch (e) {
    console.error(`[${OWNER}] ${rt.tradesFile} corrupt — resetting:`, e.message);
    _dataCache = { capital: _startCap(), totalPnl: 0, sessions: [] };
    fs.writeFileSync(PT_FILE, JSON.stringify(_dataCache, null, 2));
  }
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
    // SPOT bars — the decision series. Closed bars only.
    candles:        [],
    lastClosedBarTime: null,
    formingBar:     null,   // display-only: built from the tick feed
    formingBarStart: null,
    tickCount:      0,
    lastTickTime:   null,
    lastTickPrice:  null,
    position:       null,
    optionLtp:      null,
    optionLtpUpdatedAt: null,
    log:            [],
    _sessionId:     null,
    // RSI_PIVOT_ST specific
    pivots:         null,   // FROZEN at session start — yesterday's R1/S1/PP
    lastSignal:     null,
    lastRsi:        null,
    lastSuperTrend: null,
    dayClosed:      false,
    dayClosedReason: null,
    _histInFlight:  false,
    _histBucket:    null,
    _histFailures:  0,
    _histNextTryMs: null,
    _entryInFlight: false,
    _lastEntryAttemptMs: null,
    _pendingEntry:  null,
    _reentryBlockUntil: tradeGuards.dayCapUntil(MODE),  // wait-after-any-exit cooldown (epoch ms), see simulateSell
    // Another market only (never set on NIFTY):
    optionQuote:    null,   // last bid/ask of the held option — its exit fill at the bid
    _expiryDayBlocked: false, // <PAIR>_EXPIRY_DAY_ONLY on a non-expiry day
    _spreadSkipBar: null,   // spread refusal logged once per bar
  };
}

function log(msg) {
  const stamp = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hourCycle: "h23" });
  const line = `[${stamp}] ${msg}`;
  state.log.push(line);
  if (state.log.length > 200) state.log.shift();
  console.log(line);
}

function istNow() {
  return new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hourCycle: "h23" });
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
 * logs. While RUNNING, today's contribution comes from the in-memory session
 * (the day file lags by an event-loop tick); when idle we must read the FILE,
 * because state.sessionPnl may still hold a rehydrated previous session.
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

// ── Option quote poll — the premium the profit lock is measured against ───────
let _pollTimer = null;
let _pollStopped = true;

function startPolling() {
  stopPolling();
  _pollStopped = false;
  const poll = async () => {
    if (_pollStopped) return;
    try {
      // Futures need no premium poll — the traded price IS the index level, so
      // mirror the spot in and every downstream reader stays correct unchanged.
      if (state.position && state.position.isFutures) {
        if (state.lastTickPrice > 0) {
          state.optionLtp = state.lastTickPrice;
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
        let ltp = streamed ? streamed.ltp : null;
        let _fromRest = false;
        if (!streamed || _needQuote) {
          try {
            const r = await require("../services/marketData").getQuotes([optSym]);
            const v = (r && r.s === "ok" && Array.isArray(r.d) && r.d.length && r.d[0].v) || {};
            const restLtp = v.lp || v.ltp;
            if (typeof restLtp === "number" && Number.isFinite(restLtp) && restLtp > 0) {
              ltp = restLtp;
              _fromRest = true;
              // Another market: the held contract's bid / ask, for its exit fill at the bid.
              if (!rt.home) {
                const _b = Number(v.bid || v.bid_price || 0), _a = Number(v.ask || v.ask_price || 0);
                if (_b > 0 && _a > 0 && state.position && state.position.symbol === optSym) state.optionQuote = { symbol: optSym, bid: _b, ask: _a, ltp: restLtp, at: Date.now() };
              }
            }
          } catch (e) { if (!streamed) throw e; }
        }
        // The position may have closed while the quote was in flight.
        if (ltp != null && state.position && state.position.symbol === optSym) {
          state.optionLtp = ltp;
          // Premium bars for the option chart (display only — never read by the engine).
          state.optionChart = optionChart.pushLtp(state.optionChart, optSym, ltp);
          state.optionLtpUpdatedAt = _fromRest ? Date.now() : streamed.at;
          // A streamed price is already recorded by optionFeed.
          if (_fromRest) { try { tickRecorder.recordOptionLtp(optSym, ltp, OWNER); } catch (_) {} }
        }
      }
    } catch (_) {}

    // Exits first (a profit-lock hit must not wait on a history round-trip),
    // then the bar-close work.
    try { if (state.position) _checkExits(); } catch (e) { console.error(`🚨 ${TAG} exit-check error: ${e.message}`); }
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

// ── Spot history — the ONLY source of the closed bars decisions read ──────────
/**
 * Fetch today's closed spot bars once per bar, a short lag after the bar closes.
 * Everything the engine reads comes from here, which is precisely why Paper,
 * Backtest and Replay agree: they all read the same endpoint.
 */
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
    } else {
      // A genuinely empty window. Real failures — an expired token included —
      // arrive as a throw and are handled in the catch below, so reaching here
      // means Fyers answered "ok"/"no_data" with nothing in it.
      _noteHistoryFailure(null);
    }
  } catch (e) {
    _noteHistoryFailure(e && e.message);
  } finally {
    state._histInFlight = false;
  }
}

/**
 * Record a failed history fetch and back off. The poll runs every
 * RSI_PIVOT_ST_POLL_MS (2s by default) and the bucket guard only advances on
 * SUCCESS, so without a backoff a dead token would turn one bar into ~150
 * history calls. Backoff grows 5s per failure to a 60s ceiling, and never
 * exceeds one bar — so there is still at least one attempt per bar.
 */
function _noteHistoryFailure(why) {
  state._histFailures++;
  const backoffMs = Math.min(_resMin() * 60_000, 5000 * Math.min(state._histFailures, 12));
  state._histNextTryMs = Date.now() + backoffMs;
  if (state._histFailures === 3 || state._histFailures % 20 === 0) {
    log(`⚠️ ${TAG} Spot history unavailable ${state._histFailures}× ${why ? `(${why}) ` : ""}Retrying in ${Math.round(backoffMs / 1000)}s.`);
  }
}

/** Today's spot bars at the strategy resolution — fetched fresh each bar, shared within it. */
async function _fetchSpotToday() {
  // Shared with any other strategy on the same symbol + bar size: one download per bar.
  const { fetchCandlesOncePerBar } = require("../services/marketData");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return fetchCandlesOncePerBar(SPOT(), String(_resMin()), today, today, { lagMs: _historyLagMs() });
}

/**
 * Yesterday's DAILY bar, for the pivots. Asks for a two-week window so a long
 * weekend or a holiday run still returns a usable prior session; computePivots
 * then picks the newest bar strictly before today.
 */
async function _fetchPivots() {
  const { fetchCandles } = require("../services/marketData");
  const now = new Date(Date.now() + 19800000);
  const to = new Date(now.getTime());
  const from = new Date(now.getTime() - 20 * 86400000);
  const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  const daily = await fetchCandles(SPOT(), "D", fmt(from), fmt(to));
  if (!Array.isArray(daily) || !daily.length) return null;
  const todayKey = rsiPivotStrategy._istDayOf(Math.floor(Date.now() / 1000));
  return rsiPivotStrategy.computePivots(daily, { forDayKey: todayKey });
}

/**
 * Merge freshly fetched bars into state.candles and fire onCandleClose for each
 * genuinely NEW closed bar. Fyers history includes today's STILL-FORMING bar, so
 * any bar whose close time has not passed is dropped — feeding a partial bar to
 * the engine would let it decide off half a candle and then change its mind.
 */
function _mergeBars(bars) {
  const resMin = _resMin();
  const nowBucketSec = Math.floor(getBucketStart(Date.now(), resMin) / 1000);
  const closed = bars
    .filter(b => b && typeof b.time === "number" && b.time < nowBucketSec)
    .sort((a, b) => a.time - b.time);
  if (!closed.length) return;

  const byTime = new Map();
  for (const c of state.candles) byTime.set(c.time, c);
  const fresh = [];
  for (const c of closed) {
    const known = byTime.get(c.time);
    byTime.set(c.time, c);
    if (!known) fresh.push(c);
  }
  state.candles = Array.from(byTime.values()).sort((a, b) => a.time - b.time).slice(-400);

  _refreshIndicatorReadouts();

  if (!fresh.length) return;
  const newest = fresh[fresh.length - 1];
  state.lastClosedBarTime = newest.time;
  // Trade journal: a 1-minute candle size makes these the journal's minute rows
  // (at 5 minutes the journal builds its own from the ticks).
  if (state.position && _resMin() === 1) tradeJournal.onCandle(state.position, { candle: newest, nowMs: Date.now() });
  // Fire ONCE, for the newest bar only. evaluateEntry always reads the LAST
  // element of state.candles, so replaying older bars would re-evaluate the same
  // series N times.
  try { onCandleClose(newest); }
  catch (e) { console.error(`🚨 ${TAG} onCandleClose error: ${e.message}`); }
}

/** RSI + SuperTrend readouts for the UI. The engine computes its own for decisions. */
function _refreshIndicatorReadouts() {
  try {
    const cfg = _cfg();
    const rsi = rsiPivotStrategy.computeRsi(state.candles, cfg.rsiPeriod);
    state.lastRsi = rsi.values.length ? parseFloat(rsi.values[rsi.values.length - 1].toFixed(2)) : null;
    const st = rsiPivotStrategy.computeSuperTrendSeries(state.candles, cfg);
    state.lastSuperTrend = st.length ? st[st.length - 1] : null;
  } catch (_) {}
}

// ── Trade simulation ─────────────────────────────────────────────────────────
async function simulateBuy(side, sig) {
  const spot = state.lastTickPrice || sig.entrySpot;
  if (!side) return;
  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES). Every
  // entry here is automatic (there is no manual entry route). Logged once per cooldown.
  if (state._reentryBlockUntil > Date.now()) {
    if (state._reentryBlockLogged !== state._reentryBlockUntil) {
      state._reentryBlockLogged = state._reentryBlockUntil;
      log(`⏸️ ${TAG} Wait-after-exit cooldown — no new entry until ~${new Date(state._reentryBlockUntil).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })} (${side} rejected)`);
    }
    return;
  }
  const _sid = state._sessionId;
  if (typeof spot !== "number" || !(spot > 0)) {
    log(`⚠️ ${TAG} No ${SPOT_LABEL} price yet — cannot choose a strike, entry deferred`);
    return;
  }

  // The STRIKE comes from the engine's own rule (1% of spot, mode from
  // Settings) — NOT from instrument.js's ITM-steps branch, because this
  // strategy sizes its strike as a PERCENTAGE of spot rather than in steps.
  // The engine computed it off the signal close; recompute here against the
  // live spot so a strike is not chosen off a price minutes old.
  const strikeInfo = rsiPivotStrategy.strikeForSide(spot, side, _cfg());
  if (!strikeInfo) {
    log(`❌ ${TAG} Strike not computable from spot ${spot} — entry skipped`);
    skipLogger.appendSkipLog(MODE, { gate: "strike_uncomputable", reason: `spot ${spot} unusable`, side, spot });
    return;
  }

  const _isFut = rt.home ? instrumentMode.isFutures() : _isFutPair;

  let optInfo;
  try {
    // strikeOverride keeps instrument.js's expiry/symbol builder while using
    // the strike this strategy chose. Futures have no strike to override.
    optInfo = rt.home
      ? (_isFut
        ? await instrumentMode.resolveEntryInstrument(spot, side, "RSI_PIVOT_ST")
        : await instrumentConfig.validateAndGetOptionSymbol(spot, side, "RSI_PIVOT_ST", { strikeOverride: strikeInfo.strike }))
      : await _resolvePairEntry(spot, side, strikeInfo);
  } catch (e) {
    log(`❌ ${TAG} Symbol resolve failed: ${e.message}`);
    return;
  }
  if (!optInfo || optInfo.invalid) {
    log(`❌ ${TAG} No valid ${_isFut ? "futures contract" : "expiry"} — skip ${side} entry`);
    skipLogger.appendSkipLog(MODE, { gate: "expiry", reason: _isFut ? "no valid futures contract" : "no valid option expiry", side, spot });
    return;
  }

  let optionEntryLtp = null;
  let _entryQuote = null;   // another market: the quote its spread limit and ask fill read
  if (_isFut) {
    // Futures trade AT the index level — there is no premium to quote.
    optionEntryLtp = spot;
  } else {
    try {
      const r = await require("../services/marketData").getQuotes([optInfo.symbol]);
      if (r && r.s === "ok" && r.d && r.d.length) {
        const v = r.d[0].v || {};
        const ltp = v.lp || v.ltp;
        if (typeof ltp === "number" && ltp > 0) {
          optionEntryLtp = ltp;
          try { tickRecorder.recordOptionLtp(optInfo.symbol, ltp, OWNER); } catch (_) {}
          if (!rt.home) _entryQuote = { ltp, bid: Number(v.bid || v.bid_price || 0), ask: Number(v.ask || v.ask_price || 0), at: Date.now() };
        }
      }
    } catch (e) {
      log(`⚠️ ${TAG} Option LTP fetch failed: ${e.message} — entry blocked`);
      return;
    }
    if (!optionEntryLtp) {
      log(`❌ ${TAG} Option LTP not available — entry skipped`);
      skipLogger.appendSkipLog(MODE, { gate: "option_ltp", reason: "no option LTP", symbol: optInfo.symbol, side, spot });
      return;
    }
    // Another market: its bid-ask spread limit (<PAIR>_MAX_SPREAD_PTS) on this
    // quote. A refusal is a failed fill, so the pending setup retries it; the
    // skip is logged once per bar.
    if (!rt.home && _entryQuote) {
      const _sp = tradeGuards.checkSpread(_entryQuote.bid, _entryQuote.ask, rt.maxSpreadPts());
      if (!_sp.ok) {
        if (state._spreadSkipBar !== state.lastClosedBarTime) {
          state._spreadSkipBar = state.lastClosedBarTime;
          log(`⏭️ ${TAG} SKIP ${side} entry — spread too wide (${_sp.reason}, limit ${rt.maxSpreadPts()}pt)`);
          skipLogger.appendSkipLog(MODE, { gate: "spread", reason: _sp.reason, symbol: optInfo.symbol, side, spot, spread: _sp.spread, limit: rt.maxSpreadPts() });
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

  // /stop (or a stop + restart) may have run while we awaited — opening now
  // would strand an orphan position and its capital block.
  if (state.position || !state.running || state._sessionId !== _sid) return;

  const qty = _lotQty();

  // ── Capital gate — HARD: the pool must fund this position or the entry is
  //    refused (error line + skip log + dashboard alert, see capitalPool.gate).
  //    Sits AFTER the last strategy abort path so a refusal is never logged for
  //    a signal that would have been dropped anyway.
  const _cap = capitalPool.gate(MODE, _capitalRequired(qty, optionEntryLtp), { side, symbol: optInfo.symbol, qty });
  if (!_cap.ok) {
    if (!_cap.muted) {
      log(`❌ ${TAG} Entry REFUSED — ${_cap.reason}`);
      skipLogger.appendSkipLog(MODE, { gate: "capital", reason: _cap.reason, spot: spot, side, symbol: optInfo.symbol, qty, cost: _cap.cost, available: _cap.available });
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
    entrySpot:      spot,
    entryPrice:     spot,
    optionEntryLtp,
    entryTime:      istNow(),
    entryTimeMs:    Date.now(),
    vixAtEntry:     vixFilter.getCachedVix(),   // observer-only — see VIX_LOG_ENABLED
    entryUnixSec:   Math.floor(Date.now() / 1000),
    entryBarTime:   Math.floor(getBucketStart(Date.now(), _resMin()) / 1000),
    // Signal context (kept on the trade record for analytics / reports)
    signalSpot:     sig.entrySpot,
    signalRsi:      sig.rsi,
    pivotPp:        sig.pp,
    pivotR1:        sig.r1,
    pivotS1:        sig.s1,
    pivotFrom:      sig.pivots ? sig.pivots.from : null,
    crossedLevel:   sig.crossedLevel,
    strikeMode:     strikeInfo.mode,
    strikeSteps:    strikeInfo.steps,
    strikeDistancePts: strikeInfo.distancePts,
    peakPremium:    optionEntryLtp,
    signalStrength: sig.signalStrength,
    mfeSpotPts:     0, mfePnl: 0, maeSpotPts: 0, maePnl: 0, secsToMFE: 0, secsToMAE: 0,
    entryReason:    sig.reason,
  };
  // Another market: the position names its market and instrument, and how its
  // entry was filled. NIFTY's position is exactly as above.
  if (!rt.home) {
    Object.assign(pos, {
      market: rt.marketKey, instrument: rt.instrumentName(),
      optionExpiryDate: optInfo.expiryDate || null,
      strikeAtm: strikeInfo.atm, strikeStep: rt.strikeStep(),
      optionEntryFill: _isFut ? null : (_askFill ? "ask" : "ltp"),
      entryQuote: _entryQuote ? { bid: _entryQuote.bid, ask: _entryQuote.ask, ltp: _entryQuote.ltp } : null,
    });
  }

  state.position = pos;
  // Trade journal (observer only — utils/tradeJournal.js).
  tradeJournal.onEntry(pos, {
    reason: pos.entryReason, signal: `BUY_${side}`,
    indicators: {
      rsi: sig.rsi, pp: sig.pp, r1: sig.r1, s1: sig.s1, crossedLevel: sig.crossedLevel,
      superTrend: sig.superTrend, superTrendTrend: sig.superTrendTrend,
      strikeMode: strikeInfo.mode, strikeSteps: strikeInfo.steps,
    },
    spot, optionLtp: _isFut ? null : optionEntryLtp,
    bid: _entryQuote ? _entryQuote.bid : null, ask: _entryQuote ? _entryQuote.ask : null,
    vix: pos.vixAtEntry,
    expiry: optInfo.expiryDate || null,
    market: rt.marketKey, strategy: rt.strategy.key,
    isFutures: _isFut, qty, sl: _stopLevel(pos), target: null,
    expectedPrice: _isFut ? sig.entrySpot : _ltpAtEntry,
    candles: state.candles,
    nowMs: Date.now(),
  });
  capitalPool.block(MODE, _capitalRequired(qty, optionEntryLtp), { side, symbol: optInfo.symbol, qty, premium: optionEntryLtp });
  try { rt.persist.save(pos, { sessionPnl: state.sessionPnl }); } catch (_) {}
  state.optionLtp = optionEntryLtp;
  state.optionLtpUpdatedAt = Date.now();
  state.tradesTaken++;

  log(`🟢 ${TAG} BUY_${side} ${optInfo.symbol} qty=${qty} @ spot=${spot} optLtp=₹${optionEntryLtp}`);
  if (_askFill) log(`📌 ${TAG} Entry filled at the ASK ₹${_askFill} (LTP ₹${_ltpAtEntry}, bid ₹${_entryQuote.bid}) — ${rt.fillAtQuoteKey}`);
  log(`   ├─ Trigger: RSI ${sig.rsi} · crossed ${side === "CE" ? "R1" : "S1"} ${sig.crossedLevel} (pivots from ${pos.pivotFrom})`);
  log(`   ├─ Strike: ${optInfo.strike} (${strikeInfo.mode}${strikeInfo.steps ? `, ${strikeInfo.distancePts}pt from spot` : ""})`);
  if (!rt.home) log(`   └─ ${rt.market().label} · ${rt.instrumentName()} · ${_isFut ? "month future" : `grid ${rt.strikeStep()}pt · expiry ${optInfo.expiry || "n/a"}${optInfo.expiryDate ? ` (${optInfo.expiryDate})` : ""}`} · lot ${qty}`);
  notifyEntry({
    mode: NOTIFY_MODE,
    side, symbol: optInfo.symbol,
    spotAtEntry: spot, optionEntryLtp,
    qty, stopLoss: null, target: null,
    entryTime: pos.entryTime,
    entryReason: pos.entryReason,
    ...(rt.home ? {} : { isFutures: _isFut, instrument: rt.instrumentName() }),
  });

  try {
    tickRecorder.recordEntry({
      mode: OWNER,
      sessionId: state._sessionId,
      ts: Date.now(),
      side, symbol: optInfo.symbol, qty,
      spotEntry: spot, optionEntry: optionEntryLtp,
      stopLoss: null, target: null,
      reason: pos.entryReason,
    });
  } catch (_) {}
}

function simulateSell(reason) {
  if (!state.position) return;
  const pos = state.position;
  let exitOptLtp   = state.optionLtp || pos.optionEntryLtp;
  const exitSpot   = state.lastTickPrice || pos.entrySpot;
  const qty        = pos.qty;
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
  const _pnlRes    = _computePnl({
    side: pos.side, entrySpot: pos.entrySpot, exitSpot,
    entryPremium: pos.optionEntryLtp, exitPremium: exitOptLtp,
    qty, broker: BROKER,
  });
  const charges    = _pnlRes.charges;
  const pnl        = _pnlRes.pnl;

  state.sessionPnl = parseFloat((state.sessionPnl + pnl).toFixed(2));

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
    optionEntryLtp: pos.isFutures ? null : pos.optionEntryLtp,
    optionExitLtp:  pos.isFutures ? null : exitOptLtp,
    bestOptionLtp:  pos.isFutures ? null : (pos.peakPremium || null),
    entryTime:      pos.entryTime,
    exitTime:       istNow(),
    entryBarTime:   pos.entryBarTime,
    exitBarTime:    Math.floor(getBucketStart(Date.now(), _resMin()) / 1000),
    pnl,
    pnlMode:        (!rt.home && pos.isFutures) ? _pnlRes.pnlMode : `option premium: entry ₹${pos.optionEntryLtp} → exit ₹${exitOptLtp}`,
    exitReason:     reason,
    entryReason:    pos.entryReason,
    stopLoss:       null,
    target:         null,
    optionStrike:   pos.optionStrike,
    optionExpiry:   pos.optionExpiry,
    optionType:     pos.side,
    optionEntrySymbol: pos.symbol,
    signalStrength: pos.signalStrength,
    // RSI_PIVOT_ST signal context
    signalRsi:      pos.signalRsi,
    pivotPp:        pos.pivotPp,
    pivotR1:        pos.pivotR1,
    pivotS1:        pos.pivotS1,
    pivotFrom:      pos.pivotFrom,
    crossedLevel:   pos.crossedLevel,
    strikeMode:     pos.strikeMode,
    strikeSteps:    pos.strikeSteps,
    strikeDistancePts: pos.strikeDistancePts,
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
      spotSymbol:      SPOT(),
      instrument:      rt.instrumentName(),
      optionExpiryDate: pos.optionExpiryDate || null,
      strikeAtm:       pos.strikeAtm != null ? pos.strikeAtm : null,
      strikeStep:      pos.strikeStep != null ? pos.strikeStep : null,
      optionEntryFill: pos.isFutures ? null : (pos.optionEntryFill || "ltp"),
      optionExitFill:  pos.isFutures ? null : _exitFill,
      entryQuote:      pos.entryQuote || null,
      exitQuote:       _exitFill === "bid" && _exitQ ? { bid: _exitQ.bid, ask: _exitQ.ask, ltp: _exitQ.ltp } : null,
    });
  }
  state.sessionTrades.push(trade);
  tradeLogger.appendTradeLog(MODE, trade);

  log(`🔴 ${TAG} EXIT ${pos.side} ${pos.symbol} @ ${pos.isFutures ? "" : `optLtp=₹${exitOptLtp} `}spot=${exitSpot} | PnL=₹${pnl} (${reason})`);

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

  try {
    tickRecorder.recordExit({
      mode: OWNER, sessionId: state._sessionId, ts: Date.now(),
      side: pos.side, symbol: pos.symbol, qty,
      spotExit: exitSpot, optionExit: exitOptLtp, pnl, reason,
    });
  } catch (_) {}

  state.position = null;
  state.optionQuote = null;
  capitalPool.release(MODE, pnl);
  try { rt.persist.clear(); } catch (_) {}
  state.optionLtp = null;
  state.optionLtpUpdatedAt = null;
  // Global wait-after-any-exit cooldown — no entry on either side for N candles.
  state._reentryBlockUntil = tradeGuards.reentryCooldownUntil(Date.now(), _resMin(), MODE);
}

function _closeDay(reason) {
  state.dayClosed = true;
  state.dayClosedReason = reason;
  log(`⏸️ ${TAG} ${reason} — no more entries today`);
  skipLogger.appendSkipLog(MODE, { gate: "day_closed", reason, sessionPnl: state.sessionPnl, spot: state.lastTickPrice });
}

// ── Exits ────────────────────────────────────────────────────────────────────
/**
 * Tested on every poll and tick. The global profit lock is the ONLY automatic
 * exit; this also keeps the peak premium and the MFE/MAE bookkeeping current.
 */
function _checkExits() {
  if (!state.position) return;
  const pos = state.position;
  if (pos.isFutures && state.lastTickPrice > 0) {
    state.optionLtp = state.lastTickPrice;
    state.optionLtpUpdatedAt = Date.now();
  }
  const optLtp = state.optionLtp;
  const spot   = state.lastTickPrice;
  if (typeof optLtp !== "number" || !Number.isFinite(optLtp) || optLtp <= 0) return;

  // High-water premium — the profit lock's peak.
  const _peakBefore = pos.peakPremium, _mfeBefore = pos.mfeSpotPts;   // journal only
  if (optLtp > pos.peakPremium) pos.peakPremium = optLtp;

  // Global profit lock (shared across every strategy — see tradeGuards) — the
  // only automatic exit. Options only — in futures mode optLtp mirrors the SPOT.
  if (!pos.isFutures && pos.optionEntryLtp) {
    const _plMsg = tradeGuards.checkProfitLock(pos.optionEntryLtp, optLtp, pos.peakPremium);
    if (_plMsg) {
      log(`🔒 ${TAG} ${_plMsg}`);
      simulateSell(_plMsg);
      return;
    }
  }
  // Futures: the same common stop mapped to index points (entry = fill spot).
  if (pos.isFutures && typeof spot === "number" && spot > 0) {
    const _fsMsg = tradeGuards.checkFuturesStop(pos.side, pos.entrySpot, spot, pos.mfeSpotPts);
    if (_fsMsg) {
      log(`🔒 ${TAG} ${_fsMsg}`);
      simulateSell(_fsMsg);
      return;
    }
  }

  // MFE/MAE bookkeeping.
  if (typeof spot === "number" && Number.isFinite(spot)) {
    const favPts = (spot - pos.entrySpot) * (pos.side === "CE" ? 1 : -1);
    if (favPts > (pos.mfeSpotPts || 0)) { pos.mfeSpotPts = parseFloat(favPts.toFixed(2)); pos.secsToMFE = parseFloat(((Date.now() - pos.entryTimeMs) / 1000).toFixed(1)); }
    if (favPts < (pos.maeSpotPts || 0)) { pos.maeSpotPts = parseFloat(favPts.toFixed(2)); pos.secsToMAE = parseFloat(((Date.now() - pos.entryTimeMs) / 1000).toFixed(1)); }
    trackPath(pos, favPts, Date.now());
  }
  const curPnl = _unrealisedPnl({
    side: pos.side, entrySpot: pos.entrySpot, currentSpot: spot,
    entryPremium: pos.optionEntryLtp, currentPremium: optLtp, qty: pos.qty,
  });
  if (curPnl > (pos.mfePnl || 0)) pos.mfePnl = parseFloat(curPnl.toFixed(2));
  if (curPnl < (pos.maePnl || 0)) pos.maePnl = parseFloat(curPnl.toFixed(2));

  // Trade journal (observer only): this tick, and the exit level whenever the
  // peak moved it (the profit lock / futures stop trails the peak).
  if (typeof spot === "number" && Number.isFinite(spot)) {
    tradeJournal.onTick(pos, { favPts: (spot - pos.entrySpot) * (pos.side === "CE" ? 1 : -1), pnlRs: curPnl, spot, ltp: pos.isFutures ? null : optLtp, nowMs: Date.now() });
  }
  if (pos.peakPremium !== _peakBefore || pos.mfeSpotPts !== _mfeBefore) {
    const _lvl = _stopLevel(pos);
    if (_lvl != null) {
      const _locked = pos.isFutures ? (_lvl - pos.entrySpot) * (pos.side === "PE" ? -1 : 1) > 0 : _lvl > pos.optionEntryLtp;
      tradeJournal.onStopChange(pos, {
        to: _lvl, kind: _locked ? "lock" : "trail",
        reason: _locked ? "profit lock floor trails the peak" : "premium stop trails the peak",
        spot, ltp: pos.isFutures ? null : optLtp, nowMs: Date.now(),
      });
    }
  }
}

// ── Entry evaluation (on candle close — CLOSED bars only) ────────────────────
const ENTRY_RETRY_MS = 5000;

async function evaluateEntry() {
  // Every guard here is synchronous and runs before the first await, so
  // concurrent polls can never open two positions.
  if (state.position || state._entryInFlight || state.dayClosed) return;
  if (state._expiryDayBlocked) return;   // another market's <PAIR>_EXPIRY_DAY_ONLY (logged at /start)
  if (state._lastEntryAttemptMs && Date.now() - state._lastEntryAttemptMs < ENTRY_RETRY_MS) return;

  // ── Risk gates ──────────────────────────────────────────────────────────
  {
    const pf = require("../utils/portfolioRisk").checkPortfolioCap();
    if (pf.blocked) { _closeDay(pf.reason); return; }
  }

  // ── The signal ──────────────────────────────────────────────────────────
  const sig = rsiPivotStrategy.getSignal(state.candles, ENG({
    pivots: state.pivots,
    silent: true,
  }));
  state.lastSignal = sig;

  if (sig.signal === "NONE" || !sig.side) {
    // Only log the interesting near-misses — a "no setup" line every 5 minutes
    // would bury the day file 75 entries deep. A near-miss is one where the
    // price actually crossed a pivot, or RSI actually reached its threshold.
    const nearMiss = !sig.warmup && sig.rsi != null &&
      (/cross/i.test(String(sig.skipReason)) || /RSI/.test(String(sig.skipReason)));
    if (nearMiss) {
      skipLogger.appendSkipLog(MODE, {
        gate: /RSI/.test(String(sig.skipReason)) ? "rsi" : "no_cross",
        reason: sig.skipReason || sig.reason,
        spot: state.lastTickPrice,
        rsi: sig.rsi, pp: sig.pp, r1: sig.r1, s1: sig.s1,
        prevClose: sig.prevClose,
        superTrend: sig.superTrend, superTrendTrend: sig.superTrendTrend,
      });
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
    // A wait-after-exit rejection is a decision, not a failed fill — never
    // retried, or the setup would fill mid-bar the moment the cooldown lapses.
    if (state.position || state._reentryBlockUntil > Date.now()) {
      state._pendingEntry = null;
    } else {
      // A failed FILL is an infrastructure problem, not a decision. Hold the
      // signal so the next polls can retry it. The retry throttle lives on THIS
      // object, not on state._lastEntryAttemptMs: sharing that field would let a
      // retry firing seconds before a bar close throttle out the new bar's own
      // evaluation.
      state._pendingEntry = { side: sig.side, sig, lastAttemptMs: Date.now() };
      log(`⚠️ ${TAG} Entry attempt failed — retrying every ${ENTRY_RETRY_MS / 1000}s until this bar is superseded`);
    }
  }
}

/**
 * Retry a signalled entry whose FILL failed (option LTP unavailable, expiry
 * unresolved, quotes blip). The DECISION is already made and reads only CLOSED
 * bars, so re-running it mid-bar cannot change it — this re-attempts only the
 * broker side, throttled so a persistent failure never hammers the API.
 *
 * The pending signal is dropped at the next candle close (onCandleClose), so a
 * stale setup can never fill minutes later off a cross the market has moved past.
 */
async function _retryPendingEntry() {
  const p = state._pendingEntry;
  if (!p) return;
  if (state.position || state._entryInFlight) return;
  if (state.dayClosed) { state._pendingEntry = null; return; }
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

// ── Candle close handler ─────────────────────────────────────────────────────
function onCandleClose(bar) {
  // A new bar supersedes any setup still waiting on a failed fill — the market
  // has moved on, and this bar's own evaluation is the current truth.
  state._pendingEntry = null;
  if (state.position) return;
  if (!bar || typeof bar.time !== "number") return;
  const cfg = _cfg();
  const closeMins = rsiPivotStrategy._utcSecToIstMins(bar.time) + cfg.resolutionMins;
  if (closeMins > cfg.entryEndMin) return;
  evaluateEntry().catch(e => console.error(`🚨 ${TAG} entry-eval error: ${e.message}`));
}

// ── onTick — the NIFTY 50 INDEX feed. Heartbeat, live spot, forming bar. ─────
// It drives NO entry decision: every rule reads closed bars instead.
function onTick(tick) {
  if (!state.running) return;
  const price = tick && tick.ltp;
  if (!price || price <= 0) return;

  const resMin = _resMin();
  state.tickCount++;
  state.lastTickTime  = Date.now();
  state.lastTickPrice = price;

  const bucketMs = getBucketStart(Date.now(), resMin);
  const bucketSec = Math.floor(bucketMs / 1000);
  if (!state.formingBar || state.formingBarStart !== bucketMs) {
    state.formingBar = { time: bucketSec, open: price, high: price, low: price, close: price };
    state.formingBarStart = bucketMs;
  } else {
      state.formingBar.high  = Math.max(state.formingBar.high, price);
      state.formingBar.low   = Math.min(state.formingBar.low, price);
      state.formingBar.close = price;
  }

  // The profit lock (and the MFE/MAE bookkeeping) is also tested per tick.
  try { if (state.position) _checkExits(); } catch (_) {}
}

// ── Preload history + freeze the day's pivots ────────────────────────────────
async function preloadHistory() {
  // The pivots are the first thing fetched: without them there are no levels and
  // the strategy cannot trade at all, so a failure here must be loud.
  try {
    state.pivots = await _fetchPivots();
    if (state.pivots) {
      log(`📐 ${TAG} Pivots FROZEN for today from ${state.pivots.from}: R1 ${state.pivots.r1} · PP ${state.pivots.pp} · S1 ${state.pivots.s1} (prev range ${state.pivots.range}pt)`);
    } else {
      log(`❌ ${TAG} No previous daily candle — R1/S1 cannot be computed, so NO trade can be taken today.`);
    }
  } catch (e) {
    log(`❌ ${TAG} Pivot fetch failed: ${e.message} — no levels, no trades today`);
  }

  try {
    const bars = await _fetchSpotToday();
    if (Array.isArray(bars) && bars.length) {
      const resMin = _resMin();
      const nowBucketSec = Math.floor(getBucketStart(Date.now(), resMin) / 1000);
      state.candles = bars
        .filter(b => b && typeof b.time === "number" && b.time < nowBucketSec)
        .sort((a, b) => a.time - b.time)
        .slice(-400);
      state._histBucket = getBucketStart(Date.now(), resMin);
      state.lastClosedBarTime = state.candles.length ? state.candles[state.candles.length - 1].time : null;
      _refreshIndicatorReadouts();
      log(`📊 ${TAG} Preloaded ${state.candles.length} closed ${resMin}-min ${SPOT_LABEL} candles — RSI ${state.lastRsi != null ? state.lastRsi : "n/a"}`);
    } else {
      log(`📊 ${TAG} No spot history yet — Fyers returned an empty series for today.`);
    }
  } catch (e) {
    log(`⚠️ ${TAG} Spot preload failed: ${e.message}`);
  }
}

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
  // NIFTY: TRADE_STOP_TIME as always. Another market: its session end (MCX
  // 23:30; NSE / BSE TRADE_STOP_TIME).
  const raw = rt.home ? (process.env.TRADE_STOP_TIME || "15:30") : rt.stopTimeLabel();
  const [h, m] = raw.split(":").map(Number);
  const stopMin = h * 60 + (isNaN(m) ? 0 : m);
  let minsLeft = stopMin - getISTMinutes();
  if (minsLeft <= 0) { minsLeft = _lateStartStopMins(); if (!minsLeft) return; }
  _autoStopTimer = setTimeout(() => { log(`⏰ ${TAG} Auto-stop @ ${raw} IST`); stopSession(); }, minsLeft * 60 * 1000);
}

// ── Session lifecycle ────────────────────────────────────────────────────────
router.get("/start", async (req, res) => {
  if (state.running) return res.redirect(`${ROUTE}/status`);

  if (rt.home) {
    if (String(process.env.RSI_PIVOT_ST_MODE_ENABLED || "true").toLowerCase() !== "true") {
      return res.status(403).send(_errorPage("RSI Pivot ST Disabled", "Enable RSI Pivot ST Mode in Settings first", "/settings", "Go to Settings"));
    }
    if (String(process.env.RSI_PIVOT_ST_PAPER_ENABLED || "true").toLowerCase() !== "true") {
      return res.status(403).send(_errorPage("RSI Pivot ST Paper Disabled", "Enable RSI Pivot ST Paper Trading in Settings first", "/settings", "Go to Settings"));
    }
  } else {
    // Every non-home pair ships OFF: its own switch, then the strategy's paper
    // switch (its own value, else NIFTY's — config/pairs.js).
    if (!rt.enabled()) {
      return res.status(403).send(_errorPage(`${TITLE} Disabled`, `Turn on ${pair.enabledKey} in Settings → ${rt.market().label} first`, `/settings#pair-${pair.slug}`, "Go to Settings"));
    }
    if (!rt.paperEnabled()) {
      return res.status(403).send(_errorPage(`${TITLE} Paper Disabled`, `${pairs.pairKey(pair, rt.strategy.paperEnabled.key)} (or RSI_PIVOT_ST_PAPER_ENABLED) is off`, `/settings#pair-${pair.slug}`, "Go to Settings"));
    }
  }

  const check = rt.socketSlot.canStart();
  if (!check.allowed) return res.status(409).send(_errorPage("Cannot Start", check.reason, `${ROUTE}/status`, "← Back"));

  const auth = await verifyFyersToken();
  if (!auth.ok) return res.status(401).send(_errorPage("Not Authenticated", auth.message, "/auth/login", "Login with Fyers"));

  // This market's exchange calendar (NSE / BSE holidays; MCX weekends).
  const holiday = rt.home ? await isTradingAllowed() : await rt.isTradingAllowed();
  if (!holiday.allowed) return res.status(400).send(_errorPage("Trading Not Allowed", holiday.reason, `${ROUTE}/status`, "← Back"));

  if (getISTMinutes() >= _cfg().entryEndMin) {
    return res.status(400).send(_errorPage("Session Closed", `Past ${_envStr(`${PREFIX}_ENTRY_END`, "15:00")} IST — ${TITLE} takes no new entries after this`, `${ROUTE}/status`, "← Back"));
  }

  // The spot the candles and pivots are built from (MCX has no index: the
  // series' future, read from the Fyers MCX symbol master).
  let subscribeSymbol = SPOT();
  if (rt.isMcx) {
    try { subscribeSymbol = await rt.resolveSpotSymbol(); }
    catch (e) { return res.status(400).send(_errorPage("Cannot Start", `${TITLE}: no ${rt.market().label} future resolved — ${e.message}`, `${ROUTE}/status`, "← Back")); }
  }
  if (!subscribeSymbol) return res.status(400).send(_errorPage("Cannot Start", `${TITLE}: no spot symbol for ${rt.market().label}`, `${ROUTE}/status`, "← Back"));
  if (!rt.home) _spotSym = subscribeSymbol;

  state = _freshState();
  state.running = true;
  state._unsaved = true;
  state.sessionStart = new Date().toISOString();
  state._sessionId = `${rt.replayMode}:${Date.now()}`;

  rt.socketSlot.set();

  const cfg = _cfg();
  log(`🟢 ${TAG} Session started — ${rsiPivotStrategy.NAME}`);
  // Another market's trade days: <PAIR>_EXPIRY_DAY_ONLY against THAT market's
  // expiry calendar. NIFTY has no expiry-day rule here.
  if (!rt.home) {
    log(`🌐 ${TAG} ${rt.market().label} · ${subscribeSymbol} · ${rt.instrumentName()} · lot ${_lotQty()}${rt.isFutures ? "" : ` · strikes every ${rt.strikeStep()}pt`}`);
    if (rt.expiryDayOnly()) {
      const isExpiry = rt.isExpiryDay();
      if (!isExpiry) state._expiryDayBlocked = true;
      log(`📅 ${TAG} Expiry-only mode (${rt.market().label}): ${isExpiry ? "✅ Today is expiry — trading allowed" : "❌ Not this market's expiry day — entries blocked"}`);
    }
  }
  log(`⚙️ ${TAG} ${SPOT_LABEL} @ ${cfg.resolutionMins}m · CE: RSI>${cfg.rsiCeMin} + cross/close above R1 · PE: RSI<${cfg.rsiPeMax} + cross/close below S1${cfg.pivotBufferPts ? ` (±${cfg.pivotBufferPts}pt buffer)` : ""}`);
  log(`⚙️ ${TAG} Strike ${cfg.strikeMode} @ ${cfg.strikePct}% of spot · SuperTrend(${cfg.stPeriod},${cfg.stMultiplier}) filter on ${cfg.stSides} · exit = global profit lock`);
  log(`⚙️ ${TAG} Entries ${_envStr(`${PREFIX}_ENTRY_START`, "09:30")}–${_envStr(`${PREFIX}_ENTRY_END`, "15:00")} · qty ${_lotQty()}`);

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
        sessionStartISO: state.sessionStart,
        recordsOptionLtps: true,
        pivots: state.pivots || null,
      },
    });
  } catch (_) {}

  if (rt.home) {
    if (socketManager.isRunning()) {
      socketManager.addCallback(CALLBACK_ID, onTick, log);
      log(`📡 ${TAG} Piggybacking on existing WebSocket (NIFTY 50 index)`);
    } else {
        socketManager.start(NIFTY_INDEX_SYMBOL, () => {}, log);
        socketManager.addCallback(CALLBACK_ID, onTick, log);
        log(`📡 ${TAG} Started WebSocket (NIFTY 50 index)`);
    }
  } else {
    // Bound to this market's spot: the shared socket adds it beside NIFTY.
    const _wasRunning = socketManager.isRunning();
    if (!_wasRunning) socketManager.start(subscribeSymbol, () => {}, log);
    socketManager.addCallback(CALLBACK_ID, onTick, log, subscribeSymbol);
    log(`📡 ${TAG} ${_wasRunning ? "Piggybacking on existing WebSocket" : "Started WebSocket"} — ${subscribeSymbol}`);
  }

  scheduleAutoStop();

  notifyStarted({
    mode: NOTIFY_MODE,
    text: [
      `📄 ${rt.home ? "RSI PIVOT ST" : rt.title} PAPER — STARTED`,
      ``,
      `📅 ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "2-digit", month: "short", year: "numeric" })}`,
      `🕐 ${new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST`,
      ``,
      `Strategy  : ${rsiPivotStrategy.NAME}`,
      rt.home ? `Chart     : NIFTY 50 index @ ${cfg.resolutionMins}-min` : `Chart     : ${rt.market().label} (${SPOT()}) @ ${cfg.resolutionMins}-min`,
      rt.home ? null : `Contract  : ${rt.instrumentName()} · lot ${_lotQty()}${rt.isFutures ? "" : ` · strikes every ${rt.strikeStep()}pt`}`,
      state.pivots
        ? `Levels    : R1 ${state.pivots.r1} · PP ${state.pivots.pp} · S1 ${state.pivots.s1} (from ${state.pivots.from})`
        : `Levels    : ⚠️ NOT AVAILABLE — no previous daily candle, no trades possible today`,
      `Setup     : CE = RSI>${cfg.rsiCeMin} + close above R1 · PE = RSI<${cfg.rsiPeMax} + close below S1`,
      `Strike    : ${cfg.strikeMode} @ ${cfg.strikePct}% of spot`,
      `Exit      : global profit lock`,
    ].filter(Boolean).join("\n"),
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
  rt.socketSlot.clear();   // clear OWN mode first (else the socket never stops → leak)
  if (!sharedSocketState.isAnyActive() && socketManager.isRunning()) socketManager.stop();

  if (_autoStopTimer) { clearTimeout(_autoStopTimer); _autoStopTimer = null; }

  if (state.sessionTrades.length > 0) {
    try {
      const data = loadData();
      data.sessions.push({ date: state.sessionStart, strategy: rsiPivotStrategy.NAME, pnl: state.sessionPnl, trades: state.sessionTrades });
      data.totalPnl = parseFloat((data.totalPnl + state.sessionPnl).toFixed(2));
      data.capital  = parseFloat((_startCap() + data.totalPnl).toFixed(2));
      saveData(data);
      state._unsaved = false;   // now inside totalPnl — the pool must not add it twice
      capitalPool.sessionSaved(MODE);
      log(`💾 ${TAG} Session saved — ${state.sessionTrades.length} trades, PnL ₹${state.sessionPnl}`);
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

// ── /status/chart-data — spot candles + pivot levels + SuperTrend ────────────
router.get("/status/chart-data", async (req, res) => {
  try {
    const cfg = _cfg();
    // After a restart the Session Trades are restored but the candle series is
    // not. When stopped with restored trades, backfill that day's spot candles
    // (display only — engine state is untouched; /start preloads its own).
    let srcCandles = state.candles;
    if (!state.running && srcCandles.length === 0 && (state.sessionTrades || []).length > 0) {
      srcCandles = await chartBackfill.candlesForRestoredTrades(SPOT(), _resMin(), state.sessionTrades);
    }
    const candles = srcCandles.map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
    let formingShown = false;
    if (state.formingBar && (!candles.length || state.formingBar.time > candles[candles.length - 1].time)) {
      candles.push({ time: state.formingBar.time, open: state.formingBar.open, high: state.formingBar.high, low: state.formingBar.low, close: state.formingBar.close });
      formingShown = true;
    }

    // SuperTrend line, aligned 1:1 with the closed candles so the chart plots the
    // exact values the entry filter uses.
    const stSeries = rsiPivotStrategy.computeSuperTrendSeries(srcCandles, cfg);
    const superTrend = [];
    for (let i = 0; i < srcCandles.length; i++) {
      const v = stSeries[i];
      if (v && typeof v.value === "number") superTrend.push({ time: srcCandles[i].time, value: v.value });
    }

    // The RSI pane spans the WHOLE session, with the warm-up bars emitted as
    // whitespace points ({time} and no value). Two panes whose series cover
    // different time ranges fight each other when their x-axes are synced —
    // whichever is shorter drags the other in — and the candles lose their
    // first bars. Whitespace keeps the coverage identical and simply starts the
    // line where RSI becomes computable.
    const rsiOut = rsiPivotStrategy.computeRsi(srcCandles, cfg.rsiPeriod);
    const rsiLine = [];
    let rsiPoints = 0;
    for (let j = 0; j < srcCandles.length; j++) {
      const c = srcCandles[j];
      const v = rsiOut.values[j - rsiOut.offset];
      if (typeof v === "number" && Number.isFinite(v)) {
        rsiLine.push({ time: c.time, value: parseFloat(v.toFixed(2)) });
        rsiPoints++;
      } else {
        rsiLine.push({ time: c.time });
      }
    }
    // The candle series carries the still-forming bar; RSI does not compute on a
    // partial bar, but the pane must still span it or the synced x-axes differ
    // by one bar and each keeps nudging the other.
    if (formingShown) rsiLine.push({ time: state.formingBar.time });

    const markers = [];
    for (const t of state.sessionTrades) {
      const _entryTxt = t.entryPrice != null ? t.entryPrice : (t.spotAtEntry != null ? t.spotAtEntry : "");
      if (t.entryBarTime) markers.push({ time: t.entryBarTime, position: t.side === "CE" ? "belowBar" : "aboveBar", color: t.side === "CE" ? "#10b981" : "#ef4444", shape: t.side === "CE" ? "arrowUp" : "arrowDown", text: `${t.side} ${_entryTxt}`.trim() });
      if (t.exitBarTime)  markers.push({ time: t.exitBarTime,  position: t.side === "CE" ? "aboveBar" : "belowBar", color: (t.pnl || 0) >= 0 ? "#10b981" : "#ef4444", shape: "circle", text: `${(t.pnl || 0) >= 0 ? "+" : ""}${Math.round(t.pnl || 0)}` });
    }

    const pos = state.position;
    const p = state.pivots;
    res.json({
      candles, markers, superTrend, rsi: rsiLine,
      optionChart: optionChart.buildPayload({ store: state.optionChart, position: state.position, trades: state.sessionTrades }),
      // Whitespace points count toward rsi.length, so the warm-up overlay needs
      // the count of REAL values to know whether the line has anything to draw.
      rsiPoints,
      pp: p ? p.pp : null,
      r1: p ? p.r1 : null,
      s1: p ? p.s1 : null,
      r2: p ? p.r2 : null,
      s2: p ? p.s2 : null,
      pivotFrom: p ? p.from : null,
      entryPrice: pos ? pos.entrySpot : null,
      rsiCeMin:   cfg.rsiCeMin,
      rsiPeMax:   cfg.rsiPeMax,
      resMin:     cfg.resolutionMins,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/status/data", (req, res) => {
  const pos = state.position;
  const optAge = state.optionLtpUpdatedAt ? Math.round((Date.now() - state.optionLtpUpdatedAt) / 1000) : null;
  const data = loadData();
  const cfg = _cfg();

  let livePnl = null;
  if (pos && state.optionLtp != null) {
    livePnl = _unrealisedPnl({
      side: pos.side, entrySpot: pos.entrySpot, currentSpot: state.lastTickPrice,
      entryPremium: pos.optionEntryLtp, currentPremium: state.optionLtp, qty: (pos.qty || _lotQty()),
    });
  }

  const cumPnl = []; let cum = 0;
  for (const t of state.sessionTrades) { cum += (t.pnl || 0); cumPnl.push({ t: t.exitTime || t.entryTime, pnl: parseFloat(cum.toFixed(2)) }); }

  const wins = state.sessionTrades.filter(t => t.pnl > 0).length;
  const losses = state.sessionTrades.filter(t => t.pnl < 0).length;
  const winRate = state.sessionTrades.length ? ((wins / state.sessionTrades.length) * 100).toFixed(1) : null;
  const bestTrade = state.sessionTrades.length ? Math.max(...state.sessionTrades.map(t => t.pnl || 0)) : null;
  const worstTrade = state.sessionTrades.length ? Math.min(...state.sessionTrades.map(t => t.pnl || 0)) : null;

  const s = state.lastSignal;
  const p = state.pivots;
  res.json({
    running: state.running, sessionPnl: state.sessionPnl, tradesTaken: state.tradesTaken,
    sessionTrades: state.sessionTrades.slice(-50), log: state.log.slice(-100),
    tickCount: state.tickCount, lastTickPrice: state.lastTickPrice,
    candles: state.candles.length, currentBar: state.formingBar, sessionStart: state.sessionStart,
    optionLtp: state.optionLtp, optionLtpAgeSec: optAge,
    wins, losses, winRate, bestTrade, worstTrade, cumPnl, livePnl,
    weeklyPnl: weeklyPnl(),
    // RSI_PIVOT_ST context
    pivots: p,
    pp: p ? p.pp : null, r1: p ? p.r1 : null, s1: p ? p.s1 : null,
    pivotFrom: p ? p.from : null,
    rsi: state.lastRsi,
    superTrend: state.lastSuperTrend ? state.lastSuperTrend.value : null,
    superTrendTrend: state.lastSuperTrend ? state.lastSuperTrend.trend : null,
    dayClosed: state.dayClosed, dayClosedReason: state.dayClosedReason,
    lastSkipReason: s && s.signal === "NONE" ? (s.skipReason || s.reason) : null,
    // Live "why nothing was taken", recomputed rather than read from the last
    // candle-close verdict — see _entryDiagnosis.
    entryCheck: _entryDiagnosis(),
    cfg: {
      resMin: cfg.resolutionMins,
      rsiPeriod: cfg.rsiPeriod, rsiCeMin: cfg.rsiCeMin, rsiPeMax: cfg.rsiPeMax,
      pivotBufferPts: cfg.pivotBufferPts,
      strikeMode: cfg.strikeMode, strikePct: cfg.strikePct,
      stPeriod: cfg.stPeriod, stMultiplier: cfg.stMultiplier, stCeEnabled: cfg.stCeEnabled,
      stSides: cfg.stSides,
      entryStart: _envStr(`${PREFIX}_ENTRY_START`, "09:30"),
      entryEnd: _envStr(`${PREFIX}_ENTRY_END`, "15:00"),
    },
    position: pos ? {
      side: pos.side, isFutures: !!pos.isFutures, symbol: pos.symbol, entrySpot: pos.entrySpot, optionEntryLtp: pos.optionEntryLtp,
      signalRsi: pos.signalRsi, crossedLevel: pos.crossedLevel,
      strikeMode: pos.strikeMode, strikeDistancePts: pos.strikeDistancePts,
      optionStrike: pos.optionStrike, optionExpiry: pos.optionExpiry,
      peakPremium: pos.peakPremium, entryTime: pos.entryTime, signalStrength: pos.signalStrength,
      qty: pos.qty, currentOptLtp: state.optionLtp,
      heldSec: Math.round((Date.now() - pos.entryTimeMs) / 1000),
    } : null,
    totalPnl: data.totalPnl, capital: data.capital,
  });
});

/**
 * The entry rule re-run purely for DISPLAY — never for a decision.
 *
 * evaluateEntry() only runs on a closed bar, and it stores its verdict in
 * state.lastSignal. A screen that renders that field shows a verdict up to five
 * minutes stale, and shows nothing at all before the first bar closes. Since
 * getSignal() is pure over closed bars, recomputing it here is free and lets
 * every screen answer "why has nothing been taken" at the moment it is asked.
 */
function _entryDiagnosis() {
  const cfg     = _cfg();
  const minBars = rsiPivotStrategy.minBarsFor(cfg);
  const bars    = state.candles.length;
  const out = {
    minBars, bars,
    warmup:   bars < minBars,
    barsLeft: Math.max(0, minBars - bars),
    readyAt:  null,
    signal:   "NONE",
    side:     null,
    rsi:      state.lastRsi,
    reason:   null,
  };

  // A warm-up counted in bars is not something a user can wait for; the clock
  // time of the bar that finally makes the engine eligible is.
  if (out.warmup && bars) {
    const last = state.candles[bars - 1];
    out.readyAt = rsiPivotStrategy._fmtMins(
      rsiPivotStrategy._utcSecToIstMins(last.time) + cfg.resolutionMins * (out.barsLeft + 1)
    );
  }

  try {
    const sig = rsiPivotStrategy.getSignal(state.candles, { cfg, pivots: state.pivots, silent: true });
    out.signal = sig.signal;
    out.side   = sig.side || null;
    out.reason = sig.signal === "NONE" ? (sig.skipReason || sig.reason) : (sig.reason || `${sig.side} setup`);
    if (sig.rsi != null) out.rsi = sig.rsi;
  } catch (e) {
    out.reason = `Entry check could not run: ${e.message}`;
  }
  return out;
}

/**
 * Escape engine text before it is interpolated into the page. Skip reasons carry
 * "<" and ">" from the threshold comparisons, and a "<" that lands next to a
 * letter is parsed as a tag opener that swallows the rest of the layout.
 */
function _escHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Colour + heading for the entry-check panel, so page and AJAX agree. */
function _diagStyle(diag, running) {
  if (!running)      return { color: "#8ba1c2", bg: "#0d1320", border: "#1a2236", head: "Session stopped" };
  if (diag.warmup)   return { color: "#f59e0b", bg: "#1c1400", border: "#78350f", head: "Warming up" };
  if (diag.signal !== "NONE") return { color: "#10b981", bg: "#071a12", border: "#134e35", head: `${diag.side} setup` };
  return { color: "#8ba1c2", bg: "#0d1320", border: "#1a2236", head: "No setup" };
}

router.get("/status", (req, res) => {
  const data   = loadData();
  const pos    = state.position;
  const cfg    = _cfg();
  const p      = state.pivots;
  const resMin = cfg.resolutionMins;

  const wins    = state.sessionTrades.filter(t => t.pnl > 0).length;
  const losses  = state.sessionTrades.filter(t => t.pnl < 0).length;
  const winRate = state.sessionTrades.length ? ((wins / state.sessionTrades.length) * 100).toFixed(1) : null;
  const best    = state.sessionTrades.length ? Math.max(...state.sessionTrades.map(t => t.pnl || 0)) : null;
  const worst   = state.sessionTrades.length ? Math.min(...state.sessionTrades.map(t => t.pnl || 0)) : null;

  const startCap  = _startCap();

  const diag  = _entryDiagnosis();
  const dStyle = _diagStyle(diag, state.running);

  const pnlColor = (n) => (n || 0) >= 0 ? "#10b981" : "#ef4444";
  const money = (n) => (n >= 0 ? "+" : "") + "₹" + Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  let livePnl = null;
  if (pos && state.optionLtp != null) {
    livePnl = _unrealisedPnl({
      side: pos.side, entrySpot: pos.entrySpot, currentSpot: state.lastTickPrice,
      entryPremium: pos.optionEntryLtp, currentPremium: state.optionLtp, qty: (pos.qty || _lotQty()),
    });
  }

  const stText = state.lastSuperTrend && state.lastSuperTrend.value != null
    ? `${state.lastSuperTrend.value} ${state.lastSuperTrend.trend === 1 ? "▲" : "▼"}` : "—";
  const stColor = state.lastSuperTrend && state.lastSuperTrend.trend === 1 ? "#10b981"
    : state.lastSuperTrend && state.lastSuperTrend.trend === -1 ? "#ef4444" : "#c8d8f0";

  const statCards = [
    { label: "Session PnL", accent: pnlColor(state.sessionPnl),
      value: `<span id="ajax-session-pnl" style="color:${pnlColor(state.sessionPnl)};">${money(state.sessionPnl || 0)}</span>` },
    { label: "Trades Today", accent: "#6a5090",
      value: `<span id="ajax-trade-count">${state.tradesTaken || 0}</span>`,
      sub: `<span id="ajax-wl">${wins}W · ${losses}L</span>` },
    { label: "Live PnL", accent: "#3b82f6",
      value: `<span id="ajax-live-pnl" style="color:${livePnl == null ? "#c8d8f0" : pnlColor(livePnl)};">${livePnl == null ? "—" : money(livePnl)}</span>`,
      sub: `<span id="ajax-live-pnl-sub">${pos ? "unrealised" : "no open position"}</span>` },
    { label: `RSI(${cfg.rsiPeriod})`, accent: "#38bdf8",
      value: `<span id="ajax-rsi">${state.lastRsi != null ? state.lastRsi : "—"}</span>`,
      sub: `<span style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);">CE needs &gt;${cfg.rsiCeMin} · PE needs &lt;${cfg.rsiPeMax}</span>` },
    { label: `SuperTrend(${cfg.stPeriod},${cfg.stMultiplier})`, accent: "#a78bfa",
      value: `<span id="ajax-st" style="color:${stColor};">${stText}</span>`,
      sub: `<span style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);">entry filter on ${cfg.stSides === "NONE" ? "no side" : cfg.stSides}</span>` },
    { label: "Warm-up", accent: diag.warmup ? "#f59e0b" : "#10b981",
      value: `<span id="ajax-warmup" style="color:${diag.warmup ? "#f59e0b" : "#10b981"};">${diag.bars} / ${diag.minBars}</span>`,
      sub: `<span id="ajax-warmup-sub" style="font-size:0.6rem;color:${diag.warmup ? "#f59e0b" : "#10b981"};">${diag.warmup ? (diag.readyAt ? `eligible from ${diag.readyAt}` : "waiting for bars") : "closed bars — ready"}</span>` },
    { label: "Win Rate", accent: "#a07010",
      value: `<span id="ajax-wr">${winRate != null ? winRate + "%" : "—"}</span>`,
      sub: `<span id="ajax-wr-sub" style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);">best ${best == null ? "—" : best.toFixed(0)} / worst ${worst == null ? "—" : worst.toFixed(0)}</span>` },
    { label: "WebSocket Ticks", accent: "#2a6080",
      value: `<span id="ajax-tick-count">${(state.tickCount || 0).toLocaleString()}</span>`,
      sub: `Last: <span id="ajax-last-tick">${state.lastTickPrice ? "₹" + state.lastTickPrice.toLocaleString("en-IN") : "—"}</span>` },
    { label: "Session Start", accent: "#2a4020",
      value: `<span style="font-size:0.85rem;color:#c8d8f0;">${fmtISTDateTime(state.sessionStart)}</span>` },
  ];

  const posHtml = pos ? (() => {
    const liveOpt    = state.optionLtp;
    const optMove    = liveOpt != null ? (liveOpt - pos.optionEntryLtp) : null;
    const optMovePct = (liveOpt != null && pos.optionEntryLtp) ? (optMove / pos.optionEntryLtp) * 100 : null;
    const spotMove   = state.lastTickPrice != null ? (state.lastTickPrice - pos.entrySpot) * (pos.side === "CE" ? 1 : -1) : null;
    return `
    <div style="background:#0a1f0a;border:1px solid #065f46;border-radius:12px;padding:20px 24px;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
        <div style="display:flex;align-items:center;gap:10px;">
          <span style="width:10px;height:10px;border-radius:50%;background:#10b981;display:inline-block;"></span>
          <span style="font-size:0.8rem;font-weight:700;color:#10b981;text-transform:uppercase;letter-spacing:1px;">Open Position</span>
          <span style="font-size:0.72rem;color:var(--muted-1,#8ba1c2);">Since ${pos.entryTime || "—"}</span>
        </div>
        <button onclick="rpsHandleExit(this)" style="display:inline-flex;align-items:center;gap:7px;background:#7f1d1d;border:1px solid #ef4444;color:#fca5a5;font-size:0.8rem;font-weight:700;padding:9px 18px;border-radius:8px;cursor:pointer;font-family:inherit;">Exit Trade Now</button>
      </div>
      <div style="background:#071a12;border:1px solid #134e35;border-radius:10px;padding:14px 18px;margin-bottom:16px;">
        <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span style="font-size:2.2rem;font-weight:900;color:${pos.side === "CE" ? "#10b981" : "#ef4444"};">${pos.side}</span>
            <div>
              <div style="font-size:0.72rem;color:${pos.side === "CE" ? "#10b981" : "#ef4444"};">${pos.isFutures ? (pos.side === "CE" ? "LONG · closed above R1" : "SHORT · closed below S1") : (pos.side === "CE" ? "CALL · closed above R1" : "PUT · closed below S1")}</div>
              <span style="font-size:0.65rem;font-weight:700;color:#94a3b8;">RSI ${pos.signalRsi ?? "—"} · crossed ${pos.side === "CE" ? "R1" : "S1"} ${pos.crossedLevel ?? "—"}</span>
            </div>
          </div>
          <div style="width:1px;height:44px;background:#134e35;"></div>
          <div><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Strike</div><div style="font-size:1.6rem;font-weight:800;color:#fff;font-family:monospace;">${pos.optionStrike ? pos.optionStrike.toLocaleString("en-IN") : "—"}</div><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);">${pos.strikeMode || ""}${pos.strikeDistancePts ? ` · ${pos.strikeDistancePts}pt` : ""}</div></div>
          <div style="width:1px;height:44px;background:#134e35;"></div>
          <div><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Expiry</div><div style="font-size:1.1rem;font-weight:700;color:#f59e0b;">${pos.optionExpiry || "—"}</div></div>
          <div style="width:1px;height:44px;background:#134e35;"></div>
          <div><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Qty</div><div style="font-size:1.1rem;font-weight:700;color:#fff;">${pos.qty}</div></div>
          <div style="width:1px;height:44px;background:#134e35;flex-shrink:0;"></div>
          <div style="flex:1;min-width:200px;"><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Full Symbol</div><div style="font-size:0.82rem;font-weight:600;color:#c8d8f0;font-family:monospace;word-break:break-all;">${pos.symbol}</div></div>
        </div>
      </div>
      <div style="background:#0a0f24;border:2px solid #3b82f6;border-radius:12px;padding:18px 20px;margin-bottom:14px;">
        <div style="font-size:0.68rem;font-weight:700;color:#3b82f6;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:14px;">${pos.isFutures ? `Futures Price (${pos.side === "CE" ? "LONG" : "SHORT"})` : `Option Premium (${pos.side})`}</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:14px;align-items:center;">
          <div style="text-align:center;padding:12px;background:#071a3e;border:1px solid #1e3a5f;border-radius:10px;">
            <div style="font-size:0.63rem;color:#60a5fa;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Entry Price</div>
            <div id="ajax-opt-entry-ltp" style="font-size:2rem;font-weight:800;color:#60a5fa;font-family:monospace;line-height:1;">₹${pos.optionEntryLtp ? pos.optionEntryLtp.toFixed(2) : "—"}</div>
          </div>
          <div style="text-align:center;font-size:1.8rem;color:${optMove != null ? (optMove >= 0 ? "#10b981" : "#ef4444") : "#8ba1c2"};">→</div>
          <div style="text-align:center;padding:12px;background:${liveOpt != null ? (liveOpt >= pos.optionEntryLtp ? "#071a0f" : "#1a0707") : "#0d1320"};border:2px solid ${liveOpt != null ? (liveOpt >= pos.optionEntryLtp ? "#10b981" : "#ef4444") : "#4a6080"};border-radius:10px;">
            <div style="font-size:0.63rem;color:${liveOpt != null ? (liveOpt >= pos.optionEntryLtp ? "#10b981" : "#ef4444") : "#8ba1c2"};text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Current LTP</div>
            <div id="ajax-opt-current-ltp" style="font-size:2rem;font-weight:800;color:${liveOpt != null ? (liveOpt >= pos.optionEntryLtp ? "#10b981" : "#ef4444") : "#fff"};font-family:monospace;line-height:1;">${liveOpt != null ? "₹" + liveOpt.toFixed(2) : "⏳"}</div>
            <div id="ajax-opt-move" style="font-size:0.72rem;font-weight:700;margin-top:6px;color:${optMove != null ? (optMove >= 0 ? "#10b981" : "#ef4444") : "#f59e0b"};">${optMove != null ? (optMove >= 0 ? "▲ +" : "▼ ") + "₹" + Math.abs(optMove).toFixed(2) : "⏳ Polling..."}</div>
            <div id="ajax-opt-pct" style="font-size:1.1rem;font-weight:800;margin-top:4px;color:${optMovePct != null ? (optMovePct >= 0 ? "#10b981" : "#ef4444") : "#8ba1c2"};font-family:monospace;">${optMovePct != null ? (optMovePct >= 0 ? "+" : "") + optMovePct.toFixed(2) + "%" : "—"}</div>
          </div>
          <div style="text-align:center;padding:12px;background:${livePnl != null ? (livePnl >= 0 ? "#071a0f" : "#1a0707") : "#0d1320"};border:1px solid ${livePnl != null ? (livePnl >= 0 ? "#065f46" : "#7f1d1d") : "#1a2236"};border-radius:10px;">
            <div style="font-size:0.63rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Unrealised P&amp;L</div>
            <div id="ajax-opt-pnl" style="font-size:1.8rem;font-weight:800;color:${livePnl != null ? (livePnl >= 0 ? "#10b981" : "#ef4444") : "#fff"};font-family:monospace;line-height:1;">${livePnl != null ? money(livePnl) : "—"}</div>
            <div style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-top:4px;">${pos.qty} qty</div>
          </div>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;">
        <div style="background:#071a12;border:1px solid #134e35;border-radius:8px;padding:12px 14px;"><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">${SPOT_LABEL} @ Entry</div><div style="font-size:1.05rem;font-weight:700;color:#c8d8f0;">₹${pos.entrySpot ? pos.entrySpot.toFixed(2) : "—"}</div></div>
        <div style="background:#071a12;border:1px solid #134e35;border-radius:8px;padding:12px 14px;"><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">${SPOT_LABEL} LTP</div><div id="ajax-nifty-ltp" style="font-size:1.05rem;font-weight:700;color:#c8d8f0;">${state.lastTickPrice ? "₹" + state.lastTickPrice.toFixed(2) : "—"}</div><div id="ajax-nifty-move" style="font-size:0.63rem;color:${spotMove != null && spotMove >= 0 ? "#10b981" : "#ef4444"};margin-top:2px;">${spotMove != null ? (spotMove >= 0 ? "▲" : "▼") + " " + Math.abs(spotMove).toFixed(1) + " pts" : "—"}</div></div>
        <div style="background:#0a1f12;border:1px solid #0d4030;border-radius:8px;padding:12px 14px;"><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">${pos.isFutures ? "Peak Price" : "Peak Premium"}</div><div id="ajax-peak-prem" style="font-size:1.05rem;font-weight:700;color:#10b981;">${pos.peakPremium ? "₹" + pos.peakPremium.toFixed(2) : "—"}</div></div>
        <div style="background:#0a1f12;border:1px solid #0d4030;border-radius:8px;padding:12px 14px;"><div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">Pivots From</div><div style="font-size:0.95rem;font-weight:700;color:#c8d8f0;">${pos.pivotFrom || "—"}</div></div>
      </div>
      ${pos.entryReason ? `<div style="padding:10px 14px;background:#071a12;border-radius:8px;font-size:0.73rem;color:#a7f3d0;line-height:1.5;margin-top:12px;">Entry: ${_escHtml(pos.entryReason)}</div>` : ""}
    </div>`;
  })() : `
    <div style="background:#0d1320;border:1px solid #1a2236;border-radius:12px;padding:20px 24px;text-align:center;">
      <div style="font-size:0.9rem;font-weight:600;color:var(--muted-1,#8ba1c2);">FLAT — ${state.dayClosed ? _escHtml(state.dayClosedReason) : state.running ? "waiting for a pivot cross" : "session stopped"}</div>
    </div>`;

  const allLogs   = [...state.log].reverse();
  const logsJSON  = JSON.stringify(allLogs).replace(/<\/script>/gi, "<\\/script>").replace(/`/g, "\\u0060").replace(/\$/g, "\\u0024");
  const tradesJSON = JSON.stringify(state.sessionTrades).replace(/<\/script>/gi, "<\\/script>").replace(/`/g, "\\u0060").replace(/\$/g, "\\u0024");

  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${faviconLink()}
<title>${TITLE} Paper — ${rsiPivotStrategy.NAME}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;600&display=swap" rel="stylesheet"/>
<script src="/vendor/lightweight-charts.standalone.production.js"></script>
<style>
${sidebarCSS()}
${modalCSS()}
${bbRsiStyleCSS()}
.pv-levels{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-bottom:18px}
.pv-chip{background:#0d1320;border:1px solid #1a2236;border-radius:10px;padding:11px 14px}
.pv-chip .pv-k{font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px}
.pv-chip b{display:block;font-size:1.15rem;margin-top:4px;font-family:'IBM Plex Mono',monospace}
.pv-r1{border-color:#7f1d1d}.pv-r1 b{color:#f87171}
.pv-pp{border-color:#334155}.pv-pp b{color:#94a3b8}
.pv-s1{border-color:#14532d}.pv-s1 b{color:#4ade80}
.pv-warn{background:#3f1d1d;border:1px solid #7f1d1d;color:#fca5a5;padding:12px 14px;border-radius:10px;margin-bottom:18px;font-size:0.8rem;line-height:1.5}
</style></head>
<body>
<div class="app-shell">
${buildSidebar(rt.sidebarKey, false, state.running, {
  showStartBtn: !state.running, startBtnJs: `secretGo('${ROUTE}/start', this)`, startLabel: `▶ Start ${TITLE}`,
  showStopBtn:  state.running,  stopBtnJs:  `secretGo('${ROUTE}/stop', this)`,  stopLabel:  `■ Stop ${TITLE}`,
  showExitBtn:  state.running && !!pos, exitBtnJs: `rpsHandleExit(this)`, exitLabel: "🚪 Exit Trade",
})}
<div class="main-content">

${bbRsiTopBar({
  title: `${TITLE} — Paper`,
  metaLine: `${rsiPivotStrategy.NAME} · ${resMin}-min · Exit: profit lock · Entry ${_envStr(`${PREFIX}_ENTRY_START`, "09:30")}–${_envStr(`${PREFIX}_ENTRY_END`, "15:00")} · ${state.running ? "Auto-refreshes every 2s" : "Stopped"}`,
  running: state.running,
  primaryAction: { label: `Start ${TITLE} Paper`, href: `${ROUTE}/start` },
  stopAction:    { label: "Stop Session",             href: `${ROUTE}/stop`  },
  historyHref: `${ROUTE}/history`,
})}

${bbRsiCapitalStrip({ starting: startCap, current: data.capital, allTime: data.totalPnl, startingThreshold: startCap })}

<div class="section-title">Today's Pivots — frozen before the open</div>
${p ? `<div class="pv-levels">
  <div class="pv-chip pv-r1"><div class="pv-k">R1 · CE trigger</div><b>${p.r1}</b></div>
  <div class="pv-chip pv-pp"><div class="pv-k">PP</div><b>${p.pp}</b></div>
  <div class="pv-chip pv-s1"><div class="pv-k">S1 · PE trigger</div><b>${p.s1}</b></div>
  <div class="pv-chip"><div class="pv-k">From</div><b style="font-size:0.9rem;">${p.from}</b></div>
  <div class="pv-chip"><div class="pv-k">Prev range</div><b style="font-size:0.9rem;">${p.range}pt</b></div>
</div>` : `<div class="pv-warn">⚠️ Pivot levels not available — no previous daily candle was returned, so R1/S1 cannot be computed and no trade can be taken today. Check the activity log for the reason.</div>`}

<div class="section-title">Entry Check</div>
<div id="ajax-decision" style="background:${dStyle.bg};border:1px solid ${dStyle.border};border-radius:12px;padding:14px 18px;margin-bottom:18px;">
  <div id="ajax-decision-head" style="font-size:0.68rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:${dStyle.color};margin-bottom:6px;">${dStyle.head}</div>
  <div id="ajax-decision-body" style="font-size:0.83rem;color:#c8d8f0;line-height:1.55;">${_escHtml(diag.reason) || "—"}</div>
</div>

${bbRsiStatGrid(statCards)}

${bbRsiCurrentBar({ bar: state.formingBar, resMin })}

<div id="ajax-position-section" style="margin-bottom:18px;">
${posHtml}
</div>

${process.env.CHART_ENABLED !== "false" ? `
<div style="margin-bottom:18px;">
  <div class="section-title">${SPOT_LABEL} ${resMin}-Min Chart — R1 / PP / S1 + SuperTrend</div>
  <div style="background:#0a0f1c;border:1px solid #1a2236;border-radius:12px;overflow:hidden;position:relative;height:400px;">
    <div id="nifty-chart" style="width:100%;height:100%;"></div>
    <div style="position:absolute;top:10px;left:12px;font-size:0.68rem;color:var(--muted-1,#8ba1c2);pointer-events:none;z-index:2;">
      <span style="color:#f87171;">── R1</span> &nbsp;<span style="color:#64748b;">── PP</span> &nbsp;<span style="color:#4ade80;">── S1</span> &nbsp;<span style="color:#a78bfa;">── SuperTrend</span> &nbsp;<span style="color:#38bdf8;">── Entry</span> &nbsp;<span style="color:#fbbf24;">── SL</span>
    </div>
  </div>
</div>

<div style="margin-bottom:18px;">
  <div class="section-title">RSI(${cfg.rsiPeriod}) — CE needs &gt; ${cfg.rsiCeMin}, PE needs &lt; ${cfg.rsiPeMax}</div>
  <div style="background:#0a0f1c;border:1px solid #1a2236;border-radius:12px;overflow:hidden;position:relative;height:150px;">
    <div id="rsi-chart" style="width:100%;height:100%;"></div>
    <div id="rsi-warmup" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:0 20px;font-size:0.78rem;color:#f59e0b;background:rgba(10,15,28,0.92);z-index:3;">
      RSI(${cfg.rsiPeriod}) needs ${cfg.rsiPeriod + 1} closed ${resMin}-min bars — ${diag.bars} so far${diag.readyAt ? `, first value at ${diag.readyAt} IST` : ""}
    </div>
  </div>
  ${optionChart.optionChartHtml('rps-opt-chart')}
</div>` : ""}

<div style="margin-bottom:18px;">
  <div class="section-title">Session Trades <span id="rps-trades-hint" style="color:var(--muted-1,#8ba1c2);font-weight:400;letter-spacing:0.5px;text-transform:none;margin-left:8px;">${state.sessionTrades.length} trades</span><a href="${ROUTE}/download/trades.jsonl" title="Download the full paper-trade log" style="float:right;font-weight:400;font-size:0.72rem;letter-spacing:0.5px;text-transform:none;color:#4a9cf5;text-decoration:none;">⬇ trades.jsonl</a></div>
  <div id="rps-trades-box" style="background:#0d1320;border:1px solid #1a2236;border-radius:12px;overflow:hidden;overflow-x:auto;"></div>
</div>

${bbRsiActivityLog({ logsJSON })}

</div><!-- /main-content -->
</div><!-- /app-shell -->

<script>${modalJS()}</script>
<script>
async function rpsHandleExit(btn) {
  var ok = await showConfirm({ icon:'🚪', title:'Exit position', message:'Exit the open ${TITLE} position now?', confirmText:'Exit', confirmClass:'modal-btn-danger' });
  if (!ok) return;
  var orig = btn.textContent;
  btn.disabled = true; btn.textContent = 'Exiting...';
  secretFetch('${ROUTE}/exit').then(function(r){
    if (!r) { btn.disabled = false; btn.textContent = orig; return; }
    location.reload();
  }).catch(function(){ location.reload(); });
}
</script>

<script>
(function(){
  if (typeof LightweightCharts === 'undefined') return;
  var container = document.getElementById('nifty-chart');
  var rsiBox    = document.getElementById('rsi-chart');
  if (!container || !rsiBox) return;
  var baseOpts = {
    layout:{ background:{type:'solid',color:'#0a0f1c'}, textColor:'#8ba1c2', fontSize:11, fontFamily:"'IBM Plex Mono', monospace" },
    grid:{ vertLines:{color:'#111827'}, horzLines:{color:'#111827'} },
    // Both panes must reserve the SAME price-scale width or their shared x-axis
    // is offset by however much '78.00' is narrower than '24,280.00'.
    rightPriceScale:{ borderColor:'#1a2236', minimumWidth:74 },
    timeScale:{ borderColor:'#1a2236', timeVisible:true, secondsVisible:false,
      tickMarkFormatter:function(t){ var d=new Date((t+19800)*1000); return ('0'+d.getUTCHours()).slice(-2)+':'+('0'+d.getUTCMinutes()).slice(-2); } },
  };
  var chart = LightweightCharts.createChart(container, Object.assign({ width: container.clientWidth, height: container.clientHeight }, baseOpts));
  var cs = chart.addCandlestickSeries({ upColor:'#10b981', downColor:'#ef4444', borderUpColor:'#10b981', borderDownColor:'#ef4444', wickUpColor:'#10b981', wickDownColor:'#ef4444' });
  var stS = chart.addLineSeries({ color:'#a78bfa', lineWidth:2, priceLineVisible:false, lastValueVisible:false, crosshairMarkerVisible:false });

  var rsiChart = LightweightCharts.createChart(rsiBox, Object.assign({ width: rsiBox.clientWidth, height: rsiBox.clientHeight }, baseOpts));
  var rsiS = rsiChart.addLineSeries({ color:'#38bdf8', lineWidth:2, priceLineVisible:false });
  var rsiGuides = [];

  // The two panes share one x-axis: scrolling one without the other turns the
  // RSI reading under a candle into a lie. Sync by TIME, not by logical index —
  // the RSI series starts rsiPeriod bars after the candles, so index 0 means a
  // different bar on each chart and an index sync slides them apart.
  // Sync stays OFF until RSI has at least one real value: a series that is all
  // whitespace has no range of its own, so syncing into it and letting it answer
  // back collapses the candle pane to a couple of bars.
  var syncing = false, rsiReady = false;
  function syncTo(target){
    return function(r){
      if (!r || syncing || !rsiReady) return;
      syncing = true;
      try { target.timeScale().setVisibleRange({ from: r.from, to: r.to }); } catch (_) {}
      syncing = false;
    };
  }
  chart.timeScale().subscribeVisibleTimeRangeChange(syncTo(rsiChart));
  rsiChart.timeScale().subscribeVisibleTimeRangeChange(syncTo(chart));

  var lines = [], guidesDone = false, fitted = false;
  async function fetchChart(){
    try {
      var r = await fetch('${ROUTE}/status/chart-data', { cache:'no-store' });
      var d = await r.json();
      if (d.error) return;
      cs.setData(d.candles || []);
      stS.setData(d.superTrend || []);
      rsiS.setData(d.rsi || []);
      if (d.markers) cs.setMarkers(d.markers.slice().sort(function(a,b){ return a.time-b.time; }));

      if (!fitted && d.candles && d.candles.length) { fitted = true; chart.timeScale().fitContent(); }

      // The first poll that carries real RSI values is when the panes can be
      // aligned; fitContent does not notify the subscriber, so push once here.
      if (!rsiReady && d.rsiPoints) {
        rsiReady = true;
        try {
          var vr = chart.timeScale().getVisibleRange();
          if (vr) rsiChart.timeScale().setVisibleRange(vr);
        } catch (_) {}
      }

      var warm = document.getElementById('rsi-warmup');
      if (warm) warm.style.display = d.rsiPoints ? 'none' : 'flex';

      if (!guidesDone && d.rsiPoints) {
        guidesDone = true;
        rsiGuides.push(rsiS.createPriceLine({ price:d.rsiCeMin, color:'#f87171', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'CE' }));
        rsiGuides.push(rsiS.createPriceLine({ price:d.rsiPeMax, color:'#4ade80', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'PE' }));
      }

      for (var i=0;i<lines.length;i++){ try{ cs.removePriceLine(lines[i]); }catch(_){} }
      lines = [];
      var mk = function(price, color, title){
        if (typeof price === 'number' && isFinite(price)) {
          lines.push(cs.createPriceLine({ price:price, color:color, lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:title }));
        }
      };
      mk(d.r1, '#f87171', 'R1');
      mk(d.pp, '#64748b', 'PP');
      mk(d.s1, '#4ade80', 'S1');
      mk(d.entryPrice, '#38bdf8', 'Entry');
    } catch (e) {}
  }
  fetchChart();
  if (${state.running}) setInterval(fetchChart, 5000);
  window.addEventListener('resize', function(){
    chart.applyOptions({ width: container.clientWidth });
    rsiChart.applyOptions({ width: rsiBox.clientWidth });
  });
  // The sidebar collapse resizes .main-content without firing a window resize,
  // so the canvas would keep its first-paint width until the next reload.
  if (window.ResizeObserver) {
    var shell = document.querySelector('.main-content');
    if (shell) new ResizeObserver(function(){
      chart.applyOptions({ width: container.clientWidth });
      rsiChart.applyOptions({ width: rsiBox.clientWidth });
    }).observe(shell);
  }
})();
</script>
${optionChart.optionChartScript({ dataUrl: ROUTE + '/status/chart-data', id: 'rps-opt-chart' })}

<script>
(function(){
  var INR = function(n){ return typeof n==='number' ? '₹'+n.toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—'; };
  var SIGNED = function(n){ return (n>=0?'+':'-') + '₹' + Math.abs(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}); };
  var PNL_COLOR = function(n){ return (n||0)>=0 ? '#10b981' : '#ef4444'; };
  var _hadPosition = ${pos ? "true" : "false"};
  var _tradeCount  = ${state.sessionTrades.length};
  var _logCount    = ${state.log.length};
  var _running     = ${state.running};
  var _startCap    = ${startCap};
  var _interval    = null;

  function setText(id, val){ var el=document.getElementById(id); if(el && el.textContent !== String(val)) el.textContent = String(val); }

  function renderTrades(trades){
    var box  = document.getElementById('rps-trades-box');
    var hint = document.getElementById('rps-trades-hint');
    if (hint) hint.textContent = trades.length + ' trade' + (trades.length===1?'':'s');
    if (!box) return;
    if (!trades.length) {
      box.style.cssText = 'background:#0d1320;border:1px solid #1a2236;border-radius:12px;padding:24px;text-align:center;color:var(--muted-1,#8ba1c2);font-size:0.82rem;';
      box.innerHTML = 'No trades yet';
      return;
    }
    box.style.cssText = 'background:#0d1320;border:1px solid #1a2236;border-radius:12px;overflow:hidden;overflow-x:auto;';
    var rows = trades.slice().reverse().map(function(t){
      var pc = t.pnl == null ? '#c8d8f0' : t.pnl >= 0 ? '#10b981' : '#ef4444';
      var sc = t.side === 'CE' ? '#10b981' : '#ef4444';
      return '<tr style="border-top:1px solid #1a2236;">' +
        '<td style="padding:8px 12px;font-size:0.7rem;color:#94a3b8;">' + (t.entryTime||'') + '</td>' +
        '<td style="padding:8px 12px;font-size:0.7rem;color:#94a3b8;">' + (t.exitTime||'') + '</td>' +
        '<td style="padding:8px 12px;color:' + sc + ';font-weight:800;">' + (t.side||'—') + '</td>' +
        '<td style="padding:8px 12px;">' + (t.optionStrike||'—') + '</td>' +
        '<td style="padding:8px 12px;">' + (t.signalRsi!=null?t.signalRsi:'—') + '</td>' +
        '<td style="padding:8px 12px;">' + (t.crossedLevel!=null?t.crossedLevel:'—') + '</td>' +
        '<td style="padding:8px 12px;font-weight:700;">' + (t.spotAtEntry!=null?t.spotAtEntry:'—') + '</td>' +
        '<td style="padding:8px 12px;font-weight:700;">' + (t.spotAtExit!=null?t.spotAtExit:'—') + '</td>' +
        '<td style="padding:8px 12px;color:#60a5fa;">' + (t.optionEntryLtp!=null?'₹'+t.optionEntryLtp:'—') + '</td>' +
        '<td style="padding:8px 12px;color:#60a5fa;">' + (t.optionExitLtp!=null?'₹'+t.optionExitLtp:'—') + '</td>' +
        '<td style="padding:8px 12px;font-weight:800;color:' + pc + ';">' + (t.pnl!=null?SIGNED(t.pnl):'—') + '</td>' +
        '<td style="padding:8px 12px;font-size:0.65rem;color:var(--muted-1,#8ba1c2);">' + (t.exitReason||'') + '</td>' +
      '</tr>';
    }).join('');
    box.innerHTML = '<table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:0.78rem;">' +
      '<thead><tr style="background:#0a0f1c;">' +
        ['Entry Time','Exit Time','Side','Strike','RSI','Crossed','E.Spot','X.Spot','E.Opt','X.Opt','PnL','Exit Reason'].map(function(h){
          return '<th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);white-space:nowrap;">'+h+'</th>';
        }).join('') +
      '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  async function fetchAndUpdate(){
    try {
      var r = await fetch('${ROUTE}/status/data', { cache:'no-store' });
      if (!r.ok) return;
      var d = await r.json();

      var pnlEl = document.getElementById('ajax-session-pnl');
      if (pnlEl) { pnlEl.textContent = SIGNED(d.sessionPnl||0); pnlEl.style.color = PNL_COLOR(d.sessionPnl); var card = pnlEl.closest('.sc'); if (card) card.style.borderTopColor = PNL_COLOR(d.sessionPnl); }
      setText('ajax-trade-count', d.tradesTaken || 0);
      setText('ajax-wl', (d.wins||0) + 'W · ' + (d.losses||0) + 'L');
      var liveEl = document.getElementById('ajax-live-pnl');
      if (liveEl) { if (d.livePnl != null) { liveEl.textContent = SIGNED(d.livePnl); liveEl.style.color = PNL_COLOR(d.livePnl); } else { liveEl.textContent = '—'; liveEl.style.color = '#c8d8f0'; } }
      setText('ajax-live-pnl-sub', d.position ? 'unrealised' : 'no open position');
      setText('ajax-rsi', d.rsi != null ? d.rsi : '—');
      var stEl = document.getElementById('ajax-st');
      if (stEl) { stEl.textContent = d.superTrend != null ? (d.superTrend + ' ' + (d.superTrendTrend === 1 ? '▲' : '▼')) : '—'; stEl.style.color = d.superTrendTrend === 1 ? '#10b981' : d.superTrendTrend === -1 ? '#ef4444' : '#c8d8f0'; }
      setText('ajax-wr', d.winRate != null ? d.winRate + '%' : '—');
      setText('ajax-wr-sub', 'best ' + (d.bestTrade==null?'—':Math.round(d.bestTrade)) + ' / worst ' + (d.worstTrade==null?'—':Math.round(d.worstTrade)));

      if (d.entryCheck) {
        var w = d.entryCheck;
        var wEl = document.getElementById('ajax-warmup');
        if (wEl) { wEl.textContent = w.bars + ' / ' + w.minBars; wEl.style.color = w.warmup ? '#f59e0b' : '#10b981'; }
        var wSub = document.getElementById('ajax-warmup-sub');
        if (wSub) { wSub.textContent = w.warmup ? (w.readyAt ? 'eligible from ' + w.readyAt : 'waiting for bars') : 'closed bars — ready'; wSub.style.color = w.warmup ? '#f59e0b' : '#10b981'; }
        var head = document.getElementById('ajax-decision-head');
        var body = document.getElementById('ajax-decision-body');
        var wrap = document.getElementById('ajax-decision');
        if (head && body && wrap) {
          var st = !d.running ? {c:'#8ba1c2',bg:'#0d1320',bd:'#1a2236',h:'Session stopped'}
                 : w.warmup ? {c:'#f59e0b',bg:'#1c1400',bd:'#78350f',h:'Warming up'}
                 : w.signal !== 'NONE' ? {c:'#10b981',bg:'#071a12',bd:'#134e35',h:(w.side||'') + ' setup'}
                 : {c:'#8ba1c2',bg:'#0d1320',bd:'#1a2236',h:'No setup'};
          head.textContent = st.h; head.style.color = st.c;
          body.textContent = w.reason || '—';
          wrap.style.background = st.bg; wrap.style.borderColor = st.bd;
        }
      }

      setText('ajax-tick-count', (d.tickCount || 0).toLocaleString());
      setText('ajax-last-tick', d.lastTickPrice ? INR(d.lastTickPrice) : '—');

      var capEl = document.getElementById('ajax-current-capital'); if (capEl) { capEl.textContent = INR(d.capital); capEl.style.color = d.capital >= _startCap ? '#10b981' : '#ef4444'; }
      var atpEl = document.getElementById('ajax-alltime-pnl'); if (atpEl) { atpEl.textContent = SIGNED(d.totalPnl||0); atpEl.style.color = PNL_COLOR(d.totalPnl); }

      if (d.currentBar) { ['open','high','low','close'].forEach(function(k){ var el = document.getElementById('ajax-bar-' + k); if (el) el.textContent = INR(d.currentBar[k]); }); }

      // Opening or closing a position rewrites a whole server-rendered block —
      // cheaper and less error-prone to reload than to rebuild it in the client.
      var hasPos = !!d.position;
      if (hasPos !== _hadPosition) { _hadPosition = hasPos; window.location.reload(); return; }
      if (d.position) {
        var p = d.position, cur = p.currentOptLtp;
        var move = cur != null ? (cur - p.optionEntryLtp) : null;
        var movePct = (cur != null && p.optionEntryLtp) ? (move / p.optionEntryLtp * 100) : null;
        var curEl = document.getElementById('ajax-opt-current-ltp'); if (curEl && cur != null) { curEl.textContent = '₹' + cur.toFixed(2); curEl.style.color = cur >= p.optionEntryLtp ? '#10b981' : '#ef4444'; }
        var movEl = document.getElementById('ajax-opt-move'); if (movEl && move != null) { movEl.textContent = (move >= 0 ? '▲ +' : '▼ ') + '₹' + Math.abs(move).toFixed(2); movEl.style.color = move >= 0 ? '#10b981' : '#ef4444'; }
        var pctEl = document.getElementById('ajax-opt-pct'); if (pctEl && movePct != null) { pctEl.textContent = (movePct >= 0 ? '+' : '') + movePct.toFixed(2) + '%'; pctEl.style.color = movePct >= 0 ? '#10b981' : '#ef4444'; }
        var oPnl = document.getElementById('ajax-opt-pnl'); if (oPnl && d.livePnl != null) { oPnl.textContent = SIGNED(d.livePnl); oPnl.style.color = PNL_COLOR(d.livePnl); }
        var ltpEl = document.getElementById('ajax-nifty-ltp'); if (ltpEl && d.lastTickPrice != null) ltpEl.textContent = INR(d.lastTickPrice);
        var movSub = document.getElementById('ajax-nifty-move');
        if (movSub && d.lastTickPrice != null && p.entrySpot) { var sm = (d.lastTickPrice - p.entrySpot) * (p.side === 'CE' ? 1 : -1); movSub.textContent = (sm >= 0 ? '▲' : '▼') + ' ' + Math.abs(sm).toFixed(1) + ' pts'; movSub.style.color = sm >= 0 ? '#10b981' : '#ef4444'; }
        var pkEl = document.getElementById('ajax-peak-prem'); if (pkEl && p.peakPremium != null) pkEl.textContent = '₹' + p.peakPremium.toFixed(2);
      }

      if ((d.sessionTrades || []).length !== _tradeCount) { _tradeCount = (d.sessionTrades || []).length; renderTrades(d.sessionTrades || []); }
      if ((d.log || []).length !== _logCount) { _logCount = (d.log || []).length; LOG_ALL.length = 0; (d.log || []).slice().reverse().forEach(function(l){ LOG_ALL.push(l); }); if (typeof logFilter === 'function') logFilter(); }
      if (_running && !d.running) { _running = false; if (_interval) { clearInterval(_interval); _interval = null; } setTimeout(function(){ window.location.reload(); }, 1500); }
    } catch (e) { console.warn('[${OWNER}] refresh:', e.message); }
  }

  renderTrades(${tradesJSON});
  if (${state.running}) { _interval = setInterval(fetchAndUpdate, 2000); fetchAndUpdate(); }
  document.addEventListener('visibilitychange', function(){ if (document.visibilityState === 'visible' && ${state.running}) { fetchAndUpdate(); if (!_interval) _interval = setInterval(fetchAndUpdate, 2000); } });
  window.addEventListener('focus', function(){ if (${state.running}) fetchAndUpdate(); });
})();
</script>
</body></html>`);
});

// ── History + exports ────────────────────────────────────────────────────────
router.get("/history", (req, res) => {
  const data = loadData();
  // renderHistoryPage's contract is routePrefix/sidebarKey/sessions/startCap —
  // passing any other key names renders a titleless page with zero sessions.
  res.send(renderHistoryPage({
    routePrefix: ROUTE,
    sidebarKey: rt.historySidebarKey,
    pageTitle: `🎯 ${TITLE} Paper Trade History`,
    pageDocTitle: `${TITLE} Paper — History`,
    modalLabel: `${TITLE} Paper`,
    sessions: data.sessions || [],
    capital: data.capital,
    totalPnl: data.totalPnl,
    startCap: _startCap(),
    emptyLabel: `Start ${TITLE} paper trading to record your first session.`,
  }));
});

// The History page pages this itself: it expects { rows, total, page, ... } where
// each row is { date, skipsSize, tradesSize }. dailyFilesPaginate takes the ROWS
// and the query — handing it the mode key returns an empty list every time.
router.get("/download/daily-files", (req, res) => {
  try {
    const skips  = skipLogger.listDates(MODE);
    const trades = tradeLogger.listDailyDates(MODE);
    const byDate = new Map();
    for (const s of skips) byDate.set(s.date, { date: s.date, skipsSize: s.size, tradesSize: 0 });
    for (const t of trades) {
      const row = byDate.get(t.date) || { date: t.date, skipsSize: 0, tradesSize: 0 };
      row.tradesSize = t.size;
      byDate.set(t.date, row);
    }
    const rows = Array.from(byDate.values()).sort((a, b) => b.date.localeCompare(a.date));
    res.json(dailyFilesPaginate(rows, req.query));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/download/skips-all", (req, res) => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${MODE}_paper_skips_all_${today}.txt"`);
  const dates = skipLogger.listDates(MODE).map(d => d.date).sort();
  let body = "";
  for (const d of dates) {
    try {
      const f = skipLogger.filePathFor(MODE, d);
      if (fs.existsSync(f)) body += fs.readFileSync(f, "utf8");
    } catch (_) {}
  }
  res.send(body);
});

router.get("/download/skips/:date", (req, res) => {
  try {
    const rows = skipLogger.readDailySkips(MODE, req.params.date);
    if (!rows || !rows.length) return res.status(404).json({ error: "No skips for that date" });
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Content-Disposition", `attachment; filename="${MODE}_skips_${req.params.date}.jsonl"`);
    res.send(rows.map(o => JSON.stringify(o)).join("\n"));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/download/trades/:date", (req, res) => {
  try {
    const rows = tradeLogger.readDailyTrades(MODE, req.params.date);
    if (!rows || !rows.length) return res.status(404).json({ error: "No trades for that date" });
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Content-Disposition", `attachment; filename="${MODE}_trades_${req.params.date}.jsonl"`);
    res.send(rows.map(o => JSON.stringify(o)).join("\n"));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const _RPS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Served as raw JSONL, not as a JSON array: the History page reads these with
// response.text() and pastes the lines straight into the copy buffer.
router.get("/view/skips/:date", (req, res) => {
  const date = req.params.date;
  if (!_RPS_DATE_RE.test(date)) return res.status(400).send("bad date");
  const f = skipLogger.filePathFor(MODE, date);
  if (!fs.existsSync(f)) return res.status(404).send("not found");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", "inline");
  res.sendFile(f);
});

router.get("/view/trades/:date", (req, res) => {
  const date = req.params.date;
  if (!_RPS_DATE_RE.test(date)) return res.status(400).send("bad date");
  const f = tradeLogger.dailyFilePathFor(MODE, date);
  if (!fs.existsSync(f)) return res.status(404).send("not found");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", "inline");
  res.sendFile(f);
});

router.delete("/session/:index", (req, res) => {
  if (state.running) return res.status(400).json({ success: false, error: "Stop the session first." });
  try {
    const data = loadData();
    const idx = parseInt(req.params.index, 10);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (data.sessions || []).length) {
      return res.status(400).json({ success: false, error: "Bad session index" });
    }
    const removed = data.sessions.splice(idx, 1)[0];
    data.totalPnl = parseFloat((data.sessions.reduce((s, x) => s + (x.pnl || 0), 0)).toFixed(2));
    data.capital  = parseFloat((_startCap() + data.totalPnl).toFixed(2));
    saveData(data);
    res.json({ success: true, removed: removed ? (removed.trades || []).length : 0 });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post("/restore-session/:date", (req, res) => {
  if (state.running) return res.status(400).json({ success: false, error: "Stop the session first." });
  try {
    const date = req.params.date;
    const rows = tradeLogger.readDailyTrades(MODE, date).filter(t => t && !t.type);
    if (!rows.length) return res.status(404).json({ success: false, error: "No trades in that day file" });
    const data = loadData();
    const keyOf = (t) => String(t.entryBarTime || t.entryTime || `${t.symbol}@${t.entryPrice}@${t.entryTime}`);
    const seen = new Set();
    for (const s of (data.sessions || [])) for (const t of (s.trades || [])) seen.add(keyOf(t));
    const missing = rows.filter(t => !seen.has(keyOf(t)));
    if (!missing.length) return res.json({ success: true, restored: 0, message: "Already present" });
    const pnl = parseFloat(missing.reduce((s, t) => s + (Number(t.pnl) || 0), 0).toFixed(2));
    data.sessions.push({ date, strategy: rsiPivotStrategy.NAME, pnl, trades: missing, restored: true });
    data.totalPnl = parseFloat((data.sessions.reduce((s, x) => s + (x.pnl || 0), 0)).toFixed(2));
    data.capital  = parseFloat((_startCap() + data.totalPnl).toFixed(2));
    saveData(data);
    // Today's restored trades are the ones a restart rehydrated as unsaved — now in totalPnl.
    if (date === tradeLogger.istDateString(Date.now())) state._unsaved = false;
    capitalPool.sessionSaved(MODE);   // drop the pool's file-P&L memo now
    res.json({ success: true, restored: missing.length, pnl });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get("/reset", (req, res) => {
  if (state.running) return res.status(400).json({ success: false, error: `Stop ${rt.tag} paper trading first before resetting.` });
  const init = { capital: _startCap(), totalPnl: 0, sessions: [] };
  saveData(init);
  require("../utils/paperReset").clearTodayFiles(MODE); // else restart rehydrates today's session
  state = _freshState();
  capitalPool.sessionSaved(MODE);
  res.json({ success: true, message: `${rt.tag} paper trade history cleared. Capital reset to ₹${init.capital.toLocaleString("en-IN")}` });
});

router.get("/download/trades.jsonl", (req, res) => {
  try {
    const data = loadData();
    const rows = [];
    for (const s of (data.sessions || [])) for (const t of (s.trades || [])) rows.push(t);
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Content-Disposition", `attachment; filename="${MODE}_paper_trades.jsonl"`);
    res.send(rows.map(o => JSON.stringify(aiExport.shapeTrade ? aiExport.shapeTrade(o) : o)).join("\n"));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function _errorPage(title, message, backHref, backLabel) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>${faviconLink()}<style>${sidebarCSS()}${bbRsiStyleCSS()}
.err{max-width:560px;margin:60px auto;background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:28px;text-align:center}
.err h1{margin:0 0 12px;font-size:20px;color:#f87171}.err p{color:#94a3b8;line-height:1.6}
.err a{display:inline-block;margin-top:18px;background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none}
</style></head><body><div class="err"><h1>${title}</h1><p>${message}</p>
<a href="${backHref}">${backLabel}</a></div></body></html>`;
}

// Exported for app.js's graceful shutdown, which looks up `stopSession` by that
// exact name on the router object and awaits it.
router.stopSession = stopSession;
router.pairRuntime = rt;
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
function forMarket(marketKey) { return forPairInstance(pairs.get("rsiPivotSt", marketKey)); }

const home = forMarket("NIFTY");
home.create    = create;
home.forMarket = forMarket;
home.forPair   = forPairInstance;
module.exports = home;
