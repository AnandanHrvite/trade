/**
 * BB_RSI PAPER TRADE — /bb_rsi-paper
 * ─────────────────────────────────────────────────────────────────────────────
 * Uses LIVE market data (Fyers WebSocket) but SIMULATES orders locally.
 * Runs on 3/5-min candles with the bb_rsi BB mean-reversion + RSI strategy.
 * Can run IN PARALLEL with /trade (live) or /ema_rsi_st-paper (paper).
 *
 * Routes:
 *   GET /bb_rsi-paper/start   → Start bb_rsi paper trading
 *   GET /bb_rsi-paper/stop    → Stop session
 *   GET /bb_rsi-paper/status  → Live status page
 *   GET /bb_rsi-paper/exit    → Manual exit current position
 * ─────────────────────────────────────────────────────────────────────────────
 */

const express = require("express");
const { trackPath, pathFields } = require("../utils/tradePath");
const fs      = require("fs");
const path    = require("path");
const bbRsiStrategy = require("../strategies/bb_rsi");
const { BollingerBands, RSI, ADX } = require("technicalindicators");
const instrumentConfig = require("../config/instrument");
const { getSymbol, getLotQty, validateAndGetOptionSymbol } = instrumentConfig;
const sharedSocketState = require("../utils/sharedSocketState");
const socketManager = require("../utils/socketManager");
const tickRecorder  = require("../utils/tickRecorder");
const optionFeed    = require("../utils/optionFeed");
const { verifyFyersToken } = require("../services/marketData");
const { buildSidebar, sidebarCSS, modalCSS, modalJS, errorPage, tableEnhancerCSS, tableEnhancerJS } = require("../utils/sharedNav");
const { dailyFilesPaginate, renderHistoryPage } = require("../utils/paperHistoryUI");
const { isTradingAllowed } = require("../services/marketData");
const { istDayFromAny, istIsoFromAny, reverseSlice, formatISTTimestamp, fmtISTDateTime, getISTMinutes: _getISTMinutesReal, getBucketStart: _getBucketStartRaw, isPreMarketBucket, parseOptionDetails, parseTimeToMinutes } = require("../utils/tradeUtils");
const vixFilter = require("../services/vixFilter");
const { checkLiveVix, fetchLiveVix, getCachedVix, resetCache: resetVixCache } = vixFilter;
const oiFilter = require("../services/oiFilter");
const tradeLogger = require("../utils/tradeLogger");
const chartBackfill = require("../utils/chartBackfill");
const aiExport    = require("../utils/aiExport");
const fyers = require("../config/fyers");
const { notifyEntry, notifyExit, notifyStarted, notifySignal, notifyDayReport, sendTelegram, canSend, isConfigured } = require("../utils/notify");
const { getCharges } = require("../utils/charges");
const tradeGuards = require("../utils/tradeGuards");
const { logNearMiss } = require("../utils/nearMissLog");
const skipLogger = require("../utils/skipLogger");
const capitalPool = require("../utils/capitalPool");
const optionChart  = require("../utils/optionChart");
const confirmCandle = require("../utils/confirmCandle");
const tickSimulator = require("../services/tickSimulator");
const pairs         = require("../config/pairs");
const pairRuntime   = require("../utils/pairRuntime");
const tradeJournal  = require("../utils/tradeJournal");

// ═══════════════════════════════════════════════════════════════════════════════
// BUILDER — one paper engine per (strategy, market) pair.
// create(pair) returns an Express router holding ALL of that pair's state; the
// module's default export is the NIFTY instance (/bb_rsi-paper, the same files,
// keys and logs as before). Every per-market fact — spot, option symbol
// build/parse, strike grid, lot, expiry, futures, session hours, fills, slots,
// files — comes from utils/pairRuntime.js; the rules below never branch on the
// market. A pair's own keys (<PAIR>_BB_RSI_*) inherit NIFTY's BB_RSI_* when unset.
// ═══════════════════════════════════════════════════════════════════════════════
function create(pair) {
const rt     = pairRuntime.forPair(pair);
// Guards for THIS run: the strategy's own Common Rules on NIFTY when its toggle is ON, else the common set.
const tradeGuards = rt.guards();
const router = express.Router();
const MODE   = rt.modeKey;                // "bb_rsi" on NIFTY — logger / capital / skip key
const PREFIX = rt.envPrefix;              // "BB_RSI" on NIFTY — this pair's env prefix
const ROUTE  = rt.paperPath;              // "/bb_rsi-paper" on NIFTY
const OWNER  = rt.ownerId;                // "bb_rsi-paper" on NIFTY — option-feed owner + recorder tag
const TAG    = `[${rt.tag}-PAPER]`;       // "[BB_RSI-PAPER]" on NIFTY
const NOTIFY_MODE = rt.notifyMode;        // "BB_RSI-PAPER" on NIFTY
const TITLE  = rt.home ? "BB_RSI" : rt.title;
const SPOT_LABEL = rt.spotLabel;          // "NIFTY" on NIFTY
// Socket fan-out id: NIFTY keeps its historic "BB_RSI_PAPER"; a pair uses its owner id.
const CALLBACK_ID = rt.home ? "BB_RSI_PAPER" : OWNER;
// The engine's prefix: undefined on the home pair, so every engine call there is
// exactly the call it always was.
const ENG_PREFIX = rt.home ? undefined : PREFIX;
const ENG = (o) => (rt.home ? o : Object.assign({ prefix: PREFIX }, o || {}));
const _env = (k) => pairs.envGet(k);
// Spot symbol the candles are built from — resolved at /start (MCX: the series' future).
let _spotSym = null;
const SPOT = () => _spotSym || rt.spotSymbol();
// Contract size of one lot on this market (the status page's "N lot" label).
const _lotUnit = () => (rt.isMcx ? rt.market().lotSize : (rt.U() && rt.U().lotSize)) || 1;
// Charges: another market adds its exchange (BSE for SENSEX); NIFTY's call is unchanged.
const _charges = (o) => getCharges(rt.home ? o : Object.assign({}, o, { exchange: rt.isMcx ? "MCX" : rt.U().exchange }));
// Option contract for a signal: NIFTY keeps its own call exactly; another market
// resolves through pairRuntime (its exchange, grid, expiry cadence, futures).
const _resolveEntrySymbol = async (spot, side) => {
  if (!rt.home) return rt.resolveEntrySymbol(spot, side);
  return (rt.instrumentName() === "NIFTY_FUTURES")
    ? { symbol: await getSymbol(side), strike: null, expiry: null, invalid: false }
    : await validateAndGetOptionSymbol(spot, side);
};
// Other markets parse with pairRuntime; NIFTY keeps tradeUtils' parser.
const _parseOption = (symbol) => (rt.home ? parseOptionDetails(symbol) : rt.parseOptionSymbol(symbol));
// Pre-open bars are skipped (NSE/BSE: before 09:15); MCX opens at 09:00.
const _isPreMarket = (bucketMs) => {
  if (!rt.isMcx) return isPreMarketBucket(bucketMs);
  return Math.floor((Math.floor(bucketMs / 1000) + 19800) / 60) % 1440 < rt.sessionOpenMin();
};
// VIX gate: another market reads its own <PAIR>_VIX_ENABLED / _VIX_MAX_ENTRY /
// _VIX_STRONG_ONLY (Settings → that market), else NIFTY's BB_RSI_VIX_*. vixFilter
// reads the BB_RSI_* names, so the pair's values are handed to it through scopedEnv —
// the same mapping the /backtest page applies. NIFTY's calls are unchanged.
const _VIX_KEYS = ["VIX_ENABLED", "VIX_MAX_ENTRY", "VIX_STRONG_ONLY"];
const _vixScoped = (fn) => {
  if (rt.home) return fn();
  const o = {};
  for (const k of _VIX_KEYS) { const v = _env(`${PREFIX}_${k}`); o[`BB_RSI_${k}`] = v === undefined ? null : v; }
  return require("../utils/scopedEnv").run(o, fn);
};
const _vixOn = () => _vixScoped(() => process.env.BB_RSI_VIX_ENABLED === "true");
rt.registerCapital();

// ── Module-level config (re-read at /start so Settings UI / replay env overrides take effect) ──
// Declared with `let` so _refreshConfig() can update them. Without this, the
// replay engine's _applySettingsOverride() and the Settings UI's mid-session
// process.env mutations would never reach the running strategy code.
let BB_RSI_RES;
let _STOP_MINS;
let _ENTRY_STOP_MINS;
let _BB_RSI_START_MINS;
function _refreshConfig() {
  BB_RSI_RES                    = bbRsiStrategy.resolutionMin(ENG_PREFIX);
  _STOP_MINS                   = parseTimeToMinutes(process.env.TRADE_STOP_TIME, "15:30");
  _ENTRY_STOP_MINS             = parseTimeToMinutes(_env(`${PREFIX}_ENTRY_END`), "14:30");
  _BB_RSI_START_MINS            = parseTimeToMinutes(_env(`${PREFIX}_ENTRY_START`), "09:21");
  // MCX runs its own session (09:00–23:30): TRADE_STOP_TIME is an NSE hour.
  if (rt.isMcx) _STOP_MINS = rt.stopMins();
}
_refreshConfig();

// ── Previous day OHLC (reference, fetched on session start) ─────────────────
let _prevDayOHLC     = null;  // { high, low, close }
let _prevPrevDayOHLC = null;  // prev-prev day reference

function getISTMinutes() {
  if (state._simMode) return _BB_RSI_START_MINS + 5; // always "in market hours" during simulation
  return _getISTMinutesReal();
}

// ── Persistence ──────────────────────────────────────────────────────────────
const _HOME    = require("os").homedir();
const DATA_DIR = path.join(_HOME, "trading-data");
const SP_FILE  = path.join(DATA_DIR, rt.tradesFile);

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

// In-memory cache — avoids re-reading + JSON.parse of the growing trades file
// on every 2s status poll and 4s Real-Time-monitor fan-out. Write-through:
// refreshed in saveBbRsiData() (the only writer; /reset also routes through it).
// Mirrors the pattern already used by emaRsiStPaper/orbPaper.
let _bbRsiDataCache = null;

function loadBbRsiData() {
  if (_bbRsiDataCache) return _bbRsiDataCache;
  ensureDir();
  if (!fs.existsSync(SP_FILE)) {
    const initial = { capital: 100000, totalPnl: 0, sessions: [] };
    fs.writeFileSync(SP_FILE, JSON.stringify(initial, null, 2));
    _bbRsiDataCache = initial;
    return initial;
  }
  try { _bbRsiDataCache = JSON.parse(fs.readFileSync(SP_FILE, "utf-8")); }
  catch (_) { _bbRsiDataCache = { capital: 100000, totalPnl: 0, sessions: [] }; }
  return _bbRsiDataCache;
}

function saveBbRsiData(data) {
  ensureDir();
  const tmp = SP_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, SP_FILE);
  _bbRsiDataCache = data;
}

// ── State ────────────────────────────────────────────────────────────────────
let state = {
  running:        false,
  position:       null,
  candles:        [],
  currentBar:     null,
  barStartTime:   null,
  log:            [],
  sessionTrades:  [],
  sessionStart:   null,
  sessionPnl:     0,
  // True when sessionTrades were restored from a PREVIOUS day’s saved session by the
  // restart fallback in rehydrateSessionFromJsonl() — they are not today’s trades.
  // Exposed as `staleSession` so the shared monitors don’t report a week-old session
  // as today’s P&L. A fresh session start clears it.
  _staleSession:  false,
  // True once sessionPnl is inside bb_rsi_paper_trades.json totalPnl (saved by stopSession,
  // restored from History, or rehydrated from a saved session) — the capital pool
  // must then stop adding it on top. Cleared by /start.
  _pnlSaved:      false,
  tickCount:      0,
  lastTickTime:   null,
  lastTickPrice:  null,
  optionLtp:      null,
  optionLtpUpdatedAt: null,
  optionSymbol:   null,
  optionChart:    null,
  // Confirmation candle (cross & close): armed signal awaiting next-candle cross.
  // { side, triggerLevel, armedBarTime, result } | null.
  _armedSignal:   null,
  _entryInFlight: false, // true while a confirmation entry is resolving (prevents double-fire)
  _simMode:       false,
  _simScenario:   null,
  // Sticky "this session came from /simulate" marker. onSimDone() clears _simMode
  // when the scenario finishes, so a later Stop looked like a real session and saved
  // the synthetic P&L into paper history. Set in resetSimState(), cleared by /start.
  _simSession:    false,
};

// ── Crash/restart recovery: rehydrate the in-memory session from today's JSONL ──
// A push/PM2 restart wipes state.sessionTrades — it's only flushed to the persisted
// sessions[] on Stop. The per-trade JSONL (appendTradeLog) survives, so on boot we
// re-load today's trades that aren't already in a saved (stopped) session. This
// restores the Session Trades table + chart markers that otherwise vanish after a
// restart. In-memory only — it does NOT re-save into sessions[] (Stop still does that).
function rehydrateSessionFromJsonl() {
  try {
    const data = loadBbRsiData();
    const keyOf = (t) => String(t.entryBarTime || t.entryTime || `${t.symbol}@${t.entryPrice}@${t.entryTime}`);

    // 1. Today's running-session trades not yet saved to sessions[] (the in-memory
    //    session a restart would wipe). Day files interleave settings_snapshot/meta
    //    lines with trades — keep only real trade records.
    const today = tradeLogger.istDateString(Date.now());
    const all = tradeLogger.readDailyTrades(MODE, today)
      .filter(t => t && !t.type && (t.side || t.entryTime || t.entryBarTime || t.symbol));
    const seen = new Set();
    for (const s of (data.sessions || [])) {
      for (const t of (s.trades || [])) seen.add(keyOf(t));
    }
    let trades = all.filter(t => !seen.has(keyOf(t)));
    let source = "today's live session";
    let stale  = false;

    // 2. Nothing live today → show the most recent saved session so the screen
    //    isn't blank after a restart. Read-only; Start Paper resets it.
    if (!trades.length) {
      const saved = (data.sessions || []).filter(s => Array.isArray(s.trades) && s.trades.length);
      if (saved.length) {
        const last = saved.reduce((a, b) => (istDayFromAny(b.date) > istDayFromAny(a.date) ? b : a));
        trades = last.trades;
        source = `last session (${last.date || "?"})`;
        // Stale only when today's day-file has no trades at all — then what we just
        // restored really is a previous day. If today HAS trades and step 1 filtered
        // them all out, they are already in a saved session, so the session restored
        // here is today's own stopped session and its P&L is genuinely today's.
        stale  = all.length === 0;
      }
    }
    if (!trades.length) return;

    state._pnlSaved     = true;   // rehydrated trades are not counted: they may have been deleted from History, and the pool must not resurrect them
    state._staleSession = stale;
    state.sessionTrades = trades;
    state.sessionPnl = parseFloat(trades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0).toFixed(2));
    state._wins   = trades.filter(t => Number(t.pnl) > 0).length;
    state._losses = trades.filter(t => Number(t.pnl) < 0).length;
    if (!state.sessionStart) state.sessionStart = istIsoFromAny(trades[0].entryTime || trades[0].loggedAt);
    console.log(`♻️ ${TAG} Restart recovery — loaded ${trades.length} trade(s) from ${source} (PnL ₹${state.sessionPnl})`);
  } catch (err) {
    console.warn(`${TAG} session rehydrate failed: ${err.message}`);
  }
}
rehydrateSessionFromJsonl();

// Capital pool: realized P&L = file totalPnl + this session's closed trades not yet
// saved there (rehydrated above after a restart). Sim sessions never reach the file.
capitalPool.trackSession(MODE, () =>
  (state._simMode || state._simSession || state._pnlSaved) ? 0 : (Number(state.sessionPnl) || 0));
// A previous day's session may only stay on screen while the market is shut.
require("../utils/staleSessionGate").clearStaleSessionOnTradingDay(() => state, TAG);

// ── Simulation mode time override ───────────────────────────────────────────
// In sim mode, simulated clock advances with each tick so market-hour checks pass
let _simClockMs = 0; // simulated Date.now() in ms

function simNow() {
  return state._simMode ? _simClockMs : Date.now();
}

function istNow() { return formatISTTimestamp(simNow()); }

function log(msg) {
  const entry = `[${istNow()}] ${msg}`;
  console.log(entry);
  state.log.push(entry);
  if (state.log.length > 2500) state.log.splice(0, state.log.length - 2000);
}

function getBucketStart(unixMs) { return _getBucketStartRaw(unixMs, BB_RSI_RES); }

// _BB_RSI_START_MINS declared and populated by _refreshConfig() above

function isMarketHours() {
  const total = getISTMinutes();
  return total >= _BB_RSI_START_MINS && total < _ENTRY_STOP_MINS;
}

function isStartAllowed() {
  return getISTMinutes() < _STOP_MINS;
}

// ── Option LTP polling ──────────────────────────────────────────────────────
let _optionPollTimer = null;
// Poll generation: bumped by every stopOptionPolling(). Each poll chain captures
// the value it started under; a reply or loop from an older generation (exit +
// re-entry on the SAME strike while it was in flight) is dropped, since the
// symbol check alone cannot tell the two positions apart.
let _optionPollGen = 0;
let _rateLimitBackoff = 0; // 0 = normal 500ms; >0 triggers 2s wait & warn-once

async function fetchOptionLtp(symbol) {
  try {
    const response = await require("../services/marketData").getQuotes([symbol]);
    if (response.s === "ok" && response.d && response.d.length > 0) {
      const v = response.d[0].v || response.d[0];
      const ltp = v.lp || v.ltp || v.last_price || v.last_traded_price || v.close_price;
      if (ltp && ltp > 0) {
        if (_rateLimitBackoff > 0) {
          log(`✅ ${TAG} Rate limit cleared — polling resumed`);
          _rateLimitBackoff = 0;
        }
        const _ltp = parseFloat(ltp);
        try { tickRecorder.recordOptionLtp(symbol, _ltp, OWNER); } catch (_) {}
        // Non-NIFTY markets fill at the quote (pairRuntime.fillAtQuote): keep the
        // latest bid/ask of the held contract. NIFTY never reads it.
        if (!rt.home) {
          const _b = Number(v.bid || v.bid_price || 0), _a = Number(v.ask || v.ask_price || 0);
          if (_b > 0 && _a > 0 && state.optionSymbol === symbol) state.optionQuote = { symbol, bid: _b, ask: _a, ltp: _ltp, at: Date.now() };
        }
        return _ltp;
      }
      log(`⚠️ ${TAG} fetchOptionLtp no LTP in response for ${symbol}: ${JSON.stringify(v).slice(0, 200)}`);
    } else {
      log(`⚠️ ${TAG} fetchOptionLtp bad response for ${symbol}: s=${response?.s}, d.length=${response?.d?.length}`);
    }
  } catch (err) {
    const msg = err.message || "";
    if (/limit|throttle|429/i.test(msg)) {
      if (_rateLimitBackoff === 0) {
        log(`⚠️ ${TAG} Rate limit hit — backing off to 2s polls; P&L falls back to spot-proxy if stale`);
      }
      _rateLimitBackoff = Math.min(_rateLimitBackoff + 1, 10);
    } else {
      log(`⚠️ ${TAG} fetchOptionLtp error for ${symbol}: ${msg}`);
    }
  }
  return null;
}

const OPTION_FEED_OWNER = OWNER;

/**
 * Single place the option premium enters state, whichever source produced it.
 * `at` is when the price was OBSERVED, not when it was applied — a staleness
 * guard reading optionLtpUpdatedAt must not be told a 2s-old tick is current.
 * A null/zero ltp is a no-op, so a failed REST poll leaves the last good price
 * standing exactly as before.
 */
function _applyOptionLtp(symbol, ltp, at) {
  // Ownership check: a reply for a contract we no longer hold (exit + re-entry on
  // another strike while it was in flight) must not be stamped as the NEW
  // position's entry premium. Publish only while we still own `symbol`.
  if (!(ltp > 0) || !state.position || state.optionSymbol !== symbol) return;
  state.optionLtp = ltp;
  state.optionLtpUpdatedAt = at || Date.now();
  state.position.optionCurrentLtp = ltp;
  // Premium bars for the option chart (display only — never read by the engine).
  state.optionChart = optionChart.pushLtp(state.optionChart, state.optionSymbol, ltp, at);
  if (!state.position.optionEntryLtp) {
    state.position.optionEntryLtp = ltp;
    // Real premium known — replace the estimate blocked at entry.
    capitalPool.updateBlock(MODE, (state.position.qty || 0) * ltp, { sim: (state._simMode || state._simSession) });
    log(`📌 ${TAG} Option entry LTP: ₹${ltp}`);
  }
}

function startOptionPolling(symbol) {
  stopOptionPolling();
  const gen = _optionPollGen;
  // Stream the held contract on the shared Fyers websocket. Ticks push straight
  // into state, so the premium a stop-loss reads is current instead of up to one
  // poll interval old. The REST poll below stays as the fallback and is what
  // renews the lease — stop polling and the subscription lapses on its own.
  const _onStreamed = (ltp, at) => {
    if (gen === _optionPollGen && state.position && state.optionSymbol === symbol) _applyOptionLtp(symbol, ltp, at);
  };
  optionFeed.track(OPTION_FEED_OWNER, symbol, _onStreamed);
  function scheduleNext() {
    if (!_optionPollTimer) return;
    const delay = _rateLimitBackoff > 0 ? 2000 : 500;
    _optionPollTimer = setTimeout(async () => {
      // A throw here used to end the loop silently — the premium the exits
      // read would freeze. Log it and keep polling the same contract.
      try {
        if (gen !== _optionPollGen) return; // stale chain — a newer one owns the timer
        if (!state.position || !state.optionSymbol) { stopOptionPolling(); return; }
        // Stale loop for a previous contract — a newer startOptionPolling owns the
        // timer and feed lease now, so just die without touching either.
        if (state.optionSymbol !== symbol) return;
        optionFeed.track(OPTION_FEED_OWNER, symbol, _onStreamed);
        const streamed = optionFeed.getFresh(symbol);
        // A fill-at-quote pair also needs a fresh bid/ask for its exit, which the
        // stream does not carry — so it keeps one REST quote at most ~5 s old.
        const _q = state.optionQuote;
        const _needQuote = !rt.home && rt.fillAtQuote() && !(_q && _q.symbol === symbol && Date.now() - _q.at <= 5000);
        if (streamed && !_needQuote) _applyOptionLtp(symbol, streamed.ltp, streamed.at);
        else {
          const _ltp = await fetchOptionLtp(symbol);
          if (gen !== _optionPollGen) return; // position changed while in flight
          if (!_ltp && streamed) _applyOptionLtp(symbol, streamed.ltp, streamed.at);
          else _applyOptionLtp(symbol, _ltp, Date.now());
        }
        if (gen !== _optionPollGen || state.optionSymbol !== symbol) return; // contract changed while in flight
        scheduleNext();
      } catch (err) {
        require("../utils/throttledLog").throttledError(`${__filename}:optpoll`, `⚠️ [PAPER] Option poll error: ${err.message} — polling continues`);
        if (gen === _optionPollGen && state.optionSymbol === symbol) scheduleNext();
      }
    }, delay);
  }
  // The first price still comes over REST: the subscription has only just been
  // placed, so the stream has nothing yet and entry must not wait for a tick.
  fetchOptionLtp(symbol).then(ltp => {
    if (gen !== _optionPollGen) return; // position changed while in flight
    _applyOptionLtp(symbol, ltp, Date.now());
    if (state.optionSymbol !== symbol) return; // contract changed while in flight
    scheduleNext();
  }).catch(err => {
    log(`⚠️ [PAPER] Initial option poll error: ${err.message}`);
    if (gen === _optionPollGen && state.optionSymbol === symbol) scheduleNext();
  });
  _optionPollTimer = true;
}

function stopOptionPolling() {
  if (_optionPollTimer && _optionPollTimer !== true) clearTimeout(_optionPollTimer);
  _optionPollTimer = null;
  _optionPollGen++;
  try { optionFeed.release(OPTION_FEED_OWNER); } catch (_) {}
}

// parseOptionDetails imported from tradeUtils

// ── Simulated Buy/Sell ──────────────────────────────────────────────────────

// Bumped synchronously by /start and every simulation reset. An async entry path
// captures it before its first await and re-checks it right before simulateBuy:
// a /stop (or stop + restart) during the symbol/quote await would otherwise open a
// position + capital block on a dead session that nothing can exit. _sessionId is
// not usable for this — /start assigns it only after its history pre-load await.
let _entryGen = 0;

function simulateBuy(symbol, side, qty, price, reason, spotAtEntry, entryMeta = {}) {
  if (state.position) return;

  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES). Manual
  // entries are the user's own call and bypass it. Logged once per cooldown.
  if (!/^Manual /.test(reason) && state._reentryBlockUntil > simNow()) {
    if (state._reentryBlockLogged !== state._reentryBlockUntil) {
      state._reentryBlockLogged = state._reentryBlockUntil;
      log(`⏸️ ${TAG} Wait-after-exit cooldown — no new entry until ~${new Date(state._reentryBlockUntil).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })} (${side} @ ₹${price} rejected)`);
    }
    return;
  }

  // ── Capital gate — HARD: the pool must fund qty × premium or the entry is
  //    refused (error line + skip log + dashboard alert, see capitalPool.gate).
  //    The real premium is stamped by the first option poll (~1s from now), so
  //    the gate uses the assumed premium and the block is trued up there.
  const _estCost = qty * capitalPool.estimatedPremium(MODE);
  const _cap = capitalPool.gate(MODE, _estCost, { side, symbol, qty }, { sim: (state._simMode || state._simSession) });
  if (!_cap.ok) {
    if (!_cap.muted) {
      log(`❌ ${TAG} Entry REFUSED — ${_cap.reason}`);
      skipLogger.appendSkipLog(MODE, { gate: "capital", reason: _cap.reason, spot: price, side, symbol, qty, cost: _cap.cost, available: _cap.available });
    }
    return;
  }

  const optDetails = _parseOption(symbol);

  // Data-collection metadata — frozen at entry so the trade record is self-describing for offline analysis.
  const _entryIstMin    = Math.floor((Math.floor(simNow() / 1000) + 19800) / 60) % 1440;
  const _entryHourIST   = Math.floor(_entryIstMin / 60);
  const _entryMinuteIST = _entryIstMin % 60;
  const _vixAtEntry     = getCachedVix();
  // The OI series is NIFTY futures OI — another market records none.
  const _oiAtEntry      = rt.oiApplies ? oiFilter.getCachedOi() : null;
  const _oiRegime       = rt.oiApplies ? oiFilter.getCachedRegime() : null;
  const _signalStrength = entryMeta.signalStrength || null;

  state.position = {
    side,
    symbol,
    qty,
    entryPrice:       price,
    spotAtEntry:      spotAtEntry || price,
    entryTime:        istNow(),
    entryTimeMs:      simNow(),
    reason,
    bestPrice:        null,
    bestOptionLtp:    null,   // peak (highest) option premium reached during trade — observer-only
    candlesHeld:      0,
    peakPnl:          0,

    entryBarTime:     state.currentBar ? state.currentBar.time : null,
    optionEntryLtp:   null,
    optionCurrentLtp: null,
    optionStrike:     optDetails?.strike     || null,
    optionExpiry:     optDetails?.expiry     || null,
    optionType:       optDetails?.optionType || side,
    // Data-collection fields — surfaced on the trade record in simulateSell()
    signalStrength:   _signalStrength,
    vixAtEntry:       _vixAtEntry,
    oiAtEntry:        _oiAtEntry,
    oiRegime:         _oiRegime,
    entryHourIST:     _entryHourIST,
    entryMinuteIST:   _entryMinuteIST,
    // Entry-context snapshot for post-window analysis (BB distance, RSI, 15-min trend).
    bbUpperAtEntry:   entryMeta.bbUpperAtEntry  != null ? entryMeta.bbUpperAtEntry  : null,
    bbLowerAtEntry:   entryMeta.bbLowerAtEntry  != null ? entryMeta.bbLowerAtEntry  : null,
    bbMiddleAtEntry:  entryMeta.bbMiddleAtEntry != null ? entryMeta.bbMiddleAtEntry : null,
    rsiAtEntry:       entryMeta.rsiAtEntry      != null ? entryMeta.rsiAtEntry      : null,
    ptsFromBB:        entryMeta.ptsFromBB       != null ? entryMeta.ptsFromBB       : null,
    // Trend/strength indicators at entry — captured for the trade log.
    adxAtEntry:       entryMeta.adxAtEntry      != null ? entryMeta.adxAtEntry      : null,
    bandWidthAtEntry: entryMeta.bandWidthAtEntry != null ? entryMeta.bandWidthAtEntry : null,
    rsiRangeAtEntry:  entryMeta.rsiRangeAtEntry != null ? entryMeta.rsiRangeAtEntry : null,
    divergenceAtEntry:entryMeta.divergenceAtEntry || null,
    // MFE/MAE tracking — updated per-tick. Captures best favourable and worst
    // adverse excursion before exit (drawdown analysis).
    mfeSpotPts:       0,
    mfePnl:           0,
    maeSpotPts:       0,
    maePnl:           0,
    // Seconds from entry to the favourable peak / adverse trough — replay-safe
    // (simNow clock). Distinguishes "peaked early then gave back" from "slow grind".
    secsToMFE:        0,
    secsToMAE:        0,
  };
  // Other markets: the position names its market and instrument, and — when
  // <PAIR>_PAPER_FILL_AT_QUOTE is on (the default there) — is BOUGHT AT THE ASK
  // of the quote the spread guard just fetched, instead of at the first LTP.
  // NIFTY's position is exactly as above.
  let _askFill = null;
  state.optionQuote = null;
  if (!rt.home) {
    Object.assign(state.position, { market: rt.marketKey, instrument: rt.instrumentName(), isFutures: rt.isFutures });
    const _eq = entryMeta.entryQuote;
    if (!rt.isFutures && _eq) {
      const f = rt.entryFill(null, _eq, Date.now());
      if (f.source === "ask") {
        _askFill = f.price;
        state.position.optionEntryLtp  = f.price;
        state.position.optionEntryFill = "ask";
        state.position.entryQuote      = { bid: _eq.bid, ask: _eq.ask, ltp: _eq.ltp };
      }
    }
  }
  _journalStopLvl = null;
  tradeJournal.onEntry(state.position, {
    reason, signal: side === "CE" ? "BUY_CE" : "BUY_PE",
    indicators: {
      rsi: entryMeta.rsiAtEntry, bbUpper: entryMeta.bbUpperAtEntry, bbMiddle: entryMeta.bbMiddleAtEntry,
      bbLower: entryMeta.bbLowerAtEntry, adx: entryMeta.adxAtEntry, bandWidth: entryMeta.bandWidthAtEntry,
      rsiRange: entryMeta.rsiRangeAtEntry, ptsFromBB: entryMeta.ptsFromBB, divergence: entryMeta.divergenceAtEntry,
      strength: _signalStrength,
    },
    spot: price, optionLtp: state.position.optionEntryLtp,
    bid: entryMeta.entryQuote ? entryMeta.entryQuote.bid : null,
    ask: entryMeta.entryQuote ? entryMeta.entryQuote.ask : null,
    vix: _vixAtEntry, expiry: optDetails ? optDetails.expiry : null,
    market: rt.marketKey, strategy: rt.strategy.key,
    isFutures: rt.isFutures, qty, sl: null,
    // The price the signal wanted, in the fill's own units: the quote's LTP for an
    // ask fill, else the spot level (the premium is not known until the first poll).
    expectedPrice: _askFill ? entryMeta.entryQuote.ltp : (state.position.optionEntryLtp ? null : price),
    candles: state.candles, nowMs: simNow(),
  });

  state.optionSymbol = symbol;
  capitalPool.block(MODE, _estCost, { side, symbol, qty, premium: null }, { sim: (state._simMode || state._simSession) });
  if (_askFill) {
    capitalPool.updateBlock(MODE, qty * _askFill, { sim: (state._simMode || state._simSession) });
    log(`📌 ${TAG} Entry filled at the ASK ₹${_askFill} (bid ₹${entryMeta.entryQuote.bid}) — ${rt.fillAtQuoteKey}`);
  }
  if (!state._simMode && rt.instrumentName() !== "NIFTY_FUTURES") {
    startOptionPolling(symbol);
  }

  log(`📝 ${TAG} BUY ${qty} × ${symbol} @ ₹${price} | ${reason}`);

  if (state._simMode) return; // skip Telegram in sim mode

  notifyEntry({
    mode: NOTIFY_MODE,
    side, symbol, spotAtEntry: price,
    optionEntryLtp: _askFill || null,
    stopLoss: null, qty, reason,
    ...(rt.home ? {} : { isFutures: rt.isFutures, instrument: rt.instrumentName() }),
  });
}

// ── Trade journal: the effective exit level (observer only) ─────────────────
// BB_RSI keeps no stop field: its exits are the global profit lock / premium stop
// (options) and the futures stop (index level), recomputed per tick. The journal
// gets that level whenever it moves; nothing reads it back into a decision.
let _journalStopLvl = null;
function _journalStop(pos, spot, isFut) {
  try {
    let lvl = null, kind, why;
    if (isFut) {
      lvl = tradeGuards.futuresStopLevel(pos.side, pos.entryPrice, pos.mfeSpotPts);
      kind = _journalStopLvl == null ? "initial" : "trail";
      why = "futures stop (premium stop in index points)";
    } else if (pos.optionEntryLtp) {
      lvl = tradeGuards.exitLevelLtp(pos.optionEntryLtp, pos.bestOptionLtp);
      kind = "lock";
      why = "profit lock / premium stop level";
    }
    if (lvl == null || lvl === _journalStopLvl) return;
    const from = _journalStopLvl;
    _journalStopLvl = lvl;
    tradeJournal.onStopChange(pos, { from, to: lvl, kind, reason: why, spot, ltp: state.optionLtp, nowMs: simNow() });
  } catch (_) {}
}
// The journal's exit kind for a BB_RSI exit reason.
function _journalExitKind(reason) {
  const r = String(reason || "");
  if (/^Manual/i.test(r)) return "manual";
  if (/Profit lock/i.test(r)) return "trail";
  if (/Stop-loss|futures .* hit the stop/i.test(r)) return "sl";
  return "eod";   // session stop / auto-stop / simulation end
}

function simulateSell(exitPrice, reason, spotAtExit) {
  if (!state.position) return;

  const { side, symbol, qty, entryPrice, entryTime, spotAtEntry,
          optionEntryLtp, optionCurrentLtp,
          signalStrength, vixAtEntry, oiAtEntry, oiRegime, entryHourIST, entryMinuteIST } = state.position;
  const isFutures = rt.instrumentName() === "NIFTY_FUTURES";
  let exitOptionLtp = state.optionLtp || optionCurrentLtp;
  // Other markets: SOLD AT THE BID of a fresh quote of the held contract when
  // <PAIR>_PAPER_FILL_AT_QUOTE is on (pairRuntime.exitFill); NIFTY unchanged.
  let _exitFill = null;
  if (!rt.home && !isFutures) {
    const _q = state.optionQuote && state.optionQuote.symbol === symbol ? state.optionQuote : null;
    const f = rt.exitFill(exitOptionLtp, _q, Date.now());
    _exitFill = f.source;
    if (f.source === "bid") exitOptionLtp = f.price;
  }

  let rawPnl, pnlMode;
  if (isFutures) {
    rawPnl  = (exitPrice - entryPrice) * (side === "CE" ? 1 : -1) * qty;
    pnlMode = "futures";
  } else if (optionEntryLtp && exitOptionLtp) {
    rawPnl  = (exitOptionLtp - optionEntryLtp) * qty;
    pnlMode = `option: ₹${optionEntryLtp} → ₹${exitOptionLtp}`;
  } else if (state._simMode) {
    // Sim mode: no real option LTP — use delta approximation like backtest
    const DELTA = parseFloat(process.env.BACKTEST_DELTA || "0.55");
    const spotMove = (exitPrice - entryPrice) * (side === "CE" ? 1 : -1);
    rawPnl  = spotMove * DELTA * qty;
    pnlMode = `sim delta(${DELTA})`;
  } else {
    rawPnl  = (exitPrice - entryPrice) * (side === "CE" ? 1 : -1) * qty;
    pnlMode = "spot proxy";
  }

  // A futures leg is charged on its traded price (the index level it was priced at).
  const charges = _charges({ broker: "fyers", isFutures, exitPremium: isFutures ? exitPrice : exitOptionLtp, entryPremium: isFutures ? entryPrice : optionEntryLtp, qty });
  const netPnl    = parseFloat((rawPnl - charges).toFixed(2));
  const emoji     = netPnl >= 0 ? "✅" : "❌";

  log(`${emoji} ${TAG} Exit: ${reason} | PnL: ₹${netPnl}`);

  // Derived metadata for the trade record — computed here so the JSONL log captures the full picture.
  const _entryMsBbRsi    = state.position.entryTimeMs || (state.position.entryBarTime ? state.position.entryBarTime * 1000 : null);
  const _exitMsBbRsi     = simNow();
  const _durationMsBbRsi = _entryMsBbRsi ? (_exitMsBbRsi - _entryMsBbRsi) : null;
  const _pnlPointsBbRsi  = parseFloat(((exitPrice - entryPrice) * (side === "CE" ? 1 : -1)).toFixed(2));
  const _isManualBbRsi   = typeof state.position.reason === "string" && /Manual/i.test(state.position.reason);

  // Indicator snapshot AT EXIT — recompute silently so the JSONL log carries the
  // full indicator picture at exit, not just at entry.
  let _exitInd = {};
  try { _exitInd = bbRsiStrategy.getSignal(state.candles, ENG({ silent: true, skipTimeCheck: true })) || {}; } catch (_) {}

  {
    const _p = state.position;
    const _xq = _exitFill === "bid" && state.optionQuote ? state.optionQuote : null;
    let _aim = null;
    try {
      _aim = isFutures ? tradeGuards.futuresStopLevel(side, entryPrice, _p.mfeSpotPts)
        : (optionEntryLtp ? tradeGuards.exitLevelLtp(optionEntryLtp, _p.bestOptionLtp) : null);
    } catch (_) {}
    const _kind = _journalExitKind(reason);
    tradeJournal.onExit(_p, {
      reason, kind: _kind,
      indicators: { rsi: _exitInd.rsi, bbUpper: _exitInd.bbUpper, bbMiddle: _exitInd.bbMiddle, bbLower: _exitInd.bbLower, adx: _exitInd.adx, bandWidth: _exitInd.bbWidth },
      spot: spotAtExit || exitPrice, optionLtp: isFutures ? null : (exitOptionLtp || null),
      bid: _xq ? _xq.bid : null, ask: _xq ? _xq.ask : null,
      // The level the exit aimed at (a stop / lock exit); a manual or session exit takes what it gets.
      expectedPrice: (_kind === "sl" || _kind === "trail") ? _aim : null,
      fillPrice: isFutures ? exitPrice : (exitOptionLtp || null),
      favPts: _pnlPointsBbRsi, pnlRs: netPnl, candlesHeld: _p.candlesHeld || 0,
      nowMs: simNow(),
    });
  }

  const trade = {
    side, symbol, qty, entryPrice, exitPrice,
    spotAtEntry: spotAtEntry || entryPrice,
    spotAtExit: spotAtExit || exitPrice,
    optionEntryLtp: optionEntryLtp || null,
    optionExitLtp: exitOptionLtp || null,
    optionStrike: state.position.optionStrike || null,
    optionExpiry: state.position.optionExpiry || null,
    optionType: state.position.optionType || side,
    entryReason: state.position.reason || "",
    entryTime, exitTime: istNow(),
    pnl: netPnl, pnlMode, exitReason: reason,
    entryBarTime: state.position.entryBarTime || (state.currentBar ? state.currentBar.time : null),
    exitBarTime:  state.currentBar ? state.currentBar.time : null,
    // Data-collection fields (captured at entry — see simulateBuy)
    signalStrength: signalStrength || null,
    vixAtEntry:     vixAtEntry     != null ? vixAtEntry     : null,
    oiAtEntry:      oiAtEntry      != null ? oiAtEntry      : null,
    oiRegime:       oiRegime       || null,
    entryHourIST:   entryHourIST   != null ? entryHourIST   : null,
    entryMinuteIST: entryMinuteIST != null ? entryMinuteIST : null,
    // Full-detail capture for JSONL (also surfaced in-memory for future analytics)
    bestPrice:       state.position.bestPrice       || null,
    bestOptionLtp:   state.position.bestOptionLtp   || null,   // peak option premium during trade
    candlesHeld:     state.position.candlesHeld     || 0,
    peakPnl:         state.position.peakPnl         || 0,
    // Entry-context + MFE for post-window analysis.
    bbUpperAtEntry:  state.position.bbUpperAtEntry  != null ? state.position.bbUpperAtEntry  : null,
    bbLowerAtEntry:  state.position.bbLowerAtEntry  != null ? state.position.bbLowerAtEntry  : null,
    bbMiddleAtEntry: state.position.bbMiddleAtEntry != null ? state.position.bbMiddleAtEntry : null,
    rsiAtEntry:      state.position.rsiAtEntry      != null ? state.position.rsiAtEntry      : null,
    ptsFromBB:       state.position.ptsFromBB       != null ? state.position.ptsFromBB       : null,
    // Entry context + exit snapshot (all indicators logged).
    adxAtEntry:        state.position.adxAtEntry        != null ? state.position.adxAtEntry        : null,
    bandWidthAtEntry:  state.position.bandWidthAtEntry  != null ? state.position.bandWidthAtEntry  : null,
    rsiRangeAtEntry:   state.position.rsiRangeAtEntry   != null ? state.position.rsiRangeAtEntry   : null,
    divergenceAtEntry: state.position.divergenceAtEntry || null,
    rsiAtExit:        _exitInd.rsi        != null ? _exitInd.rsi        : null,
    bbUpperAtExit:    _exitInd.bbUpper    != null ? _exitInd.bbUpper    : null,
    bbMiddleAtExit:   _exitInd.bbMiddle   != null ? _exitInd.bbMiddle   : null,
    bbLowerAtExit:    _exitInd.bbLower    != null ? _exitInd.bbLower    : null,
    adxAtExit:        _exitInd.adx        != null ? _exitInd.adx        : null,
    bandWidthAtExit:  _exitInd.bbWidth    != null ? _exitInd.bbWidth    : null,
    mfeSpotPts:      state.position.mfeSpotPts      || 0,
    mfePnl:          state.position.mfePnl          || 0,
    maeSpotPts:      state.position.maeSpotPts      || 0,
    maePnl:          state.position.maePnl          || 0,
    secsToMFE:       state.position.secsToMFE       || 0,
    secsToMAE:       state.position.secsToMAE       || 0,
    ...pathFields(state.position),
    vixAtExit:       getCachedVix(),
    entryTimeMs:     state.position.entryTimeMs     || null,
    exitTimeMs:      _exitMsBbRsi,
    durationMs:      _durationMsBbRsi,
    pnlPoints:       _pnlPointsBbRsi,
    charges:         charges,
    isFutures:       isFutures,
    isManual:        _isManualBbRsi,
    instrument:      rt.instrumentName(),
  };
  // Other markets: the record names its market, strategy and spot (consolidation,
  // post-exit tracking and the MCP read them) and how each leg was filled.
  if (!rt.home) {
    Object.assign(trade, {
      market:          rt.marketKey,
      strategyId:      rt.strategy.key,
      spotSymbol:      SPOT(),
      optionEntryFill: isFutures ? null : (state.position.optionEntryFill || "ltp"),
      optionExitFill:  isFutures ? null : _exitFill,
      entryQuote:      state.position.entryQuote || null,
      exitQuote:       (_exitFill === "bid" && state.optionQuote) ? { bid: state.optionQuote.bid, ask: state.optionQuote.ask, ltp: state.optionQuote.ltp } : null,
    });
  }
  // Trade journal (observer — the golden harness ignores this one key).
  try { Object.assign(trade, tradeJournal.fields(state.position)); } catch (_) {}
  state.sessionTrades.push(trade);
  if (!state._simMode && !state._simSession) {
    tradeLogger.appendTradeLog(MODE, trade); // crash-safe per-trade JSONL
  }

  state.sessionPnl = parseFloat((state.sessionPnl + netPnl).toFixed(2));
  if (netPnl > 0) state._wins = (state._wins || 0) + 1;
  else if (netPnl < 0) state._losses = (state._losses || 0) + 1;

  stopOptionPolling();
  state.optionSymbol = null;
  state.optionLtp    = null;
  state.optionLtpUpdatedAt = null;

  state.position = null;
  state.optionQuote = null;
  capitalPool.release(MODE, netPnl, { sim: (state._simMode || state._simSession) });
  // Global wait-after-any-exit cooldown — no entry on either side for N candles.
  state._reentryBlockUntil = tradeGuards.reentryCooldownUntil(simNow(), BB_RSI_RES, MODE);

  if (!state._simMode) {
    notifyExit({
      mode: NOTIFY_MODE,
      side, symbol,
      spotAtEntry: spotAtEntry || entryPrice,
      spotAtExit: spotAtExit || exitPrice,
      optionEntryLtp: optionEntryLtp || null,
      optionExitLtp: exitOptionLtp || null,
      pnl: netPnl,
      sessionPnl: state.sessionPnl,
      exitReason: reason,
      entryReason: trade.entryReason,
      entryTime,
      exitTime: istNow(),
      qty,
      peakPremium: trade.bestOptionLtp,
      peakPnl: trade.peakPnl,
      maxDrawdown: trade.maePnl,
      heldMs: trade.durationMs,
      candlesHeld: trade.candlesHeld,
      ...(rt.home ? {} : { isFutures, instrument: rt.instrumentName() }),
    });
  }
}

// ── onTick — processes each WebSocket tick ───────────────────────────────────

function onTick(tick) {
  if (!state.running) return;
  const price = tick.ltp;
  if (!price || price <= 0) return;

  state.tickCount++;
  state.lastTickTime  = simNow();
  state.lastTickPrice = price;

  // In sim mode, advance simulated clock per tick (resolution-aware: 20 ticks per candle)
  if (state._simMode) _simClockMs += (BB_RSI_RES * 60 * 1000) / 20;

  // ── Build 3-min candle ─────────────────────────────────────────────────────
  const tickMs    = simNow();
  const bucketMs  = getBucketStart(tickMs);

  // Skip pre-market/pre-open candles (build only from 09:15 NSE open) so the
  // indicators match Kite — the 09:00 pre-open auction bar pollutes them.
  if (_isPreMarket(bucketMs)) return;

  if (!state.currentBar || state.barStartTime !== bucketMs) {
    // Close previous bar
    if (state.currentBar) {
      // If last candle has same time (preloaded overlap), replace instead of duplicate push
      const lastC = state.candles.length ? state.candles[state.candles.length - 1] : null;
      if (lastC && lastC.time === state.currentBar.time) {
        state.candles[state.candles.length - 1] = { ...state.currentBar };
      } else {
        state.candles.push({ ...state.currentBar });
      }
      if (state.candles.length > 200) state.candles.shift();
      onCandleClose(state.currentBar).catch(e => console.error(`🚨 ${TAG} onCandleClose error: ${e.message}`));
    }
    // Start new bar — if last preloaded candle covers same bucket, merge with it
    const bucketTimeSec = Math.floor(bucketMs / 1000);
    const lastPreloaded = state.candles.length ? state.candles[state.candles.length - 1] : null;
    if (lastPreloaded && lastPreloaded.time === bucketTimeSec) {
      state.currentBar = state.candles.pop();
      state.currentBar.high  = Math.max(state.currentBar.high, price);
      state.currentBar.low   = Math.min(state.currentBar.low, price);
      state.currentBar.close = price;
    } else {
      state.currentBar = { time: bucketTimeSec, open: price, high: price, low: price, close: price };
    }
    state.barStartTime = bucketMs;
  } else {
    state.currentBar.high  = Math.max(state.currentBar.high, price);
    state.currentBar.low   = Math.min(state.currentBar.low, price);
    state.currentBar.close = price;
  }

  // ── Tick-level exit checks (while in position) ─────────────────────────────
  if (state.position) {
    const pos = state.position;
    const isFut = rt.instrumentName() === "NIFTY_FUTURES";
    // Running PNL helper (₹) — must match simulateSell logic
    const _tickPnl = (spotPrice) => {
      const _q = pos.qty || rt.lotQty();
      const _staleMs = parseInt(process.env.LTP_STALE_FALLBACK_SEC || "5", 10) * 1000;
      const _optionLtpFresh = !!(state.optionLtp && state.optionLtpUpdatedAt && (Date.now() - state.optionLtpUpdatedAt) < _staleMs);
      if (!isFut && pos.optionEntryLtp && _optionLtpFresh) {
        const _c = _charges({ broker: "fyers", isFutures: isFut, exitPremium: state.optionLtp, entryPremium: pos.optionEntryLtp, qty: _q });
        return (state.optionLtp - pos.optionEntryLtp) * _q - _c;
      }
      // Sim mode OR stale option LTP: delta-based spot-proxy keeps P&L responsive
      if (state._simMode || (!isFut && pos.optionEntryLtp)) {
        const DELTA = parseFloat(process.env.BACKTEST_DELTA || "0.55");
        const spotMove = (spotPrice - pos.entryPrice) * (pos.side === "CE" ? 1 : -1);
        if (!isFut && pos.optionEntryLtp && !state._simMode) {
          const approxPremium = Math.max(0.05, pos.optionEntryLtp + spotMove * DELTA);
          const _c = _charges({ broker: "fyers", isFutures: isFut, exitPremium: approxPremium, entryPremium: pos.optionEntryLtp, qty: _q });
          return (approxPremium - pos.optionEntryLtp) * _q - _c;
        }
        const _c = _charges({ broker: "fyers", isFutures: isFut, exitPremium: spotPrice, entryPremium: pos.entryPrice, qty: _q });
        return spotMove * DELTA * _q - _c;
      }
      const _c = _charges({ broker: "fyers", isFutures: isFut, exitPremium: spotPrice, entryPremium: pos.entryPrice, qty: _q });
      return (spotPrice - pos.entryPrice) * (pos.side === "CE" ? 1 : -1) * _q - _c;
    };

    const curPnl = _tickPnl(price);

    // Track peak PNL
    if (!pos.peakPnl || curPnl > pos.peakPnl) pos.peakPnl = curPnl;

    // Track max favorable excursion (MFE) — spot pts in trade direction + rupee PnL.
    // Mirrors peakPnl but stays in spot-pt units for "how far did it go for me"
    // analysis on losing trades (sizes BE trigger, BB-line SL distance, etc.).
    const _favPts = (price - pos.entryPrice) * (pos.side === "CE" ? 1 : -1);
    if (_favPts > (pos.mfeSpotPts || 0)) { pos.mfeSpotPts = parseFloat(_favPts.toFixed(2)); pos.secsToMFE = parseFloat(((simNow() - pos.entryTimeMs) / 1000).toFixed(1)); }
    if (curPnl  > (pos.mfePnl     || 0)) pos.mfePnl     = parseFloat(curPnl.toFixed(2));
    if (_favPts < (pos.maeSpotPts || 0)) { pos.maeSpotPts = parseFloat(_favPts.toFixed(2)); pos.secsToMAE = parseFloat(((simNow() - pos.entryTimeMs) / 1000).toFixed(1)); }
    trackPath(pos, _favPts, simNow());
    if (curPnl  < (pos.maePnl     || 0)) pos.maePnl     = parseFloat(curPnl.toFixed(2));
    // Peak option premium (long CE/PE both profit on premium rise) — observer-only, for the UI/log.
    if (state.optionLtp && state.optionLtp > (pos.bestOptionLtp || 0)) pos.bestOptionLtp = parseFloat(state.optionLtp.toFixed(2));
    // Trade journal (observer): same favPts as the MFE/MAE above, then the exit level.
    tradeJournal.onTick(pos, { favPts: _favPts, pnlRs: curPnl, spot: price, ltp: state.optionLtp, nowMs: simNow() });
    _journalStop(pos, price, isFut);

    // GLOBAL PROFIT LOCK (shared across every strategy — see tradeGuards) — the
    // ONLY automatic exit. Manual exit, /stop and the session auto-stop close the rest.
    if (pos.optionEntryLtp && state.optionLtp) {
      const _plMsg = tradeGuards.checkProfitLock(
        pos.optionEntryLtp, state.optionLtp, pos.bestOptionLtp,
      );
      if (_plMsg) {
        log(`🔒 ${TAG} ${_plMsg}`);
        simulateSell(price, _plMsg, price);
        return;
      }
    }
    // Futures: no option premium, so the same stop runs on the index move
    // (tradeGuards.checkFuturesStop). Entry/exit are index levels (see simulateSell).
    if (isFut && price > 0) {
      const _fsMsg = tradeGuards.checkFuturesStop(pos.side, pos.entryPrice, price, pos.mfeSpotPts);
      if (_fsMsg) {
        log(`🔒 ${TAG} ${_fsMsg}`);
        simulateSell(price, _fsMsg, price);
        return;
      }
    }
  }

  // ── Confirmation candle (cross & close): intra-bar entry ───────────────────
  // While flat, if a prior candle armed a signal, enter the instant THIS (the
  // immediately-next) candle crosses that signal candle's close. All entry gates
  // were already cleared at arm time (onCandleClose), so no re-check here.
  // When BB_RSI_CONFIRM_ON_CLOSE is ON, confirmation is evaluated at the NEXT
  // candle's CLOSE (in onCandleClose), not intra-bar — so this per-tick path is
  // skipped. A candle that merely pokes past the trigger and then closes back the
  // other way is not a reversal, and this engine is fading an extreme.
  if (!state.position && !state._entryInFlight && state._armedSignal && confirmCandle.enabled(PREFIX)
      && !confirmCandle.onCloseEnabled(PREFIX)) {
    const _a = state._armedSignal;
    if (state.currentBar && confirmCandle.isNextBar(state.currentBar.time, _a.armedBarTime, BB_RSI_RES)
        && confirmCandle.crossed(_a.side, price, _a.triggerLevel)
        && (state._simMode || isMarketHours())) {
      state._armedSignal   = null; // consume
      state._entryInFlight = true;
      const _r = Object.assign({}, _a.result, { reason: `${_a.result.reason} | CONFIRM ${_a.side} x-over @${_a.triggerLevel}` });
      log(`⚡ ${TAG} Confirmation cross @ ₹${price} (signal close ${_a.triggerLevel}) — entering ${_a.side}`);
      Promise.resolve(resolveAndEnter(_a.side, price, _r))
        .catch(e => log(`⚠️ ${TAG} confirm entry failed: ${e.message}`))
        .finally(() => { state._entryInFlight = false; });
    }
  }
}

// ── onCandleClose — evaluate signal on 3-min bar close ──────────────────────

async function onCandleClose(bar) {
  // Read before any await below (OI / VIX): a Stop + Start during them must
  // not let this candle enter the NEW session — see _entryGen.
  const _sidClose = _entryGen;
  if (!state.running) return;

  // ── Confirmation candle on close (BB_RSI_CONFIRM_ON_CLOSE) ────────────────────
  // When ON, confirmation fires at THIS candle's CLOSE (not intra-bar): the just-
  // closed bar must have CLOSED beyond the signal candle's close — a real reversal
  // bar, not an intra-bar poke that closed back the other way. Entry is at this
  // candle's close.
  // Must run before the expiry line below (which clears the cross-day-old arm).
  if (!state.position && state._armedSignal && confirmCandle.enabled(PREFIX)
      && confirmCandle.onCloseEnabled(PREFIX) && (state._simMode || isMarketHours())) {
    const _a = state._armedSignal;
    if (confirmCandle.isNextBar(bar.time, _a.armedBarTime, BB_RSI_RES)
        && confirmCandle.crossed(_a.side, bar.close, _a.triggerLevel)) {
      state._armedSignal = null; // consume
      const _r = Object.assign({}, _a.result, { reason: `${_a.result.reason} | CONFIRM ${_a.side} close ${bar.close}` });
      log(`⚡ ${TAG} Confirmation close ₹${bar.close} (signal close ${_a.triggerLevel}) — entering ${_a.side}`);
      await resolveAndEnter(_a.side, bar.close, _r);
      return;
    }
    // no cross → fall through to expiry + re-evaluation
  }

  // Confirmation candle (cross & close): expire an armed signal once its
  // confirmation window (the candle that just closed) has passed without a cross.
  if (state._armedSignal && state._armedSignal.armedBarTime !== bar.time) state._armedSignal = null;

  // Sample futures OI each candle close (no-op unless an OI filter is enabled; live only)
  // so the buildup series stays filled even on no-signal / in-position candles.
  // NIFTY futures OI — NIFTY only (rt.oiApplies); another market samples none.
  if (!state._simMode) await (rt.oiApplies ? oiFilter.recordOiSample(bar.close) : null);

  // Count candles held (no candle-close exit — the profit lock is per-tick)
  if (state.position) {
    state.position.candlesHeld = (state.position.candlesHeld || 0) + 1;
    return; // In position — don't look for new entry
  }

  // ── Entry evaluation ──────────────────────────────────────────────────────
  if (!state._simMode && !isMarketHours()) {
    if (!state._omhLogged) { log(`⏭️ ${TAG} Waiting for market open — entries start at the market-hours window`); state._omhLogged = true; }
    return;
  }
  state._omhLogged = false;
  { const _pf = require("../utils/portfolioRisk").checkPortfolioCap(); if (_pf.blocked) { log(`⏭️ ${TAG} SKIP: ${_pf.reason}`); return; } }
  if (state._expiryDayBlocked) { log(`⏭️ ${TAG} SKIP: expiry-only mode, not expiry day`); return; }

  const window = [...state.candles];
  if (window.length < 30) { log(`⏭️ ${TAG} SKIP: warming up (${window.length}/30 candles)`); return; }

  const result = bbRsiStrategy.getSignal(window, ENG({
    silent: true,
    skipTimeCheck: state._simMode,
    prevDayOHLC: _prevDayOHLC,
    prevPrevDayOHLC: _prevPrevDayOHLC,
  }));
  if (result.signal === "NONE") {
    const lastBar = window[window.length - 1];
    log(`⏭️ ${TAG} SKIP: ${result.reason} | Close=${lastBar.close} BB=[${result.bbLower||'?'},${result.bbUpper||'?'}] width=${result.bbWidth||'?'} RSI=${result.rsi||'?'}`);
    logNearMiss(result.filterAudit, NOTIFY_MODE, log);
    skipLogger.appendSkipLog(MODE, {
      gate: "strategy",
      reason: result.reason || null,
      spot: lastBar.close,
      bbLower: result.bbLower ?? null,
      bbUpper: result.bbUpper ?? null,
      rsi: result.rsi ?? null,
      bbWidth: result.bbWidth ?? null,
      rsiRange: result.rsiRange ?? null,
      audit: result.filterAudit || null,
    });
    if (!state._simMode) {
      const _barIST = new Date(lastBar.time * 1000).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
      notifySignal({
        mode: NOTIFY_MODE,
        signal: "SKIP",
        reason: result.reason ? String(result.reason).slice(0, 200) : "—",
        spot: lastBar.close,
        time: _barIST,
      });
    }
    return;
  }

  const _signalSide = result.signal === "BUY_CE" ? "CE" : "PE";

  // VIX — post-strategy check with derived strength (skip in sim mode)
  if (!state._simMode && _vixOn()) {
    const _strength = deriveBbRsiStrength(result);
    const _vixCheck = await _vixScoped(() => checkLiveVix(_strength, { mode: "bb_rsi" }));
    if (!_vixCheck.allowed) {
      log(`⏭️ ${TAG} SKIP: ${_vixCheck.reason}`);
      skipLogger.appendSkipLog(MODE, {
        gate: "vix",
        reason: _vixCheck.reason || null,
        spot: bar.close,
        signalStrength: _strength,
        side: _signalSide,
      });
      return;
    }
  }

  // OI + price buildup gate — block entries fighting a confirmed buildup; tag the
  // entry reason with the regime so every trade records its OI context (skip in sim).
  // NIFTY-futures OI — the NIFTY instance only (rt.oiApplies).
  if (!state._simMode && rt.oiApplies && oiFilter.getOiEnabled(MODE)) {
    const _oi = await oiFilter.checkLiveOi(_signalSide, bar.close, { mode: MODE });
    if (!_oi.allowed) {
      log(`⏭️ ${TAG} SKIP: ${_oi.reason}`);
      skipLogger.appendSkipLog(MODE, {
        gate: "oi", reason: _oi.reason || null, spot: bar.close, side: _signalSide,
        oi: _oi.oi ?? null, deltaOi: _oi.deltaOi ?? null, regime: _oi.regime ?? null,
      });
      return;
    }
    if (_oi.regime) result.reason = `${result.reason} | ${_oi.reason}`;
  }

  const side = _signalSide;
  const spot = bar.close;

  // ── Confirmation candle (cross & close): arm here (all entry gates already
  //    passed above). The NEXT candle confirms: with OUTSIDE_BAND on, it must CLOSE
  //    beyond this close AND outside the band (handled at candle close, top of this
  //    fn); with OUTSIDE_BAND off, it enters intra-bar on the first cross (see onTick).
  //    Confirm-candle OFF entirely = enter at this candle's close now. ──
  if (confirmCandle.enabled(PREFIX)) {
    state._armedSignal = { side, triggerLevel: bar.close, armedBarTime: bar.time, result };
    log(`🎯 ${TAG} Signal candle closed — ARMED ${side}; next candle must cross ${bar.close} to enter`);
    return;
  }

  // Resolve option symbol
  resolveAndEnter(side, spot, result, _sidClose);
}

// Signal strength for bb_rsi (gates BB_RSI_VIX_STRONG_ONLY in elevated-VIX regimes).
// Delegated to the engine so paper, live and backtest cannot drift apart on it — the
// comparison inverted with the V8 mean-reversion flip, and three hand-kept copies of an
// inverted threshold is precisely how one surface ends up rating the opposite way.
function deriveBbRsiStrength(result) {
  return bbRsiStrategy.signalStrength(result, ENG_PREFIX);
}

async function resolveAndEnter(side, spot, result, sid = _entryGen) {
  const _sid = sid;
  try {
    let symbol;
    if (state._simMode) {
      // In simulation mode, use a dummy option symbol (no broker API needed)
      const strike = rt.atmOf(spot);
      const _simStem = rt.home ? "NSE:NIFTY" : (rt.isMcx ? `MCX:${rt.market().contract}` : `${rt.U().exchange}:${rt.U().optPrefix}`);
      symbol = `${_simStem}-SIM-${strike}${side}`;
    } else {
      // Futures (the NIFTY_FUT market): there is no strike or expiry to validate —
      // the month contract IS the tradeable symbol, and the P&L branch prices it
      // at the index. Everything else resolves its market's option contract.
      const optionInfo = await _resolveEntrySymbol(spot, side);
      if (optionInfo.invalid) {
        log(`⚠️ ${TAG} Option symbol invalid for ${side} — skipping entry`);
        return;
      }
      symbol = optionInfo.symbol;
    }
    const qty = rt.lotQty();

    let _entryQuote = null;   // the quote another market fills its entry at (pairRuntime.entryFill)

    // ── Bid-ask spread guard (fail-open if broker snapshot lacks depth) ──
    // The NIFTY_FUT pair is priced at the index, so it has no option spread to check;
    // another market's limit is its own <PAIR>_MAX_SPREAD_PTS (NIFTY: the guard's default).
    if (!state._simMode && !(!rt.home && rt.isFutures)) {
      const _q = await tradeGuards.fetchOptionQuote(fyers, symbol);
      const _sp = tradeGuards.checkSpread(_q && _q.bid, _q && _q.ask, rt.maxSpreadPts());
      if (_q) _entryQuote = { ltp: _q.ltp, bid: _q.bid, ask: _q.ask, at: Date.now() };
      if (!_sp.ok) {
        log(`⏭️ ${TAG} SKIP entry — spread too wide (${_sp.reason})`);
        skipLogger.appendSkipLog(MODE, {
          gate: "spread",
          reason: _sp.reason || null,
          spot,
          side,
          symbol,
          bid: _q && _q.bid,
          ask: _q && _q.ask,
        });
        return;
      }
    }

    // /stop (or a stop + restart) may have run while we awaited — opening now
    // would strand an orphan position and its capital block.
    if (state.position || !state.running || _entryGen !== _sid) return;

    // Distance past the triggering BB band — positive = "stretched further beyond the
    // band", i.e. a deeper extreme to fade. SIDES ARE INVERTED vs the V7 breakout
    // engine: CE now triggers when close ≤ BB lower → ptsFromBB = bbLower − spot;
    // PE triggers when close ≥ BB upper → ptsFromBB = spot − bbUpper.
    let _ptsFromBB = null;
    if (side === "CE" && result.bbLower != null) {
      _ptsFromBB = parseFloat((result.bbLower - spot).toFixed(2));
    } else if (side === "PE" && result.bbUpper != null) {
      _ptsFromBB = parseFloat((spot - result.bbUpper).toFixed(2));
    }

    simulateBuy(symbol, side, qty, spot, result.reason, spot, {
      signalStrength: deriveBbRsiStrength(result),
      bbUpperAtEntry: result.bbUpper != null ? result.bbUpper : null,
      bbLowerAtEntry: result.bbLower != null ? result.bbLower : null,
      bbMiddleAtEntry: result.bbMiddle != null ? result.bbMiddle : null,
      rsiAtEntry:      result.rsi     != null ? result.rsi     : null,
      ptsFromBB:       _ptsFromBB,
      adxAtEntry:        result.adx       != null ? result.adx       : null,
      bandWidthAtEntry:  result.bbWidth   != null ? result.bbWidth   : null,
      rsiRangeAtEntry:   result.rsiRange  != null ? result.rsiRange  : null,
      divergenceAtEntry: result.divergence || null,
      entryQuote:        _entryQuote,
    });
  } catch (err) {
    log(`⚠️ ${TAG} Symbol resolution failed: ${err.message}`);
  }
}

// ── Pre-load history ────────────────────────────────────────────────────────

async function preloadHistory() {
  try {
    const { fetchCandlesCached } = require("../utils/candleCache");
    const { fetchCandles } = require("../services/marketData");
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    // Fetch from 7 days ago to cover weekends + holidays (e.g., Thu trading → Mon start)
    const lookbackDate = new Date(Date.now() - 7 * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const candles = await fetchCandlesCached(
      SPOT(), String(BB_RSI_RES), lookbackDate, today,
      fetchCandles
    );
    if (candles && candles.length > 0) {
      state.candles = candles.slice(-99);
      log(`📦 ${TAG} Pre-loaded ${state.candles.length} × ${BB_RSI_RES}-min candles (strategy ready!)`);
    } else {
      log(`⚠️ ${TAG} No historical candles found — will build from live ticks`);
    }
  } catch (err) {
    log(`⚠️ ${TAG} Pre-load failed: ${err.message} — will build from ticks`);
  }

  // Fetch previous day(s) OHLC (reference)
  try {
    const { fetchCandles } = require("../services/marketData");
    // Fetch last 5 days of daily candles to get prev & prev-prev day
    const todayDate = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const fiveDaysAgo = new Date(Date.now() - 7 * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const dailyCandles = await fetchCandles(SPOT(), "D", fiveDaysAgo, todayDate);
    if (dailyCandles && dailyCandles.length >= 2) {
      // Last complete day (not today)
      const sorted = dailyCandles.sort((a, b) => a.time - b.time);
      // Filter out today's candle
      const pastDays = sorted.filter(c => {
        const d = new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        return d < todayDate;
      });
      if (pastDays.length >= 1) {
        const prev = pastDays[pastDays.length - 1];
        _prevDayOHLC = { high: prev.high, low: prev.low, close: prev.close };
        log(`📊 ${TAG} Prev day OHLC: H=${prev.high} L=${prev.low} C=${prev.close}`);
      }
      if (pastDays.length >= 2) {
        const pp = pastDays[pastDays.length - 2];
        _prevPrevDayOHLC = { high: pp.high, low: pp.low, close: pp.close };
      }

    } else {
      log(`⚠️ ${TAG} Not enough daily candles for prev day data`);
    }
  } catch (err) {
    log(`⚠️ ${TAG} Prev-day OHLC fetch failed: ${err.message}`);
  }
}

// ── Auto-stop timer ─────────────────────────────────────────────────────────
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

function scheduleAutoStop(stopFn) {
  if (_autoStopTimer) { clearTimeout(_autoStopTimer); _autoStopTimer = null; }
  const nowMins = getISTMinutes();
  let ms = (_STOP_MINS - nowMins) * 60 * 1000;
  const late = ms <= 0;
  if (late) { ms = _lateStartStopMins() * 60 * 1000; if (!ms) return; }
  _autoStopTimer = setTimeout(() => {
    if (!state.running) return;
    stopFn(`⏰ ${TAG} Auto-stop reached`);
  }, ms);
  if (!late) log(`⏰ ${TAG} Auto-stop in ${Math.round(ms / 60000)} min`);
}

// errorPage imported from sharedNav (shared across all route files)
function _errorPage(title, message, linkHref, linkText) {
  return errorPage(title, message, linkHref, linkText, rt.sidebarKey);
}

// ── Routes ────────────────────────────────────────────────────────────────────

router.get("/start", async (req, res) => {
  if (state.running) return res.redirect(`${ROUTE}/status`);

  // Re-read env into module-level config so Settings UI changes and replay
  // env overrides (snapshot or simulator mode) take effect for this session.
  _refreshConfig();

  // Every non-home pair ships OFF: its own switch (<PAIR>_MODE_ENABLED), then the
  // strategy's paper switch if it has one. NIFTY's start is unchanged.
  if (!rt.home) {
    if (!rt.enabled()) {
      return res.status(403).send(_errorPage("Switched Off", `${TITLE} is switched off. Turn on ${pair.enabledKey} in Settings → ${rt.market().label} first.`, `${ROUTE}/status`, "← Back"));
    }
    if (!rt.paperEnabled()) {
      return res.status(403).send(_errorPage("Paper Disabled", `${TITLE} paper trading is disabled.`, `${ROUTE}/status`, "← Back"));
    }
  }

  const check = rt.socketSlot.canStart();
  if (!check.allowed) {
    return res.status(409).send(_errorPage("Cannot Start", check.reason, `${ROUTE}/status`, "\u2190 Back"));
  }

  const auth = await verifyFyersToken();
  if (!auth.ok) {
    return res.status(401).send(_errorPage("Not Authenticated", auth.message, "/auth/login", "Login with Fyers"));
  }

  const holiday = rt.home ? await isTradingAllowed() : await rt.isTradingAllowed();
  if (!holiday.allowed) {
    return res.status(400).send(_errorPage("Trading Not Allowed", holiday.reason, `${ROUTE}/status`, "\u2190 Back"));
  }

  if (!isStartAllowed()) {
    return res.status(400).send(_errorPage("Session Closed", "Past stop time \u2014 cannot start today.", `${ROUTE}/status`, "\u2190 Back"));
  }

  // Spot symbol the candles are built from. MCX has no index: the series' future,
  // read from the Fyers MCX symbol master (downloaded at most once a day).
  let subscribeSymbol = SPOT();
  if (rt.isMcx) {
    try { subscribeSymbol = await rt.resolveSpotSymbol(); }
    catch (e) { return res.status(400).send(_errorPage("No Contract", `${TITLE}: no ${rt.market().label} future resolved — ${e.message}`, `${ROUTE}/status`, "← Back")); }
  }
  if (!subscribeSymbol) return res.status(400).send(_errorPage("No Spot", `${TITLE}: no spot symbol for ${rt.market().label}`, `${ROUTE}/status`, "← Back"));
  _spotSym = subscribeSymbol;

  // Expiry day check. NIFTY keeps BB_RSI_EXPIRY_DAY_ONLY against NIFTY's expiry;
  // another market reads its own <PAIR>_EXPIRY_DAY_ONLY (else NIFTY's) against
  // THAT market's expiry calendar.
  let _expiryBlocked = false;
  if (rt.home) {
    if ((process.env.BB_RSI_EXPIRY_DAY_ONLY || "false").toLowerCase() === "true") {
      const { isExpiryDay } = require("../services/marketData");
      const isExpiry = await isExpiryDay();
      if (!isExpiry) _expiryBlocked = true;
      log(`📅 ${TAG} Expiry-only mode: ${isExpiry ? "✅ Today is expiry — trading allowed" : "❌ Not expiry day — entries blocked"}`);
    }
  } else if (rt.expiryDayOnly()) {
    const isExpiry = rt.isExpiryDay();
    if (!isExpiry) _expiryBlocked = true;
    log(`📅 ${TAG} Expiry-only mode (${rt.market().label}): ${isExpiry ? "✅ Today is expiry — trading allowed" : "❌ Not this market's expiry day — entries blocked"}`);
  }

  // Reset state
  state = {
    running: true, position: null, candles: [], currentBar: null, barStartTime: null,
    log: [], sessionTrades: [], sessionStart: new Date().toISOString(),
    sessionPnl: 0, _wins: 0, _losses: 0, tickCount: 0, lastTickTime: null, lastTickPrice: null,
    optionLtp: null, optionSymbol: null, optionChart: null,
    _reentryBlockUntil: tradeGuards.dayCapUntil(MODE),
    _expiryDayBlocked: _expiryBlocked,
    _armedSignal: null, _entryInFlight: false,
    _simSession: false,   // a real session — persistence is live again
    _pnlSaved: false,
  };
  _entryGen++;
  // Safety net: a block stranded by a previous session (position never exited)
  // would otherwise shrink the shared pool for the rest of the process.
  capitalPool.clear(MODE);

  rt.socketSlot.set();

  // Pre-load history
  await preloadHistory();

  // Start VIX polling
  if (_vixOn()) {
    resetVixCache();
    fetchLiveVix({ force: true }).catch(() => {});
  }
  // NOTE: do NOT reset the OI series on start — it is global NIFTY-futures OI shared
  // by all strategies (which run in parallel); a reset here would wipe another
  // running strategy's warmed series. Overnight/stale series is auto-discarded by
  // STALE_GAP_MS in oiFilter.recordOiSample.

  // Tick-recorder session-start snapshot
  state._sessionId = `${rt.replayMode}:${Date.now()}`;
  try {
    tickRecorder.recordSessionStart({
      mode: rt.replayMode,
      sessionId: state._sessionId,
      settings: tickRecorder.snapshotSettings(),
      warmup:   state.candles.map(c => ({ ...c })),
      vix:      getCachedVix(),
      meta: {
        instrument:       rt.instrumentName(),
        resolutionMin:    BB_RSI_RES,
        expiryDayBlocked: _expiryBlocked,
        spotSymbol:       SPOT(),
        sessionStartISO:  state.sessionStart,
      },
    });
  } catch (_) {}

  // Socket: piggyback if already running, else start our own
  // NIFTY's callback names no index (the socket's default, NIFTY 50); another
  // market binds its callback to its own spot so it never sees NIFTY's ticks.
  const _cbSym = rt.home ? [] : [subscribeSymbol];
  if (socketManager.isRunning()) {
    socketManager.addCallback(CALLBACK_ID, onTick, log, ..._cbSym);
    log(`📡 ${TAG} Piggybacking on existing WebSocket`);
  } else {
    socketManager.start(subscribeSymbol, () => {}, log); // dummy primary callback
    socketManager.addCallback(CALLBACK_ID, onTick, log, ..._cbSym);
    log(`📡 ${TAG} Started WebSocket (own instance)`);
  }

  // Auto-stop
  scheduleAutoStop((msg) => {
    log(msg);
    stopSession();
  });

  log(`🟢 ${TAG} Session started — ${BB_RSI_RES}-min candles`);

  notifyStarted({
    mode: NOTIFY_MODE,
    text: [
      `📄 ${TITLE} PAPER — STARTED`,
      ``,
      `📅 ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "2-digit", month: "short", year: "numeric" })}`,
      `🕐 ${new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST`,
      ``,
      `Strategy  : ${bbRsiStrategy.NAME || "BB_RSI"}`,
      `Resolution: ${BB_RSI_RES}-min candles`,
      `Window    : ${_env(`${PREFIX}_ENTRY_START`) || "09:20"} → ${_env(`${PREFIX}_ENTRY_END`) || "15:10"} IST`,
      _expiryBlocked ? `\n⚠️ Expiry-only mode: entries blocked (not expiry day)` : null,
    ].filter(l => l !== null).join("\n"),
  });

  res.redirect(`${ROUTE}/status`);
});

function stopSession() {
  if (!state.running) return;

  // Exit any open position
  if (state.position) {
    simulateSell(state.lastTickPrice || state.position.entryPrice, "Session stopped", state.lastTickPrice);
  }

  state.running = false;
  stopOptionPolling();

  try {
    tickRecorder.recordSessionStop({
      mode: rt.replayMode,
      sessionId: state._sessionId || null,
      reason: state._simMode ? "sim_stop" : "user_stop",
    });
  } catch (_) {}

  // Stop tick simulator if in sim mode
  if (state._simMode) {
    tickSimulator.stop();
    state._simMode = false;
    state._simScenario = null;
  }

  socketManager.removeCallback(CALLBACK_ID);

  // Clear THIS mode first, then stop the shared Fyers socket ONLY if no other
  // strategy is still subscribed. The old guard only knew about EMA_RSI_ST +
  // EMA9_VWAP, so stopping BB_RSI could tear the shared socket out from under a
  // live ORB / PA / Trend_PB position (its per-tick stop would stop firing).
  rt.socketSlot.clear();
  if (!sharedSocketState.isAnyActive() && socketManager.isRunning()) {
    socketManager.stop();
  }

  if (_autoStopTimer) { clearTimeout(_autoStopTimer); _autoStopTimer = null; }

  // ── Simulation isolation ────────────────────────────────────────────────────
  // onSimDone() clears only _simMode, so a Stop after a finished /simulate run
  // pushed the synthetic trades into bb_rsi_paper_trades.json, moved totalPnl (and with it the
  // shared capital pool) and Telegrammed a day report. Never persist or broadcast it.
  if (state._simSession) {
    log(`🧪 ${TAG} Simulation session — NOT written to paper history (${state.sessionTrades.length} trade(s), PnL ₹${state.sessionPnl}).`);
    return;
  }

  // Save session
  if (state.sessionTrades.length > 0) {
    try {
      const data = loadBbRsiData();
      data.sessions.push({
        date:     state.sessionStart,
        strategy: bbRsiStrategy.NAME,
        pnl:      state.sessionPnl,
        trades:   state.sessionTrades,
      });
      data.totalPnl = parseFloat((data.totalPnl + state.sessionPnl).toFixed(2));
      saveBbRsiData(data);
      state._pnlSaved = true;   // same step the file's totalPnl gained it
      capitalPool.sessionSaved(MODE);
      log(`💾 ${TAG} Session saved — ${state.sessionTrades.length} trades, PnL: ₹${state.sessionPnl}`);
    } catch (err) {
      log(`⚠️ ${TAG} Save failed: ${err.message}`);
    }
  }

  log(`🔴 ${TAG} Session stopped`);

  notifyDayReport({
    mode: NOTIFY_MODE,
    sessionTrades: state.sessionTrades,
    sessionPnl:    state.sessionPnl,
    sessionStart:  state.sessionStart,
  });
}

router.get("/stop", (req, res) => {
  stopSession();
  res.redirect(`${ROUTE}/status`);
});

router.get("/exit", (req, res) => {
  if (state.position) {
    simulateSell(state.lastTickPrice || state.position.entryPrice, "Manual exit", state.lastTickPrice);
  }
  res.redirect(`${ROUTE}/status`);
});

// ── Manual entry ────────────────────────────────────────────────────────────
router.post("/manualEntry", async (req, res) => {
  if (!state.running) return res.status(400).json({ success: false, error: `${TITLE} paper is not running.` });
  if (state.position) return res.status(400).json({ success: false, error: "Already in a position. Exit first." });
  const { side } = req.body || {};
  if (side !== "CE" && side !== "PE") return res.status(400).json({ success: false, error: "Side must be CE or PE." });
  const spot = state.lastTickPrice || (state.currentBar ? state.currentBar.close : null);
  if (!spot) return res.status(400).json({ success: false, error: "No market data yet." });

  const _sid = _entryGen;
  try {
    const optResult = await _resolveEntrySymbol(spot, side);
    // Another market refuses an unresolvable contract (no premium → spot-proxy P&L).
    if (!rt.home && (optResult.invalid || !optResult.symbol)) {
      return res.status(400).json({ success: false, error: `No valid ${side} contract for ${rt.market().label} at spot ${spot} — entry refused.` });
    }
    // /stop (or a stop + restart) may have run during the lookup — see _entryGen.
    if (state.position || !state.running || _entryGen !== _sid) {
      return res.status(409).json({ success: false, error: "Session stopped or position opened during symbol lookup — entry dropped" });
    }
    const symbol = optResult.symbol;
    const qty = rt.lotQty();
    log(`🖐️ ${TAG} MANUAL ENTRY ${side} @ spot ₹${spot}`);
    simulateBuy(symbol, side, qty, spot, `Manual ${side} entry`, spot);
    if (!state.position || !/^Manual/.test(String(state.position.reason || ""))) {
      // simulateBuy refused (capital gate or a guard) — it has already logged why.
      return res.status(409).json({ success: false, error: "Entry refused — see the paper log for the reason" });
    }
    return res.json({ success: true, spot, side, sl: null, symbol });
  } catch (e) {
    log(`❌ ${TAG} Manual entry failed: ${e.message}`);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ── Chart data for Lightweight Charts widget ────────────────────────────────
router.get("/status/chart-data", async (req, res) => {
  try {
    // After a restart we restore the Session Trades but not the live candle series.
    // When stopped with restored trades and no live candles, backfill the spot
    // candles for the trades' day so the chart draws them with their markers.
    let srcCandles = state.candles;
    if (!state.running && srcCandles.length === 0 && (state.sessionTrades || []).length > 0) {
      srcCandles = await chartBackfill.candlesForRestoredTrades(SPOT(), BB_RSI_RES, state.sessionTrades);
    }
    const candles = srcCandles.map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
    // Only include the partial currentBar during market hours — pre-market ticks
    // have wide spreads / stale prints that produce a junk spike on the chart.
    if (state.currentBar && (state._simMode || isMarketHours())) {
      candles.push({ time: state.currentBar.time, open: state.currentBar.open, high: state.currentBar.high, low: state.currentBar.low, close: state.currentBar.close });
    }

    // BB overlay (same params as the strategy) — aligned with candles
    const BB_PERIOD = parseInt(_env(`${PREFIX}_BB_PERIOD`) || "30", 10);
    const BB_STDDEV = parseFloat(_env(`${PREFIX}_BB_STDDEV`) || "2");
    let bbUpper = [], bbMiddle = [], bbLower = [];
    if (candles.length >= BB_PERIOD) {
      const closes = candles.map(c => c.close);
      const bbArr = BollingerBands.calculate({ period: BB_PERIOD, stdDev: BB_STDDEV, values: closes });
      const offset = candles.length - bbArr.length;
      for (let i = 0; i < bbArr.length; i++) {
        const t = candles[i + offset].time;
        bbUpper.push({ time: t, value: parseFloat(bbArr[i].upper.toFixed(2)) });
        bbMiddle.push({ time: t, value: parseFloat(bbArr[i].middle.toFixed(2)) });
        bbLower.push({ time: t, value: parseFloat(bbArr[i].lower.toFixed(2)) });
      }
    }

    // RSI(14) overlay (closes) — drawn on its own bottom scale by the chart
    const RSI_PERIOD = parseInt(_env(`${PREFIX}_RSI_PERIOD`) || "14", 10);
    let rsiSeries = [];
    if (candles.length >= RSI_PERIOD + 1) {
      try {
        const arr = RSI.calculate({ period: RSI_PERIOD, values: candles.map(c => c.close) });
        const off = candles.length - arr.length;
        for (let i = 0; i < arr.length; i++) {
          rsiSeries.push({ time: candles[i + off].time, value: parseFloat(arr[i].toFixed(2)) });
        }
      } catch (_) { /* ignore */ }
    }

    // ADX(14) overlay — drawn on its own bottom scale (trend-strength subplot)
    let adxSeries = [];
    if (candles.length >= 28) {
      try {
        const arr = ADX.calculate({ period: 14, high: candles.map(c => c.high), low: candles.map(c => c.low), close: candles.map(c => c.close) });
        const off = candles.length - arr.length;
        for (let i = 0; i < arr.length; i++) {
          adxSeries.push({ time: candles[i + off].time, value: parseFloat(arr[i].adx.toFixed(2)) });
        }
      } catch (_) { /* ignore */ }
    }

    const shortReason = (r) => {
      if (!r) return "";
      // Extract trigger compactly: "CE BB↓ RSI 22" style. Arrows point at the band the
      // fade came off — CE from BELOW the lower band, PE from ABOVE the upper.
      const m = /RSI\s*[=:]?\s*(\d+)/i.exec(r);
      const rsiTxt = m ? " RSI " + m[1] : "";
      const side = /^CE/i.test(r) ? "CE BB↓" : /^PE/i.test(r) ? "PE BB↑" : "";
      return side + rsiTxt;
    };

    const markers = [];
    for (const t of state.sessionTrades) {
      if (t.entryPrice && t.entryBarTime) {
        const reasonTxt = shortReason(t.entryReason || "");
        const lbl = reasonTxt || (t.side + " @ " + t.entryPrice.toFixed(0));
        markers.push({ time: t.entryBarTime, position: 'belowBar', color: '#3b82f6', shape: 'arrowUp', text: lbl });
      }
      if (t.exitPrice && t.exitBarTime) { const w = t.pnl > 0; markers.push({ time: t.exitBarTime, position: 'aboveBar', color: w ? '#10b981' : '#ef4444', shape: 'arrowDown', text: 'Exit ' + (w ? '+' : '') + (t.pnl ? t.pnl.toFixed(0) : '') }); }
    }
    const entryPrice = state.position && state.position.entryPrice ? state.position.entryPrice : null;
    const armedTrigger = state._armedSignal ? state._armedSignal.triggerLevel : null;
    const armedSide    = state._armedSignal ? state._armedSignal.side : null;
    return res.json({ candles, markers, entryPrice, armedTrigger, armedSide, bbUpper, bbMiddle, bbLower,
      optionChart: optionChart.buildPayload({ store: state.optionChart, position: state.position, trades: state.sessionTrades }),
      adx: adxSeries,
      adxMax: parseFloat(_env(`${PREFIX}_ADX_MAX`) || "30"),
      rsi: rsiSeries,
      rsiCeMax: parseFloat(_env(`${PREFIX}_RSI_CE_THRESHOLD`) || "25"),
      rsiPeMin: parseFloat(_env(`${PREFIX}_RSI_PE_THRESHOLD`) || "75") });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Status data (AJAX poll) ─────────────────────────────────────────────────

router.get("/status/data", (req, res) => {
  const pos = state.position;
  const data = loadBbRsiData();

  // Unrealised PnL — option premium if available, else spot proxy (minus charges)
  const isFut = rt.instrumentName() === "NIFTY_FUTURES";
  let unrealised = 0;
  if (pos && state.lastTickPrice) {
    const optEntry = pos.optionEntryLtp;
    const optCurr  = state.optionLtp || pos.optionCurrentLtp;
    const _q = pos.qty || rt.lotQty();
    if (optEntry && optCurr && optEntry > 0) {
      const _c = _charges({ broker: "fyers", isFutures: isFut, exitPremium: optCurr, entryPremium: optEntry, qty: _q });
      unrealised = parseFloat(((optCurr - optEntry) * _q - _c).toFixed(2));
    } else {
      const _c = _charges({ broker: "fyers", isFutures: isFut, exitPremium: state.lastTickPrice, entryPremium: pos.entryPrice, qty: _q });
      unrealised = parseFloat(((state.lastTickPrice - pos.entryPrice) * (pos.side === "CE" ? 1 : -1) * _q - _c).toFixed(2));
    }
  }

  const optEntryLtp   = pos ? (pos.optionEntryLtp || null) : null;
  const optCurrentLtp = pos ? (state.optionLtp || pos.optionCurrentLtp || null) : null;
  const _chgForPrem = (optEntryLtp && optCurrentLtp)
    ? _charges({ broker: "fyers", isFutures: isFut, exitPremium: optCurrentLtp, entryPremium: optEntryLtp, qty: pos ? pos.qty : 0 }) : 0;
  const optPremiumPnl = (optEntryLtp && optCurrentLtp)
    ? parseFloat(((optCurrentLtp - optEntryLtp) * (pos ? pos.qty : 0) - _chgForPrem).toFixed(2)) : null;
  const optPremiumMove = (optEntryLtp && optCurrentLtp)
    ? parseFloat((optCurrentLtp - optEntryLtp).toFixed(2)) : null;
  const optPremiumPct  = (optEntryLtp && optCurrentLtp && optEntryLtp > 0)
    ? parseFloat(((optCurrentLtp - optEntryLtp) / optEntryLtp * 100).toFixed(2)) : null;
  const liveClose    = state.lastTickPrice || null;
  const pointsMoved  = pos && liveClose
    ? parseFloat(((liveClose - pos.entryPrice) * (pos.side === "CE" ? 1 : -1)).toFixed(2)) : 0;

  res.json({
    running:       state.running,
    tickCount:     state.tickCount,
    lastTickPrice: state.lastTickPrice,
    lastTickTime:  state.lastTickTime ? new Date(state.lastTickTime).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" }) : null,
    candleCount:   state.candles.length,
    sessionStart:  state.sessionStart,
    capital:       data.capital,
    totalPnl:      data.totalPnl,
    currentBar:    state.currentBar ? {
      open:  state.currentBar.open,
      high:  state.currentBar.high,
      low:   state.currentBar.low,
      close: state.currentBar.close,
    } : null,
    // Confirmation candle: armed signal awaiting next-candle cross (null when not armed).
    armed: state._armedSignal ? { side: state._armedSignal.side, triggerLevel: state._armedSignal.triggerLevel } : null,
    position: pos ? {
      side:              pos.side,
      symbol:            pos.symbol,
      qty:               pos.qty,
      entryPrice:        pos.entryPrice,
      entryTime:         pos.entryTime,
      bestPrice:         pos.bestPrice,
      peakPnl:           pos.peakPnl || 0,
      candlesHeld:       pos.candlesHeld,
      optionStrike:      pos.optionStrike,
      optionExpiry:      pos.optionExpiry,
      optionType:        pos.optionType,
      optionEntryLtp:    optEntryLtp,
      optionCurrentLtp:  optCurrentLtp,
      optPremiumPnl,
      optPremiumMove,
      optPremiumPct,
      liveClose,
      pointsMoved,
    } : null,
    sessionPnl:    state.sessionPnl,
    unrealised,
    staleSession:  state._staleSession || false,
    tradeCount:    state.sessionTrades.length,
    wins:          state._wins || 0,
    losses:        state._losses || 0,
    simMode:       state._simMode || false,
    simScenario:   state._simScenario || null,
    logTotal:      state.log.length,
    logs:          reverseSlice(state.log, 100),
    trades: [...(state.sessionTrades || [])].reverse().map(t => ({
      side:         t.side           || "",
      symbol:       t.symbol         || "",
      strike:       t.optionStrike   || "",
      expiry:       t.optionExpiry   || "",
      optionType:   t.optionType     || t.side || "",
      qty:          t.qty            || 0,
      entry:        t.entryTime      || "",
      exit:         t.exitTime       || "",
      entryBarTime: t.entryBarTime   || null,
      exitBarTime:  t.exitBarTime    || null,
      eSpot:        t.spotAtEntry    || t.entryPrice || 0,
      eOpt:         t.optionEntryLtp || null,
      eSl:          t.stopLoss       || null,
      xSpot:        t.spotAtExit     || t.exitPrice  || 0,
      xOpt:         t.optionExitLtp  || null,
      peakOpt:      t.bestOptionLtp  || null,
      pnl:          typeof t.pnl === "number" ? t.pnl : null,
      pnlMode:      t.pnlMode        || "",
      entryReason:  t.entryReason    || "",
      reason:       t.exitReason     || "",
    })),
    optionLtp:     state.optionLtp,
  });
});

// ── Status page ─────────────────────────────────────────────────────────────

router.get("/status", (req, res) => {
  const liveActive  = false;
  const pos         = state.position;
  const data        = loadBbRsiData();

  // VIX details for top-bar display (bb_rsi-specific threshold)
  const _vix          = getCachedVix();
  const _vixEnabled   = _vixOn();
  const _vixMaxEntry  = _vixScoped(() => vixFilter.getVixMaxEntry("bb_rsi"));
  const _vixStrongOnly = Infinity; // bb_rsi does not use STRONG_ONLY — disable that branch in the badge

  // Unrealised PnL (minus charges to match exit P&L)
  const isFut2 = rt.instrumentName() === "NIFTY_FUTURES";
  let unrealisedPnl = 0;
  if (pos && state.lastTickPrice) {
    const optEntry = pos.optionEntryLtp;
    const optCurr  = state.optionLtp || pos.optionCurrentLtp;
    const _q2 = pos.qty || rt.lotQty();
    if (optEntry && optCurr && optEntry > 0) {
      const _c2 = _charges({ broker: "fyers", isFutures: isFut2, exitPremium: optCurr, entryPremium: optEntry, qty: _q2 });
      unrealisedPnl = parseFloat(((optCurr - optEntry) * _q2 - _c2).toFixed(2));
    } else {
      const _c2 = _charges({ broker: "fyers", isFutures: isFut2, exitPremium: state.lastTickPrice, entryPremium: pos.entryPrice, qty: _q2 });
      unrealisedPnl = parseFloat(((state.lastTickPrice - pos.entryPrice) * (pos.side === "CE" ? 1 : -1) * _q2 - _c2).toFixed(2));
    }
  }

  const inr = (n) => typeof n === "number"
    ? `\u20b9${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "\u2014";
  const pnlColor = (n) => n >= 0 ? "#10b981" : "#ef4444";

  const wins   = state.sessionTrades.filter(t => t.pnl > 0).length;
  const losses = state.sessionTrades.filter(t => t.pnl < 0).length;

  const liveClose = state.lastTickPrice || null;
  const pointsMoved = pos && liveClose
    ? parseFloat(((liveClose - pos.entryPrice) * (pos.side === "CE" ? 1 : -1)).toFixed(2))
    : 0;

  // ATM/ITM badge
  const atmStrike = pos ? rt.atmOf(pos.entryPrice) : null;
  const strikeLabel = pos && pos.optionStrike
    ? (pos.optionStrike === atmStrike ? "ATM" : pos.optionStrike < atmStrike ? (pos.side === "CE" ? "ITM" : "OTM") : (pos.side === "PE" ? "ITM" : "OTM"))
    : "\u2014";
  const strikeBadgeColor = strikeLabel === "ATM" ? "#3b82f6" : strikeLabel === "ITM" ? "#10b981" : "#ef4444";

  // Option premium calcs
  const optEntryLtp   = pos ? (pos.optionEntryLtp || null) : null;
  const optCurrentLtp = pos ? (state.optionLtp || pos.optionCurrentLtp || null) : null;
  const _chgForPrem2 = (optEntryLtp && optCurrentLtp)
    ? _charges({ broker: "fyers", isFutures: isFut2, exitPremium: optCurrentLtp, entryPremium: optEntryLtp, qty: pos ? pos.qty : 0 }) : 0;
  const optPremiumPnl = (optEntryLtp && optCurrentLtp)
    ? parseFloat(((optCurrentLtp - optEntryLtp) * (pos ? pos.qty : 0) - _chgForPrem2).toFixed(2)) : null;
  const optPremiumMove = (optEntryLtp && optCurrentLtp)
    ? parseFloat((optCurrentLtp - optEntryLtp).toFixed(2)) : null;
  const optPremiumPct  = (optEntryLtp && optCurrentLtp && optEntryLtp > 0)
    ? parseFloat(((optCurrentLtp - optEntryLtp) / optEntryLtp * 100).toFixed(2)) : null;

  // Position HTML — matching paperTrade layout
  const posHtml = pos ? `
    <div style="background:#0a1f0a;border:1px solid #065f46;border-radius:12px;padding:20px 24px;">

      <!-- Header: status + entry time + EXIT BUTTON -->
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
        <div style="display:flex;align-items:center;gap:10px;">
          <span style="width:10px;height:10px;border-radius:50%;background:#10b981;display:inline-block;animation:pulse 1.5s infinite;"></span>
          <span style="font-size:0.8rem;font-weight:700;color:#10b981;text-transform:uppercase;letter-spacing:1px;">Open Position</span>
          <span style="font-size:0.72rem;color:var(--muted-1,#8ba1c2);">Since ${fmtISTDateTime(pos.entryTime)}</span>
        </div>
        <button onclick="spHandleExit(this)"
           style="display:inline-flex;align-items:center;gap:7px;background:#7f1d1d;border:1px solid #ef4444;color:#fca5a5;font-size:0.8rem;font-weight:700;padding:9px 18px;border-radius:8px;cursor:pointer;font-family:inherit;transition:background 0.15s;"
           onmouseover="this.style.background='#991b1b'" onmouseout="this.style.background='#7f1d1d'">
          Exit Trade Now
        </button>
      </div>

      <!-- Option Identity Banner -->
      <div style="background:#071a12;border:1px solid #134e35;border-radius:10px;padding:14px 18px;margin-bottom:16px;">
        <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span style="font-size:2.2rem;font-weight:900;color:${pos.side === "CE" ? "#10b981" : "#ef4444"};">${pos.side}</span>
            <div>
              <div style="font-size:0.72rem;color:${pos.side === "CE" ? "#10b981" : "#ef4444"};">${pos.side === "CE" ? "CALL \u00b7 Bullish" : "PUT \u00b7 Bearish"}</div>
              <span style="font-size:0.65rem;font-weight:700;background:${strikeBadgeColor}22;color:${strikeBadgeColor};border:1px solid ${strikeBadgeColor}44;padding:2px 7px;border-radius:4px;">${strikeLabel}</span>
            </div>
          </div>
          <div style="width:1px;height:44px;background:#134e35;"></div>
          <div>
            <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Strike</div>
            <div style="font-size:1.6rem;font-weight:800;color:#fff;font-family:monospace;">${pos.optionStrike ? pos.optionStrike.toLocaleString("en-IN") : "\u2014"}</div>
          </div>
          <div style="width:1px;height:44px;background:#134e35;"></div>
          <div>
            <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Expiry</div>
            <div style="font-size:1.1rem;font-weight:700;color:#f59e0b;">${pos.optionExpiry || "\u2014"}</div>
          </div>
          <div style="width:1px;height:44px;background:#134e35;"></div>
          <div>
            <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Qty / Lots</div>
            <div style="font-size:1.1rem;font-weight:700;color:#fff;">${pos.qty} <span style="font-size:0.72rem;color:var(--muted-1,#8ba1c2);">(${(pos.qty / (rt.home ? (instrumentConfig.LOT_SIZE[instrumentConfig.INSTRUMENT] || 65) : _lotUnit())).toFixed(0)} lot)</span></div>
          </div>
          <div style="width:1px;height:44px;background:#134e35;flex-shrink:0;"></div>
          <div style="flex:1;min-width:200px;">
            <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:3px;">Full Symbol</div>
            <div style="font-size:0.82rem;font-weight:600;color:#c8d8f0;font-family:monospace;word-break:break-all;">${pos.symbol}</div>
          </div>
        </div>
      </div>

      <!-- Option Premium Section -->
      <div style="background:#0a0f24;border:2px solid #3b82f6;border-radius:12px;padding:18px 20px;margin-bottom:14px;">
        <div style="font-size:0.68rem;font-weight:700;color:#3b82f6;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:14px;">${rt.instrumentName() === "NIFTY_FUTURES" ? `Futures Price (${pos.side === "CE" ? "LONG" : "SHORT"})` : `Option Premium (${pos.optionType || pos.side} Price)`}</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:14px;align-items:center;">
          <!-- Entry Premium -->
          <div style="text-align:center;padding:12px;background:#071a3e;border:1px solid #1e3a5f;border-radius:10px;">
            <div style="font-size:0.63rem;color:#60a5fa;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Entry Price</div>
            <div id="ajax-opt-entry-ltp" style="font-size:2rem;font-weight:800;color:#60a5fa;font-family:monospace;line-height:1;">
              ${optEntryLtp ? "\u20b9" + optEntryLtp.toFixed(2) : '<span style="font-size:1rem;color:#f59e0b;">Fetching...</span>'}
            </div>
            <div style="font-size:0.68rem;color:var(--muted-1,#8ba1c2);margin-top:4px;">${optEntryLtp ? "captured at entry" : "first REST poll in ~3s"}</div>
          </div>
          <!-- Arrow -->
          <div style="text-align:center;font-size:1.8rem;color:${optPremiumMove !== null ? (optPremiumMove >= 0 ? "#10b981" : "#ef4444") : "#8ba1c2"};">\u2192</div>
          <!-- Current Premium -->
          <div style="text-align:center;padding:12px;background:${optCurrentLtp && optEntryLtp ? (optCurrentLtp >= optEntryLtp ? "#071a0f" : "#1a0707") : "#0d1320"};border:2px solid ${optCurrentLtp && optEntryLtp ? (optCurrentLtp >= optEntryLtp ? "#10b981" : "#ef4444") : "#4a6080"};border-radius:10px;">
            <div style="font-size:0.63rem;color:${optCurrentLtp && optEntryLtp ? (optCurrentLtp >= optEntryLtp ? "#10b981" : "#ef4444") : "#8ba1c2"};text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Current LTP</div>
            <div id="ajax-opt-current-ltp" style="font-size:2rem;font-weight:800;color:${optCurrentLtp && optEntryLtp ? (optCurrentLtp >= optEntryLtp ? "#10b981" : "#ef4444") : "#fff"};font-family:monospace;line-height:1;">
              ${optCurrentLtp ? "\u20b9" + optCurrentLtp.toFixed(2) : "\u23f3"}
            </div>
            <div id="ajax-opt-move" style="font-size:0.72rem;font-weight:700;margin-top:6px;color:${optPremiumMove !== null ? (optPremiumMove >= 0 ? "#10b981" : "#ef4444") : "#f59e0b"};">
              ${optPremiumMove !== null ? (optPremiumMove >= 0 ? "\u25b2 +" : "\u25bc ") + "\u20b9" + Math.abs(optPremiumMove).toFixed(2) + " pts" : "\u23f3 Polling REST feed..."}
            </div>
            <div id="ajax-opt-pct" style="font-size:1.1rem;font-weight:800;margin-top:4px;color:${optPremiumPct !== null ? (optPremiumPct >= 0 ? "#10b981" : "#ef4444") : "#8ba1c2"};font-family:monospace;">
              ${optPremiumPct !== null ? (optPremiumPct >= 0 ? "+" : "") + optPremiumPct.toFixed(2) + "%" : "\u2014"}
            </div>
          </div>
          <!-- Option P&L -->
          <div style="text-align:center;padding:12px;background:${optPremiumPnl !== null ? (optPremiumPnl >= 0 ? "#071a0f" : "#1a0707") : "#0d1320"};border:1px solid ${optPremiumPnl !== null ? (optPremiumPnl >= 0 ? "#065f46" : "#7f1d1d") : "#1a2236"};border-radius:10px;">
            <div style="font-size:0.63rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Unrealised P&L</div>
            <div id="ajax-opt-pnl" style="font-size:1.8rem;font-weight:800;color:${optPremiumPnl !== null ? (optPremiumPnl >= 0 ? "#10b981" : "#ef4444") : "#fff"};font-family:monospace;line-height:1;">
              ${optPremiumPnl !== null ? (optPremiumPnl >= 0 ? "+" : "") + "\u20b9" + optPremiumPnl.toLocaleString("en-IN", {minimumFractionDigits:2, maximumFractionDigits:2}) : "\u2014"}
            </div>
            <div style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-top:4px;">${pos.qty} qty \u00b7 after charges</div>
          </div>
        </div>
      </div>

      <!-- Secondary grid: NIFTY spot + peak P&L + candles held -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:12px;">
        <div style="background:#071a12;border:1px solid #134e35;border-radius:8px;padding:12px 14px;">
          <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">${SPOT_LABEL} Spot @ Entry</div>
          <div style="font-size:1.05rem;font-weight:700;color:#c8d8f0;">${inr(pos.entryPrice)}</div>
        </div>
        <div style="background:#071a12;border:1px solid #134e35;border-radius:8px;padding:12px 14px;">
          <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">${SPOT_LABEL} LTP</div>
          <div id="ajax-nifty-ltp" style="font-size:1.05rem;font-weight:700;color:#c8d8f0;">${inr(liveClose)}</div>
          <div id="ajax-nifty-move" style="font-size:0.63rem;color:${pointsMoved >= 0 ? "#10b981" : "#ef4444"};margin-top:2px;">${pointsMoved >= 0 ? "\u25b2" : "\u25bc"} ${Math.abs(pointsMoved).toFixed(1)} pts</div>
        </div>
        <div style="background:#071a12;border:1px solid #134e35;border-radius:8px;padding:12px 14px;">
          <div style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">Peak P&L</div>
          <div id="ajax-peak-pnl" style="font-size:1.05rem;font-weight:700;color:${(pos.peakPnl || 0) >= 0 ? "#10b981" : "#ef4444"};">${(pos.peakPnl || 0) >= 0 ? "+" : ""}${inr(pos.peakPnl || 0)}</div>
        </div>
        <div style="background:#071a12;border:1px solid #134e35;border-radius:8px;padding:8px 10px;">
          <div style="font-size:0.55rem;color:var(--muted-1,#8ba1c2);text-transform:uppercase;letter-spacing:1px;margin-bottom:2px;">Candles Held</div>
          <div id="ajax-pos-candles" style="font-size:0.9rem;font-weight:700;color:#c8d8f0;">${pos.candlesHeld || 0} <span style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);">candles</span></div>
        </div>
      </div>
      ${pos.reason ? `<div style="padding:10px 14px;background:#071a12;border-radius:8px;font-size:0.73rem;color:#a7f3d0;line-height:1.5;">Entry: ${pos.reason}</div>` : ""}
    </div>` : `
    <div style="background:#0d1320;border:1px solid ${state._armedSignal ? '#7a5b16' : '#1a2236'};border-radius:12px;padding:20px 24px;text-align:center;">
      <div id="ajax-flat-banner" style="font-size:0.9rem;font-weight:600;color:${state._armedSignal ? '#f59e0b' : '#8ba1c2'};margin-bottom:14px;">${state._armedSignal ? `\ud83c\udfaf ARMED ${state._armedSignal.side} \u2014 waiting for next candle to cross ${state._armedSignal.triggerLevel} (${state._armedSignal.side === 'CE' ? 'above' : 'below'}) to enter` : 'FLAT \u2014 Waiting for entry signal'}</div>
      ${state.running ? `<div style="display:flex;gap:10px;justify-content:center;">
        <button onclick="spManualEntry('CE')" style="padding:8px 24px;background:rgba(16,185,129,0.15);color:#10b981;border:1px solid rgba(16,185,129,0.3);border-radius:8px;font-size:0.85rem;font-weight:700;cursor:pointer;font-family:'IBM Plex Mono',monospace;">\u25b2 Manual CE</button>
        <button onclick="spManualEntry('PE')" style="padding:8px 24px;background:rgba(239,68,68,0.15);color:#f87171;border:1px solid rgba(239,68,68,0.3);border-radius:8px;font-size:0.85rem;font-weight:700;cursor:pointer;font-family:'IBM Plex Mono',monospace;">\u25bc Manual PE</button>
      </div>` : ''}
    </div>`;

  // Trades data for client-side table
  const tradesJSON = JSON.stringify([...(state.sessionTrades || [])].reverse().map(t => ({
    side:         t.side           || "",
    symbol:       t.symbol         || "",
    strike:       t.optionStrike   || "",
    expiry:       t.optionExpiry   || "",
    optionType:   t.optionType     || t.side || "",
    qty:          t.qty            || 0,
    entry:        t.entryTime      || "",
    exit:         t.exitTime       || "",
    entryBarTime: t.entryBarTime   || null,
    exitBarTime:  t.exitBarTime    || null,
    eSpot:        t.spotAtEntry    || t.entryPrice || 0,
    eOpt:         t.optionEntryLtp || null,
    eSl:          t.stopLoss       || t.initialStopLoss || null,
    xSpot:        t.spotAtExit     || t.exitPrice  || 0,
    xOpt:         t.optionExitLtp  || null,
    peakOpt:      t.bestOptionLtp  || null,
    pnl:          typeof t.pnl === "number" ? t.pnl : null,
    pnlMode:      t.pnlMode        || "",
    entryReason:  t.entryReason    || t.reason || "",
    reason:       t.exitReason     || "",
  }))).replace(/<\/script>/gi, "<\\/script>").replace(/`/g, "\\u0060").replace(/\$/g, "\\u0024");

  // Logs JSON for initial render
  const allLogs = [...state.log].reverse();
  const logsJSON = JSON.stringify(allLogs)
    .replace(/<\/script>/gi, "<\\/script>")
    .replace(/`/g, "\\u0060")
    .replace(/\$/g, "\\u0024");

  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${TITLE} Paper \u2014 ${bbRsiStrategy.NAME}</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>\u26a1</text></svg>">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;600&display=swap" rel="stylesheet">
<script src="/vendor/lightweight-charts.standalone.production.js"></script>
<style>
${sidebarCSS()}
${modalCSS()}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'Inter',sans-serif;background:#060810;color:#c0d0e8;min-height:100vh;display:flex;flex-direction:column;}
.main-content{flex:1;padding:28px 32px;margin-left:200px;}
@media(max-width:768px){.main-content{margin-left:0;padding:16px;}}

/* Top bar */
.top-bar{display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;flex-wrap:wrap;gap:10px;}
.top-bar-title{font-size:1.15rem;font-weight:700;color:#e0eaf8;}
.top-bar-meta{font-size:0.68rem;color:var(--muted-1,#8ba1c2);margin-top:3px;}
.top-bar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.top-bar-badge{font-size:0.65rem;font-weight:700;padding:4px 10px;border-radius:6px;text-transform:uppercase;letter-spacing:0.8px;display:inline-flex;align-items:center;gap:5px;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);}
.badge-running{background:#064e3b;color:#34d399;border:1px solid #10b981;}
.badge-stopped{background:#1c1017;color:#ef4444;border:1px solid #ef4444;}

/* Capital strip */
.capital-strip{display:flex;background:#0d1320;border:1px solid #1a2236;border-radius:9px;overflow:hidden;margin-bottom:14px;}
.cap-cell{flex:1;padding:11px 16px;border-right:1px solid #1a2236;}
.cap-cell:last-child{border-right:none;}
.cap-label{font-size:0.56rem;text-transform:uppercase;letter-spacing:1.5px;color:var(--muted-1,#8ba1c2);margin-bottom:4px;}
.cap-val{font-size:1rem;font-weight:700;font-family:'IBM Plex Mono',monospace;color:#c8d8f0;}

/* Stat cards */
.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:9px;margin-bottom:16px;}
.sc{background:#0d1320;border:1px solid #1a2236;border-radius:8px;padding:12px 14px;position:relative;overflow:hidden;}
.sc-label{font-size:0.56rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-1,#8ba1c2);margin-bottom:5px;}
.sc-val{font-size:1rem;font-weight:700;font-family:'IBM Plex Mono',monospace;color:#c8d8f0;}
.sc-sub{font-size:0.6rem;color:var(--muted-1,#8ba1c2);margin-top:3px;}

/* Section title */
.section-title{font-size:0.58rem;font-weight:700;text-transform:uppercase;letter-spacing:2px;color:var(--muted-1,#8ba1c2);margin-bottom:8px;display:flex;align-items:center;gap:8px;}
.section-title::after{content:'';flex:1;height:0.5px;background:#1a2236;}

/* Copy buttons */
.copy-btn{background:#0d1320;border:1px solid #1a2236;color:#4a9cf5;padding:4px 12px;border-radius:6px;font-size:0.68rem;cursor:pointer;font-family:inherit;transition:all 0.15s;white-space:nowrap;}
.copy-btn:hover{background:#0a1e3d;border-color:#3b82f6;}
.copy-btn.copied{background:#064e3b;border-color:#10b981;color:#34d399;}

/* Pulse animation */
@keyframes pulse{0%,100%{opacity:1;}50%{opacity:0.4;}}

/* Mobile */
@media(max-width:640px){
  .main-content{margin-left:0;padding:14px 12px 40px;}
  .stat-grid{grid-template-columns:1fr 1fr;gap:7px;}
  .capital-strip{flex-wrap:wrap;}
  .cap-cell{min-width:50%;}
}
</style>
</head>
<body>
<div class="app-shell">
${buildSidebar(rt.sidebarKey, liveActive, state.running)}
<div class="main-content">

<!-- Top bar -->
<div class="top-bar">
  <div>
    <div class="top-bar-title">${TITLE} Paper Trade</div>
    <div class="top-bar-meta">Strategy: ${bbRsiStrategy.NAME} \u00b7 ${BB_RSI_RES}-min candles \u00b7 ${bbRsiStrategy.direction(ENG_PREFIX) === "breakout" ? "Break entry" : "Fade entry"} \u00b7 Exit: profit lock \u00b7 ${state.running ? 'Auto-refreshes every 2s' : 'Stopped'}</div>
  </div>
  <div class="top-bar-right">
    ${state.running
      ? `<span class="top-bar-badge badge-running"><span style="width:5px;height:5px;border-radius:50%;background:#10b981;display:inline-block;"></span>RUNNING</span>`
      : `<span class="top-bar-badge badge-stopped">IDLE</span>`}
    ${_vixEnabled ? `<span class="top-bar-badge" style="border-color:${_vix == null ? 'rgba(100,116,139,0.3)' : _vix > _vixMaxEntry ? 'rgba(239,68,68,0.3)' : _vix > _vixStrongOnly ? 'rgba(234,179,8,0.3)' : 'rgba(16,185,129,0.3)'};background:${_vix == null ? 'rgba(100,116,139,0.08)' : _vix > _vixMaxEntry ? 'rgba(239,68,68,0.1)' : _vix > _vixStrongOnly ? 'rgba(234,179,8,0.1)' : 'rgba(16,185,129,0.1)'};color:${_vix == null ? '#94a3b8' : _vix > _vixMaxEntry ? '#ef4444' : _vix > _vixStrongOnly ? '#eab308' : '#10b981'};">VIX ${_vix != null ? _vix.toFixed(1) : 'n/a'}${_vix != null ? (_vix > _vixMaxEntry ? ' \u00b7 BLOCKED' : _vix > _vixStrongOnly ? ' \u00b7 STRONG ONLY' : ' \u00b7 NORMAL') : ''}</span>` : ''}
    ${state.running
      ? `<button onclick="secretGo('${ROUTE}/stop', this)" style="background:#7f1d1d;border:1px solid #ef4444;color:#fca5a5;padding:5px 14px;border-radius:6px;font-size:0.72rem;font-weight:700;cursor:pointer;font-family:inherit;">Stop Session</button>`
      : `<button onclick="secretGo('${ROUTE}/start', this)" style="background:#1e40af;border:1px solid #3b82f6;color:#fff;padding:5px 14px;border-radius:6px;font-size:0.72rem;font-weight:700;cursor:pointer;font-family:inherit;">Start ${TITLE} Paper</button>`}
    <a href="${ROUTE}/history" style="background:rgba(59,130,246,0.08);border:0.5px solid rgba(59,130,246,0.3);color:#60a5fa;padding:5px 11px;border-radius:6px;font-size:0.68rem;font-weight:600;text-decoration:none;font-family:inherit;">📊 History</a>
    <button onclick="spHandleReset(this)" style="background:#07111f;border:0.5px solid #0e1e36;color:var(--muted-1,#8ba1c2);padding:5px 11px;border-radius:6px;font-size:0.68rem;font-weight:600;cursor:pointer;font-family:inherit;">↺ Reset</button>
  </div>
</div>

<!-- Capital strip -->
<div class="capital-strip">
  <div class="cap-cell">
    <div class="cap-label">Starting Capital</div>
    <div class="cap-val">\u20b9${getBbRsiCapitalFromEnv().toLocaleString("en-IN")}</div>
  </div>
  <div class="cap-cell">
    <div class="cap-label">Current Capital</div>
    <div class="cap-val" id="ajax-current-capital" style="color:${data.capital >= getBbRsiCapitalFromEnv() ? '#10b981' : '#ef4444'};">\u20b9${data.capital.toLocaleString("en-IN", {minimumFractionDigits:2,maximumFractionDigits:2})}</div>
  </div>
  <div class="cap-cell">
    <div class="cap-label">All-Time PnL</div>
    <div class="cap-val" id="ajax-alltime-pnl" style="color:${data.totalPnl >= 0 ? '#10b981' : '#ef4444'};">${data.totalPnl >= 0 ? '+' : ''}\u20b9${data.totalPnl.toLocaleString("en-IN", {minimumFractionDigits:2,maximumFractionDigits:2})}</div>
  </div>
  <div class="cap-cell" style="font-size:0.62rem;color:var(--muted-1,#8ba1c2);max-width:180px;line-height:1.5;display:flex;align-items:center;">Capital updates when sessions complete. Reset wipes history.</div>
</div>

<!-- Stat cards -->
<div class="stat-grid">
  <div class="sc" style="border-top:2px solid ${pnlColor(state.sessionPnl)};">
    <div class="sc-label">Session PnL</div>
    <div class="sc-val" id="ajax-session-pnl" style="color:${pnlColor(state.sessionPnl)};">${inr(state.sessionPnl)}</div>
  </div>
  <div class="sc" style="border-top:1.5px solid #6a5090;">
    <div class="sc-label">${state._staleSession ? "Trades (Last Session)" : "Trades Today"}</div>
    <div class="sc-val"><span id="ajax-trade-count">${state.sessionTrades.length}</span></div>
    <div id="ajax-wl" style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);margin-top:4px;">${wins}W \u00b7 ${losses}L</div>
  </div>
  <div class="sc" style="border-top:1.5px solid #a07010;">
    <div class="sc-label">Candles Loaded</div>
    <div class="sc-val" id="ajax-candle-count" style="color:${state.candles.length >= 30 ? '#10b981' : '#f59e0b'}">${state.candles.length}</div>
    <div id="ajax-candle-status" style="font-size:0.7rem;color:${state.candles.length >= 30 ? "#10b981" : "#f59e0b"};margin-top:4px;">${state.candles.length >= 30 ? 'Strategy ready' : 'Warming up...'}</div>
  </div>
  <div class="sc" style="border-top:1.5px solid #2a6080;">
    <div class="sc-label">WebSocket Ticks</div>
    <div class="sc-val" id="ajax-tick-count">${state.tickCount.toLocaleString()}</div>
    <div style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);margin-top:4px;">Last: <span id="ajax-last-tick">${state.lastTickPrice ? inr(state.lastTickPrice) : "\u2014"}</span></div>
  </div>
  <div class="sc" style="border-top:1.5px solid #2a4020;">
    <div class="sc-label">Session Start</div>
    <div class="sc-val" style="font-size:0.85rem;color:#c8d8f0;">${fmtISTDateTime(state.sessionStart)}</div>
  </div>
</div>

<!-- Current bar -->
<div style="margin-bottom:18px;">
  <div class="section-title">Current ${BB_RSI_RES}-Min Bar (forming)</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;">
    ${["open","high","low","close"].map(k => `
    <div class="sc">
      <div class="sc-label">${k.toUpperCase()}</div>
      <div class="sc-val" id="ajax-bar-${k}" style="font-size:1rem;">${state.currentBar ? inr(state.currentBar[k]) : "\u2014"}</div>
    </div>`).join("")}
  </div>
</div>

<!-- Position card -->
<div id="ajax-position-section" style="margin-bottom:18px;">
${posHtml}
</div>

${process.env.CHART_ENABLED !== "false" ? `<!-- NIFTY Chart -->
<div style="margin-bottom:18px;">
  <div class="section-title">${SPOT_LABEL} ${BB_RSI_RES}-Min Chart</div>
  <div id="sp-sel-banner" style="display:none;align-items:center;gap:10px;background:#0a1e3d;border:1px solid #1d3b6e;border-radius:8px;padding:6px 12px;margin-bottom:8px;font-size:0.72rem;"></div>
  <div id="nifty-chart-container" style="background:#0a0f1c;border:1px solid #1a2236;border-radius:12px;overflow:hidden;position:relative;height:400px;">
    <div id="nifty-chart" style="width:100%;height:100%;"></div>
    <div style="position:absolute;top:10px;left:12px;font-size:0.68rem;color:var(--muted-1,#8ba1c2);pointer-events:none;z-index:2;">
      <span style="color:#3b82f6;">▲ Entry</span> &nbsp;<span style="color:#10b981;">▼ Win</span> &nbsp;<span style="color:#ef4444;">▼ Loss</span> &nbsp;<span style="color:#4a9cf5;">── BB U/L</span> &nbsp;<span style="color:#94a3b8;">-- BB Mid</span> &nbsp;<span style="color:#22c55e;">── ST</span> &nbsp;<span style="color:#f59e0b;">── SL</span> &nbsp;<span style="color:#3b82f6;">-- Entry</span>
    </div>
  </div>
  ${optionChart.optionChartHtml('bb-opt-chart')}
</div>` : ""}

<!-- Session trades table -->
${state.sessionTrades.length > 0 ? `
<div style="margin-bottom:18px;">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">
    <div class="section-title" style="margin-bottom:0;">Session Trades</div>
    <select id="spSide" onchange="spFilter()" style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.73rem;">
      <option value="">All Sides</option><option value="CE">CE</option><option value="PE">PE</option>
    </select>
    <select id="spResult" onchange="spFilter()" style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.73rem;">
      <option value="">All</option><option value="win">Wins</option><option value="loss">Losses</option>
    </select>
    <select id="spPerPage" onchange="spFilter()" style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.73rem;">
      <option value="5" selected>5/page</option><option value="10">10/page</option><option value="25">25/page</option><option value="100">100/page</option><option value="999999">All</option>
    </select>
    <span id="spCount" style="font-size:0.72rem;color:var(--muted-1,#8ba1c2);"></span>
    <button class="copy-btn" onclick="copyTradeLog(this)" style="margin-left:auto;">📋 Copy Trade Log</button>
    <a class="copy-btn" href="${ROUTE}/download/trades.jsonl?format=ai" title="Download the full paper-trade log as an AI-friendly Markdown report (summary + field legend + table)" style="margin-left:8px;text-decoration:none;">🤖 AI export</a>
  </div>
  <div style="border:1px solid #1a2236;border-radius:12px;overflow:hidden;overflow-x:auto;">
    <table data-own-pager style="width:100%;border-collapse:collapse;">
      <thead><tr style="background:#0a0f1c;">
        <th onclick="spSort('side')" style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);cursor:pointer;">Side</th>
        <th onclick="spSort('entry')" style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);cursor:pointer;">Date</th>
        <th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Entry</th>
        <th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Entry Time</th>
        <th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Exit</th>
        <th onclick="spSort('exit')" style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);cursor:pointer;">Exit Time</th>
        <th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">SL</th>
        <th onclick="spSort('pnl')" style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);cursor:pointer;">PnL</th>
        <th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Entry Reason</th>
        <th style="padding:9px 12px;text-align:left;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Exit Reason</th>
        <th style="padding:9px 12px;text-align:center;font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Action</th>
      </tr></thead>
      <tbody id="spBody" style="font-family:monospace;font-size:0.78rem;"></tbody>
    </table>
  </div>
  <div id="spPag" style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap;"></div>
  <!-- Trade Detail Modal -->
  <div id="spModal" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.8);backdrop-filter:blur(3px);align-items:center;justify-content:center;padding:16px;">
    <div style="background:#0d1320;border:1px solid #1d3b6e;border-radius:16px;padding:24px 28px;max-width:720px;width:100%;max-height:90vh;overflow-y:auto;box-shadow:0 24px 80px rgba(0,0,0,0.9);position:relative;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;">
        <div>
          <span id="spm-badge" style="font-size:0.62rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;padding:4px 10px;border-radius:6px;"></span>
          <span style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-left:10px;">BB_RSI Paper \u2014 Full Details</span>
        </div>
        <button onclick="document.getElementById('spModal').style.display='none';" style="background:none;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);font-size:1rem;cursor:pointer;padding:4px 10px;border-radius:6px;font-family:inherit;" onmouseover="this.style.color='#ef4444';this.style.borderColor='#ef4444'" onmouseout="this.style.color='#8ba1c2';this.style.borderColor='#1a2236'">Close</button>
      </div>
      <div id="spm-grid"></div>
    </div>
  </div>
</div>` : `
<div style="margin-bottom:18px;">
  <div class="section-title">Session Trades</div>
  <div style="background:#0d1320;border:1px solid #1a2236;border-radius:12px;padding:24px;text-align:center;color:var(--muted-1,#8ba1c2);font-size:0.82rem;">No trades yet</div>
</div>`}

<!-- Activity Log -->
<div style="margin-bottom:18px;">
  <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
    <div class="section-title" style="margin-bottom:0;">Activity Log</div>
    <input id="logSearch" placeholder="Search log\u2026" oninput="logFilter()"
      style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 9px;border-radius:6px;font-size:0.73rem;font-family:inherit;width:180px;"/>
    <select id="logType" onchange="logFilter()"
      style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.73rem;">
      <option value="">All entries</option>
      <option value="BUY">Entries</option>
      <option value="Exit:">Exits</option>
      <option value="\u2705">Wins</option>
      <option value="\u274c">Losses</option>
      <option value="\ud83d\udea8">Alerts</option>
    </select>
    <select id="logPP" onchange="logFilter()"
      style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 8px;border-radius:6px;font-size:0.73rem;">
      <option value="50">50/page</option>
      <option value="100">100/page</option>
      <option value="9999">All</option>
    </select>
    <span id="logCount" style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);"></span>
    <button class="copy-btn" onclick="copyActivityLog(this)" style="margin-left:auto;">📋 Copy Log</button>
  </div>
  <div id="logBox" style="background:#0d1320;border:1px solid #1a2236;border-radius:12px;padding:12px 16px;max-height:360px;overflow-y:auto;"></div>
  <div id="logPag" style="display:flex;gap:5px;margin-top:8px;flex-wrap:wrap;"></div>
</div>

</div><!-- /main-content -->
</div><!-- /app-shell -->

<script id="log-data" type="application/json">${logsJSON}</script>
<script>
${modalJS()}

// ── Log viewer with search, filter, pagination ──────────────────────────
var LOG_ALL = JSON.parse(document.getElementById('log-data').textContent);
var logFiltered = LOG_ALL.slice(), logPg = 1, logPP = 50;

function logFilter(){
  var s = document.getElementById('logSearch').value.toLowerCase();
  var t = document.getElementById('logType').value;
  logPP = parseInt(document.getElementById('logPP').value);
  logPg = 1;
  logFiltered = LOG_ALL.filter(function(l){
    if(t && l.indexOf(t)<0) return false;
    if(s && l.toLowerCase().indexOf(s)<0) return false;
    return true;
  });
  logRender();
}
function logRender(){
  var start=(logPg-1)*logPP, slice=logFiltered.slice(start,start+logPP);
  document.getElementById('logCount').textContent = logFiltered.length+' of '+LOG_ALL.length;
  var box=document.getElementById('logBox');
  if(slice.length===0){ box.innerHTML='<div style="color:var(--muted-1,#8ba1c2);font-size:0.78rem;">No entries match.</div>'; document.getElementById('logPag').innerHTML=''; return; }
  box.innerHTML = slice.map(function(l){
    var isBuy = l.indexOf('BUY')>=0;
    var isExit = l.indexOf('Exit:')>=0;
    var c = l.indexOf('\\u274c')>=0||l.indexOf('\u274c')>=0?'#ef4444':l.indexOf('\\u2705')>=0||l.indexOf('\u2705')>=0?'#10b981':l.indexOf('\\ud83d\\udea8')>=0||l.indexOf('\ud83d\udea8')>=0?'#f59e0b':isBuy?'#60a5fa':isExit?'#f472b6':'#4a6080';
    var bg = isBuy?'rgba(96,165,250,0.06)':isExit?'rgba(244,114,182,0.06)':'transparent';
    var lbl = isBuy?'<span style="background:#1e3a5f;color:#60a5fa;font-size:0.58rem;font-weight:700;padding:1px 5px;border-radius:3px;margin-right:6px;">ENTRY</span>':isExit?'<span style="background:#4a1942;color:#f472b6;font-size:0.58rem;font-weight:700;padding:1px 5px;border-radius:3px;margin-right:6px;">EXIT</span>':'';
    return '<div style="padding:5px 6px;border-bottom:1px solid #1a2236;font-size:0.72rem;font-family:monospace;color:'+c+';line-height:1.4;background:'+bg+';">'+lbl+l+'</div>';
  }).join('');
  var total=Math.ceil(logFiltered.length/logPP);
  var pag=document.getElementById('logPag');
  if(total<=1){ pag.innerHTML=''; return; }
  var h='<button onclick="logGo('+(logPg-1)+')" '+(logPg===1?'disabled':'')+' style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:3px 9px;border-radius:5px;font-size:0.7rem;cursor:pointer;">Prev</button>';
  for(var p=Math.max(1,logPg-2);p<=Math.min(total,logPg+2);p++)
    h+='<button onclick="logGo('+p+')" style="background:'+(p===logPg?'#0a1e3d':'#0d1320')+';border:1px solid '+(p===logPg?'#3b82f6':'#1a2236')+';color:'+(p===logPg?'#3b82f6':'#c8d8f0')+';padding:3px 9px;border-radius:5px;font-size:0.7rem;cursor:pointer;">'+p+'</button>';
  h+='<button onclick="logGo('+(logPg+1)+')" '+(logPg===total?'disabled':'')+' style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:3px 9px;border-radius:5px;font-size:0.7rem;cursor:pointer;">Next</button>';
  pag.innerHTML=h;
}
function logGo(p){ logPg=Math.max(1,Math.min(Math.ceil(logFiltered.length/logPP),p)); logRender(); }
logFilter();

// ── Manual exit handler ──────────────────────────────────────────────────
async function spHandleExit(btn) {
  var ok = await showConfirm({
    icon: '🚪',
    title: 'Exit position',
    message: 'Exit current position now?',
    confirmText: 'Exit',
    confirmClass: 'modal-btn-danger'
  });
  if (!ok) return;
  var origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Exiting...';
  secretFetch('${ROUTE}/exit').then(function(r){
    if (!r) { btn.disabled = false; btn.textContent = origLabel; return; }
    location.reload();
  }).catch(function(){ location.reload(); });
}

async function spHandleReset(btn) {
  var ok = await showDoubleConfirm({
    icon: '⚠️',
    title: 'Reset BB_RSI Paper Trade',
    message: 'Reset ALL bb_rsi paper trade history?\\nThis will wipe all sessions and restore starting capital.\\nCannot be undone.',
    confirmText: 'Reset All',
    confirmClass: 'modal-btn-danger',
    subject: 'ALL bb_rsi paper sessions & capital',
    secondConfirmText: 'Yes, reset all'
  });
  if (!ok) return;
  if (btn) { btn.textContent = '⏳...'; btn.disabled = true; }
  try {
    var res = await secretFetch('${ROUTE}/reset');
    if (!res) { if (btn) { btn.textContent = '↺ Reset'; btn.disabled = false; } return; }
    var data;
    try { data = await res.json(); } catch(_) { data = { success: false, error: 'Server error (status ' + res.status + ')' }; }
    if (!data.success) {
      showAlert({icon:'⚠️',title:'Reset failed',message:data.error||'Unknown error',btnClass:'modal-btn-danger'});
      if (btn) { btn.textContent = '↺ Reset'; btn.disabled = false; }
      return;
    }
    await showAlert({icon:'✅',title:'Reset successful',message:data.message,btnClass:'modal-btn-success'});
    location.reload();
  } catch(e) {
    showAlert({icon:'⚠️',title:'Reset error',message:e.message,btnClass:'modal-btn-danger'});
    if (btn) { btn.textContent = '↺ Reset'; btn.disabled = false; }
  }
}

async function spManualEntry(side) {
  var ok = await showConfirm({
    icon: '✋',
    title: 'Manual entry',
    message: 'Manual ' + side + ' entry at current spot?',
    confirmText: 'Enter ' + side
  });
  if (!ok) return;
  try {
    var res = await secretFetch('${ROUTE}/manualEntry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ side: side })
    });
    if (!res) return;
    var data = await res.json();
    if (data.success) {
      location.reload();
    } else {
      alert('Entry failed: ' + (data.error || 'Unknown error'));
    }
  } catch (e) {
    alert('Error: ' + e.message);
    location.reload();
  }
}

// ── Trades table with filtering, sorting, pagination, detail modal ──────
var SP_ALL = ${tradesJSON};
var spFiltered = [...SP_ALL], spSortCol = 'entry', spSortDir = -1, spPage = 1, spPP = 5;

function spFilter() {
  var sideEl = document.getElementById('spSide');
  var resEl  = document.getElementById('spResult');
  var ppEl   = document.getElementById('spPerPage');
  if (!sideEl) return;
  var side = sideEl.value;
  var res  = resEl.value;
  spPP   = parseInt(ppEl.value);
  spPage = 1;
  spFiltered = SP_ALL.filter(function(t) {
    if (side && t.side !== side) return false;
    if (res === 'win'  && (t.pnl == null || t.pnl < 0))  return false;
    if (res === 'loss' && (t.pnl == null || t.pnl >= 0)) return false;
    return true;
  });
  spApplySort();
}
function spSort(col) {
  spSortDir = spSortCol === col ? spSortDir * -1 : -1;
  spSortCol = col;
  spApplySort();
}
function spApplySort() {
  spFiltered.sort(function(a,b) {
    var av = a[spSortCol], bv = b[spSortCol];
    if (av == null) av = spSortDir === -1 ? -Infinity : Infinity;
    if (bv == null) bv = spSortDir === -1 ? -Infinity : Infinity;
    return typeof av === 'string' ? av.localeCompare(bv) * spSortDir : (av - bv) * spSortDir;
  });
  spRender();
}
var spFmt = function(n) { return n != null ? '\\u20b9' + Number(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '\\u2014'; };
function spFmtDate(dt){ if(!dt) return '\\u2014'; var p=dt.split(', '); var d=(p[0]||'').split('/'); if(d.length>=2) return d[0].padStart(2,'0')+'/'+d[1].padStart(2,'0')+(d[2]?'/'+d[2]:''); return p[0]||'\\u2014'; }
function spFmtTime(dt){ if(!dt) return '\\u2014'; var p=dt.split(', '); return p[1]||'\\u2014'; }

function spRender() {
  var start = (spPage-1)*spPP, slice = spFiltered.slice(start, start+spPP);
  var countEl = document.getElementById('spCount');
  if (countEl) countEl.textContent = spFiltered.length + '/' + SP_ALL.length + ' trades';
  window._spSlice = slice;
  var body = document.getElementById('spBody');
  if (!body) return;
  if (slice.length === 0) {
    body.innerHTML = '<tr><td colspan="11" style="text-align:center;padding:20px;color:var(--muted-1,#8ba1c2);">No trades match filters.</td></tr>';
  } else {
    body.innerHTML = slice.map(function(t, i) {
      var sc  = t.side === 'CE' ? '#10b981' : '#ef4444';
      var pc  = t.pnl == null ? '#c8d8f0' : t.pnl >= 0 ? '#10b981' : '#ef4444';
      var short = t.reason.length > 25 ? t.reason.slice(0,25)+'\\u2026' : t.reason;
      var isSel = (window._spSelEt != null && t.entryBarTime === window._spSelEt);
      var rowBg = isSel ? 'background:#0a1e3d;' : '';
      var clickable = t.entryBarTime != null;
      return '<tr class="sp-row' + (isSel?' sp-row-sel':'') + '" data-idx="' + i + '" data-et="' + (t.entryBarTime||'') + '" data-xt="' + (t.exitBarTime||'') + '" style="border-top:1px solid #1a2236;vertical-align:top;' + (clickable?'cursor:pointer;':'') + rowBg + '" title="' + (clickable?'Click to focus chart on this trade':'') + '">' +
        '<td style="padding:8px 12px;color:' + sc + ';font-weight:800;">' + (t.side||'\\u2014') + '</td>' +
        '<td style="padding:8px 12px;font-size:0.75rem;">' + spFmtDate(t.entry) + '</td>' +
        '<td style="padding:8px 12px;font-weight:700;">' + spFmt(t.eSpot) + '</td>' +
        '<td style="padding:8px 12px;font-size:0.75rem;">' + spFmtTime(t.entry) + '</td>' +
        '<td style="padding:8px 12px;font-weight:700;">' + spFmt(t.xSpot) + '</td>' +
        '<td style="padding:8px 12px;font-size:0.75rem;">' + spFmtTime(t.exit) + '</td>' +
        '<td style="padding:8px 12px;color:#f59e0b;">' + (t.eSl?spFmt(t.eSl):'\\u2014') + '</td>' +
        '<td style="padding:8px 12px;"><div style="font-size:1rem;font-weight:800;color:' + pc + ';">' + (t.pnl!=null?(t.pnl>=0?'+':'')+spFmt(t.pnl):'\\u2014') + '</div></td>' +
        '<td style="padding:8px 12px;font-size:0.7rem;color:var(--muted-1,#8ba1c2);" title="' + (t.entryReason||'') + '">' + (t.entryReason?(t.entryReason.length>25?t.entryReason.slice(0,25)+'\\u2026':t.entryReason):'\\u2014') + '</td>' +
        '<td style="padding:8px 12px;font-size:0.7rem;color:var(--muted-1,#8ba1c2);" title="' + t.reason + '">' + (short||'\\u2014') + '</td>' +
        '<td style="padding:6px 8px;text-align:center;white-space:nowrap;">' +
          '<button data-et="' + (t.entryBarTime||'') + '" data-xt="' + (t.exitBarTime||'') + '" class="sp-chart-btn" style="background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:#4a9cf5;font-size:0.85rem;margin-right:4px;" title="Focus chart on this trade">\u{1F4C8}</button>' +
          '<button data-idx="' + i + '" class="sp-eye-btn" style="background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:#4a9cf5;font-size:0.85rem;" title="View full details">View</button>' +
        '</td>' +
        '</tr>';
    }).join('');
    Array.from(document.querySelectorAll('.sp-eye-btn')).forEach(function(btn){
      btn.addEventListener('click',function(ev){ ev.stopPropagation(); showSPModal(window._spSlice[parseInt(this.getAttribute('data-idx'))]); });
      btn.addEventListener('mouseover',function(){ this.style.borderColor='#3b82f6';this.style.background='#0a1e3d'; });
      btn.addEventListener('mouseout', function(){ this.style.borderColor='#1a2236';this.style.background='none'; });
    });
    Array.from(document.querySelectorAll('.sp-chart-btn')).forEach(function(btn){
      btn.addEventListener('click',function(ev){
        ev.stopPropagation();
        var et = parseInt(this.getAttribute('data-et')); var xt = parseInt(this.getAttribute('data-xt'));
        if (!et) return;
        if (typeof spSelectTrade === 'function') spSelectTrade(et, isNaN(xt) ? null : xt);
      });
      btn.addEventListener('mouseover',function(){ this.style.borderColor='#3b82f6';this.style.background='#0a1e3d'; });
      btn.addEventListener('mouseout', function(){ this.style.borderColor='#1a2236';this.style.background='none'; });
    });
    Array.from(document.querySelectorAll('.sp-row')).forEach(function(row){
      row.addEventListener('click', function(){
        var et = parseInt(this.getAttribute('data-et')); var xt = parseInt(this.getAttribute('data-xt'));
        if (!et) return;
        if (typeof spSelectTrade === 'function') spSelectTrade(et, isNaN(xt) ? null : xt);
      });
    });
  }
  var total = Math.ceil(spFiltered.length / spPP);
  var pagEl = document.getElementById('spPag');
  if (!pagEl) return;
  if (total <= 1) { pagEl.innerHTML=''; return; }
  pagEl.innerHTML =
    '<button onclick="spGo(' + (spPage-1) + ')" ' + (spPage===1?'disabled':'') + ' style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 10px;border-radius:6px;font-size:0.72rem;cursor:pointer;">Prev</button>' +
    Array.from({length:total},function(_,i){return i+1;}).filter(function(p){return Math.abs(p-spPage)<=2;}).map(function(p){
      return '<button onclick="spGo(' + p + ')" style="background:' + (p===spPage?'#0a1e3d':'#0d1320') + ';border:1px solid ' + (p===spPage?'#1d3b6e':'#1a2236') + ';color:' + (p===spPage?'#3b82f6':'#c8d8f0') + ';padding:4px 10px;border-radius:6px;font-size:0.72rem;cursor:pointer;">' + p + '</button>';
    }).join('') +
    '<button onclick="spGo(' + (spPage+1) + ')" ' + (spPage===total?'disabled':'') + ' style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 10px;border-radius:6px;font-size:0.72rem;cursor:pointer;">Next</button>';
}
function spGo(p) { spPage = Math.max(1, Math.min(Math.ceil(spFiltered.length/spPP),p)); spRender(); }
spFilter();

// ── Trade Detail Modal ──────────────────────────────────────────────────
function showSPModal(t){
  var pc  = t.pnl == null ? '#c8d8f0' : t.pnl >= 0 ? '#10b981' : '#ef4444';
  var sc  = t.side === 'CE' ? '#10b981' : '#ef4444';
  var fmt = function(n) { return n != null && n !== 0 ? '\\u20b9' + Number(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '\\u2014'; };
  var optDiff = (t.eOpt != null && t.xOpt != null) ? parseFloat((t.xOpt - t.eOpt).toFixed(2)) : null;
  var dc  = optDiff == null ? '#c8d8f0' : optDiff >= 0 ? '#10b981' : '#ef4444';
  var pnlPts = (t.eSpot && t.xSpot && t.side) ? parseFloat(((t.side==='PE' ? t.eSpot - t.xSpot : t.xSpot - t.eSpot)).toFixed(2)) : null;

  var badge = document.getElementById('spm-badge');
  badge.textContent = (t.side || '\\u2014') + (t.strike ? ' \\u00b7 ' + t.strike : '') + (t.optionType ? ' ' + t.optionType : '');
  badge.style.background = t.side === 'CE' ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)';
  badge.style.color = sc;
  badge.style.border = '1px solid ' + (t.side === 'CE' ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)');

  function cell(label, val, color, sub) {
    return '<div style="background:#060910;border:1px solid #1a2236;border-radius:8px;padding:11px 13px;">'
      + '<div style="font-size:0.52rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:5px;">' + label + '</div>'
      + '<div style="font-size:0.9rem;font-weight:700;color:' + (color||'#e0eaf8') + ';font-family:monospace;line-height:1.3;">' + (val||'\\u2014') + '</div>'
      + (sub ? '<div style="font-size:0.62rem;color:var(--muted-1,#8ba1c2);margin-top:3px;">' + sub + '</div>' : '')
      + '</div>';
  }

  var contractHtml = '<div style="background:#06100e;border:1px solid #0d3020;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#34d399;margin-bottom:8px;font-weight:700;">Option Contract</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">'
    + cell('Symbol', t.symbol || '\\u2014', '#c8d8f0')
    + cell('Strike', t.strike || '\\u2014', '#e0eaf8')
    + cell('Expiry', t.expiry || '\\u2014', '#f59e0b')
    + cell('Option Type', t.optionType || t.side || '\\u2014', sc)
    + cell('Qty / Lots', t.qty ? t.qty + ' qty' : '\\u2014', '#c8d8f0')
    + cell('PnL Mode', t.pnlMode || 'spot-diff', '#8b8bf0')
    + '</div></div>';

  var entryHtml = '<div style="background:#060c18;border:1px solid #0d2040;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#60a5fa;margin-bottom:8px;font-weight:700;">Entry</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">'
    + cell('Entry Time', t.entry || '\\u2014', '#c8d8f0')
    + cell('${SPOT_LABEL} Spot @ Entry', fmt(t.eSpot), '#e0eaf8', 'Index price at entry')
    + cell('Option LTP @ Entry', fmt(t.eOpt), '#60a5fa', 'Option premium paid')
    + cell('Initial Stop Loss', fmt(t.eSl), '#f59e0b', '${SPOT_LABEL} spot SL level')
    + cell('SL Distance', (t.eSl && t.eSpot) ? Math.abs(t.eSpot - t.eSl).toFixed(2) + ' pts' : '\\u2014', '#f59e0b', 'pts from entry to SL')
    + cell('Entry Signal', t.entryReason || '\\u2014', '#c8d8f0')
    + '</div></div>';

  var exitHtml = '<div style="background:#0c0608;border:1px solid #3a0d12;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#f87171;margin-bottom:8px;font-weight:700;">Exit</div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">'
    + cell('Exit Time', t.exit || '\\u2014', '#c8d8f0')
    + cell('${SPOT_LABEL} Spot @ Exit', fmt(t.xSpot), '#e0eaf8', 'Index price at exit')
    + cell('Option LTP @ Exit', fmt(t.xOpt), '#60a5fa', 'Option premium at exit')
    + cell('${SPOT_LABEL} Move (pts)', pnlPts != null ? (pnlPts >= 0 ? '+' : '') + pnlPts + ' pts' : '\\u2014', pnlPts != null ? (pnlPts >= 0 ? '#10b981' : '#ef4444') : '#c8d8f0', t.side === 'PE' ? 'Entry-Exit (PE profits on fall)' : 'Exit-Entry (CE profits on rise)')
    + cell('Option Move (pts)', optDiff != null ? (optDiff >= 0 ? '\\u25b2 +' : '\\u25bc ') + optDiff + ' pts' : '\\u2014', dc, 'Exit prem - Entry prem')
    + (function(){
        if (t.peakOpt == null) return cell('Peak Premium', '\\u2014', '#c8d8f0', 'Highest premium in trade');
        const peakGain  = (t.eOpt != null) ? parseFloat((t.peakOpt - t.eOpt).toFixed(2)) : null;
        const giveback  = (t.xOpt != null) ? parseFloat((t.peakOpt - t.xOpt).toFixed(2)) : null;
        const sub = (peakGain != null ? '+' + peakGain + ' pts peak' : 'peak') + (giveback != null ? ' \\u00b7 gave back ' + giveback : '');
        return cell('Peak Premium', fmt(t.peakOpt), '#a78bfa', sub);
      })()
    + cell('Net PnL', t.pnl != null ? (t.pnl >= 0 ? '+' : '') + fmt(t.pnl) : '\\u2014', pc, 'After STT + charges')
    + '</div></div>';

  var reasonHtml = '<div style="background:#060910;border:1px solid #1a2236;border-radius:10px;padding:12px 14px;">'
    + '<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:var(--muted-2,#6d85a8);margin-bottom:6px;font-weight:700;">Exit Reason</div>'
    + '<div style="font-size:0.82rem;color:#a0b8d0;line-height:1.6;font-family:monospace;">' + (t.reason || '\\u2014') + '</div>'
    + '</div>';

  document.getElementById('spm-grid').innerHTML = contractHtml + entryHtml + exitHtml + reasonHtml;
  var m = document.getElementById('spModal');
  m.style.display = 'flex';
}
if (document.getElementById('spModal')) {
  document.getElementById('spModal').addEventListener('click',function(e){if(e.target===this)this.style.display='none';});
}

// ── Copy Trade Log ──────────────────────────────────────────────────
function copyTradeLog(btn){
  var lines=['Side\\tDate\\tEntry\\tEntry Time\\tExit\\tExit Time\\tSL\\tPnL\\tEntry Reason\\tExit Reason'];
  SP_ALL.forEach(function(t){
    lines.push((t.side||'')+'\\t'+spFmtDate(t.entry)+'\\t'+(t.eSpot||'')+'\\t'+spFmtTime(t.entry)+'\\t'+(t.xSpot||'')+'\\t'+spFmtTime(t.exit)+'\\t'+(t.eSl||'')+'\\t'+(t.pnl!=null?t.pnl.toFixed(2):'')+'\\t'+(t.entryReason||'')+'\\t'+(t.reason||''));
  });
  doCopy(lines.join('\\n'),btn,'Trade Log');
}
function copyActivityLog(btn){
  doCopy(LOG_ALL.join('\\n'),btn,'Log');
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
</script>
<script>
// ── NIFTY Chart (Lightweight Charts) ─────────────────────────────────────
(function() {
  if (typeof LightweightCharts === 'undefined' || '${process.env.CHART_ENABLED}' === 'false') return;
  var container = document.getElementById('nifty-chart');
  if (!container) return;
  var chart = LightweightCharts.createChart(container, {
    width: container.clientWidth, height: container.clientHeight,
    layout: { background: { type: 'solid', color: '#0a0f1c' }, textColor: '#8ba1c2', fontSize: 11, fontFamily: "'IBM Plex Mono', monospace" },
    grid: { vertLines: { color: '#111827' }, horzLines: { color: '#111827' } },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale: { borderColor: '#1a2236', scaleMargins: { top: 0.1, bottom: 0.05 } },
    timeScale: { borderColor: '#1a2236', timeVisible: true, secondsVisible: false,
      tickMarkFormatter: function(t) { var d = new Date(t*1000); return ('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2); }
    },
    // Without this the crosshair label defaults to UTC (showed 06:55 for a 12:25 IST bar).
    // Mirror tickMarkFormatter so the hover time matches the axis (browser-local = IST).
    localization: {
      timeFormatter: function(t) { var d = new Date(t*1000); return ('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2); }
    },
  });
  var cs = chart.addCandlestickSeries({ upColor:'#10b981', downColor:'#ef4444', borderUpColor:'#10b981', borderDownColor:'#ef4444', wickUpColor:'#10b981', wickDownColor:'#ef4444' });
  var bbU = chart.addLineSeries({ color:'rgba(74,156,245,0.7)', lineWidth:1, priceLineVisible:false, lastValueVisible:false, crosshairMarkerVisible:false });
  var bbM = chart.addLineSeries({ color:'rgba(148,163,184,0.55)', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, priceLineVisible:false, lastValueVisible:false, crosshairMarkerVisible:false });
  var bbL = chart.addLineSeries({ color:'rgba(74,156,245,0.7)', lineWidth:1, priceLineVisible:false, lastValueVisible:false, crosshairMarkerVisible:false });
  // RSI on its own bottom price-scale, with dashed CE/PE threshold lines
  var rsiS = chart.addLineSeries({ color:'#22d3ee', lineWidth:1, priceScaleId:'rsi', priceLineVisible:false, lastValueVisible:true, crosshairMarkerVisible:false, title:'RSI' });
  try { chart.priceScale('rsi').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } }); } catch(_) {}
  // ADX trend-strength subplot, stacked just above the RSI pane.
  var adxS = chart.addLineSeries({ color:'#e879f9', lineWidth:1, priceScaleId:'adx', priceLineVisible:false, lastValueVisible:true, crosshairMarkerVisible:false, title:'ADX' });
  try { chart.priceScale('adx').applyOptions({ scaleMargins: { top: 0.66, bottom: 0.20 } }); } catch(_) {}
  var _adxLine = null;
  function drawAdxLevel(adxMax) {
    if (_adxLine) { try { adxS.removePriceLine(_adxLine); } catch(_){} _adxLine = null; }
    if (adxMax != null) _adxLine = adxS.createPriceLine({ price: adxMax, color:'#a855f7', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'ADX max' });
  }
  var _rsiLines = [];
  // CE fades an oversold extreme (RSI at or BELOW its threshold), PE an overbought one
  // (at or ABOVE) — so the CE line sits low on the pane and the PE line high.
  function drawRsiLevels(ceMax, peMin) {
    _rsiLines.forEach(function(l){ try { rsiS.removePriceLine(l); } catch(_){} }); _rsiLines = [];
    if (ceMax != null) _rsiLines.push(rsiS.createPriceLine({ price: ceMax, color:'#10b981', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'CE' }));
    if (peMin != null) _rsiLines.push(rsiS.createPriceLine({ price: peMin, color:'#ef4444', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'PE' }));
  }
  var slLine = null, entryLine = null, selEntryLine = null, selSlLine = null, _lcc = 0, armedLine = null;
  chart.timeScale().applyOptions({ shiftVisibleRangeOnNewBar: false, lockVisibleTimeRangeOnResize: true });
  // Robust zoom preservation: capture user-driven range changes (subscription fires on
  // user pan/zoom AND on programmatic setData/update). We use a debounced "internal"
  // flag so we ignore our own range changes during a refresh and only persist the
  // user's intended range. Once captured, _userRange is restored after every poll.
  var _userRange = null, _internalUpdate = false, _internalTimer = null;
  chart.timeScale().subscribeVisibleLogicalRangeChange(function(r) {
    if (_internalUpdate) return;
    if (r) _userRange = r;
  });
  async function fetchChart() {
    try {
      var res = await fetch('${ROUTE}/status/chart-data', { cache: 'no-store' });
      if (!res.ok) return; var d = await res.json();
      if (!d.candles || !d.candles.length) return;
      // Trim every series to the latest IST trading day so zooming out still
      // shows only today — warmup history stays server-side for indicator calc.
      (function(){
        var _lt=d.candles[d.candles.length-1].time, _dk=Math.floor((_lt+19800)/86400), _cut=_lt;
        for (var _i=d.candles.length-1;_i>=0;_i--){ if(Math.floor((d.candles[_i].time+19800)/86400)===_dk) _cut=d.candles[_i].time; else break; }
        var _k=function(a){ return Array.isArray(a)?a.filter(function(x){return x.time>=_cut;}):a; };
        d.candles=_k(d.candles);
        ['ema21','adx','rsi','bbUpper','bbMiddle','bbLower','orhLine','orlLine','vwap','markers'].forEach(function(kk){ if(d[kk]) d[kk]=_k(d[kk]); });
      })();
      _internalUpdate = true;
      if (Math.abs(d.candles.length - _lcc) > 1 || _lcc === 0) {
        cs.setData(d.candles.map(function(c) { return { time:c.time, open:c.open, high:c.high, low:c.low, close:c.close }; }));
      } else { var l = d.candles[d.candles.length-1]; cs.update({ time:l.time, open:l.open, high:l.high, low:l.low, close:l.close }); }
      _lcc = d.candles.length;
      if (d.bbUpper && d.bbUpper.length) { bbU.setData(d.bbUpper); bbM.setData(d.bbMiddle || []); bbL.setData(d.bbLower || []); }
      else { bbU.setData([]); bbM.setData([]); bbL.setData([]); }
      if (d.adx && d.adx.length) { adxS.setData(d.adx); drawAdxLevel(d.adxMax); } else adxS.setData([]);
      if (d.rsi && d.rsi.length) { rsiS.setData(d.rsi); drawRsiLevels(d.rsiCeMax, d.rsiPeMin); } else rsiS.setData([]);
      if (_userRange) { try { chart.timeScale().setVisibleLogicalRange(_userRange); } catch(_) {} }
      else {
        // First load (no manual zoom yet): show just the latest IST trading day.
        // The candle array carries multi-day warmup history; fitting all of it
        // renders spurious extra candles. _internalUpdate is true here so this
        // programmatic range change is ignored by the zoom watcher.
        try {
          var lastT = d.candles[d.candles.length - 1].time;
          var dayK = Math.floor((lastT + 19800) / 86400);
          var firstT = lastT;
          for (var i = d.candles.length - 1; i >= 0; i--) {
            if (Math.floor((d.candles[i].time + 19800) / 86400) === dayK) firstT = d.candles[i].time;
            else break;
          }
          chart.timeScale().setVisibleRange({ from: firstT, to: lastT });
        } catch(_) {}
      }
      if (_internalTimer) clearTimeout(_internalTimer);
      _internalTimer = setTimeout(function() { _internalUpdate = false; }, 60);
      var selEt = window._spSelEt || null;
      var allMarkers = (d.markers || []).slice();
      var markers = allMarkers;
      if (selEt) {
        var sel = (window._spSelectedTrade || {});
        var selXt = sel.xt || selEt;
        markers = allMarkers.filter(function(m) {
          if (m.shape === 'arrowUp')   return m.time === selEt;
          if (m.shape === 'arrowDown') return m.time === selXt;
          return true;
        });
      }
      if (markers.length) { var s = markers.slice().sort(function(a,b){return a.time-b.time;}); cs.setMarkers(s); } else { cs.setMarkers([]); }
      if (slLine) { cs.removePriceLine(slLine); slLine = null; }
      if (entryLine) { cs.removePriceLine(entryLine); entryLine = null; }
      if (d.entryPrice && !selEt) { entryLine = cs.createPriceLine({ price:d.entryPrice, color:'#3b82f6', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dotted, axisLabelVisible:true, title:'Entry' }); }
      // Confirmation candle — dashed line at the armed signal candle's close (the level the next candle must cross)
      if (armedLine) { cs.removePriceLine(armedLine); armedLine = null; }
      if (d.armedTrigger && !d.stopLoss && !selEt) { armedLine = cs.createPriceLine({ price:d.armedTrigger, color:'#f59e0b', lineWidth:2, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'ARM ' + (d.armedSide||'') }); }
      if (selSlLine) { cs.removePriceLine(selSlLine); selSlLine = null; }
      if (selEntryLine) { cs.removePriceLine(selEntryLine); selEntryLine = null; }
      if (selEt && window._spSelectedTrade) {
        var st = window._spSelectedTrade;
        if (st.eSpot) selEntryLine = cs.createPriceLine({ price: st.eSpot, color:'#3b82f6', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dotted, axisLabelVisible:true, title:'Entry' });
        if (st.eSl)   selSlLine    = cs.createPriceLine({ price: st.eSl,   color:'#f59e0b', lineWidth:1, lineStyle:LightweightCharts.LineStyle.Dashed, axisLabelVisible:true, title:'SL' });
      }
    } catch(e) { console.warn('[Chart]', e.message); }
  }
  window._scFetchChart = fetchChart;
  window._scChart = chart;
  fetchChart();
  if (${state.running}) setInterval(fetchChart, 4000);
  window.addEventListener('resize', function() { chart.applyOptions({ width: container.clientWidth }); });
})();

// ── Click-to-focus a trade on the chart ───────────────────────────────────
function spSelectTrade(et, xt) {
  if (!et) return;
  if (window._spSelEt === et) { spClearSelection(); return; }
  window._spSelEt = et;
  var trade = (window.SP_ALL || []).find(function(t){ return t.entryBarTime === et; });
  window._spSelectedTrade = trade ? { et: et, xt: xt || trade.exitBarTime || et, eSpot: trade.eSpot, eSl: trade.eSl } : { et: et, xt: xt || et };
  if (typeof spRender === 'function') spRender();
  spUpdateBanner();
  if (window._scFetchChart) window._scFetchChart();
  if (window._scChart) {
    var pad = 20 * 60;
    try { window._scChart.timeScale().setVisibleRange({ from: et - pad, to: (xt || et) + pad }); } catch(_) {}
  }
}
function spClearSelection() {
  window._spSelEt = null; window._spSelectedTrade = null;
  if (typeof spRender === 'function') spRender();
  spUpdateBanner();
  if (window._scFetchChart) window._scFetchChart();
  if (window._scChart) { try { window._scChart.timeScale().fitContent(); } catch(_) {} }
}
function spUpdateBanner() {
  var el = document.getElementById('sp-sel-banner'); if (!el) return;
  if (window._spSelEt && window._spSelectedTrade) {
    var t = window._spSelectedTrade;
    var d = new Date(t.et * 1000);
    var hh = ('0'+d.getHours()).slice(-2), mm = ('0'+d.getMinutes()).slice(-2);
    el.style.display = 'flex';
    el.innerHTML = '<span style="color:#4a9cf5;">\\u25b6 Focused on trade entered at ' + hh + ':' + mm + '</span>&nbsp;&nbsp;<button onclick="spClearSelection()" style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:2px 10px;border-radius:5px;font-size:0.68rem;cursor:pointer;font-family:inherit;">Show All Trades</button>';
  } else { el.style.display = 'none'; el.innerHTML = ''; }
}
</script>
${optionChart.optionChartScript({ dataUrl: ROUTE + '/status/chart-data', id: 'bb-opt-chart' })}
<script>
// ── AJAX live refresh ────────────────────────────────────────────────────
(function() {
  var INR = function(n) { return typeof n === 'number' ? '\\u20b9' + n.toLocaleString('en-IN', {minimumFractionDigits:2,maximumFractionDigits:2}) : '\\u2014'; };
  var PNL_COLOR = function(n) { return n >= 0 ? '#10b981' : '#ef4444'; };
  var _interval = null;
  var _lastTradeCount = ${state.sessionTrades.length};
  var _lastRunning    = ${state.running};
  var _lastLogCount   = ${state.log.length};
  var _lastHasPosition = ${state.position ? "true" : "false"};

  function setText(id, val) { var el = document.getElementById(id); if (el && el.textContent !== String(val)) el.textContent = val; }
  function setHTML(id, val) { var el = document.getElementById(id); if (el) el.innerHTML = val; }

  async function fetchAndUpdate() {
    try {
      var res = await fetch('${ROUTE}/status/data', { cache: 'no-store' });
      if (!res.ok) return;
      var d = await res.json();

      // Session PnL
      var pnlEl = document.getElementById('ajax-session-pnl');
      if (pnlEl) { pnlEl.textContent = INR(d.sessionPnl); pnlEl.style.color = PNL_COLOR(d.sessionPnl); var card = pnlEl.closest('.sc'); if(card) card.style.borderTopColor = PNL_COLOR(d.sessionPnl); }

      // Trade count + W/L
      var tcEl = document.getElementById('ajax-trade-count');
      if (tcEl) tcEl.textContent = d.tradeCount;
      var wlEl = document.getElementById('ajax-wl');
      if (wlEl) wlEl.textContent = d.wins + 'W \\u00b7 ' + d.losses + 'L';

      // Candles
      var candleEl = document.getElementById('ajax-candle-count');
      if (candleEl) { candleEl.textContent = d.candleCount; candleEl.style.color = d.candleCount >= 30 ? '#10b981' : '#f59e0b'; }
      var cStatus = document.getElementById('ajax-candle-status');
      if (cStatus) { cStatus.textContent = d.candleCount >= 30 ? 'Strategy ready' : 'Warming up...'; cStatus.style.color = d.candleCount >= 30 ? '#10b981' : '#f59e0b'; }

      // Ticks
      var tickEl = document.getElementById('ajax-tick-count');
      if (tickEl) tickEl.textContent = (d.tickCount || 0).toLocaleString();
      var ltpEl = document.getElementById('ajax-last-tick');
      if (ltpEl) ltpEl.textContent = d.lastTickPrice ? INR(d.lastTickPrice) : '\\u2014';

      // Capital
      var capEl = document.getElementById('ajax-current-capital');
      if (capEl) { capEl.textContent = '\\u20b9' + d.capital.toLocaleString('en-IN', {minimumFractionDigits:2,maximumFractionDigits:2}); capEl.style.color = d.capital >= ${getBbRsiCapitalFromEnv()} ? '#10b981' : '#ef4444'; }
      var atpEl = document.getElementById('ajax-alltime-pnl');
      if (atpEl) { atpEl.textContent = (d.totalPnl >= 0 ? '+' : '') + '\\u20b9' + d.totalPnl.toLocaleString('en-IN', {minimumFractionDigits:2,maximumFractionDigits:2}); atpEl.style.color = PNL_COLOR(d.totalPnl); }

      // Current bar
      if (d.currentBar) {
        ['open','high','low','close'].forEach(function(k) {
          var el = document.getElementById('ajax-bar-' + k);
          if (el) el.textContent = INR(d.currentBar[k]);
        });
      }

      // Confirmation candle — live-update the flat banner with the armed state
      var fbEl = document.getElementById('ajax-flat-banner');
      if (fbEl && !d.position) {
        var fbBox = fbEl.parentElement;
        if (d.armed) {
          fbEl.textContent = '\\ud83c\\udfaf ARMED ' + d.armed.side + ' \\u2014 waiting for next candle to cross ' + d.armed.triggerLevel + ' (' + (d.armed.side === 'CE' ? 'above' : 'below') + ') to enter';
          fbEl.style.color = '#f59e0b';
          if (fbBox) fbBox.style.borderColor = '#7a5b16';
        } else {
          fbEl.textContent = 'FLAT \\u2014 Waiting for entry signal';
          fbEl.style.color = '#8ba1c2';
          if (fbBox) fbBox.style.borderColor = '#1a2236';
        }
      }

      // Position — reload if state changed (flat<->open)
      var nowHasPosition = !!d.position;
      if (nowHasPosition !== _lastHasPosition) {
        _lastHasPosition = nowHasPosition;
        window.location.reload();
        return;
      }
      if (d.position) {
        var p = d.position;
        // Option premium
        var entEl = document.getElementById('ajax-opt-entry-ltp');
        if (entEl) { entEl.textContent = p.optionEntryLtp ? '\\u20b9' + p.optionEntryLtp.toFixed(2) : 'Fetching...'; entEl.style.color = p.optionEntryLtp ? '#60a5fa' : '#f59e0b'; }
        var curEl = document.getElementById('ajax-opt-current-ltp');
        if (curEl) {
          curEl.textContent = p.optionCurrentLtp ? '\\u20b9' + p.optionCurrentLtp.toFixed(2) : '\\u23f3';
          if (p.optionEntryLtp && p.optionCurrentLtp) curEl.style.color = p.optionCurrentLtp >= p.optionEntryLtp ? '#10b981' : '#ef4444';
        }
        var movEl = document.getElementById('ajax-opt-move');
        if (movEl && p.optPremiumMove !== null) {
          movEl.textContent = (p.optPremiumMove >= 0 ? '\\u25b2 +' : '\\u25bc ') + '\\u20b9' + Math.abs(p.optPremiumMove).toFixed(2) + ' pts';
          movEl.style.color = p.optPremiumMove >= 0 ? '#10b981' : '#ef4444';
        }
        var pctEl = document.getElementById('ajax-opt-pct');
        if (pctEl) {
          if (p.optPremiumPct !== null && p.optPremiumPct !== undefined) {
            pctEl.textContent = (p.optPremiumPct >= 0 ? '+' : '') + p.optPremiumPct.toFixed(2) + '%';
            pctEl.style.color = p.optPremiumPct >= 0 ? '#10b981' : '#ef4444';
          } else { pctEl.textContent = '\\u2014'; }
        }
        var optPnlEl = document.getElementById('ajax-opt-pnl');
        if (optPnlEl && p.optPremiumPnl !== null) {
          optPnlEl.textContent = (p.optPremiumPnl >= 0 ? '+' : '') + INR(p.optPremiumPnl);
          optPnlEl.style.color = PNL_COLOR(p.optPremiumPnl);
        }
        // NIFTY LTP
        var ltpLiveEl = document.getElementById('ajax-nifty-ltp');
        var ltpNow = d.lastTickPrice || p.liveClose;
        if (ltpLiveEl && ltpNow !== null) {
          ltpLiveEl.textContent = INR(ltpNow);
          var sub = document.getElementById('ajax-nifty-move');
          if (sub && p.entryPrice) {
            var moved = parseFloat(((ltpNow - p.entryPrice) * (p.side === 'CE' ? 1 : -1)).toFixed(1));
            sub.textContent = (moved >= 0 ? '\\u25b2' : '\\u25bc') + ' ' + Math.abs(moved).toFixed(1) + ' pts';
            sub.style.color = moved >= 0 ? '#10b981' : '#ef4444';
          }
        }
        // Peak P&L
        var peakEl = document.getElementById('ajax-peak-pnl');
        if (peakEl) {
          var peak = p.peakPnl || 0;
          peakEl.textContent = (peak >= 0 ? '+' : '') + INR(peak);
          peakEl.style.color = peak >= 0 ? '#10b981' : '#ef4444';
        }
        // Candles held
        var candPosEl = document.getElementById('ajax-pos-candles');
        if (candPosEl) candPosEl.innerHTML = (p.candlesHeld || 0) + ' <span style="font-size:0.6rem;color:var(--muted-1,#8ba1c2);">candles</span>';
      }

      // Trades — reload table if count changed
      if (d.trades && d.tradeCount !== _lastTradeCount) {
        _lastTradeCount = d.tradeCount;
        if (typeof SP_ALL !== 'undefined') {
          SP_ALL.length = 0;
          d.trades.forEach(function(t){ SP_ALL.push(t); });
        } else {
          window.SP_ALL = d.trades.slice();
        }
        spFiltered = [...SP_ALL];
        if (typeof spFilter === 'function') spFilter();
        // If no trades section existed (page loaded with 0 trades), reload
        if (!document.getElementById('spBody')) window.location.reload();
      }

      // Activity log
      if (d.logs && d.logTotal !== _lastLogCount) {
        _lastLogCount = d.logTotal;
        if (typeof LOG_ALL !== 'undefined') {
          LOG_ALL.length = 0;
          d.logs.forEach(function(l){ LOG_ALL.push(l); });
          logFilter();
        }
      }

      // Detect stop
      if (_lastRunning && !d.running) {
        _lastRunning = false;
        clearInterval(_interval);
        _interval = null;
        setTimeout(function() { window.location.reload(); }, 1500);
      }
    } catch (e) {
      console.warn('[AJAX refresh] fetch error:', e.message);
    }
  }

  if (${state.running}) {
    _interval = setInterval(fetchAndUpdate, 2000);
  }

  // Immediately refresh when tab becomes visible (browser throttles intervals for background tabs)
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'visible' && ${state.running}) {
      fetchAndUpdate();
      if (!_interval) _interval = setInterval(fetchAndUpdate, 2000);
    }
  });
  window.addEventListener('focus', function() {
    if (${state.running}) fetchAndUpdate();
  });
})();
</script>
</body>
</html>`);
});

// ── BB_RSI Paper History ─────────────────────────────────────────────────────

function getBbRsiCapitalFromEnv() {
  // BB_RSI trades through Fyers — its paper capital is the shared Fyers investment pool.
  const v = parseFloat(process.env.FYERS_INV_AMOUNT);
  return isNaN(v) ? 100000 : v;
}

router.get("/history", (req, res) => {
  const data = loadBbRsiData();
  const liveActive = false;
  res.setHeader("Content-Type", "text/html");
  res.send(renderHistoryPage({
    routePrefix: ROUTE,
    sidebarKey: rt.historySidebarKey,
    pageTitle: `🎢 ${TITLE} Paper Trade History`,
    pageDocTitle: `${TITLE} Paper — History`,
    modalLabel: `${TITLE} Paper`,
    liveActive,
    sessions: data.sessions || [],
    capital: data.capital,
    totalPnl: data.totalPnl,
    startCap: getBbRsiCapitalFromEnv(),
    emptyLabel: `Start ${rt.home ? "bb_rsi" : TITLE} paper trading to record your first session.`,
  }));
});

/**
 * DELETE /bb_rsi-paper/session/:index
 * Delete a single session by its 0-based index in the sessions array
 */
router.delete("/session/:index", (req, res) => {
  if (state.running) {
    return res.status(400).json({
      success: false,
      error: "Stop bb_rsi paper trading first before deleting a session.",
    });
  }

  const data = loadBbRsiData();
  const idx = parseInt(req.params.index, 10);

  if (isNaN(idx) || idx < 0 || idx >= data.sessions.length) {
    return res.status(400).json({ success: false, error: "Invalid session index." });
  }

  const removed = data.sessions.splice(idx, 1)[0];
  // Recalculate totalPnl and capital from remaining sessions
  data.totalPnl = data.sessions.reduce((sum, s) => sum + (s.pnl || 0), 0);
  data.capital = getBbRsiCapitalFromEnv() + data.totalPnl;
  saveBbRsiData(data);

  log(`🗑️ Deleted bb_rsi paper session ${idx + 1} (${removed.date || "unknown date"}, PnL: ${removed.pnl})`);

  return res.json({
    success: true,
    message: `Session deleted successfully.`,
  });
});

// ── Restore deleted/missing sessions from daily JSONL ────────────────────────
router.post("/restore-session/:date", (req, res) => {
  if (state.running) {
    return res.status(400).json({ success: false, error: "Stop bb_rsi paper trading before restoring." });
  }
  const date = String(req.params.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ success: false, error: "Invalid date — expected YYYY-MM-DD." });
  }
  const allTrades = tradeLogger.readDailyTrades(MODE, date);
  if (!allTrades.length) {
    return res.status(404).json({ success: false, error: "No trades found in daily JSONL for that date." });
  }
  const data = loadBbRsiData();
  const seen = new Set();
  for (const s of (data.sessions || [])) {
    for (const t of (s.trades || [])) {
      const key = t.entryBarTime || t.entryTime || `${t.symbol}@${t.entryPrice}@${t.entryTime}`;
      if (key) seen.add(String(key));
    }
  }
  const missing = allTrades.filter(t => {
    const key = t.entryBarTime || t.entryTime || `${t.symbol}@${t.entryPrice}@${t.entryTime}`;
    return key && !seen.has(String(key));
  });
  if (!missing.length) {
    return res.json({ success: true, restored: 0, message: "Nothing to restore — all trades already in sessions." });
  }
  const sessionPnl = parseFloat(missing.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0).toFixed(2));
  const session = {
    date,
    strategy: missing[0]?.strategy || "BB_RSI_BB_RSI",
    pnl:      sessionPnl,
    trades:   missing,
    restoredFromJsonl: true,
  };
  data.sessions.push(session);
  data.sessions.sort((a, b) => istDayFromAny(a.date).localeCompare(istDayFromAny(b.date)));
  data.totalPnl = parseFloat(data.sessions.reduce((sum, s) => sum + (s.pnl || 0), 0).toFixed(2));
  data.capital = parseFloat((getBbRsiCapitalFromEnv() + data.totalPnl).toFixed(2));
  saveBbRsiData(data);
  // Restoring today pulls the rehydrated (unsaved) session's trades into the file.
  if (date === tradeLogger.istDateString(Date.now())) state._pnlSaved = true;
  capitalPool.sessionSaved(MODE);
  log(`♻️ Restored bb_rsi paper session for ${date}: ${missing.length} trade(s), PnL ₹${sessionPnl}`);
  return res.json({ success: true, restored: missing.length, sessionPnl, message: `Restored ${missing.length} trade(s).` });
});

/**
 * GET /bb_rsi-paper/download/trades.jsonl
 * Stream the crash-safe per-trade JSONL log as a file download.
 */
router.get("/download/trades.jsonl", (req, res) => {
  const logPath = tradeLogger.filePathFor(MODE);
  const today   = new Date().toISOString().slice(0, 10);
  const dlName  = `${MODE}_paper_trades_log_${today}.txt`;
  const ai = String(req.query.format || "").toLowerCase() === "ai" || req.query.ai === "1";
  if (ai) {
    let text = ""; try { text = fs.readFileSync(logPath, "utf8"); } catch (_) {}
    const md = aiExport.jsonlToMarkdown(text, { title: `${TITLE} paper trades (full log)`, source: rt.replayMode });
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${MODE}_paper_trades_AI_${today}.md"`);
    return res.send(md);
  }
  if (!fs.existsSync(logPath)) {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${dlName}"`);
    return res.send("");
  }
  res.download(logPath, dlName);
});

// ── Daily JSONL downloads (skips + trades) ───────────────────────────────────
const _DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.get("/download/daily-files", (req, res) => {
  const skips  = skipLogger.listDates(MODE);
  const trades = tradeLogger.listDailyDates(MODE);
  const byDate = new Map();
  for (const s of skips)  byDate.set(s.date, { date: s.date, skipsSize: s.size, tradesSize: 0 });
  for (const t of trades) {
    const row = byDate.get(t.date) || { date: t.date, skipsSize: 0, tradesSize: 0 };
    row.tradesSize = t.size;
    byDate.set(t.date, row);
  }
  const rows = Array.from(byDate.values()).sort((a, b) => b.date.localeCompare(a.date));
  res.json(dailyFilesPaginate(rows, req.query));
});

router.get("/download/skips-all", (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const dlName = `${MODE}_paper_skips_all_${today}.txt`;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${dlName}"`);
  const dates = skipLogger.listDates(MODE).map(d => d.date).sort();
  let body = "";
  for (const d of dates) {
    try {
      const p = skipLogger.filePathFor(MODE, d);
      if (fs.existsSync(p)) body += fs.readFileSync(p, "utf8");
    } catch (_) {}
  }
  res.send(body);
});

router.get("/download/skips/:date", (req, res) => {
  const date = req.params.date;
  if (!_DATE_RE.test(date)) return res.status(400).send("bad date");
  const p = skipLogger.filePathFor(MODE, date);
  if (!fs.existsSync(p)) return res.status(404).send("not found");
  res.download(p, `${MODE}_paper_skips_${date}.txt`);
});

router.get("/download/trades/:date", (req, res) => {
  const date = req.params.date;
  if (!_DATE_RE.test(date)) return res.status(400).send("bad date");
  const p = tradeLogger.dailyFilePathFor(MODE, date);
  if (!fs.existsSync(p)) return res.status(404).send("not found");
  res.download(p, `${MODE}_paper_trades_${date}.txt`);
});

router.get("/view/skips/:date", (req, res) => {
  const date = req.params.date;
  if (!_DATE_RE.test(date)) return res.status(400).send("bad date");
  const p = skipLogger.filePathFor(MODE, date);
  if (!fs.existsSync(p)) return res.status(404).send("not found");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", "inline");
  res.sendFile(p);
});

router.get("/view/trades/:date", (req, res) => {
  const date = req.params.date;
  if (!_DATE_RE.test(date)) return res.status(400).send("bad date");
  const p = tradeLogger.dailyFilePathFor(MODE, date);
  if (!fs.existsSync(p)) return res.status(404).send("not found");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", "inline");
  res.sendFile(p);
});

/**
 * GET /bb_rsi-paper/reset
 * Wipe all bb_rsi paper trade history and reset capital
 */
router.get("/reset", (req, res) => {
  if (state.running) {
    return res.status(400).json({
      success: false,
      error: "Stop bb_rsi paper trading first before resetting.",
    });
  }

  const freshCapital = getBbRsiCapitalFromEnv();
  saveBbRsiData({ capital: freshCapital, totalPnl: 0, sessions: [] });
  require("../utils/paperReset").clearTodayFiles(MODE); // else restart rehydrates today's session

  log(`🔄 BB_RSI paper trade data reset. Capital restored to ₹${freshCapital.toLocaleString("en-IN")}`);

  return res.json({
    success: true,
    message: `BB_RSI paper trade history cleared. Capital reset to ₹${freshCapital.toLocaleString("en-IN")}`,
  });
});

// ── Simulation mode routes ─────────────────────────────────────────────────

router.get("/simulate", (req, res) => {
  if (state.running) return res.redirect(`${ROUTE}/status`);

  const scenarios = tickSimulator.getScenarios();
  const cards = Object.entries(scenarios).map(([key, s]) => `
    <div style="background:#0d1320;border:1px solid #1a2236;border-radius:12px;padding:20px 24px;cursor:pointer;transition:border-color 0.2s,background 0.2s;"
         onmouseover="this.style.borderColor='#3b82f6';this.style.background='#111b2e'"
         onmouseout="this.style.borderColor='#1a2236';this.style.background='#0d1320'"
         onclick="startSim('${key}')">
      <div style="font-size:1rem;font-weight:700;color:#e2e8f0;margin-bottom:6px;">${s.label}</div>
      <div style="font-size:0.78rem;color:#6b7fa0;line-height:1.5;">${s.desc}</div>
    </div>
  `).join("");

  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Simulate — ${TITLE} Paper</title>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;600;700&family=IBM+Plex+Mono:wght@500;700&display=swap" rel="stylesheet">
<style>
${sidebarCSS()}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'IBM Plex Sans',sans-serif;background:#060810;color:#a0b8d8;min-height:100vh;}
.main-content{margin-left:200px;padding:32px 40px;}
@media(max-width:768px){.main-content{margin-left:0;padding:20px;}}
.sim-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(280px,100%),1fr));gap:16px;margin-top:20px;}
.config-row{display:flex;gap:16px;align-items:center;margin-top:24px;flex-wrap:wrap;}
.config-label{font-size:0.78rem;color:#6b7fa0;}
.config-input{background:#0d1320;border:1px solid #1a2236;border-radius:8px;padding:8px 14px;color:#e2e8f0;font-family:'IBM Plex Mono',monospace;font-size:0.85rem;width:120px;}
.sim-btn{background:#1e40af;color:#fff;border:none;border-radius:8px;padding:12px 28px;font-size:0.9rem;font-weight:700;cursor:pointer;font-family:inherit;transition:background 0.15s;margin-top:16px;}
.sim-btn:hover{background:#2563eb;}
.sim-btn:disabled{opacity:0.5;cursor:not-allowed;}
.selected{border-color:#3b82f6 !important;background:#111b2e !important;box-shadow:0 0 0 2px #3b82f644;}
</style>
</head><body>
<div class="app-shell">
${buildSidebar(rt.sidebarKey, false)}
<div class="main-content">
  <h1 style="font-size:1.4rem;font-weight:800;color:#e2e8f0;margin-bottom:4px;">Simulate — ${TITLE} Paper</h1>
  <p style="font-size:0.82rem;color:#6b7fa0;margin-bottom:8px;">Run your bb_rsi strategy against fake ticks — no broker login needed. Works after market hours.</p>
  <p style="font-size:0.75rem;color:var(--muted-1,#8ba1c2);">Resolution: <strong>${BB_RSI_RES}-min</strong> candles</p>

  <!-- ── Tab switcher ─────────────────────────────────────────────── -->
  <div style="display:flex;gap:0;margin-top:24px;border-bottom:2px solid #1a2236;">
    <button id="tabScenario" onclick="switchTab('scenario')" style="padding:10px 24px;font-size:0.82rem;font-weight:700;background:transparent;border:none;border-bottom:2px solid #3b82f6;color:#3b82f6;cursor:pointer;font-family:inherit;margin-bottom:-2px;">Synthetic Scenarios</button>
    <button id="tabHistory" onclick="switchTab('history')" style="padding:10px 24px;font-size:0.82rem;font-weight:700;background:transparent;border:none;border-bottom:2px solid transparent;color:#6b7fa0;cursor:pointer;font-family:inherit;margin-bottom:-2px;">Replay Historical Date</button>
  </div>

  <!-- ── Scenario tab ─────────────────────────────────────────────── -->
  <div id="panelScenario">
    <div style="font-size:0.75rem;font-weight:700;color:#3b82f6;text-transform:uppercase;letter-spacing:1.5px;margin-top:20px;">Choose a Scenario</div>
    <div class="sim-grid" id="scenarioGrid">${cards}</div>
    <div class="config-row">
      <div>
        <div class="config-label">Base Price (${SPOT_LABEL})</div>
        <input type="number" id="basePrice" value="24500" class="config-input"/>
      </div>
      <div>
        <div class="config-label">Speed (x faster)</div>
        <input type="number" id="speed" value="10" min="1" max="100" class="config-input"/>
      </div>
      <div>
        <div class="config-label">Session Candles</div>
        <input type="number" id="candleCount" value="75" min="20" max="200" class="config-input"/>
      </div>
    </div>
    <button class="sim-btn" id="startBtn" disabled onclick="submitSim()">Select a scenario above</button>
  </div>

  <!-- ── History tab ──────────────────────────────────────────────── -->
  <div id="panelHistory" style="display:none;">
    <div style="font-size:0.75rem;font-weight:700;color:#10b981;text-transform:uppercase;letter-spacing:1.5px;margin-top:20px;">Replay a Past Trading Day</div>
    <p style="font-size:0.78rem;color:#6b7fa0;margin-top:8px;">Pick a date to replay that day's real ${BB_RSI_RES}-min candles as ticks through your strategy.</p>
    <div class="config-row">
      <div>
        <div class="config-label">Trading Date</div>
        <input type="date" id="replayDate" class="config-input" style="width:180px;" />
      </div>
      <div>
        <div class="config-label">Speed (x faster)</div>
        <input type="number" id="replaySpeed" value="10" min="1" max="100" class="config-input"/>
      </div>
    </div>
    <button class="sim-btn" id="replayBtn" style="background:#065f46;" onclick="submitReplay()">Replay Selected Date</button>
  </div>

  <div id="status" style="margin-top:12px;font-size:0.82rem;color:#6b7fa0;"></div>
</div></div>

<script>
// Set default date to yesterday
(function(){
  const d = new Date(); d.setDate(d.getDate()-1);
  document.getElementById('replayDate').value = d.toISOString().split('T')[0];
})();

function switchTab(tab) {
  const isScenario = tab === 'scenario';
  document.getElementById('panelScenario').style.display = isScenario ? '' : 'none';
  document.getElementById('panelHistory').style.display  = isScenario ? 'none' : '';
  document.getElementById('tabScenario').style.borderBottomColor = isScenario ? '#3b82f6' : 'transparent';
  document.getElementById('tabScenario').style.color = isScenario ? '#3b82f6' : '#6b7fa0';
  document.getElementById('tabHistory').style.borderBottomColor  = isScenario ? 'transparent' : '#10b981';
  document.getElementById('tabHistory').style.color  = isScenario ? '#6b7fa0' : '#10b981';
}

let selectedScenario = null;
function startSim(key) {
  selectedScenario = key;
  document.querySelectorAll('.sim-grid > div').forEach(el => el.classList.remove('selected'));
  event.currentTarget.classList.add('selected');
  document.getElementById('startBtn').disabled = false;
  document.getElementById('startBtn').textContent = 'Start Simulation';
}
function submitSim() {
  const btn = document.getElementById('startBtn');
  btn.disabled = true; btn.textContent = 'Starting...';
  _post('${ROUTE}/simulate/start', {
    mode: 'scenario', scenario: selectedScenario,
    basePrice: parseFloat(document.getElementById('basePrice').value) || 24500,
    speed: parseInt(document.getElementById('speed').value) || 10,
    candleCount: parseInt(document.getElementById('candleCount').value) || 75,
  }, btn, 'Start Simulation');
}
function submitReplay() {
  const btn = document.getElementById('replayBtn');
  const date = document.getElementById('replayDate').value;
  if (!date) { document.getElementById('status').textContent = 'Pick a date first'; return; }
  btn.disabled = true; btn.textContent = 'Fetching candles...';
  _post('${ROUTE}/simulate/start', {
    mode: 'historical', date: date,
    speed: parseInt(document.getElementById('replaySpeed').value) || 10,
  }, btn, 'Replay Selected Date');
}
function _post(url, body, btn, resetLabel) {
  fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) })
    .then(r=>r.json()).then(d=>{
      if(d.success){ window.location.href='${ROUTE}/status'; }
      else { document.getElementById('status').textContent='Error: '+(d.error||'Unknown'); btn.disabled=false; btn.textContent=resetLabel; }
    }).catch(e=>{ document.getElementById('status').textContent='Error: '+e.message; btn.disabled=false; btn.textContent=resetLabel; });
}
</script>
</body></html>`);
});

router.post("/simulate/start", async (req, res) => {
  if (state.running) return res.json({ success: false, error: "Session already running. Stop it first." });

  const { mode = "scenario", scenario, basePrice = 24500, speed = 10, candleCount = 75, date } = req.body || {};

  // Common state reset — simDate is optional YYYY-MM-DD for historical replay
  function resetSimState(label, simDate) {
    state = {
      running: true, position: null, candles: [], currentBar: null, barStartTime: null,
      log: [], sessionTrades: [], sessionStart: new Date().toISOString(),
      sessionPnl: 0, _wins: 0, _losses: 0, tickCount: 0, lastTickTime: null, lastTickPrice: null,
      optionLtp: null, optionSymbol: null, optionChart: null,
      _reentryBlockUntil: 0,
      _expiryDayBlocked: false,
      _armedSignal: null, _entryInFlight: false,
      _simMode: true, _simScenario: label,
      _simSession: true,   // sticky — survives onSimDone clearing _simMode
    };
    _entryGen++;
    // 09:15 IST = 03:45 UTC on the same IST date
    const simStart = simDate
      ? new Date(simDate + "T09:15:00+05:30")
      : new Date();
    if (!simDate) simStart.setUTCHours(3, 45, 0, 0);
    _simClockMs = simStart.getTime();
  }

  function makeCandleDone(total) {
    return (candle, idx) => {
      if ((idx + 1) % 10 === 0) {
        log(`🎮 [SIM] Progress: ${idx + 1}/${total} candles | Trades: ${state.sessionTrades.length} | PnL: ₹${state.sessionPnl.toFixed(2)}`);
      }
    };
  }
  function onSimDone() {
    log(`🏁 [SIM] Simulation complete — ${state.sessionTrades.length} trades, PnL: ₹${state.sessionPnl.toFixed(2)}`);
    if (state.position) {
      simulateSell(state.lastTickPrice || state.position.entryPrice, "Simulation ended", state.lastTickPrice);
    }
    state._simMode = false;
  }

  // ── Historical date replay ──────────────────────────────────────────────
  if (mode === "historical") {
    if (!date) return res.json({ success: false, error: "Date is required for historical replay" });

    resetSimState(`replay:${date}`, date);
    log(`🎮 [SIM] Fetching ${BB_RSI_RES}-min candles for ${date}...`);

    try {
      const { fetchCandlesCached, clearCache } = require("../utils/candleCache");
      const { fetchCandles } = require("../services/backtestEngine");

      // Fetch candles: 10 calendar days before target date for warmup
      const targetDate = new Date(date + "T00:00:00+05:30");
      const fromDate = new Date(targetDate);
      fromDate.setDate(fromDate.getDate() - 10);
      const fromStr = fromDate.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

      // Clear cache to avoid stale partial data from a previous live session
      clearCache(SPOT(), String(BB_RSI_RES));

      const allCandles = await fetchCandlesCached(
        SPOT(), String(BB_RSI_RES), fromStr, date, fetchCandles
      );

      if (!allCandles || allCandles.length < 35) {
        state.running = false; state._simMode = false;
        return res.json({ success: false, error: `Not enough candles for ${date} — got ${allCandles ? allCandles.length : 0}. Is it a trading day?` });
      }

      // Fetch 1-min candles for high-fidelity tick replay
      let tickCandles1m = [];
      try {
        clearCache(SPOT(), "1");
        const allTick = await fetchCandlesCached(
          SPOT(), "1", date, date, fetchCandles
        );
        if (allTick && allTick.length > 0) {
          tickCandles1m = allTick.filter(c => {
            const cDate = new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
            return cDate === date;
          });
          log(`📊 [SIM] Fetched ${tickCandles1m.length} × 1-min candles for high-fidelity tick replay`);
        }
      } catch (e) {
        log(`⚠️ [SIM] 1-min candle fetch failed (${e.message}) — using ${BB_RSI_RES}-min interpolation`);
      }

      // Split by date: before target = warmup, on target = session
      const warmupCandles = [];
      const sessionCandles = [];
      for (const c of allCandles) {
        const cDate = new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        if (cDate < date) warmupCandles.push(c);
        else if (cDate === date) sessionCandles.push(c);
      }

      if (sessionCandles.length === 0) {
        state.running = false; state._simMode = false;
        return res.json({ success: false, error: `No candles found for ${date} — holiday or weekend?` });
      }

      const warmup = warmupCandles.slice(-30);

      // Fetch prev day OHLC (reference)
      try {
        const dailyCandles = await fetchCandles(SPOT(), "D", fromStr, date);
        const pastDays = dailyCandles.filter(c => {
          const d = new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
          return d < date;
        }).sort((a, b) => a.time - b.time);
        if (pastDays.length >= 1) {
          const prev = pastDays[pastDays.length - 1];
          _prevDayOHLC = { high: prev.high, low: prev.low, close: prev.close };
        }
        if (pastDays.length >= 2) {
          const pp = pastDays[pastDays.length - 2];
          _prevPrevDayOHLC = { high: pp.high, low: pp.low, close: pp.close };
        }
      } catch (_) {}

      log(`📦 [SIM] Date: ${date} | ${warmup.length} warmup + ${sessionCandles.length} session candles (${BB_RSI_RES}-min) | Speed: ${speed}x`);

      const result = tickSimulator.startFromCandles({
        candles: [...warmup, ...sessionCandles],
        warmupCount: warmup.length,
        resolution: BB_RSI_RES,
        speed,
        onTick,
        onCandleDone: makeCandleDone(sessionCandles.length),
        onDone: onSimDone,
        tickCandles: tickCandles1m.length > 0 ? tickCandles1m : undefined,
        tickResolution: tickCandles1m.length > 0 ? 1 : undefined,
      });

      state.candles = result.warmupCandles;
      log(`📦 [SIM] Pre-loaded ${result.warmupCandles.length} warmup candles`);
      log(`🎮 [SIM] Replaying ${result.totalSessionCandles} candles as ticks...`);
      return res.json({ success: true, scenario: `Replay ${date}`, candles: result.totalSessionCandles });
    } catch (err) {
      state.running = false; state._simMode = false;
      log(`❌ [SIM] Historical replay failed: ${err.message}`);
      return res.json({ success: false, error: err.message });
    }
  }

  // ── Synthetic scenario ──────────────────────────────────────────────────
  if (!tickSimulator.SCENARIOS[scenario]) {
    return res.json({ success: false, error: `Unknown scenario: ${scenario}` });
  }

  resetSimState(scenario);
  _prevDayOHLC = { high: basePrice + 80, low: basePrice - 80, close: basePrice + 10 };
  _prevPrevDayOHLC = { high: basePrice + 60, low: basePrice - 100, close: basePrice - 5 };

  const scenarioLabel = tickSimulator.SCENARIOS[scenario].label;
  log(`🎮 [SIM] Starting simulation: ${scenarioLabel} | Base: ${basePrice} | Speed: ${speed}x | Candles: ${candleCount}`);

  try {
    const result = tickSimulator.start({
      scenario, basePrice, speed, candleCount,
      warmupCandles: 30, resolution: BB_RSI_RES,
      onTick,
      onCandleDone: makeCandleDone(candleCount),
      onDone: onSimDone,
    });

    if (result.warmupCandles.length > 0) {
      state.candles = result.warmupCandles;
      log(`📦 [SIM] Pre-loaded ${result.warmupCandles.length} warmup candles`);
    }

    log(`🎮 [SIM] Emitting ${result.totalSessionCandles} candles as ticks...`);
    res.json({ success: true, scenario: scenarioLabel, candles: result.totalSessionCandles });
  } catch (err) {
    state.running = false; state._simMode = false;
    log(`❌ [SIM] Start failed: ${err.message}`);
    res.json({ success: false, error: err.message });
  }
});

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
function forMarket(marketKey) { return forPairInstance(pairs.get("bbRsi", marketKey)); }

const home = forMarket("NIFTY");
home.create    = create;
home.forMarket = forMarket;
home.forPair   = forPairInstance;
module.exports = home;
