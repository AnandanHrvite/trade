/**
 * BB_RSI BACKTEST — /bb_rsi-backtest
 * ─────────────────────────────────────────────────────────────────────────────
 * Backtests the bb_rsi strategy on 3/5-min candles — BB band + RSI extreme, traded either
 * way round per BB_RSI_DIRECTION (fade = mean reversion, the default; breakout = momentum).
 * Uses Fyers historical API for candle data. Completely independent from
 * the main backtest route.
 *
 * Routes:
 *   GET /bb_rsi-backtest  → Run backtest with query params
 * ─────────────────────────────────────────────────────────────────────────────
 */

const express = require("express");
const router  = express.Router();
const { engineResultView, registerTradesRun, backtestTradesHandler, tradesPagerClientJS } = require("../utils/backtestUI");
const { fetchCandles, fetchCandlesCachedBT } = require("../services/backtestEngine");
const bbRsiStrategy    = require("../strategies/bb_rsi");
const { aiExportButton, aiExportScriptTag } = require("../utils/backtestAiExport");
const { saveResult }   = require("../utils/resultStore");
const { buildSidebar, sidebarCSS, modalCSS, modalJS, clearCacheButtonHTML, clearCacheJS, settingsButtonHTML } = require("../utils/sharedNav");
const vixFilter = require("../services/vixFilter");
const { VIX_SYMBOL } = vixFilter;
const instrumentConfig = require("../config/instrument");
const { getLotQty } = instrumentConfig;
const { isExpiryDate } = require("../utils/nseHolidays");
const { getCharges: _getCharges } = require("../utils/charges");
const backtestMarket = require("../services/backtestMarket");
const confirmCandle = require("../utils/confirmCandle");
const tradeGuards = require("../utils/tradeGuards");
const { parseTimeToMinutes } = require("../utils/tradeUtils");

// Signal strength for bb_rsi — delegated to the engine so paper, live and backtest
// cannot drift apart on it (the comparison inverted with the V8 mean-reversion flip).
function _deriveBbRsiStrength(result) {
  return bbRsiStrategy.signalStrength(result);
}
const backtestJobs = require("../utils/backtestJobManager");
const backtestCosts = require("../config/backtestCosts");

const inr = (n) => typeof n === "number" ? "\u20b9" + n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "\u2014";
const pts = (n) => typeof n === "number" ? (n >= 0 ? "+" : "") + n.toFixed(2) + " pts" : "\u2014";
const pnlColor = (n) => (typeof n === "number" && n >= 0) ? "#10b981" : "#ef4444";
const fmtPnl   = (n, s) => {
  if (typeof n !== "number") return "\u2014";
  if (s && s.optionSim) return (n >= 0 ? "+" : "-") + "\u20b9" + Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 0 });
  return pts(n);
};

// ── Build daily OHLC lookup from intraday candles ────────────────────────────
// Memoized IST date for buildDailyOHLC — used before backtest engine runs
const _dailyOHLCDateCache = new Map();
function buildDailyOHLC(candles) {
  _dailyOHLCDateCache.clear();
  const days = {};
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    let dateStr = _dailyOHLCDateCache.get(c.time);
    if (dateStr === undefined) {
      dateStr = new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      _dailyOHLCDateCache.set(c.time, dateStr);
    }
    if (!days[dateStr]) {
      days[dateStr] = { high: c.high, low: c.low, close: c.close, open: c.open };
    } else {
      if (c.high > days[dateStr].high) days[dateStr].high = c.high;
      if (c.low  < days[dateStr].low)  days[dateStr].low  = c.low;
      days[dateStr].close = c.close;  // last candle's close = day close
    }
  }
  return days;
}

// ── BB_RSI Backtest Engine ─────────────────────────────────────────────────────
// `mkt` is a backtestMarket.context() — the market's lot, exchange and futures flag.
// Omitted (or NIFTY) = NIFTY options, exactly as before markets existed.
async function runBbRsiBacktest(candles, capital, vixCandles, expiryDates, onProgress, mkt) {
  const trades   = [];
  let position   = null;
  // Confirmation candle (cross & close): { side, armedBarTime, triggerLevel, result } | null.
  let _armed     = null;
  const _otherMkt = !!(mkt && mkt.key !== "NIFTY");
  // This run's guards: BB_RSI's own Common Rules on NIFTY, the common set elsewhere.
  const tradeGuards = require("../utils/tradeGuards").forStrategy(_otherMkt ? null : "BB_RSI");
  const LOT_SIZE  = _otherMkt ? mkt.lotQty : getLotQty(undefined, undefined, "BB_RSI");
  // Another market's exchange (BSE for SENSEX) on every charges call; NIFTY passes none.
  const EXCHANGE  = _otherMkt ? mkt.exchange : undefined;
  const getCharges = (o) => _getCharges(EXCHANGE ? Object.assign({}, o, { exchange: EXCHANGE }) : o);

  // VIX
  const lookupVix = vixFilter.buildVixLookup(vixCandles || []);

  // Option sim. FUTURES (the NIFTY_FUT market): the index candles priced 1:1 —
  // no δ/θ, P&L = index points × lot − futures charges, the common futures stop.
  const isFutures   = _otherMkt ? mkt.isFutures === true : instrumentConfig.INSTRUMENT === "NIFTY_FUTURES";
  const OPTION_SIM  = isFutures ? false : (process.env.BACKTEST_OPTION_SIM !== "false");
  const DELTA       = isFutures ? 1.0 : parseFloat(process.env.BACKTEST_DELTA || "0.55");
  const THETA_DAY   = isFutures ? 0   : parseFloat(process.env.BACKTEST_THETA_DAY || "10");
  // Candle size for this RUN, derived from the ACTUAL bar spacing rather than from the
  // config, because the two legitimately differ: an explicit ?resolution= wins over the
  // env, and /all-backtest sends a fixed 5 to every panel. Taking the configured value
  // here is silently destructive — confirmCandle.isNextBar tests bar gaps for EXACT
  // equality, so a configured 3 against 5-min bars never matches and the confirmation
  // candle (on by default) blocks every entry, i.e. a 0-trade run with no error. Config
  // is only the fallback for a run too short to measure.
  // Measured as the SMALLEST gap in the opening stretch, not the first gap alone: the
  // first pair straddles an overnight break whenever the range's first day carries a
  // single candle, and that used to cost only a skewed theta divisor. Now that this
  // number also gates entries, the same accident would read ~1080 min and take the run
  // to zero trades — so the one reading that cannot be an overnight jump is the one to
  // trust. Intraday bars are uniformly spaced; every larger gap is a session boundary.
  const _measuredRes = (function () {
    let min = Infinity;
    for (let i = 1; i < candles.length && i <= 50; i++) {
      const gap = candles[i].time - candles[i - 1].time;
      if (gap > 0 && gap < min) min = gap;
    }
    return Number.isFinite(min) ? Math.max(1, Math.round(min / 60)) : null;
  })();
  const BB_RSI_RES = _measuredRes || bbRsiStrategy.resolutionMin();
  const CANDLES_PER_DAY = Math.max(1, Math.round(390 / BB_RSI_RES));  // theta, per 6.5-hour day

  // Slippage simulation (pts added against you on entry & exit)
  // Realistic default (was 0 = frictionless, which overstated edge). 1.5pt each
  // way. Set BACKTEST_SLIPPAGE_PTS=0 to restore the old frictionless fills.
  const SLIPPAGE_PTS = backtestCosts.slippagePts();

  // ── Profit-lock price model ─────────────────────────────────────────────────
  // The global profit lock (tradeGuards.checkProfitLock) is the ONLY automatic exit,
  // as in paper. It runs on the price this engine computes P&L on: the simulated option
  // premium under OPTION_SIM (₹200 seed + spot move × δ − θ, the same netPremPts the
  // P&L below uses), otherwise the traded instrument itself (long-equivalent, so a PE
  // gains as spot falls). `_priceAt` and `_spotFor` are inverses of each other.
  const SEED_PREMIUM = 200;
  const _priceBase  = () => OPTION_SIM ? SEED_PREMIUM : position.entryPrice;
  const _priceSlope = () => OPTION_SIM ? DELTA : 1;
  const _thetaNow   = () => OPTION_SIM ? ((THETA_DAY * position.candlesHeld) / CANDLES_PER_DAY) / LOT_SIZE : 0;
  const _priceAt = (spot) => {
    const dir = position.side === "CE" ? 1 : -1;
    const p = _priceBase() + dir * (spot - position.entryPrice) * _priceSlope() - _thetaNow();
    return Math.max(0.05, parseFloat(p.toFixed(2)));   // checkProfitLock ignores a non-positive price
  };
  const _spotFor = (price) => {
    const dir = position.side === "CE" ? 1 : -1;
    return position.entryPrice + dir * (price - _priceBase() + _thetaNow()) / _priceSlope();
  };

  // Memoized IST converters — avoids expensive toLocaleString/ICU on every candle
  const _istDateCache = new Map();
  function getISTDateStr(unixSec) {
    let v = _istDateCache.get(unixSec);
    if (v === undefined) {
      v = new Date(unixSec * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      if (_istDateCache.size > 2000) _istDateCache.clear();
      _istDateCache.set(unixSec, v);
    }
    return v;
  }
  const _istHHMMCache = new Map();
  function getISTHHMM(unixSec) {
    let v = _istHHMMCache.get(unixSec);
    if (v === undefined) {
      // Fast IST: UTC+5:30 = +19800 seconds
      const istSec = unixSec + 19800;
      v = Math.floor(istSec / 60) % 1440;
      if (_istHHMMCache.size > 2000) _istHHMMCache.clear();
      _istHHMMCache.set(unixSec, v);
    }
    return v;
  }
  function toIST(unixSec) {
    const ist = new Date(unixSec * 1000 + 19800000);
    const dd = String(ist.getUTCDate()).padStart(2, '0');
    const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = ist.getUTCFullYear();
    const h = String(ist.getUTCHours()).padStart(2, '0');
    const m = String(ist.getUTCMinutes()).padStart(2, '0');
    const s = String(ist.getUTCSeconds()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy}, ${h}:${m}:${s}`;
  }

  if (typeof bbRsiStrategy.reset === "function") bbRsiStrategy.reset();

  // Build daily OHLC for prev-day reference
  const dailyOHLC = buildDailyOHLC(candles);
  const sortedDates = Object.keys(dailyOHLC).sort();
  // Pre-build date→index map — avoids O(n) indexOf on every candle
  const _dateIdx = {};
  for (let d = 0; d < sortedDates.length; d++) _dateIdx[sortedDates[d]] = d;

  console.log("\n══════════════════════════════════════════════");
  console.log(`🔍 BB_RSI BACKTEST — ${bbRsiStrategy.NAME}`);
  const _isBreak = bbRsiStrategy.direction() === "breakout";
  console.log(`   Candles: ${candles.length} | ${_isBreak ? "BB BREAK + RSI extreme entry (momentum)" : "BB fade + RSI extreme entry (mean reversion)"}`);
  console.log(`   Exit: global profit lock (${tradeGuards.PROFIT_LOCK_ENABLED ? "on" : "OFF"}) + session close | Slippage: ${SLIPPAGE_PTS}pts`);
  console.log(`   Days with data: ${sortedDates.length}`);
  console.log("══════════════════════════════════════════════");

  const window = candles.slice(0, 30);
  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES), unix secs.
  // Paper measures it from the exit's clock time: a tick exit (the profit lock)
  // fires INSIDE the bar (≈ bar open here), the session close at the bar's CLOSE.
  const _REENTRY_COOLDOWN_SECS = tradeGuards.reentryCooldownMs(BB_RSI_RES) / 1000;
  let _reentryBlockUntilTs = 0;
  let _dailyTradeCount = 0;   // trades closed this IST day (MAX_TRADES_PER_DAY + first-rejection log)
  let _prevDate = null;
  let _loggedReason = null;
  const _rejectCounts = {};
  // Same parser + defaults as bbRsiPaper._refreshConfig().
  const _btStartMin = parseTimeToMinutes(process.env.BB_RSI_ENTRY_START || "09:21");
  const _btEndMin   = parseTimeToMinutes(process.env.BB_RSI_ENTRY_END   || "14:30");
  // Paper's session auto-stop (TRADE_STOP_TIME, default 15:30) closes any open
  // position and ends the session — the close of the bar that ends at/after it.
  const _stopMins   = parseTimeToMinutes(process.env.TRADE_STOP_TIME, "15:30");
  // Paper's isMarketHours(): an entry needs the CLOCK inside [ENTRY_START, ENTRY_END).
  // A candle-close decision runs at the bar's close (open + BB_RSI_RES), so the
  // 14:25 5-min bar (closes 14:30) cannot enter; an intra-bar cross needs the bar open inside.
  const _clockOk    = (mins) => mins >= _btStartMin && mins < _btEndMin;

  for (let i = 30; i < candles.length; i++) {
    // Yield event loop every 100 candles — keeps server responsive during long backtests
    if ((i - 30) % 100 === 0) {
      await new Promise(resolve => setImmediate(resolve));
      if (onProgress) {
        const done = i - 30, total = candles.length - 30;
        onProgress({ phase: 'Running bb_rsi backtest…', current: done, total, pct: Math.min(99, 5 + Math.round((done / total) * 94)) });
      }
    }

    const candle = candles[i];
    const candleDate = getISTDateStr(candle.time);
    const candleMin  = getISTHHMM(candle.time);

    // New day reset
    if (_prevDate && candleDate !== _prevDate) {
      _dailyTradeCount = 0;
      _reentryBlockUntilTs   = 0;
      _armed = null; // drop any arm across the day boundary
    }
    _prevDate = candleDate;

    window.push(candle);
    if (window.length > 100) window.shift();

    // Last bar of this day's session in the data → paper's session teardown.
    const isSessionEnd = i === candles.length - 1 || getISTDateStr(candles[i + 1].time) !== candleDate
      || candleMin + BB_RSI_RES >= _stopMins;

    // Get prev day OHLC (reference)
    const dateIdx = _dateIdx[candleDate] ?? -1;
    const prevDayOHLC     = dateIdx > 0 ? dailyOHLC[sortedDates[dateIdx - 1]] : null;
    const prevPrevDayOHLC = dateIdx > 1 ? dailyOHLC[sortedDates[dateIdx - 2]] : null;

    // ── EXIT LOGIC ──────────────────────────────────────────────────────────
    if (position) {
      position.candlesHeld = (position.candlesHeld || 0) + 1;

      let exitReason = null;
      let exitPrice  = candle.close;
      let _exitAtClose = false; // paper takes this exit at candle close (vs on a tick)

      // ── Helper: calculate running PNL at a given spot price ──
      // Use flat charge estimate for running PnL (exact charges applied at exit)
      const _estCharges = getCharges({ broker: "fyers", isFutures, exitPremium: null, entryPremium: null, qty: LOT_SIZE });
      const _runPnl = (spotExit) => {
        const pts = (spotExit - position.entryPrice) * (position.side === "CE" ? 1 : -1);
        if (OPTION_SIM) {
          const thetaCost = (THETA_DAY * position.candlesHeld) / CANDLES_PER_DAY;
          return (pts * DELTA * LOT_SIZE) - thetaCost - _estCharges;
        }
        return (_otherMkt && isFutures) ? (pts * LOT_SIZE) - _estCharges : pts - _estCharges / LOT_SIZE;
      };

      // ── Track peak PNL + peak favourable spot points (record-keeping only) ──
      const bestSpot = position.side === "CE" ? candle.high : candle.low;
      const bestPnl  = _runPnl(bestSpot);
      if (!position.peakPnl || bestPnl > position.peakPnl) {
        position.peakPnl = bestPnl;
      }
      const _favPeakPts = (bestSpot - position.entryPrice) * (position.side === "CE" ? 1 : -1);
      if (!position.mfeSpotPts || _favPeakPts > position.mfeSpotPts) position.mfeSpotPts = _favPeakPts;

      // ── EXIT: global profit lock (intrabar) ──
      // Path model inside one bar: open → adverse extreme → favourable extreme. The
      // lock's peak only rises at the open and at the favourable extreme, so it can arm
      // on an earlier bar and fire on a later give-back, never arm and fire on the same
      // unknown-order high/low pair.
      {
        const isCE = position.side === "CE";
        const pOpen = _priceAt(candle.open);
        if (pOpen > position.peak) position.peak = pOpen;
        // Futures: the common stop in index points (tradeGuards.futuresStopLevel), as
        // paper. The price here IS the futures price, so peak − entry = best move.
        const _fsBest = isFutures ? position.peak - position.entryPrice : 0;
        const _fsLvl  = isFutures ? tradeGuards.futuresStopLevel(position.side, position.entryPrice, _fsBest) : null;
        const _fsWhy  = () => tradeGuards.premiumStopSpotReason((_fsLvl - position.entryPrice) * (isCE ? 1 : -1), _fsBest);
        const lockOpen = tradeGuards.checkProfitLock(_priceBase(), pOpen, position.peak);
        if (lockOpen) {
          exitPrice  = candle.open;
          exitReason = `${lockOpen} (bar opened through it — filled at the open)`;
        } else if (_fsLvl != null && (isCE ? candle.open <= _fsLvl : candle.open >= _fsLvl)) {
          exitPrice  = candle.open;
          exitReason = `${_fsWhy()} (bar opened through it — filled at the open)`;
        } else {
          const pAdv = _priceAt(isCE ? candle.low : candle.high);
          const lockAdv = tradeGuards.checkProfitLock(_priceBase(), pAdv, position.peak);
          const fsHit = _fsLvl != null && (isCE ? candle.low <= _fsLvl : candle.high >= _fsLvl);
          if (lockAdv) {
            const g = tradeGuards;
            const floor = g.exitLevelLtp(_priceBase(), position.peak);
            const raw = _spotFor(floor);
            // Never better than the open (the open did not trigger, so the level lies past it).
            exitPrice  = parseFloat((isCE ? Math.min(candle.open, raw) : Math.max(candle.open, raw)).toFixed(2));
            exitReason = lockAdv;
            // The futures stop, if it sits nearer the open, is touched first.
            if (fsHit && (isCE ? _fsLvl > exitPrice : _fsLvl < exitPrice)) { exitPrice = _fsLvl; exitReason = _fsWhy(); }
          } else if (fsHit) {
            exitPrice  = _fsLvl;
            exitReason = _fsWhy();
          } else {
            const pFav = _priceAt(isCE ? candle.high : candle.low);
            if (pFav > position.peak) position.peak = pFav;
          }
        }
      }

      // Session teardown: paper closes anything still open when the engine stops.
      if (!exitReason && isSessionEnd) {
        exitReason = "EOD session close";
        _exitAtClose = true;
      }

      if (exitReason) {
        // Exit-side slippage — options fill worse than the spot-implied exit.
        // Applied on every exit fill (was previously entry-only despite the
        // BACKTEST_SLIPPAGE_PTS comment claiming "entry & SL exit").
        if (SLIPPAGE_PTS > 0) exitPrice = parseFloat((exitPrice - SLIPPAGE_PTS * (position.side === "CE" ? 1 : -1)).toFixed(2));
        const spotPnlPts = (exitPrice - position.entryPrice) * (position.side === "CE" ? 1 : -1);
        let pnl;
        if (OPTION_SIM) {
          const thetaCost = (THETA_DAY * position.candlesHeld) / CANDLES_PER_DAY;
          const netPremPts = spotPnlPts * DELTA - thetaCost / LOT_SIZE;
          const estEntry   = 200;
          const estExit    = Math.max(1, estEntry + netPremPts);
          const _chg = getCharges({ broker: "fyers", isFutures, exitPremium: estExit, entryPremium: estEntry, qty: LOT_SIZE });
          pnl = parseFloat(((spotPnlPts * DELTA * LOT_SIZE) - thetaCost - _chg).toFixed(2));
        } else {
          const _chg = getCharges({ broker: "fyers", isFutures, exitPremium: exitPrice, entryPremium: position.entryPrice, qty: LOT_SIZE });
          // The NIFTY_FUT market books rupees (index pts × lot − charges), as its paper page does.
          pnl = (_otherMkt && isFutures)
            ? parseFloat((spotPnlPts * LOT_SIZE - _chg).toFixed(2))
            : parseFloat((spotPnlPts - _chg / LOT_SIZE).toFixed(2));
        }

        trades.push({
          side:         position.side,
          entryPrice:   position.entryPrice,
          exitPrice,
          entryTime:    toIST(position.entryTs),
          exitTime:     toIST(candle.time),
          entryTs:      position.entryTs,
          exitTs:       candle.time,
          peakPrice:    position.peak != null ? parseFloat(position.peak.toFixed(2)) : null,
          pnl,
          spotPnlPts:   parseFloat(spotPnlPts.toFixed(2)),
          candlesHeld:  position.candlesHeld,
          exitReason,
          entryReason:  position.entryReason || "",
          pnlMode:      OPTION_SIM ? "option sim" : ((_otherMkt && isFutures) ? "futures" : "raw pts"),
        });

        _dailyTradeCount++;
        // Wait-after-any-exit cooldown — every exit reason, both sides.
        if (_REENTRY_COOLDOWN_SECS > 0) {
          _reentryBlockUntilTs = candle.time + (_exitAtClose ? BB_RSI_RES * 60 : 0) + _REENTRY_COOLDOWN_SECS;
        }
        // MAX_TRADES_PER_DAY — paper (reentryCooldownUntil(…, MODE)) blocks every new
        // entry for the rest of the IST day once N trades have closed. The new-day
        // reset above clears it.
        if (tradeGuards.dayCapReached(_dailyTradeCount)) _reentryBlockUntilTs = Infinity;
        position = null;
      }
      // Still holding: no entry check. Flat again after a tick exit: paper evaluates
      // this candle's close as usual (the cooldown gate below still applies).
      if (position) continue;
    }

    // ── ENTRY LOGIC ─────────────────────────────────────────────────────────
    // No entry on the session's last bar — paper's session is closing.
    if (isSessionEnd) continue;
    // ── Expiry-day-only filter: skip entry on non-expiry days ──────────────
    if (expiryDates && !expiryDates.has(candleDate)) continue;

    const _confirmBbRsi = confirmCandle.enabled("BB_RSI");
    // Paper rejects in simulateBuy, so arming still happens; only the fill is blocked.
    const _reentryBlocked = _reentryBlockUntilTs > 0 && candle.time < _reentryBlockUntilTs;

    // ── Confirmation candle: fill an armed signal on THIS (immediately-next)
    //    candle. With BB_RSI_CONFIRM_ON_CLOSE on (default) it must CLOSE beyond the
    //    signal close (entry at that close); off = intra-bar cross proxy
    //    (barCrossFill). Valid for exactly one candle. ──
    if (_confirmBbRsi && _armed) {
      const _a = _armed;
      _armed = null; // armed signal is good for exactly one candle — consume it
      const _onClose = confirmCandle.onCloseEnabled("BB_RSI");
      if (confirmCandle.isNextBar(candle.time, _a.armedBarTime, BB_RSI_RES)
          && _clockOk(_onClose ? candleMin + BB_RSI_RES : candleMin)) {
        // Two confirmation modes (must match paper):
        //  • ON_CLOSE ON  → confirm at this candle's CLOSE: it must have closed beyond
        //    the signal close; entry at the close.
        //  • ON_CLOSE OFF → intra-bar cross proxy (barCrossFill); entry at the cross fill.
        let _fill = null, _confTag = null;
        if (_onClose) {
          if (confirmCandle.crossed(_a.side, candle.close, _a.triggerLevel)) {
            _fill = candle.close;
            _confTag = `CONFIRM ${_a.side} close ${candle.close}`;
          }
        } else {
          _fill = confirmCandle.barCrossFill(_a.side, candle, _a.triggerLevel);
          if (_fill != null) _confTag = `CONFIRM ${_a.side} x-over @${_a.triggerLevel}`;
        }
        // Cooldown / day cap: paper rejects the fill in simulateBuy. On close it then
        // returns (this candle is not re-evaluated); an intra-bar reject leaves the
        // candle's close to be evaluated as usual.
        if (_fill != null && _reentryBlocked) {
          if (_onClose) continue;
        } else if (_fill != null) {
          const side = _a.side;
          const entryPrice = parseFloat((_fill + SLIPPAGE_PTS * (side === "CE" ? 1 : -1)).toFixed(2));
          position = {
            side,
            entryPrice,
            entryTs:         candle.time,
            entryReason:     `${_a.result.reason || side + " signal"} | ${_confTag}`,
            candlesHeld:     0,
            peakPnl:         0,
          };
          position.peak = _priceBase();   // profit-lock peak, starts at entry
          continue;
        }
      }
      // not the next candle, or never crossed/closed-outside → armed signal expired (consumed above)
    }

    const result = bbRsiStrategy.getSignal(window, {
      silent: true,
      prevDayOHLC: prevDayOHLC,
      prevPrevDayOHLC: prevPrevDayOHLC,
    });

    // Paper's isMarketHours() at this candle's close — no entry, no arm, outside it.
    if (result.signal !== "NONE" && !_clockOk(candleMin + BB_RSI_RES)) continue;

    // VIX check — post-strategy with derived strength (bb_rsi: BB_RSI_VIX_MAX_ENTRY + BB_RSI_VIX_STRONG_ONLY)
    if (result.signal !== "NONE" && process.env.BB_RSI_VIX_ENABLED === "true") {
      const _btVix = lookupVix(candle.time);
      const _strength = _deriveBbRsiStrength(result);
      const vixCheck = vixFilter.checkBacktestVix(_btVix, _strength, { mode: "bb_rsi", force: true });
      if (!vixCheck.allowed) continue;
    }

    if (result.signal === "NONE") {
      // Track rejection reasons while flat
      if (!position && result.reason) {
        const rKey = result.reason.length > 60 ? result.reason.slice(0, 60) : result.reason;
        _rejectCounts[rKey] = (_rejectCounts[rKey] || 0) + 1;
      }
      // Log first rejection per day for debugging
      if (!position && _dailyTradeCount === 0 && candleMin >= _btStartMin && candleMin < _btEndMin) {
        if (!_loggedReason || _loggedReason !== candleDate) {
          console.log(`  [${candleDate} ${toIST(candle.time).split(" ")[1] || ""}] Skip: ${result.reason} | RSI=${result.rsi} BB=[${result.bbLower}-${result.bbUpper}] width=${result.bbWidth}`);
          _loggedReason = candleDate;
        }
      }
      continue;
    }

    // Enter at the SIGNAL bar's CLOSE — matches paper, which evaluates the signal on
    // candle close and enters immediately at bar.close (bbRsiPaper.onCandleClose).
    // (Previously queued for the next candle's open, which shifted every trade by one bar.)
    const side = result.signal === "BUY_CE" ? "CE" : "PE";

    // ── Confirmation candle ON: arm the signal — entry fires on the NEXT candle's
    //    cross (handled above), never on the signal candle itself. ──
    if (_confirmBbRsi) {
      _armed = { side, armedBarTime: candle.time, triggerLevel: candle.close, result };
      continue;
    }
    // Wait-after-any-exit cooldown: skip both sides
    if (_reentryBlocked) continue;

    const entryPrice = parseFloat((candle.close + SLIPPAGE_PTS * (side === "CE" ? 1 : -1)).toFixed(2));
    position = {
      side,
      entryPrice,
      entryTs:         candle.time,
      entryReason:     result.reason || `${side} signal`,
      candlesHeld:     0,
      peakPnl:         0,
    };
    position.peak = _priceBase();   // profit-lock peak, starts at entry
  }

  // Summary
  const totalPnl  = trades.reduce((s, t) => s + t.pnl, 0);
  const wins       = trades.filter(t => t.pnl > 0);
  const losses     = trades.filter(t => t.pnl < 0);
  const winRate    = trades.length > 0 ? ((wins.length / trades.length) * 100).toFixed(1) : "0.0";
  const avgWin     = wins.length > 0 ? (wins.reduce((s, t) => s + t.pnl, 0) / wins.length).toFixed(2) : 0;
  const avgLoss    = losses.length > 0 ? (losses.reduce((s, t) => s + t.pnl, 0) / losses.length).toFixed(2) : 0;
  const maxProfit  = trades.length > 0 ? Math.max(...trades.map(t => t.pnl)) : 0;
  const totalDrawdown = losses.reduce((s, t) => s + t.pnl, 0);
  const riskReward = (parseFloat(avgWin) && parseFloat(avgLoss))
    ? "1:" + Math.abs(parseFloat(avgWin) / parseFloat(avgLoss)).toFixed(2)
    : "\u2014";
  const maxDrawdown = (() => {
    let equity = 0, peak = 0, maxDD = 0;
    trades.forEach(t => { equity += t.pnl; peak = Math.max(peak, equity); maxDD = Math.max(maxDD, peak - equity); });
    return maxDD;
  })();

  // Extended metrics
  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss   = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? parseFloat((grossProfit / grossLoss).toFixed(2)) : grossProfit > 0 ? Infinity : 0;
  const expectancy   = trades.length > 0 ? parseFloat((totalPnl / trades.length).toFixed(2)) : 0;
  const maxLoss      = trades.length > 0 ? Math.min(...trades.map(t => t.pnl)) : 0;
  const recoveryFactor = maxDrawdown > 0 ? parseFloat((totalPnl / maxDrawdown).toFixed(2)) : 0;

  // Sharpe ratio (daily)
  const sharpeRatio = (() => {
    const dayMap = {};
    trades.forEach(t => {
      const d = toIST(t.entryTs).split(",")[0].trim();
      if (!dayMap[d]) dayMap[d] = 0;
      dayMap[d] += t.pnl;
    });
    const dailyReturns = Object.values(dayMap);
    if (dailyReturns.length < 2) return 0;
    const mean = dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length;
    const variance = dailyReturns.reduce((s, r) => s + Math.pow(r - mean, 2), 0) / (dailyReturns.length - 1);
    const stdDev = Math.sqrt(variance);
    return stdDev > 0 ? parseFloat((mean / stdDev * Math.sqrt(252)).toFixed(2)) : 0;
  })();

  const summary = {
    totalTrades: trades.length,
    wins:        wins.length,
    losses:      losses.length,
    winRate:     parseFloat(winRate),
    totalPnl:    parseFloat(totalPnl.toFixed(2)),
    avgWin:      parseFloat(avgWin),
    avgLoss:     parseFloat(avgLoss),
    maxProfit:   parseFloat(parseFloat(maxProfit).toFixed(2)),
    totalDrawdown: parseFloat(parseFloat(totalDrawdown).toFixed(2)),
    riskReward,
    maxDrawdown: parseFloat(maxDrawdown.toFixed(2)),
    optionSim:   OPTION_SIM,
    delta:       DELTA,
    thetaPerDay: THETA_DAY,
    finalCapital: parseFloat((capital + totalPnl).toFixed(2)),
    vixEnabled:  process.env.BB_RSI_VIX_ENABLED === "true",
    profitFactor,
    expectancy,
    maxLoss:     parseFloat(parseFloat(maxLoss).toFixed(2)),
    recoveryFactor,
    sharpeRatio,
    grossProfit: parseFloat(grossProfit.toFixed(2)),
    grossLoss:   parseFloat(grossLoss.toFixed(2)),
  };

  // Signal rejection breakdown
  const sortedRejects = Object.entries(_rejectCounts).sort((a, b) => b[1] - a[1]);
  if (sortedRejects.length > 0) {
    console.log("── Signal Rejection Breakdown (while flat) ────────");
    sortedRejects.slice(0, 15).forEach(([reason, count]) => {
      console.log(`  ${String(count).padStart(5)}× | ${reason}`);
    });
  }
  summary.rejectBreakdown = sortedRejects.slice(0, 10).map(([reason, count]) => ({ reason, count }));
  if (_otherMkt && isFutures) summary.isFutures = true;   // ₹ (index pts × lot − charges), not raw pts

  console.log(`\n📊 BB_RSI BACKTEST RESULT: ${trades.length} trades | WR ${winRate}% | PnL ${inr(totalPnl)}`);

  return { summary, trades };
}

// ── Error page helper ─────────────────────────────────────────────────────────
function errorPage(title, message) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title} — BB_RSI Backtest</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{font-family:'IBM Plex Mono',monospace;background:#060810;color:#a0b8d8;min-height:100vh;display:flex;align-items:center;justify-content:center;}
.box{background:#0d1320;border:1px solid #7f1d1d;border-radius:14px;padding:40px;max-width:480px;text-align:center;}
h2{color:#ef4444;margin-bottom:12px;font-size:1.1rem;}p{font-size:0.85rem;color:#8899aa;line-height:1.6;}</style>
</head><body><div class="box"><h2>${title}</h2><p>${message}</p><br><a href="/" style="color:#3b82f6;">← Back</a></div></body></html>`;
}

// ── Job status endpoint (polled by progress page) ────────────────────────────
// One filtered/sorted page of a rendered run's trade table (see backtestUI.js).
router.get("/trades", backtestTradesHandler);

router.get("/status", (req, res) => {
  const job = backtestJobs.getJob(req.query.jobId);
  if (!job) return res.json({ status: "not_found" });
  res.json({ status: job.status, progress: job.progress, elapsed: Date.now() - job.startedAt, error: job.error });
});

// ── Idle check endpoint (polled by queue page) ──────────────────────────────
router.get("/idle", (req, res) => {
  res.json({ idle: backtestJobs.isIdle() });
});

// ── Route ─────────────────────────────────────────────────────────────────────
/** The results-page trade rows for this engine's trades (also the /backtest view). */
function _tradeRows(trades) {
  return trades.map(t => ({
    side:      t.side || "",
    entry:     t.entryTime  || "",
    exit:      t.exitTime   || "",
    entryTs:   typeof t.entryTs === "number" ? t.entryTs : 0,
    exitTs:    typeof t.exitTs  === "number" ? t.exitTs  : 0,
    ePrice:    typeof t.entryPrice === "number" ? t.entryPrice : 0,
    xPrice:    typeof t.exitPrice  === "number" ? t.exitPrice  : 0,
    sl:        (t.stopLoss && t.stopLoss !== "N/A") ? parseFloat(t.stopLoss) : null,
    initialSL: (t.initialStopLoss && t.initialStopLoss !== "N/A") ? parseFloat(t.initialStopLoss) : ((t.stopLoss && t.stopLoss !== "N/A") ? parseFloat(t.stopLoss) : null),
    pnl:       typeof t.pnl === "number" ? t.pnl : null,
    spotPts:   typeof t.spotPnlPts === "number" ? t.spotPnlPts : null,
    pnlMode:   t.pnlMode || null,
    held:      typeof t.candlesHeld === "number" ? t.candlesHeld : null,
    reason:    String(t.exitReason || ""),
    entryReason: String(t.entryReason || ""),
    risk_pts:  (() => {
      const sl = (t.initialStopLoss && t.initialStopLoss !== "N/A") ? parseFloat(t.initialStopLoss)
               : (t.stopLoss && t.stopLoss !== "N/A") ? parseFloat(t.stopLoss) : null;
      if (!sl) return null;
      return parseFloat(Math.abs(t.entryPrice - sl).toFixed(2));
    })(),
    rr:        (() => {
      if (typeof t.pnl !== "number") return null;
      const sl = (t.initialStopLoss && t.initialStopLoss !== "N/A") ? parseFloat(t.initialStopLoss)
               : (t.stopLoss && t.stopLoss !== "N/A") ? parseFloat(t.stopLoss) : null;
      if (!sl) return null;
      const risk   = Math.abs(t.entryPrice - sl);
      if (risk === 0) return null;
      const rewardPts = typeof t.spotPnlPts === "number" ? Math.abs(t.spotPnlPts) : Math.abs(t.pnl);
      const ratio = rewardPts / risk;
      return (t.pnl >= 0 ? "1:" : "-1:") + ratio.toFixed(2);
    })(),
  }));
}

/** The run parameters a request asks for — this page and /backtest share these defaults. */
function _jobParams(q) {
  return {
    // An explicit ?resolution= still wins (that is what "Run Again" and the unified
    // dashboard send); with no query param the run uses BB_RSI's own candle size.
    resolution: q.resolution || String(bbRsiStrategy.resolutionMin()),
    capital:    parseInt(process.env.BACKTEST_CAPITAL || "100000", 10),
    symbol:     "NSE:NIFTY50-INDEX",
    skipCache:  q.skipCache === "true",
  };
}

/**
 * One run, start to finish, on job `id` — fetch, simulate, save, then
 * completeJob / failJob. This page and the unified /backtest page both call it.
 */
async function _runJob(id, p) {
  const { from, to, resolution, capital, skipCache } = p;
  // Another market (the /backtest page): its spot candles, lot, exchange charges
  // and — on NIFTY_FUT — futures pricing (services/backtestMarket.js). Its pair
  // settings arrive mapped onto the BB_RSI_* keys this file reads (scopedEnv).
  const M = backtestMarket.context(p.market || "NIFTY");
  const home = M.key === "NIFTY";
  const symbol = home ? p.symbol : M.spotSymbol;
  try {
    backtestJobs.updateProgress(id, { phase: 'Fetching candle data…', pct: 0 });
    const _onFetchProgress = (p) => backtestJobs.updateProgress(id, p);
    const [_candles, _vixCandles] = await Promise.all([
      fetchCandlesCachedBT(symbol, resolution, from, to, skipCache, _onFetchProgress),
      process.env.BB_RSI_VIX_ENABLED === "true"
        ? fetchCandlesCachedBT(VIX_SYMBOL, "D", from, to, skipCache).catch(() => [])
        : Promise.resolve([]),
    ]);

    if (_candles.length < 15) {
      backtestJobs.failJob(id, 'Too few candles. Try a wider date range.');
      return;
    }

    let _expiryDates = null;
    if ((process.env.BB_RSI_EXPIRY_DAY_ONLY || "false").toLowerCase() === "true") {
      const uniqueDates = [...new Set(_candles.map(c => new Date(c.time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })))];
      const expirySet = new Set();
      if (home) {
        for (const d of uniqueDates) { if (await isExpiryDate(d)) expirySet.add(d); }
      } else {
        // That market's expiry day (weekly / monthly / the futures month expiry,
        // holiday-preponed) — the very check the pair's paper /start makes.
        const rt = require("../utils/pairRuntime").forStrategy("bbRsi", M.key);
        for (const d of uniqueDates) {
          if (rt.isExpiryDay(Date.parse(`${d}T09:20:00+05:30`))) expirySet.add(d);
        }
      }
      _expiryDates = expirySet;
    }

    backtestJobs.updateProgress(id, { phase: 'Running bb_rsi backtest…', pct: 5, current: 0, total: _candles.length - 30 });
    const _result = await runBbRsiBacktest(_candles, capital, _vixCandles, _expiryDates,
      (p) => backtestJobs.updateProgress(id, p), home ? undefined : M);
    _result.candleCount = _candles.length;
    // The legacy last-run slot (/all-backtest) is NIFTY's; other markets are kept
    // by the /backtest page's own saved runs.
    if (home) saveResult("BB_RSI_BACKTEST", { ..._result, params: { from, to, resolution, symbol, capital } });
    else _result.meta = { market: M.key };
    backtestJobs.completeJob(id, _result);
    console.log(`\n ✅ BB_RSI backtest job ${id} complete — ${_result.trades.length} trades`);
  } catch (err) {
    console.error('[BB_RSI Backtest Job Error]', err);
    backtestJobs.failJob(id, err.message);
  }
}

router.get("/", async (req, res) => {
  const now = new Date();
  const defFrom = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-01';
  const defTo   = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
  const from       = req.query.from       || defFrom;
  const to         = req.query.to         || defTo;
  // An explicit ?resolution= still wins (that is what "Run Again" and the unified
  // dashboard send); with no query param the run uses BB_RSI's own candle size.
  const { resolution, capital, symbol, skipCache } = _jobParams(req.query);

  if (!process.env.ACCESS_TOKEN) {
    return res.status(401).send(errorPage("Not Authenticated", "Login with Fyers first."));
  }

  console.log(`\n🔍 BB_RSI Backtest: ${from} to ${to} | ${resolution}m`);

  // ── Background Job System ──────────────────────────────────────────────────
  const jobId = req.query.jobId;

  if (!jobId) {
    const activeJob = backtestJobs.getActiveJob();
    if (activeJob) {
      return res.send(backtestJobs.buildQueuePage('/bb_rsi-backtest', 'BB_RSI Backtest'));
    }

    const { id } = backtestJobs.createJob('bb_rsi');

    _runJob(id, { from, to, resolution, capital, symbol, skipCache });

    return res.send(backtestJobs.buildProgressPage(id, '/bb_rsi-backtest', 'BB_RSI Backtest'));
  }

  // ── Render results from completed job ──────────────────────────────────────
  const job = backtestJobs.getJob(jobId);
  if (!job) return res.redirect('/bb_rsi-backtest');
  if (job.status === 'running') return res.send(backtestJobs.buildProgressPage(jobId, '/bb_rsi-backtest', 'BB_RSI Backtest'));
  if (job.status === 'error') {
    return res.status(500).send(errorPage("Backtest Failed", job.error));
  }

  try {
    const result = job.result;
    const candles = { length: result.candleCount || 0 };
    const s = result.summary;
    const trades = [...(result.trades || [])].reverse();

    // Build trades array - embedded safely via JSON script tag
    const tradesData = _tradeRows(trades);
    // Escape </script> in JSON to prevent early tag termination
    // Cap embedded trades for browser performance — summary stats use full array
    const MAX_EMBEDDED_TRADES = 2000;
    const tradesTruncated = tradesData.length > MAX_EMBEDDED_TRADES;
    const tradesForPage = tradesTruncated ? tradesData.slice(0, MAX_EMBEDDED_TRADES) : tradesData;
    const tradesJSON = JSON.stringify(tradesForPage).replace(/<\/script>/gi, "<\\/script>");
    // The trade table pages from the server over the FULL list (not the capped
    // embed); the embed still feeds Day P&L / Analytics / Copy / AI export.
    const runKey = registerTradesRun(tradesData, { searchFields: ["reason"], winIncludesZero: true });

    res.setHeader("Content-Type", "text/html");
    return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>\u26a1</text></svg>">
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
  <title>BB_RSI Backtest — ${bbRsiStrategy.NAME}</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0;}
    body{font-family:'IBM Plex Mono',monospace;background:#060810;color:#a0b8d8;min-height:100vh;}
    @keyframes ltpulse{0%,100%{opacity:1}50%{opacity:.25}}
    .page{padding:16px 20px 40px;}

    .stat-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:10px;margin-bottom:16px;}
    .stat-grid-2{display:grid;grid-template-columns:repeat(7,1fr);gap:10px;margin-bottom:16px;}
    .sc.orange::before{background:#f97316;}
    .sc.cyan::before{background:#06b6d4;}
    @media(max-width:900px){.stat-grid,.stat-grid-2{grid-template-columns:repeat(3,1fr);}}
    @media(max-width:640px){
      .stat-grid,.stat-grid-2{grid-template-columns:1fr 1fr;}
      .sc-val{font-size:0.95rem;}
      .form-section{flex-direction:column;}
      #tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;}
      .sc{padding:10px 12px;}
      .top-bar{padding:7px 10px 7px 48px;}
      .top-bar-meta{display:none;}
    }
    .sc{background:#08091a;border:0.5px solid #0e1428;border-radius:7px;padding:12px 14px;position:relative;overflow:hidden;}
    .sc::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;}
    .sc.blue::before{background:#3b82f6;}.sc.green::before{background:#10b981;}.sc.red::before{background:#ef4444;}.sc.yellow::before{background:#f59e0b;}.sc.purple::before{background:#8b5cf6;}
    .sc-label{font-size:0.56rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:5px;font-family:"IBM Plex Mono",monospace;}
    .sc-val{font-size:1.05rem;font-weight:700;color:#a0b8d8;font-family:"IBM Plex Mono",monospace;line-height:1.2;}
    .sc-sub{font-size:0.6rem;color:var(--muted-1,#8ba1c2);margin-top:3px;}

    .run-bar{display:flex;align-items:flex-end;gap:10px;background:#08091a;border:0.5px solid #0e1428;border-radius:8px;padding:11px 14px;margin-bottom:14px;flex-wrap:wrap;}
    .run-bar label{font-size:0.58rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);display:block;margin-bottom:3px;}
    .run-bar input,.run-bar select{background:#fff;border:1px solid #1e3a8a;color:#0f172a;padding:5px 8px;border-radius:5px;font-size:0.75rem;font-family:'IBM Plex Mono',monospace;cursor:pointer;color-scheme:light;}
    .run-btn{background:#1a3a8a;color:#90c0ff;border:1px solid #2a5ac0;padding:6px 14px;border-radius:5px;font-size:0.7rem;font-weight:700;cursor:pointer;font-family:'IBM Plex Mono',monospace;white-space:nowrap;}
    .run-btn:hover{background:#2563eb;}
    :root[data-theme="light"] .run-btn{background:#2563eb !important;color:#ffffff !important;border-color:#2563eb !important;}
    :root[data-theme="light"] .run-btn:hover{background:#1d4ed8 !important;color:#ffffff !important;}
    .preset-btn{flex:1 1 auto;text-align:center;font-size:0.65rem;padding:3px 10px;border-radius:4px;background:rgba(59,130,246,0.08);color:#60a5fa;border:0.5px solid rgba(59,130,246,0.2);cursor:pointer;font-family:"IBM Plex Mono",monospace;transition:all 0.15s;}.preset-btn:hover{background:rgba(59,130,246,0.18);}

    .tbar{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;}
    .tbar input,.tbar select{background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:5px 9px;border-radius:6px;font-size:0.76rem;font-family:inherit;}
    .tbar input:focus,.tbar select:focus{outline:none;border-color:#3b82f6;}
    .tbar-label{color:var(--muted-1,#8ba1c2);font-size:0.7rem;font-weight:600;text-transform:uppercase;letter-spacing:1px;}
    .tbar-count{color:var(--muted-1,#8ba1c2);font-size:0.7rem;}

    .dw-toggle{background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:#4a9cf5;font-size:0.85rem;transition:all 0.15s;}.dw-toggle:hover{border-color:#3b82f6;background:#0a1e3d;}.dw-toggle.active{background:#0a1e3d;border-color:#3b82f6;}
    .dw-table{width:100%;border-collapse:collapse;}
    .dw-table thead th{background:#04060e;padding:7px 10px;text-align:left;font-size:0.58rem;text-transform:uppercase;letter-spacing:0.8px;color:var(--muted-2,#6d85a8);white-space:nowrap;font-family:"IBM Plex Mono",monospace;}
    .dw-table tbody tr{border-top:0.5px solid #080e1a;}
    .dw-table tbody tr:hover{background:#060c1a;}
    .dw-table tbody td{padding:6px 10px;font-size:0.72rem;font-family:'IBM Plex Mono',monospace;color:var(--muted-1,#8ba1c2);}
    .dw-table tfoot td{padding:8px 10px;font-size:0.72rem;font-family:'IBM Plex Mono',monospace;font-weight:700;border-top:1px solid #1a2236;background:#04060e;}

    .tw{border:0.5px solid #0e1428;border-radius:8px;overflow:hidden;margin-bottom:10px;}
    table{width:100%;border-collapse:collapse;}
    thead th{background:#04060e;padding:7px 10px;text-align:left;font-size:0.58rem;text-transform:uppercase;letter-spacing:0.8px;color:var(--muted-2,#6d85a8);cursor:pointer;user-select:none;white-space:nowrap;font-family:"IBM Plex Mono",monospace;}
    thead th:hover{color:#c8d8f0;}
    thead th.sorted{color:#3b82f6;}
    tbody tr{border-top:0.5px solid #080e1a;}
    tbody tr:hover{background:#060c1a;}
    tbody td{padding:6px 10px;font-size:0.72rem;font-family:'IBM Plex Mono',monospace;color:var(--muted-1,#8ba1c2);}

    .pag{display:flex;align-items:center;gap:5px;flex-wrap:wrap;}
    .pag button{background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 9px;border-radius:5px;font-size:0.72rem;cursor:pointer;font-family:inherit;}
    .pag button:hover{border-color:#3b82f6;color:#3b82f6;}
    .pag button.active{background:#0a1e3d;border-color:#3b82f6;color:#3b82f6;font-weight:700;}
    .pag button:disabled{opacity:.3;cursor:default;}
    .pag-info{font-size:0.7rem;color:var(--muted-1,#8ba1c2);padding:0 4px;}

    #tooltip{position:fixed;z-index:9999;background:#1e293b;color:#e2e8f0;border:1px solid #3b82f6;border-radius:7px;padding:8px 12px;font-size:0.72rem;max-width:340px;word-break:break-word;box-shadow:0 8px 24px rgba(0,0,0,.7);pointer-events:none;display:none;line-height:1.5;font-family:sans-serif;}

    .copy-btn{background:#0d1320;border:1px solid #1a2236;color:#4a9cf5;padding:4px 12px;border-radius:6px;font-size:0.68rem;cursor:pointer;font-family:inherit;transition:all 0.15s;white-space:nowrap;}
    .copy-btn:hover{background:#0a1e3d;border-color:#3b82f6;}
    .copy-btn.copied{background:#064e3b;border-color:#10b981;color:#34d399;}

    /* ── Analytics Panel ── */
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
    ${sidebarCSS()}
    ${modalCSS()}
  </style>
</head>
<body>
<div class="app-shell">
${buildSidebar('bbRsiBacktest', false)}
<div class="main-content">

<div class="page">
  <!-- Context breadcrumb bar -->
  <div style="background:#06090e;border-bottom:0.5px solid #0e1428;padding:6px 20px;display:flex;align-items:center;gap:7px;margin:-16px -20px 14px;position:sticky;top:44px;z-index:90;">
    <span style="font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;background:rgba(245,158,11,0.12);color:#fbbf24;border:0.5px solid rgba(245,158,11,0.25);text-transform:uppercase;letter-spacing:0.5px;font-family:'IBM Plex Mono',monospace;">BB_RSI BACKTEST</span>
    <span style="color:var(--muted-2,#6d85a8);font-size:10px;">\u203a</span>
    <span style="font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;background:rgba(16,185,129,0.1);color:#34d399;border:0.5px solid rgba(16,185,129,0.2);text-transform:uppercase;font-family:'IBM Plex Mono',monospace;">${bbRsiStrategy.NAME}</span>
    <span style="color:var(--muted-2,#6d85a8);font-size:10px;">\u203a</span>
    <span style="font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;background:rgba(245,158,11,0.1);color:#fbbf24;border:0.5px solid rgba(245,158,11,0.2);font-family:'IBM Plex Mono',monospace;">${from} \u2192 ${to}</span>
    <span style="margin-left:auto;font-size:0.6rem;color:var(--muted-2,#6d85a8);font-family:'IBM Plex Mono',monospace;">${resolution}-min \u00b7 ${candles.length.toLocaleString()} candles \u00b7 \u20b9${capital.toLocaleString("en-IN")}</span>
  </div>

  <!-- Run Again -->
  <div class="run-bar">
    <div><label>From</label><input type="date" id="f" value="${from}"/></div>
    <div><label>To</label><input type="date" id="t" value="${to}"/></div>
    <input type="hidden" id="r" value="${String(resolution).replace(/\D/g, "") || "5"}"/>
    <div style="display:flex;align-items:center;gap:5px;"><input type="checkbox" id="splitYears" style="accent-color:#3b82f6;cursor:pointer;" onchange="if(this.checked)document.getElementById('splitMonths').checked=false;"/><label for="splitYears" style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);cursor:pointer;white-space:nowrap;">Split by years</label></div>
    <div style="display:flex;align-items:center;gap:5px;"><input type="checkbox" id="splitMonths" style="accent-color:#f59e0b;cursor:pointer;" onchange="if(this.checked)document.getElementById('splitYears').checked=false;"/><label for="splitMonths" style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);cursor:pointer;white-space:nowrap;">Split by months</label></div>
    <button class="run-btn" onclick="(function(){var f=document.getElementById('f').value,t=document.getElementById('t').value,r=document.getElementById('r').value;if(!f||!t){showAlert({icon:'\u26a0\ufe0f',title:'Missing Dates',message:'Set both From and To dates'});return;}var base='/bb_rsi-backtest';if(document.getElementById('splitYears').checked){var fy=parseInt(f.split('-')[0]),ty=parseInt(t.split('-')[0]);for(var y=fy;y<=ty;y++){var yf=(y===fy)?f:y+'-01-01',yt=(y===ty)?t:y+'-12-31';window.open(base+'?from='+yf+'&to='+yt+'&resolution='+r,'_blank');}}else if(document.getElementById('splitMonths').checked){var fd=new Date(f),td=new Date(t),cm=fd.getFullYear()*12+fd.getMonth(),em=td.getFullYear()*12+td.getMonth();for(var m=cm;m<=em;m++){var yr=Math.floor(m/12),mo=m%12,mf=(m===cm)?f:yr+'-'+String(mo+1).padStart(2,'0')+'-01',last=new Date(yr,mo+1,0),mt=(m===em)?t:yr+'-'+String(mo+1).padStart(2,'0')+'-'+String(last.getDate()).padStart(2,'0');window.open(base+'?from='+mf+'&to='+mt+'&resolution='+r,'_blank');}}else{window.location=base+'?from='+f+'&to='+t+'&resolution='+r;}})()">🔄 Run Again</button>
    ${clearCacheButtonHTML()}
    ${settingsButtonHTML("bbRsi")}
    <span style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);margin-left:auto;">Strategy: <strong style="color:#f59e0b;">${bbRsiStrategy.NAME}</strong></span>
  </div>
  <!-- Quick date presets -->
  <div style="display:flex;gap:6px;margin:-8px 0 6px;flex-wrap:wrap;align-items:center;">
    <button class="preset-btn" onclick="setPreset('thisWeek')">This week</button>
    <button class="preset-btn" onclick="setPreset('lastWeek')">Last week</button>
    <button class="preset-btn" onclick="setPreset('thisMonth')">This month</button>
    <button class="preset-btn" onclick="setPreset('lastMonth')">Last month</button>
    <button class="preset-btn" onclick="setPreset('last3')">Last 3 months</button>
    <button class="preset-btn" onclick="setPreset('last6')">Last 6 months</button>
    <button class="preset-btn" onclick="setPreset('thisYear')">This year</button>
    <button class="preset-btn" onclick="setPreset('lastYear')">Last year</button>
  </div>
  <div style="display:flex;gap:6px;margin:0 0 6px;flex-wrap:wrap;align-items:center;">
    <button class="preset-btn" onclick="setPreset('last2y')">Last 2 yr</button>
    <button class="preset-btn" onclick="setPreset('last3y')">Last 3 yr</button>
    <button class="preset-btn" onclick="setPreset('last4y')">Last 4 yr</button>
    <button class="preset-btn" onclick="setPreset('last5y')">Last 5 yr</button>
    <button class="preset-btn" onclick="setPreset('last6y')">Last 6 yr</button>
    <button class="preset-btn" onclick="setPreset('last7y')">Last 7 yr</button>
    <button class="preset-btn" onclick="setPreset('last8y')">Last 8 yr</button>
  </div>
  <div style="display:flex;gap:6px;margin:0 0 6px;flex-wrap:wrap;align-items:center;">
    ${(() => { const cy=new Date().getFullYear(); return Array.from({length:8},(_,i)=>cy-i).map(yr=>`<button class="preset-btn" onclick="setPreset('y${yr}')">${yr}</button>`).join('\n    '); })()}
  </div>
  <div style="display:flex;gap:6px;margin:0 0 12px;flex-wrap:wrap;align-items:center;">
    <span style="font-size:0.6rem;color:#94a3b8;font-family:'IBM Plex Mono',monospace;">${new Date().getFullYear()}</span>
    ${(() => { const mths=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec']; const labels=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; const curMonth=new Date().getMonth(); return mths.map((k,i) => i<=curMonth ? `<button class="preset-btn" onclick="setPreset('${k}')">${labels[i]}</button>` : `<button class="preset-btn" disabled style="opacity:0.3;cursor:not-allowed">${labels[i]}</button>`).join('\n    '); })()}
  </div>
  <script>
  function setPreset(p){
    var d=new Date(),y=d.getFullYear(),m=d.getMonth(),day=d.getDay();
    function fmt(dt){var yy=dt.getFullYear(),mm=String(dt.getMonth()+1).padStart(2,'0'),dd=String(dt.getDate()).padStart(2,'0');return yy+'-'+mm+'-'+dd;}
    var today=fmt(d);
    var monday=new Date(d); monday.setDate(d.getDate()-(day===0?6:day-1));
    var lastWeekMon=new Date(monday); lastWeekMon.setDate(lastWeekMon.getDate()-7);
    var lastWeekFri=new Date(lastWeekMon); lastWeekFri.setDate(lastWeekFri.getDate()+4);
    var monthMap={jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
    if(monthMap.hasOwnProperty(p)){var mi=monthMap[p];var endD=fmt(new Date(y,mi+1,0));document.getElementById('f').value=fmt(new Date(y,mi,1));document.getElementById('t').value=mi<m?endD:(mi===m?today:endD);return;}
    if(/^y\d{4}$/.test(p)){var yr=parseInt(p.slice(1));document.getElementById('f').value=yr+'-01-01';document.getElementById('t').value=(yr===y)?today:(yr+'-12-31');return;}
    var presets={
      thisWeek: [fmt(monday), today],
      lastWeek: [fmt(lastWeekMon), fmt(lastWeekFri)],
      thisMonth: [fmt(new Date(y,m,1)), today],
      lastMonth: [fmt(new Date(y,m-1,1)), fmt(new Date(y,m,0))],
      last3: [fmt(new Date(y,m-2,1)), today],
      last6: [fmt(new Date(y,m-5,1)), today],
      thisYear: [fmt(new Date(y,0,1)), today],
      lastYear: [fmt(new Date(y-1,0,1)), fmt(new Date(y-1,11,31))],
      last2y: [fmt(new Date(y-2,0,1)), today],
      last3y: [fmt(new Date(y-3,0,1)), today],
      last4y: [fmt(new Date(y-4,0,1)), today],
      last5y: [fmt(new Date(y-5,0,1)), today],
      last6y: [fmt(new Date(y-6,0,1)), today],
      last7y: [fmt(new Date(y-7,0,1)), today],
      last8y: [fmt(new Date(y-8,0,1)), today]
    };
    document.getElementById('f').value=presets[p][0];
    document.getElementById('t').value=presets[p][1];
  }
  </script>

  <!-- Summary -->
  <div class="stat-grid">
    <div class="sc blue"><div class="sc-label">Total Trades</div><div class="sc-val">${s.totalTrades}</div><div class="sc-sub">${s.wins}W \u00b7 ${s.losses}L</div></div>
    <div class="sc green"><div class="sc-label">Max Profit</div><div class="sc-val" style="color:#10b981;">${fmtPnl(s.maxProfit, s)}</div><div class="sc-sub">Best single trade</div></div>
    <div class="sc ${(s.totalPnl||0)>=0?"green":"red"}"><div class="sc-label">Total PnL</div><div class="sc-val" style="color:${pnlColor(s.totalPnl)};">${fmtPnl(s.totalPnl, s)}</div><div class="sc-sub">${s.optionSim ? `Option sim: \u03b4=${s.delta} \u03b8=\u20b9${s.thetaPerDay}/day` : "Raw NIFTY index pts"}</div></div>
    <div class="sc red"><div class="sc-label">Max Drawdown</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.maxDrawdown, s)}</div><div class="sc-sub">Worst peak-to-trough</div></div>
    <div class="sc red"><div class="sc-label">Total Drawdown</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.totalDrawdown, s)}</div><div class="sc-sub">Sum of all losses</div></div>
    <div class="sc purple"><div class="sc-label">Risk/Reward</div><div class="sc-val">${s.riskReward||"\u2014"}</div><div class="sc-sub">1 : avg win \u00f7 avg loss</div></div>
    <div class="sc yellow"><div class="sc-label">Win Rate</div><div class="sc-val">${s.winRate||"\u2014"}%</div><div class="sc-sub">${s.wins} wins of ${s.totalTrades}</div></div>
  </div>
  <div class="stat-grid-2">
    <div class="sc orange"><div class="sc-label">Profit Factor</div><div class="sc-val" style="color:${s.profitFactor>=1.5?'#10b981':s.profitFactor>=1?'#f59e0b':'#ef4444'};">${s.profitFactor===Infinity?'∞':s.profitFactor}</div><div class="sc-sub">Gross P ₹${Math.round(s.grossProfit).toLocaleString("en-IN")} / L ₹${Math.round(s.grossLoss).toLocaleString("en-IN")}</div></div>
    <div class="sc cyan"><div class="sc-label">Expectancy</div><div class="sc-val" style="color:${pnlColor(s.expectancy)};">${fmtPnl(s.expectancy, s)}</div><div class="sc-sub">Avg P&L per trade</div></div>
    <div class="sc red"><div class="sc-label">Max Loss</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.maxLoss, s)}</div><div class="sc-sub">Worst single trade</div></div>
    <div class="sc green"><div class="sc-label">Avg Win</div><div class="sc-val" style="color:#10b981;">${fmtPnl(s.avgWin, s)}</div><div class="sc-sub">${s.wins} winning trades</div></div>
    <div class="sc red"><div class="sc-label">Avg Loss</div><div class="sc-val" style="color:#ef4444;">${fmtPnl(s.avgLoss, s)}</div><div class="sc-sub">${s.losses} losing trades</div></div>
    <div class="sc blue"><div class="sc-label">Recovery Factor</div><div class="sc-val" style="color:${s.recoveryFactor>=2?'#10b981':s.recoveryFactor>=1?'#f59e0b':'#ef4444'};">${s.recoveryFactor}</div><div class="sc-sub">PnL ÷ Max DD</div></div>
    <div class="sc purple"><div class="sc-label">Sharpe Ratio</div><div class="sc-val" style="color:${s.sharpeRatio>=1?'#10b981':s.sharpeRatio>=0.5?'#f59e0b':'#ef4444'};">${s.sharpeRatio}</div><div class="sc-sub">Annualized (daily)</div></div>
  </div>

  <!-- Day-wise P&L -->
  <div id="dayWiseWrap" style="display:none;margin-bottom:16px;">
    <div style="display:flex;justify-content:flex-end;margin-bottom:6px;">
      <button class="copy-btn" onclick="copyDayView(this)">📋 Copy Day View</button>
    </div>
    <div class="tw">
      <table class="dw-table" data-own-pager>
        <thead><tr>
          <th>Date</th>
          <th>Trades</th>
          <th>Wins</th>
          <th>Losses</th>
          <th>Day P&L</th>
          <th>Cumulative P&L</th>
        </tr></thead>
        <tbody id="dwBody"></tbody>
        <tfoot id="dwFoot"></tfoot>
      </table>
    </div>
    <div class="pag" style="margin-top:8px;">
      <label style="font-size:0.6rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted-1,#8ba1c2);">Rows</label>
      <select id="dwPageSize" style="background:#0d1320;border:1px solid #1a2236;color:#c8d8f0;padding:4px 6px;border-radius:5px;font-size:0.7rem;font-family:inherit;cursor:pointer;">
        <option value="5" selected>5</option><option value="10">10</option><option value="25">25</option><option value="100">100</option><option value="0">All</option>
      </select>
      <span class="pag-info" id="dwPagerInfo"></span>
      <button id="dwFirst" title="First">«</button>
      <button id="dwPrev"  title="Prev">‹</button>
      <button id="dwNext"  title="Next">›</button>
      <button id="dwLast"  title="Last">»</button>
    </div>
  </div>

  <!-- Analytics Panel -->
  <div id="anaWrap" style="display:none;margin-bottom:16px;" class="ana-panel">
    <div class="ana-row">
      <div class="ana-card"><h3>📈 Equity Curve</h3><div class="ana-chart-wrap"><canvas id="anaEquity"></canvas></div></div>
      <div class="ana-card"><h3>📊 Monthly P&L</h3><div class="ana-chart-wrap"><canvas id="anaMonthly"></canvas></div></div>
    </div>
    <div class="ana-row">
      <div class="ana-card"><h3>📉 Drawdown</h3><div class="ana-chart-wrap"><canvas id="anaDrawdown"></canvas></div></div>
      <div class="ana-card"><h3>⏰ Hourly Performance</h3><div class="ana-chart-wrap"><canvas id="anaHourly"></canvas></div></div>
    </div>
    <div class="ana-row3">
      <div class="ana-mini">
        <h3>🔥 Win/Loss Streaks</h3>
        <div id="anaStreaks"></div>
      </div>
      <div class="ana-mini">
        <h3>📥 Entry Reason Breakdown</h3>
        <div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Count</th><th>Wins</th><th>Losses</th><th>WR%</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaEntryBody"></tbody></table></div>
      </div>
      <div class="ana-mini">
        <h3>🚪 Exit Reason Breakdown</h3>
        <div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Count</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaExitBody"></tbody></table></div>
      </div>
      <div class="ana-mini">
        <h3>📅 Day of Week</h3>
        <div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Day</th><th>Trades</th><th>WR%</th><th>P&L</th><th>Avg</th></tr></thead><tbody id="anaDowBody"></tbody></table></div>
      </div>
    </div>

    <!-- ── Loss-Focused Analytics ── -->
    <div style="border-top:0.5px solid #0e1428;margin:16px 0 12px;padding-top:12px;">
      <div style="font-size:0.6rem;text-transform:uppercase;letter-spacing:1.5px;color:#ef4444;font-weight:700;margin-bottom:12px;font-family:'IBM Plex Mono',monospace;">🔍 Loss Analysis</div>
    </div>

    <div class="ana-row">
      <div class="ana-card"><h3>📊 Loss Distribution</h3><div class="ana-chart-wrap"><canvas id="anaLossDist"></canvas></div></div>
      <div class="ana-card"><h3>⏱ Loss by Hold Duration</h3><div class="ana-chart-wrap"><canvas id="anaLossDuration"></canvas></div></div>
    </div>
    <div class="ana-row">
      <div class="ana-card"><h3>🔀 CE vs PE Performance</h3><div class="ana-chart-wrap"><canvas id="anaSidePerf"></canvas></div></div>
      <div class="ana-card"><h3>📉 Drawdown Periods</h3><div class="ana-chart-wrap"><canvas id="anaDDPeriods"></canvas></div></div>
    </div>
    <div class="ana-row3">
      <div class="ana-mini">
        <h3>💀 Top 10 Worst Trades</h3>
        <div style="overflow-x:auto;max-height:280px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Side</th><th>P&L</th><th>Held</th><th>Exit</th></tr></thead><tbody id="anaWorstBody"></tbody></table></div>
      </div>
      <div class="ana-mini">
        <h3>🔥 Consecutive Loss Streaks</h3>
        <div style="overflow-x:auto;max-height:280px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Start</th><th>Trades</th><th>Total Loss</th><th>Avg Loss</th><th>Recovery</th></tr></thead><tbody id="anaLossStreakBody"></tbody></table></div>
      </div>
      <div class="ana-mini">
        <h3>⏰ Losing Hours</h3>
        <div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Hour</th><th>Losses</th><th>Loss P&L</th><th>Avg Loss</th><th>Loss%</th></tr></thead><tbody id="anaLossHourBody"></tbody></table></div>
      </div>
    </div>
    <div class="ana-row3">
      <div class="ana-mini">
        <h3>📅 Worst Trading Days</h3>
        <div style="overflow-x:auto;max-height:280px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Trades</th><th>Day P&L</th><th>Losses</th><th>Worst Trade</th></tr></thead><tbody id="anaWorstDayBody"></tbody></table></div>
      </div>
      <div class="ana-mini">
        <h3>🚪 Loss by Exit Reason</h3>
        <div style="overflow-x:auto;"><table class="ana-tbl"><thead><tr><th>Reason</th><th>Loss Count</th><th>Total Loss</th><th>Avg Loss</th><th>% of Losses</th></tr></thead><tbody id="anaLossReasonBody"></tbody></table></div>
      </div>
      <div class="ana-mini">
        <h3>📊 Risk Metrics</h3>
        <div id="anaRiskMetrics"></div>
      </div>
    </div>
    <div class="ana-row3">
      <div class="ana-mini" style="grid-column:1 / -1;">
        <h3>📆 Day-wise Loss</h3>
        <div style="overflow-x:auto;max-height:320px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Trades</th><th>Losing Trades</th><th>Gross Loss</th><th>Day Net</th></tr></thead><tbody id="anaDayLossBody"></tbody></table></div>
      </div>
    </div>
    <div class="ana-row3">
      <div class="ana-mini" style="grid-column:1 / -1;">
        <h3>🕯️ Losses by Candles Held</h3>
        <div style="overflow-x:auto;max-height:320px;overflow-y:auto;"><table class="ana-tbl"><thead><tr><th>Date</th><th>Side</th><th>Candles Held</th><th>Loss</th><th>Exit</th></tr></thead><tbody id="anaLossCandleBody"></tbody></table></div>
      </div>
    </div>

    ${s.rejectBreakdown && s.rejectBreakdown.length > 0 ? `
    <div style="border-top:0.5px solid #0e1428;margin:16px 0 12px;padding-top:12px;">
      <div style="font-size:0.6rem;text-transform:uppercase;letter-spacing:1.5px;color:#f59e0b;font-weight:700;margin-bottom:12px;font-family:'IBM Plex Mono',monospace;">🔍 Signal Rejection Breakdown (why entries were blocked while flat)</div>
    </div>
    <div class="ana-row3">
      <div class="ana-mini" style="grid-column:1/-1;">
        <div style="overflow-x:auto;max-height:350px;overflow-y:auto;">
          <table class="ana-tbl"><thead><tr><th style="text-align:right;width:70px;">Count</th><th>Rejection Reason</th></tr></thead><tbody>
          ${s.rejectBreakdown.map(r => `<tr><td style="text-align:right;font-weight:600;color:#f59e0b;">${r.count}</td><td style="font-size:0.82rem;opacity:0.85;">${r.reason}</td></tr>`).join('')}
          </tbody></table>
        </div>
      </div>
    </div>` : ''}
  </div>

  <!-- Filter bar -->
  <div class="tbar">
    <span class="tbar-label">Trade Log</span>
    <button id="dwToggle" class="dw-toggle" onclick="toggleDayWise()" title="Day-wise P&L summary">👁 Day P&L</button>
    <button id="anaToggle" class="dw-toggle" onclick="toggleAnalytics()" title="Performance Analytics">📊 Analytics</button>
    <input id="fSearch" placeholder="Search reason\u2026" oninput="doFilter()" style="width:150px;"/>
    <select id="fSide" onchange="doFilter()">
      <option value="">All Sides</option>
      <option value="CE">CE only</option>
      <option value="PE">PE only</option>
    </select>
    <select id="fResult" onchange="doFilter()">
      <option value="">All Results</option>
      <option value="win">Wins only</option>
      <option value="loss">Losses only</option>
    </select>
    <select id="fPP" onchange="doFilter()">
      <option value="5" selected>5/page</option>
      <option value="10">10/page</option>
      <option value="25">25/page</option>
      <option value="100">100/page</option>
      <option value="9999">All</option>
    </select>
    <span class="tbar-count" id="cntLabel"></span>
    <button class="copy-btn" onclick="copyTradeLog(this)" style="margin-left:auto;">📋 Copy Trade Log</button>
    ${aiExportButton()}
    <button onclick="doReset()" style="background:#0d1320;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);padding:4px 10px;border-radius:6px;font-size:0.7rem;cursor:pointer;font-family:inherit;">Reset</button>
  </div>

  <!-- Table -->
  <div class="tw">
    <table data-own-pager>
      <thead><tr>
        <th onclick="doSort('side')"   id="h-side">Side &#9660;</th>
        <th onclick="doSort('entry')"  id="h-entry" class="sorted">Date &#9660;</th>
        <th onclick="doSort('ePrice')" id="h-ePrice">Entry (pts)</th>
        <th>Entry Time</th>
        <th onclick="doSort('xPrice')" id="h-xPrice">Exit (pts)</th>
        <th onclick="doSort('exit')"   id="h-exit">Exit Time</th>
        <th onclick="doSort('sl')"     id="h-sl">SL</th>
        <th onclick="doSort('pnl')"    id="h-pnl">PnL ${s.optionSim ? "(\u20b9 sim)" : "(pts)"}</th>
        <th>Entry Reason</th>
        <th>Exit Reason</th>
        <th style="text-align:center;">Action</th>
      </tr></thead>
      <tbody id="tbody"></tbody>
    </table>
  </div>
  <div class="pag" id="pagBar"></div>
  <div id="tooltip"></div>

  <!-- Trade Detail Modal -->
  <div id="btModal" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.8);backdrop-filter:blur(3px);align-items:center;justify-content:center;padding:16px;">
    <div style="background:#0d1320;border:1px solid #1d3b6e;border-radius:16px;padding:24px 28px;max-width:680px;width:100%;max-height:90vh;overflow-y:auto;box-shadow:0 24px 80px rgba(0,0,0,0.9);position:relative;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;">
        <div>
          <span id="btm-badge" style="font-size:0.62rem;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;padding:4px 10px;border-radius:6px;"></span>
          <span style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-left:10px;">\u26a1 BB_RSI Backtest — Full Details</span>
        </div>
        <button onclick="document.getElementById('btModal').style.display='none';" style="background:none;border:1px solid #1a2236;color:var(--muted-1,#8ba1c2);font-size:1rem;cursor:pointer;padding:4px 10px;border-radius:6px;font-family:inherit;" onmouseover="this.style.color='#ef4444';this.style.borderColor='#ef4444'" onmouseout="this.style.color='#8ba1c2';this.style.borderColor='#1a2236'">\u2715 Close</button>
      </div>
      <div id="btm-grid"></div>
      <div id="btm-reason" style="display:none;"></div>
    </div>
  </div>

<script id="trades-data" type="application/json">${tradesJSON}</script>
${aiExportScriptTag({ mode: "BB_RSI", strategyName: bbRsiStrategy.NAME, from, to, optionSim: !!(s && s.optionSim), fullCount: tradesData.length })}
${tradesTruncated ? `<div style="background:#1a1800;border:1px solid #3a3000;border-radius:8px;padding:10px 16px;margin:0 0 12px;font-size:0.72rem;color:#b8a040;text-align:center;">Showing latest ${MAX_EMBEDDED_TRADES.toLocaleString()} of ${tradesData.length.toLocaleString()} trades for browser performance. Summary stats reflect ALL trades.</div>` : ''}
<script>
${modalJS()}
${clearCacheJS()}
var TRADES = JSON.parse(document.getElementById('trades-data').textContent);
var filtered = TRADES.slice();
var sortCol = 'entry', sortDir = -1, pg = 1, pp = 5, pgTotal = 1;
var BT_RUN_KEY = '${runKey}', BT_TRADES_URL = '/bb_rsi-backtest/trades';
var BT_QOPTS = { searchFields: ['reason'], winIncludesZero: true };
${tradesPagerClientJS()}

function fmt(n){ return n!=null ? Number(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '\u2014'; }
var OPT_SIM = ${s.optionSim ? "true" : "false"};
function fpts(n, spotPts){
  if(n==null) return '\u2014';
  if(OPT_SIM){
    var r = (n>=0?'+':'-')+'\u20b9'+Math.abs(n).toLocaleString('en-IN',{maximumFractionDigits:0});
    if(spotPts!=null) r += '<span style="font-size:0.65rem;color:var(--muted-1,#8ba1c2);margin-left:4px;">('+( spotPts>=0?'+':'')+spotPts.toFixed(1)+'pt)</span>';
    return r;
  }
  return (n>=0?'+':'')+n.toFixed(2)+' pts';
}
function fmtDate(dt){ if(!dt) return '\u2014'; var p=dt.split(', '); var d=(p[0]||'').split('/'); if(d.length===3) return d[0].padStart(2,'0')+'/'+d[1].padStart(2,'0')+'/'+d[2]; return p[0]||'\u2014'; }
// DD/MM/YYYY for a trade row. Trades carry no date field \u2014 the date lives in
// the "DD/MM/YYYY, HH:MM:SS" entry string.
function tradeDate(t){ return fmtDate((t&&t.entry)||''); }
function fmtTime(dt){ if(!dt) return '\u2014'; var p=dt.split(', '); return p[1]||'\u2014'; }

function doFilter(){
  var s=document.getElementById('fSearch').value.toLowerCase();
  var side=document.getElementById('fSide').value;
  var res=document.getElementById('fResult').value;
  pp=parseInt(document.getElementById('fPP').value);
  pg=1;
  filtered=TRADES.filter(function(t){
    if(side && t.side!==side) return false;
    if(res==='win'  && (t.pnl==null||t.pnl<0)) return false;
    if(res==='loss' && (t.pnl==null||t.pnl>=0)) return false;
    if(s && t.reason.toLowerCase().indexOf(s)<0) return false;
    return true;
  });
  doSort2();
}

function doSort(col){
  if(sortCol===col){ sortDir*=-1; } else { sortCol=col; sortDir=-1; }
  pg=1;
  document.querySelectorAll('thead th').forEach(function(th){
    th.classList.remove('sorted');
    th.innerHTML = th.innerHTML.replace(/ [\u25bc\u25b2]$/, '');
  });
  var h=document.getElementById('h-'+col);
  if(h){ h.classList.add('sorted'); h.innerHTML = h.innerHTML.replace(/ [\u25bc\u25b2]$/, '') + (sortDir===-1?' \u25bc':' \u25b2'); }
  doSort2();
}

function doSort2(){
  var sortKey = sortCol === 'entry' ? 'entryTs' : sortCol === 'exit' ? 'exitTs' : sortCol;
  filtered.sort(function(a,b){
    var av=a[sortKey], bv=b[sortKey];
    if(av==null) av=sortDir===-1?-1e18:1e18;
    if(bv==null) bv=sortDir===-1?-1e18:1e18;
    if(typeof av==='string') return av<bv?-sortDir:av>bv?sortDir:0;
    return (av-bv)*sortDir;
  });
  render();
}

// The table page comes from the server (filter → sort → slice there, over the
// full trade list); the client-side filtered[] only feeds Day P&L / Analytics / Copy.
function render(){
  btFetchTrades(BT_TRADES_URL, BT_RUN_KEY, {
    page: pg, pageSize: btPageSizeParam(pp), sort: sortCol, dir: sortDir===1?'asc':'desc',
    search: document.getElementById('fSearch').value, side: document.getElementById('fSide').value, result: document.getElementById('fResult').value
  }, TRADES, BT_QOPTS, renderRows);
}
function renderRows(r){
  pg=r.page; pgTotal=r.pages;
  var slice=r.rows;
  var tbody=document.getElementById('tbody');
  document.getElementById('cntLabel').textContent=btRangeLabel(r);
  if(slice.length===0){
    tbody.innerHTML='<tr><td colspan="11" style="text-align:center;padding:20px;color:var(--muted-1,#8ba1c2);">No trades match filters.</td></tr>';
    document.getElementById('pagBar').innerHTML='';
    return;
  }
  window._btSlice = slice;
  var rows='';
  for(var i=0;i<slice.length;i++){
    var t=slice[i];
    var sc=t.side==='CE'?'#10b981':'#ef4444';
    var pc=t.pnl==null?'#c8d8f0':t.pnl>=0?'#10b981':'#ef4444';
    var rrc=t.rr==null?'#4a6080':t.pnl>=0?'#10b981':'#ef4444';
    var sr=t.reason.length>25?t.reason.substring(0,25)+'\u2026':t.reason;
    var ser=t.entryReason?(t.entryReason.length>25?t.entryReason.substring(0,25)+'\u2026':t.entryReason):'\u2014';
    rows+='<tr>'
      +'<td style="color:'+sc+';font-weight:700;">'+t.side+'</td>'
      +'<td style="font-size:0.75rem;">'+fmtDate(t.entry)+'</td>'
      +'<td>'+fmt(t.ePrice)+'</td>'
      +'<td style="font-size:0.75rem;">'+fmtTime(t.entry)+'</td>'
      +'<td>'+fmt(t.xPrice)+'</td>'
      +'<td style="font-size:0.75rem;">'+fmtTime(t.exit)+'</td>'
      +'<td style="color:#f59e0b;">'+(t.sl!=null?fmt(t.sl):'\u2014')+'</td>'
      +'<td style="color:'+pc+';font-weight:700;">'+fpts(t.pnl, t.spotPts)+'</td>'
      +'<td style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);cursor:default;" data-ereason="'+(t.entryReason||'').replace(/"/g,'&quot;')+'">'+ser+'</td>'
      +'<td style="font-size:0.7rem;color:var(--muted-1,#8ba1c2);cursor:default;" data-reason="'+t.reason.replace(/"/g,'&quot;')+'">'+sr+'</td>'
      +'<td style="text-align:center;padding:6px 8px;"><button data-idx="'+i+'" class="bt-eye-btn" style="background:none;border:1px solid #1a2236;border-radius:6px;cursor:pointer;padding:4px 8px;color:#4a9cf5;font-size:0.85rem;" title="View full details">\ud83d\udc41</button></td>'
      +'</tr>';
  }
  tbody.innerHTML=rows;

  Array.from(tbody.querySelectorAll('.bt-eye-btn')).forEach(function(btn){
    btn.addEventListener('click',function(){ showBTModal(window._btSlice[parseInt(this.getAttribute('data-idx'))]); });
    btn.addEventListener('mouseover',function(){ this.style.borderColor='#3b82f6';this.style.background='#0a1e3d'; });
    btn.addEventListener('mouseout', function(){ this.style.borderColor='#1a2236';this.style.background='none'; });
  });

  Array.from(tbody.querySelectorAll('td[data-reason]')).forEach(function(td){
    td.addEventListener('mouseenter',function(e){
      var tip=document.getElementById('tooltip');
      tip.textContent=td.getAttribute('data-reason');
      tip.style.display='block';
      moveTip(e);
    });
    td.addEventListener('mouseleave',function(){ document.getElementById('tooltip').style.display='none'; });
    td.addEventListener('mousemove',moveTip);
  });

  Array.from(tbody.querySelectorAll('td[data-ereason]')).forEach(function(td){
    td.addEventListener('mouseenter',function(e){
      var val=td.getAttribute('data-ereason');
      if(!val) return;
      var tip=document.getElementById('tooltip');
      tip.textContent=val;
      tip.style.display='block';
      moveTip(e);
    });
    td.addEventListener('mouseleave',function(){ document.getElementById('tooltip').style.display='none'; });
    td.addEventListener('mousemove',moveTip);
  });

  renderPag();
}

function moveTip(e){
  var tip=document.getElementById('tooltip');
  var x=e.clientX+14, y=e.clientY+14;
  if(x+360>window.innerWidth) x=e.clientX-360;
  if(y+80>window.innerHeight) y=e.clientY-60;
  tip.style.left=x+'px'; tip.style.top=y+'px';
}

function renderPag(){
  var total=pgTotal;
  var bar=document.getElementById('pagBar');
  if(total<=1){ bar.innerHTML=''; return; }
  var h='<button onclick="goPg('+(pg-1)+')" '+(pg===1?'disabled':'')+'>\\u2190 Prev</button>';
  h+='<span class="pag-info">Page '+pg+' of '+total+'</span>';
  var s=Math.max(1,pg-2), e=Math.min(total,pg+2);
  for(var p=s;p<=e;p++) h+='<button onclick="goPg('+p+')" class="'+(p===pg?'active':'')+'">'+p+'</button>';
  h+='<button onclick="goPg('+(pg+1)+')" '+(pg===total?'disabled':'')+'>Next \\u2192</button>';
  bar.innerHTML=h;
}

function goPg(p){
  var total=pgTotal;
  pg=Math.max(1,Math.min(total,p));
  render();
  window.scrollTo({top:0,behavior:'smooth'});
}

function doReset(){
  document.getElementById('fSearch').value='';
  document.getElementById('fSide').value='';
  document.getElementById('fResult').value='';
  document.getElementById('fPP').value='5';
  document.querySelectorAll('thead th').forEach(function(th){ th.classList.remove('sorted'); });
  var h=document.getElementById('h-entry');
  if(h) h.classList.add('sorted');
  sortCol='entry'; sortDir=-1; pp=5; pg=1;
  filtered=TRADES.slice();
  doSort2();
}

// Day-wise P&L
var dwVisible = false;
function toggleDayWise(){
  dwVisible = !dwVisible;
  document.getElementById('dayWiseWrap').style.display = dwVisible ? 'block' : 'none';
  document.getElementById('dwToggle').classList.toggle('active', dwVisible);
  if(dwVisible) renderDayWise();
}

var dwPage = 1, dwPageSize = 5, dwDays = [];
function renderDayWise(){
  var dayMap = {};
  filtered.forEach(function(t){
    var d = t.entry.split(',')[0].trim();
    if(!dayMap[d]) dayMap[d] = { date: d, ts: t.entryTs, trades: 0, wins: 0, losses: 0, pnl: 0 };
    dayMap[d].trades++;
    if(t.pnl > 0) dayMap[d].wins++;
    else if(t.pnl < 0) dayMap[d].losses++;
    dayMap[d].pnl += (t.pnl || 0);
  });
  var days = Object.values(dayMap);
  days.sort(function(a,b){ return a.ts - b.ts; });
  var cumAll = 0;
  for(var k=0;k<days.length;k++){ cumAll += days[k].pnl; days[k]._cum = cumAll; }
  // Cumulative is a running total, so it is built oldest→newest; the rows are
  // then flipped so the latest day is page 1, matching the trade table.
  days.reverse();
  dwDays = days;

  var totalPages = dwPageSize === 0 ? 1 : Math.max(1, Math.ceil(days.length / dwPageSize));
  if(dwPage > totalPages) dwPage = totalPages;
  if(dwPage < 1) dwPage = 1;
  var start = dwPageSize === 0 ? 0 : (dwPage - 1) * dwPageSize;
  var end = dwPageSize === 0 ? days.length : Math.min(start + dwPageSize, days.length);
  var slice = days.slice(start, end);

  var html = '';
  for(var i=0;i<slice.length;i++){
    var d = slice[i];
    var dc = d.pnl >= 0 ? '#10b981' : '#ef4444';
    var cc = d._cum >= 0 ? '#10b981' : '#ef4444';
    html += '<tr>'
      +'<td style="color:#c8d8f0;font-weight:600;">'+d.date+'</td>'
      +'<td>'+d.trades+'</td>'
      +'<td style="color:#10b981;">'+d.wins+'</td>'
      +'<td style="color:#ef4444;">'+d.losses+'</td>'
      +'<td style="color:'+dc+';font-weight:700;">'+fpts(parseFloat(d.pnl.toFixed(2)), null)+'</td>'
      +'<td style="color:'+cc+';font-weight:700;">'+fpts(parseFloat(d._cum.toFixed(2)), null)+'</td>'
      +'</tr>';
  }
  document.getElementById('dwBody').innerHTML = html || '<tr><td colspan="6" style="text-align:center;color:var(--muted-1,#8ba1c2);padding:18px;">No data</td></tr>';

  var totalPnl = cumAll;
  var tc = totalPnl >= 0 ? '#10b981' : '#ef4444';
  document.getElementById('dwFoot').innerHTML =
    '<tr><td style="color:#c8d8f0;">Total ('+days.length+' days)</td>'
    +'<td>'+filtered.length+'</td>'
    +'<td style="color:#10b981;">'+filtered.filter(function(t){return t.pnl>0}).length+'</td>'
    +'<td style="color:#ef4444;">'+filtered.filter(function(t){return t.pnl<0}).length+'</td>'
    +'<td colspan="2" style="color:'+tc+';font-weight:700;">Final: '+fpts(parseFloat(totalPnl.toFixed(2)), null)+'</td></tr>';

  var info = document.getElementById('dwPagerInfo');
  if(info){
    if(!days.length) info.textContent = '0 of 0';
    else if(dwPageSize === 0) info.textContent = 'All '+days.length;
    else info.textContent = (start+1)+'–'+end+' of '+days.length+' · pg '+dwPage+'/'+totalPages;
  }
  var fb=document.getElementById('dwFirst'), pb=document.getElementById('dwPrev'), nb=document.getElementById('dwNext'), lb=document.getElementById('dwLast');
  if(fb) fb.disabled = dwPage <= 1;
  if(pb) pb.disabled = dwPage <= 1;
  if(nb) nb.disabled = dwPage >= totalPages;
  if(lb) lb.disabled = dwPage >= totalPages;
}

(function wireDwPager(){
  var ps=document.getElementById('dwPageSize');
  if(ps) ps.addEventListener('change', function(e){ dwPageSize = parseInt(e.target.value,10)||0; dwPage = 1; if(dwVisible) renderDayWise(); });
  var b;
  b=document.getElementById('dwFirst'); if(b) b.addEventListener('click', function(){ if(dwPage>1){ dwPage=1; renderDayWise(); } });
  b=document.getElementById('dwPrev');  if(b) b.addEventListener('click', function(){ if(dwPage>1){ dwPage--; renderDayWise(); } });
  b=document.getElementById('dwNext');  if(b) b.addEventListener('click', function(){ var tp=dwPageSize===0?1:Math.max(1,Math.ceil(dwDays.length/dwPageSize)); if(dwPage<tp){ dwPage++; renderDayWise(); } });
  b=document.getElementById('dwLast');  if(b) b.addEventListener('click', function(){ var tp=dwPageSize===0?1:Math.max(1,Math.ceil(dwDays.length/dwPageSize)); if(dwPage<tp){ dwPage=tp; renderDayWise(); } });
})();

// Re-render day-wise when filters change (reset to page 1)
var _origDoSort2 = doSort2;
doSort2 = function(){ _origDoSort2(); if(dwVisible){ dwPage = 1; renderDayWise(); } };

// ── Copy functions ──
function copyDayView(btn){
  var dayMap={};
  filtered.forEach(function(t){
    var d=t.entry.split(',')[0].trim();
    if(!dayMap[d]) dayMap[d]={date:d,ts:t.entryTs,trades:0,wins:0,losses:0,pnl:0};
    dayMap[d].trades++;
    if(t.pnl>0) dayMap[d].wins++;
    else if(t.pnl<0) dayMap[d].losses++;
    dayMap[d].pnl+=(t.pnl||0);
  });
  var days=Object.values(dayMap);
  days.sort(function(a,b){ return a.ts-b.ts; });
  var lines=['Date\\tTrades\\tWins\\tLosses\\tDay PnL\\tCumulative PnL'];
  var cum=0;
  days.forEach(function(d){
    cum+=d.pnl;
    lines.push(d.date+'\\t'+d.trades+'\\t'+d.wins+'\\t'+d.losses+'\\t'+d.pnl.toFixed(2)+'\\t'+cum.toFixed(2));
  });
  doCopy(lines.join('\\n'),btn,'Day View');
}

function copyTradeLog(btn){
  var lines=['Side\\tDate\\tEntry\\tEntry Time\\tExit\\tExit Time\\tSL\\tPnL\\tEntry Reason\\tExit Reason'];
  TRADES.forEach(function(t){
    lines.push(t.side+'\\t'+fmtDate(t.entry)+'\\t'+fmt(t.ePrice)+'\\t'+fmtTime(t.entry)+'\\t'+fmt(t.xPrice)+'\\t'+fmtTime(t.exit)+'\\t'+(t.sl!=null?fmt(t.sl):'\u2014')+'\\t'+(t.pnl!=null?t.pnl.toFixed(2):'\u2014')+'\\t'+(t.entryReason||'\u2014')+'\\t'+t.reason);
  });
  doCopy(lines.join('\\n'),btn,'Trade Log');
}

function doCopy(text,btn,label){
  var orig='📋 Copy '+label;
  function onOk(){ btn.classList.add('copied');btn.textContent='✅ Copied!'; setTimeout(function(){ btn.classList.remove('copied');btn.textContent=orig; },2000); }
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

// Init
doFilter();

// ── Analytics Panel ──────────────────────────────────────────────────────────
function fmtAna(v){ return (v<0?'-':'')+'\u20b9'+Math.round(Math.abs(v)).toLocaleString('en-IN'); }
var anaVisible = false;
var anaCharts = {};
function toggleAnalytics(){
  anaVisible = !anaVisible;
  document.getElementById('anaWrap').style.display = anaVisible ? 'block' : 'none';
  document.getElementById('anaToggle').classList.toggle('active', anaVisible);
  if(anaVisible) renderAnalytics();
}

function renderAnalytics(){
  var trades = filtered.slice().sort(function(a,b){ return a.entryTs - b.entryTs; });
  if(!trades.length) return;
  var _lt = document.documentElement.getAttribute('data-theme') === 'light';
  var _gc = _lt ? '#e0e4ea' : '#0e1428';
  var _tc = _lt ? '#64748b' : '#3a5070';

  // ── Equity Curve ──
  var cumPnl = [], labels = [], equity = 0;
  trades.forEach(function(t,i){
    equity += (t.pnl||0);
    cumPnl.push(equity);
    labels.push(i+1);
  });
  if(anaCharts.equity) anaCharts.equity.destroy();
  anaCharts.equity = new Chart(document.getElementById('anaEquity'),{
    type:'line',
    data:{labels:labels,datasets:[{
      label:'Cumulative P&L',
      data:cumPnl,
      borderColor:'#3b82f6',borderWidth:1.5,
      backgroundColor:'rgba(59,130,246,0.08)',fill:true,
      pointRadius:0,tension:0.3
    }]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:{display:false},tooltip:{callbacks:{
        title:function(ctx){return 'Trade #'+ctx[0].label;},
        label:function(ctx){return 'P&L: \\u20b9'+Math.round(ctx.raw).toLocaleString('en-IN');}
      }}},
      scales:{
        x:{display:false},
        y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},
          callback:function(v){return '\\u20b9'+Math.round(v/1000)+'k';}}}
      }
    }
  });

  // ── Monthly P&L ──
  var monthMap = {};
  trades.forEach(function(t){
    var parts = t.entry.split(',')[0].trim().split('/');
    var key = parts[2]+'-'+parts[1].padStart(2,'0');
    if(!monthMap[key]) monthMap[key] = 0;
    monthMap[key] += (t.pnl||0);
  });
  var monthKeys = Object.keys(monthMap).sort();
  var monthLabels = monthKeys.map(function(k){ var p=k.split('-'); var mn=['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return mn[parseInt(p[1])]+" '"+p[0].slice(2); });
  var monthVals = monthKeys.map(function(k){ return Math.round(monthMap[k]); });
  var monthColors = monthVals.map(function(v){ return v>=0?'#10b981':'#ef4444'; });
  if(anaCharts.monthly) anaCharts.monthly.destroy();
  anaCharts.monthly = new Chart(document.getElementById('anaMonthly'),{
    type:'bar',
    data:{labels:monthLabels,datasets:[{
      data:monthVals,backgroundColor:monthColors,borderRadius:4,barPercentage:0.7
    }]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:{display:false},tooltip:{callbacks:{
        label:function(ctx){return '\\u20b9'+ctx.raw.toLocaleString('en-IN');}
      }}},
      scales:{
        x:{grid:{display:false},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'}}},
        y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},
          callback:function(v){return '\\u20b9'+Math.round(v/1000)+'k';}}}
      }
    }
  });

  // ── Drawdown Chart ──
  var eqArr=[], peak=0, ddArr=[];
  var eq2=0;
  trades.forEach(function(t){
    eq2 += (t.pnl||0);
    eqArr.push(eq2);
    if(eq2>peak) peak=eq2;
    ddArr.push(eq2-peak);
  });
  if(anaCharts.dd) anaCharts.dd.destroy();
  anaCharts.dd = new Chart(document.getElementById('anaDrawdown'),{
    type:'line',
    data:{labels:labels,datasets:[{
      label:'Drawdown',
      data:ddArr,
      borderColor:'#ef4444',borderWidth:1.5,
      backgroundColor:'rgba(239,68,68,0.12)',fill:true,
      pointRadius:0,tension:0.3
    }]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:{display:false},tooltip:{callbacks:{
        label:function(ctx){return 'DD: \\u20b9'+Math.round(ctx.raw).toLocaleString('en-IN');}
      }}},
      scales:{
        x:{display:false},
        y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},
          callback:function(v){return '\\u20b9'+Math.round(v/1000)+'k';}}}
      }
    }
  });

  // ── Hourly Performance ──
  var hourMap = {};
  trades.forEach(function(t){
    var hMatch = t.entry.match(/(\\d{1,2}):\\d{2}:\\d{2}$/);
    if(!hMatch) return;
    var h = parseInt(hMatch[1]);
    if(!hourMap[h]) hourMap[h] = {pnl:0,cnt:0,wins:0};
    hourMap[h].pnl += (t.pnl||0);
    hourMap[h].cnt++;
    if(t.pnl>0) hourMap[h].wins++;
  });
  var hours = Object.keys(hourMap).map(Number).sort(function(a,b){return a-b;});
  var hourLabels = hours.map(function(h){return h+':00';});
  var hourPnl = hours.map(function(h){return Math.round(hourMap[h].pnl);});
  var hourBarColors = hourPnl.map(function(v){return v>=0?'rgba(16,185,129,0.7)':'rgba(239,68,68,0.7)';});
  if(anaCharts.hourly) anaCharts.hourly.destroy();
  anaCharts.hourly = new Chart(document.getElementById('anaHourly'),{
    type:'bar',
    data:{labels:hourLabels,datasets:[{
      data:hourPnl,backgroundColor:hourBarColors,borderRadius:4,barPercentage:0.7
    }]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:{display:false},tooltip:{callbacks:{
        title:function(ctx){var h=hours[ctx[0].dataIndex];return h+':00 - '+(h+1)+':00 ('+hourMap[h].cnt+' trades, '+((hourMap[h].wins/hourMap[h].cnt)*100).toFixed(0)+'% WR)';},
        label:function(ctx){return '\\u20b9'+ctx.raw.toLocaleString('en-IN');}
      }}},
      scales:{
        x:{grid:{display:false},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'}}},
        y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},
          callback:function(v){return '\\u20b9'+Math.round(v/1000)+'k';}}}
      }
    }
  });

  // ── Win/Loss Streaks ──
  var maxWS=0,maxLS=0,curWS=0,curLS=0,avgWS=[],avgLS=[],wsCount=0,lsCount=0;
  trades.forEach(function(t){
    if(t.pnl>0){
      curWS++; if(curLS>0){avgLS.push(curLS);lsCount++;} curLS=0;
      if(curWS>maxWS) maxWS=curWS;
    } else if(t.pnl<0){
      curLS++; if(curWS>0){avgWS.push(curWS);wsCount++;} curWS=0;
      if(curLS>maxLS) maxLS=curLS;
    }
  });
  if(curWS>0) avgWS.push(curWS);
  if(curLS>0) avgLS.push(curLS);
  var avgW = avgWS.length>0 ? (avgWS.reduce(function(a,b){return a+b;},0)/avgWS.length).toFixed(1) : '0';
  var avgL = avgLS.length>0 ? (avgLS.reduce(function(a,b){return a+b;},0)/avgLS.length).toFixed(1) : '0';

  // Profitable/losing days
  var dayPnlMap={};
  trades.forEach(function(t){
    var d=t.entry.split(',')[0].trim();
    if(!dayPnlMap[d]) dayPnlMap[d]=0;
    dayPnlMap[d]+=(t.pnl||0);
  });
  var profDays=0,lossDays=0;
  Object.values(dayPnlMap).forEach(function(v){if(v>=0)profDays++;else lossDays++;});
  var totalDays=profDays+lossDays;

  document.getElementById('anaStreaks').innerHTML=
    '<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+maxWS+'</span><span class="ana-stat-label">Best win streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+maxLS+'</span><span class="ana-stat-label">Worst loss streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#60a5fa;">'+avgW+'</span><span class="ana-stat-label">Avg win streak</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#f59e0b;">'+avgL+'</span><span class="ana-stat-label">Avg loss streak</span></div>'
    +'<div style="border-top:0.5px solid #0e1428;margin:8px 0;padding-top:8px;">'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">'+profDays+'</span><span class="ana-stat-label">Profitable days ('+((profDays/totalDays)*100).toFixed(0)+'%)</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+lossDays+'</span><span class="ana-stat-label">Losing days ('+((lossDays/totalDays)*100).toFixed(0)+'%)</span></div>'
    +'<div class="ana-stat"><span class="ana-stat-val" style="color:#c8d8f0;">\\u20b9'+Math.round(Object.values(dayPnlMap).reduce(function(a,b){return a+b;},0)/totalDays).toLocaleString('en-IN')+'</span><span class="ana-stat-label">Avg daily P&L</span></div>'
    +'</div>';

  // ── Entry Reason Breakdown ──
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
  var entryHtml2='';
  entryReasons.forEach(function(r){
    var d=entryReasonMap[r];
    var pc=d.pnl>=0?'#10b981':'#ef4444';
    var wr=d.cnt>0?((d.wins/d.cnt)*100).toFixed(0):'0';
    var avgPnl=d.cnt>0?Math.round(d.pnl/d.cnt):0;
    entryHtml2+='<tr><td style="color:#c8d8f0;max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="'+r+'">'+r+'</td><td>'+d.cnt+'</td>'
      +'<td style="color:#10b981;">'+d.wins+'</td><td style="color:#ef4444;">'+d.losses+'</td>'
      +'<td>'+wr+'%</td>'
      +'<td style="color:'+pc+';font-weight:700;">'+fmtAna(d.pnl)+'</td>'
      +'<td style="color:'+pc+';">'+fmtAna(avgPnl)+'</td></tr>';
  });
  document.getElementById('anaEntryBody').innerHTML=entryHtml2;

  // ── Exit Reason Breakdown ──
  var reasonMap={};
  trades.forEach(function(t){
    var r = t.reason;
    // Normalize V8 exit reasons.
    if(r.indexOf('Profit lock')===0) r='Profit lock';
    else if(r.indexOf('EOD')===0) r='EOD session close';
    if(!reasonMap[r]) reasonMap[r]={cnt:0,pnl:0};
    reasonMap[r].cnt++;
    reasonMap[r].pnl+=(t.pnl||0);
  });
  var reasons=Object.keys(reasonMap).sort(function(a,b){return reasonMap[b].pnl-reasonMap[a].pnl;});
  var exitHtml='';
  reasons.forEach(function(r){
    var d=reasonMap[r];
    var pc=d.pnl>=0?'#10b981':'#ef4444';
    var avgPnl=Math.round(d.pnl/d.cnt);
    exitHtml+='<tr><td style="color:#c8d8f0;">'+r+'</td><td>'+d.cnt+'</td>'
      +'<td style="color:'+pc+';font-weight:700;">\\u20b9'+Math.round(d.pnl).toLocaleString('en-IN')+'</td>'
      +'<td style="color:'+pc+';">\\u20b9'+avgPnl.toLocaleString('en-IN')+'</td></tr>';
  });
  document.getElementById('anaExitBody').innerHTML=exitHtml;

  // ── Day of Week ──
  var dowMap={0:{n:'Sun',t:0,w:0,p:0},1:{n:'Mon',t:0,w:0,p:0},2:{n:'Tue',t:0,w:0,p:0},3:{n:'Wed',t:0,w:0,p:0},4:{n:'Thu',t:0,w:0,p:0},5:{n:'Fri',t:0,w:0,p:0},6:{n:'Sat',t:0,w:0,p:0}};
  trades.forEach(function(t){
    var parts=t.entry.split(',')[0].trim().split('/');
    var dt=new Date(parseInt(parts[2]),parseInt(parts[1])-1,parseInt(parts[0]));
    var dow=dt.getDay();
    dowMap[dow].t++;
    if(t.pnl>0) dowMap[dow].w++;
    dowMap[dow].p+=(t.pnl||0);
  });
  var dowHtml='';
  [1,2,3,4,5].forEach(function(d){
    var dd=dowMap[d];
    if(dd.t===0) return;
    var wr=((dd.w/dd.t)*100).toFixed(0);
    var pc=dd.p>=0?'#10b981':'#ef4444';
    var avg=Math.round(dd.p/dd.t);
    dowHtml+='<tr><td style="color:#c8d8f0;font-weight:600;">'+dd.n+'</td><td>'+dd.t+'</td>'
      +'<td style="color:'+(parseFloat(wr)>=55?'#10b981':'#ef4444')+';">'+wr+'%</td>'
      +'<td style="color:'+pc+';font-weight:700;">\\u20b9'+Math.round(dd.p).toLocaleString('en-IN')+'</td>'
      +'<td style="color:'+pc+';">\\u20b9'+avg.toLocaleString('en-IN')+'</td></tr>';
  });
  document.getElementById('anaDowBody').innerHTML=dowHtml;

  // ═══════════════════════════════════════════════════════════════════════════
  // ── LOSS-FOCUSED ANALYTICS ────────────────────────────────────────────────
  // ═══════════════════════════════════════════════════════════════════════════

  var lossTrades = trades.filter(function(t){ return t.pnl < 0; });
  var winTrades  = trades.filter(function(t){ return t.pnl > 0; });

  // ── Loss Distribution Histogram ──
  (function(){
    if(!lossTrades.length) return;
    var lossVals = lossTrades.map(function(t){ return Math.abs(t.pnl); }).sort(function(a,b){return a-b;});
    var maxVal = lossVals[lossVals.length-1];
    var bucketCount = Math.min(12, Math.max(5, Math.ceil(Math.sqrt(lossVals.length))));
    var step = Math.ceil(maxVal / bucketCount / 100) * 100;
    if(step < 1) step = 1;
    var buckets = [], bucketLabels = [];
    for(var i=0; i<bucketCount; i++){
      buckets.push(0);
      bucketLabels.push('\u20b9'+(i*step)+'-'+(i+1)*step);
    }
    lossVals.forEach(function(v){
      var idx = Math.min(Math.floor(v / step), bucketCount-1);
      buckets[idx]++;
    });
    if(anaCharts.lossDist) anaCharts.lossDist.destroy();
    anaCharts.lossDist = new Chart(document.getElementById('anaLossDist'),{
      type:'bar',
      data:{labels:bucketLabels,datasets:[{
        data:buckets,backgroundColor:'rgba(239,68,68,0.6)',borderRadius:4,barPercentage:0.85
      }]},
      options:{responsive:true,maintainAspectRatio:false,
        plugins:{legend:{display:false},tooltip:{callbacks:{
          title:function(ctx){return ctx[0].label;},
          label:function(ctx){return ctx.raw+' trades ('+((ctx.raw/lossTrades.length)*100).toFixed(0)+'%)';}
        }}},
        scales:{
          x:{grid:{display:false},ticks:{color:_tc,font:{size:9,family:'IBM Plex Mono'},maxRotation:45}},
          y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},stepSize:1},title:{display:true,text:'# Trades',color:_tc,font:{size:9,family:'IBM Plex Mono'}}}
        }
      }
    });
  })();

  // ── Loss by Hold Duration ──
  (function(){
    if(!trades.length) return;
    var durationMap = {};
    trades.forEach(function(t){
      var h = t.held || 0;
      var bucket;
      if(h<=2) bucket='1-2';
      else if(h<=5) bucket='3-5';
      else if(h<=10) bucket='6-10';
      else if(h<=20) bucket='11-20';
      else if(h<=40) bucket='21-40';
      else bucket='40+';
      if(!durationMap[bucket]) durationMap[bucket]={wins:0,losses:0,winPnl:0,lossPnl:0,total:0};
      durationMap[bucket].total++;
      if(t.pnl>0){ durationMap[bucket].wins++; durationMap[bucket].winPnl+=t.pnl; }
      else if(t.pnl<0){ durationMap[bucket].losses++; durationMap[bucket].lossPnl+=t.pnl; }
    });
    var bucketOrder=['1-2','3-5','6-10','11-20','21-40','40+'];
    var activeBuckets=bucketOrder.filter(function(b){return durationMap[b];});
    var dLabels=activeBuckets.map(function(b){return b+' candles';});
    var dWinPnl=activeBuckets.map(function(b){return Math.round(durationMap[b].winPnl);});
    var dLossPnl=activeBuckets.map(function(b){return Math.round(durationMap[b].lossPnl);});
    if(anaCharts.lossDur) anaCharts.lossDur.destroy();
    anaCharts.lossDur = new Chart(document.getElementById('anaLossDuration'),{
      type:'bar',
      data:{labels:dLabels,datasets:[
        {label:'Win P&L',data:dWinPnl,backgroundColor:'rgba(16,185,129,0.6)',borderRadius:4,barPercentage:0.7},
        {label:'Loss P&L',data:dLossPnl,backgroundColor:'rgba(239,68,68,0.6)',borderRadius:4,barPercentage:0.7}
      ]},
      options:{responsive:true,maintainAspectRatio:false,
        plugins:{legend:{labels:{color:_tc,font:{size:9,family:'IBM Plex Mono'}}},tooltip:{callbacks:{
          label:function(ctx){return ctx.dataset.label+': \u20b9'+ctx.raw.toLocaleString('en-IN');}
        }}},
        scales:{
          x:{grid:{display:false},ticks:{color:_tc,font:{size:9,family:'IBM Plex Mono'}}},
          y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return '\u20b9'+Math.round(v/1000)+'k';}}}
        }
      }
    });
  })();

  // ── CE vs PE Performance ──
  (function(){
    if(!trades.length) return;
    var sides={CE:{wins:0,losses:0,winPnl:0,lossPnl:0,total:0},PE:{wins:0,losses:0,winPnl:0,lossPnl:0,total:0}};
    trades.forEach(function(t){
      var s=t.side||'CE';
      if(!sides[s]) return;
      sides[s].total++;
      if(t.pnl>0){sides[s].wins++;sides[s].winPnl+=t.pnl;}
      else if(t.pnl<0){sides[s].losses++;sides[s].lossPnl+=t.pnl;}
    });
    var sLabels=['CE','PE'];
    var sWinPnl=sLabels.map(function(s){return Math.round(sides[s].winPnl);});
    var sLossPnl=sLabels.map(function(s){return Math.round(sides[s].lossPnl);});
    var sNet=sLabels.map(function(s){return Math.round(sides[s].winPnl+sides[s].lossPnl);});
    if(anaCharts.sidePerf) anaCharts.sidePerf.destroy();
    anaCharts.sidePerf = new Chart(document.getElementById('anaSidePerf'),{
      type:'bar',
      data:{labels:sLabels.map(function(s){
        return s+' ('+sides[s].total+' trades, '+((sides[s].wins/Math.max(sides[s].total,1))*100).toFixed(0)+'% WR)';
      }),datasets:[
        {label:'Win P&L',data:sWinPnl,backgroundColor:'rgba(16,185,129,0.65)',borderRadius:4,barPercentage:0.6},
        {label:'Loss P&L',data:sLossPnl,backgroundColor:'rgba(239,68,68,0.65)',borderRadius:4,barPercentage:0.6},
        {label:'Net P&L',data:sNet,backgroundColor:sNet.map(function(v){return v>=0?'rgba(59,130,246,0.65)':'rgba(245,158,11,0.65)';}),borderRadius:4,barPercentage:0.6}
      ]},
      options:{responsive:true,maintainAspectRatio:false,
        plugins:{legend:{labels:{color:_tc,font:{size:9,family:'IBM Plex Mono'}}},tooltip:{callbacks:{
          label:function(ctx){return ctx.dataset.label+': \u20b9'+ctx.raw.toLocaleString('en-IN');}
        }}},
        scales:{
          x:{grid:{display:false},ticks:{color:_tc,font:{size:9,family:'IBM Plex Mono'}}},
          y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return '\u20b9'+Math.round(v/1000)+'k';}}}
        }
      }
    });
  })();

  // ── Drawdown Periods Chart (Underwater Equity) ──
  (function(){
    if(!trades.length) return;
    var uwLabels=[],uwData=[];
    var eq4=0,pk4=0;
    trades.forEach(function(t,i){
      eq4+=(t.pnl||0);if(eq4>pk4) pk4=eq4;
      uwLabels.push(i+1);
      uwData.push(eq4-pk4);
    });
    if(anaCharts.ddPeriods) anaCharts.ddPeriods.destroy();
    anaCharts.ddPeriods = new Chart(document.getElementById('anaDDPeriods'),{
      type:'line',
      data:{labels:uwLabels,datasets:[{
        label:'Underwater Equity',
        data:uwData,
        borderColor:'#f97316',borderWidth:1.5,
        backgroundColor:'rgba(249,115,22,0.1)',fill:true,
        pointRadius:0,tension:0.3
      }]},
      options:{responsive:true,maintainAspectRatio:false,
        plugins:{legend:{display:false},tooltip:{callbacks:{
          label:function(ctx){return 'Underwater: \u20b9'+Math.round(ctx.raw).toLocaleString('en-IN');}
        }}},
        scales:{
          x:{display:false},
          y:{grid:{color:_gc},ticks:{color:_tc,font:{size:10,family:'IBM Plex Mono'},callback:function(v){return '\u20b9'+Math.round(v/1000)+'k';}}}
        }
      }
    });
  })();

  // ── Top 10 Worst Trades ──
  (function(){
    var worst = lossTrades.slice().sort(function(a,b){return a.pnl-b.pnl;}).slice(0,10);
    var html='';
    worst.forEach(function(t){
      var dateStr=t.entry.split(',')[0].trim();
      html+='<tr><td style="color:#c8d8f0;">'+dateStr+'</td>'
        +'<td style="color:'+(t.side==='CE'?'#10b981':'#ef4444')+';font-weight:700;">'+t.side+'</td>'
        +'<td style="color:#ef4444;font-weight:700;">\u20b9'+Math.round(t.pnl).toLocaleString('en-IN')+'</td>'
        +'<td>'+(t.held||0)+'</td>'
        +'<td style="font-size:0.65rem;">'+t.reason+'</td></tr>';
    });
    document.getElementById('anaWorstBody').innerHTML=html;
  })();

  // ── Consecutive Loss Streaks ──
  (function(){
    var streaks=[],cur=[];
    trades.forEach(function(t,i){
      if(t.pnl<0){
        cur.push({trade:t,idx:i});
      } else {
        if(cur.length>=2) streaks.push({items:cur.slice(),startIdx:cur[0].idx});
        cur=[];
      }
    });
    if(cur.length>=2) streaks.push({items:cur.slice(),startIdx:cur[0].idx});
    streaks.sort(function(a,b){
      var aPnl=a.items.reduce(function(s,c){return s+c.trade.pnl;},0);
      var bPnl=b.items.reduce(function(s,c){return s+c.trade.pnl;},0);
      return aPnl-bPnl;
    });
    var html='';
    streaks.slice(0,10).forEach(function(streak){
      var totalLoss=streak.items.reduce(function(s,c){return s+c.trade.pnl;},0);
      var avgLoss=totalLoss/streak.items.length;
      var startDate=streak.items[0].trade.entry.split(',')[0].trim();
      var recovered=0,recTrades=0;
      for(var i=streak.startIdx+streak.items.length;i<trades.length;i++){
        recovered+=trades[i].pnl;
        recTrades++;
        if(recovered>=Math.abs(totalLoss)) break;
      }
      var recText=recovered>=Math.abs(totalLoss)?recTrades+' trades':'Not yet';
      html+='<tr><td style="color:#c8d8f0;">'+startDate+'</td>'
        +'<td>'+streak.items.length+'</td>'
        +'<td style="color:#ef4444;font-weight:700;">\u20b9'+Math.round(totalLoss).toLocaleString('en-IN')+'</td>'
        +'<td style="color:#ef4444;">\u20b9'+Math.round(avgLoss).toLocaleString('en-IN')+'</td>'
        +'<td style="color:'+(recText==='Not yet'?'#f59e0b':'#10b981')+';">'+recText+'</td></tr>';
    });
    if(!html) html='<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No consecutive loss streaks (2+)</td></tr>';
    document.getElementById('anaLossStreakBody').innerHTML=html;
  })();

  // ── Losing Hours Breakdown ──
  (function(){
    var lhMap={};
    trades.forEach(function(t){
      var hMatch=t.entry.match(/(\d{1,2}):\d{2}:\d{2}$/);
      if(!hMatch) return;
      var h=parseInt(hMatch[1]);
      if(!lhMap[h]) lhMap[h]={total:0,losses:0,lossPnl:0};
      lhMap[h].total++;
      if(t.pnl<0){lhMap[h].losses++;lhMap[h].lossPnl+=t.pnl;}
    });
    var hrs=Object.keys(lhMap).map(Number).sort(function(a,b){return a-b;});
    var html='';
    hrs.forEach(function(h){
      var d=lhMap[h];
      if(d.losses===0) return;
      var lossPct=((d.losses/d.total)*100).toFixed(0);
      var avgLoss=Math.round(d.lossPnl/d.losses);
      var dangerColor=parseFloat(lossPct)>=60?'#ef4444':parseFloat(lossPct)>=45?'#f59e0b':'#10b981';
      html+='<tr><td style="color:#c8d8f0;font-weight:600;">'+h+':00</td>'
        +'<td>'+d.losses+' / '+d.total+'</td>'
        +'<td style="color:#ef4444;font-weight:700;">\u20b9'+Math.round(d.lossPnl).toLocaleString('en-IN')+'</td>'
        +'<td style="color:#ef4444;">\u20b9'+avgLoss.toLocaleString('en-IN')+'</td>'
        +'<td style="color:'+dangerColor+';font-weight:700;">'+lossPct+'%</td></tr>';
    });
    document.getElementById('anaLossHourBody').innerHTML=html;
  })();

  // ── Worst Trading Days ──
  (function(){
    var dayTrades={};
    trades.forEach(function(t){
      var d=t.entry.split(',')[0].trim();
      if(!dayTrades[d]) dayTrades[d]={trades:[],pnl:0,losses:0,worstTrade:0};
      dayTrades[d].trades.push(t);
      dayTrades[d].pnl+=(t.pnl||0);
      if(t.pnl<0) dayTrades[d].losses++;
      if(t.pnl<dayTrades[d].worstTrade) dayTrades[d].worstTrade=t.pnl;
    });
    var days=Object.keys(dayTrades).filter(function(d){return dayTrades[d].pnl<0;});
    days.sort(function(a,b){return dayTrades[a].pnl-dayTrades[b].pnl;});
    var html='';
    days.slice(0,10).forEach(function(d){
      var dd=dayTrades[d];
      html+='<tr><td style="color:#c8d8f0;">'+d+'</td>'
        +'<td>'+dd.trades.length+'</td>'
        +'<td style="color:#ef4444;font-weight:700;">\u20b9'+Math.round(dd.pnl).toLocaleString('en-IN')+'</td>'
        +'<td>'+dd.losses+'</td>'
        +'<td style="color:#ef4444;">\u20b9'+Math.round(dd.worstTrade).toLocaleString('en-IN')+'</td></tr>';
    });
    if(!html) html='<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No losing days</td></tr>';
    document.getElementById('anaWorstDayBody').innerHTML=html;
  })();

  // ── Day-wise Loss ──
  (function(){
    var dlMap={};
    trades.forEach(function(t){ var d=tradeDate(t); if(!dlMap[d])dlMap[d]={trades:0,losses:0,gross:0,net:0,ts:t.entryTs||0}; dlMap[d].trades++; dlMap[d].net+=(t.pnl||0); if(t.pnl<0){dlMap[d].losses++;dlMap[d].gross+=t.pnl;} });
    var days=Object.keys(dlMap).sort(function(a,b){ return dlMap[a].ts-dlMap[b].ts; });
    var html='';
    days.forEach(function(d){ var dd=dlMap[d]; var nc=dd.net>=0?'#10b981':'#ef4444'; html+='<tr><td style="color:#c8d8f0;">'+d+'</td><td>'+dd.trades+'</td><td style="color:#ef4444;">'+dd.losses+'</td><td style="color:#ef4444;font-weight:700;">'+(dd.gross<0?fmtAna(dd.gross):'—')+'</td><td style="color:'+nc+';font-weight:700;">'+fmtAna(dd.net)+'</td></tr>'; });
    if(!html) html='<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No data</td></tr>';
    document.getElementById('anaDayLossBody').innerHTML=html;
  })();

  // ── Losses by Candles Held ──
  (function(){
    var rows=lossTrades.slice().sort(function(a,b){return (b.held==null?-1:b.held)-(a.held==null?-1:a.held);});
    var html='';
    rows.forEach(function(t){ var sc=t.side==='CE'?'#10b981':'#ef4444'; var ch=(typeof t.held==='number')?t.held:'—'; html+='<tr><td style="color:#c8d8f0;">'+tradeDate(t)+'</td><td style="color:'+sc+';font-weight:600;">'+(t.side||'—')+'</td><td style="color:#c8d8f0;font-weight:700;">'+ch+'</td><td style="color:#ef4444;font-weight:700;">'+fmtAna(t.pnl)+'</td><td style="color:#7a90b0;font-size:0.65rem;">'+(t.reason||'—')+'</td></tr>'; });
    if(!html) html='<tr><td colspan="5" style="text-align:center;color:var(--muted-2,#6d85a8);">No losing trades</td></tr>';
    document.getElementById('anaLossCandleBody').innerHTML=html;
  })();

  // ── Loss by Exit Reason ──
  (function(){
    var lrMap={};
    lossTrades.forEach(function(t){
      var r=t.reason;
      if(r.indexOf('Profit lock')===0) r='Profit lock';
      else if(r.indexOf('EOD')===0) r='EOD session close';
      if(!lrMap[r]) lrMap[r]={cnt:0,pnl:0};
      lrMap[r].cnt++;
      lrMap[r].pnl+=t.pnl;
    });
    var reasons2=Object.keys(lrMap).sort(function(a,b){return lrMap[a].pnl-lrMap[b].pnl;});
    var totalLossCnt=lossTrades.length;
    var html='';
    reasons2.forEach(function(r){
      var d=lrMap[r];
      var pct=((d.cnt/totalLossCnt)*100).toFixed(0);
      html+='<tr><td style="color:#c8d8f0;">'+r+'</td>'
        +'<td>'+d.cnt+'</td>'
        +'<td style="color:#ef4444;font-weight:700;">\u20b9'+Math.round(d.pnl).toLocaleString('en-IN')+'</td>'
        +'<td style="color:#ef4444;">\u20b9'+Math.round(d.pnl/d.cnt).toLocaleString('en-IN')+'</td>'
        +'<td style="font-weight:600;">'+pct+'%</td></tr>';
    });
    document.getElementById('anaLossReasonBody').innerHTML=html;
  })();

  // ── Risk Metrics Summary ──
  (function(){
    var avgHeldWin=winTrades.length>0?(winTrades.reduce(function(s,t){return s+(t.held||0);},0)/winTrades.length).toFixed(1):'0';
    var avgHeldLoss=lossTrades.length>0?(lossTrades.reduce(function(s,t){return s+(t.held||0);},0)/lossTrades.length).toFixed(1):'0';

    var maxConsLoss=0,curCons=0;
    trades.forEach(function(t){if(t.pnl<0){curCons++;if(curCons>maxConsLoss)maxConsLoss=curCons;}else{curCons=0;}});

    // Ulcer index
    var eq5=0,pk5=0,ddSqSum=0;
    trades.forEach(function(t){
      eq5+=(t.pnl||0);if(eq5>pk5)pk5=eq5;
      var ddPct=pk5>0?((pk5-eq5)/pk5)*100:0;
      ddSqSum+=ddPct*ddPct;
    });
    var ulcerIdx=trades.length>0?Math.sqrt(ddSqSum/trades.length).toFixed(2):'0';

    // Tail ratio
    var sortedPnl=trades.map(function(t){return t.pnl;}).sort(function(a,b){return a-b;});
    var p5Idx=Math.floor(sortedPnl.length*0.05);
    var p95Idx=Math.floor(sortedPnl.length*0.95);
    var p5=sortedPnl[p5Idx]||0;
    var p95=sortedPnl[p95Idx]||0;
    var tailRatio=p5!==0?(Math.abs(p95)/Math.abs(p5)).toFixed(2):'\u2014';

    // Loss after loss probability
    var lossAfterLoss=0,totalAfterLoss=0;
    for(var i=1;i<trades.length;i++){
      if(trades[i-1].pnl<0){
        totalAfterLoss++;
        if(trades[i].pnl<0) lossAfterLoss++;
      }
    }
    var lossAfterLossPct=totalAfterLoss>0?((lossAfterLoss/totalAfterLoss)*100).toFixed(0):'\u2014';

    document.getElementById('anaRiskMetrics').innerHTML=
      '<div class="ana-stat"><span class="ana-stat-val" style="color:#f59e0b;">'+avgHeldWin+'</span><span class="ana-stat-label">Avg candles held (wins)</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+avgHeldLoss+'</span><span class="ana-stat-label">Avg candles held (losses)</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">'+maxConsLoss+'</span><span class="ana-stat-label">Max consecutive losses</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#f97316;">'+ulcerIdx+'</span><span class="ana-stat-label">Ulcer Index</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#8b5cf6;">'+tailRatio+'</span><span class="ana-stat-label">Tail ratio (P95 win / P5 loss)</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:'+(parseFloat(lossAfterLossPct)>=50?'#ef4444':'#10b981')+';">'+lossAfterLossPct+'%</span><span class="ana-stat-label">Loss after loss probability</span></div>'
      +'<div style="border-top:0.5px solid #0e1428;margin:8px 0;padding-top:8px;">'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#ef4444;">\u20b9'+(p5<0?'-':'')+Math.round(Math.abs(p5)).toLocaleString('en-IN')+'</span><span class="ana-stat-label">5th percentile (worst case)</span></div>'
      +'<div class="ana-stat"><span class="ana-stat-val" style="color:#10b981;">\u20b9'+Math.round(p95).toLocaleString('en-IN')+'</span><span class="ana-stat-label">95th percentile (best case)</span></div>'
      +'</div>';
  })();
}

// Re-render analytics when filters change
var _origDoSort2Ana = doSort2;
doSort2 = function(){ _origDoSort2Ana(); if(anaVisible) renderAnalytics(); };

function showBTModal(t){
  var pc=t.pnl==null?'#c8d8f0':t.pnl>=0?'#10b981':'#ef4444';
  var sc=t.side==='CE'?'#10b981':'#ef4444';
  var pnlPts=(t.ePrice&&t.xPrice&&t.side)?parseFloat(((t.side==='PE'?t.ePrice-t.xPrice:t.xPrice-t.ePrice)).toFixed(2)):null;
  var badge=document.getElementById('btm-badge');
  badge.textContent=(t.side||'\u2014');
  badge.style.background=t.side==='CE'?'rgba(16,185,129,0.15)':'rgba(239,68,68,0.15)';
  badge.style.color=sc;
  badge.style.border='1px solid '+(t.side==='CE'?'rgba(16,185,129,0.3)':'rgba(239,68,68,0.3)');

  function cell(label,val,color,sub){
    return '<div style="background:#060910;border:1px solid #1a2236;border-radius:8px;padding:11px 13px;">'
      +'<div style="font-size:0.52rem;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted-2,#6d85a8);margin-bottom:5px;">'+label+'</div>'
      +'<div style="font-size:0.9rem;font-weight:700;color:'+(color||'#e0eaf8')+';font-family:monospace;line-height:1.3;">'+(val||'\u2014')+'</div>'
      +(sub?'<div style="font-size:0.62rem;color:var(--muted-1,#8ba1c2);margin-top:3px;">'+sub+'</div>':'')
      +'</div>';
  }

  var entryHtml='<div style="background:#060c18;border:1px solid #0d2040;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    +'<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#60a5fa;margin-bottom:8px;font-weight:700;">\ud83d\udfe2 Entry</div>'
    +'<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">'
    +cell('Entry Time',     t.entry||'\u2014',   '#c8d8f0')
    +cell('NIFTY Spot @ Entry', fmt(t.ePrice), '#fff', 'Spot price at signal')
    +cell('Stop Loss',      t.sl!=null?fmt(t.sl):'\u2014', '#f59e0b', 'NIFTY spot SL level')
    +cell('Risk (pts)',     t.risk_pts!=null?'\u00b1'+t.risk_pts.toFixed(2)+' pts':'\u2014', '#94a3b8', 'Entry to SL distance')
    +cell('Entry Signal',  t.entryReason||'\u2014', '#a0b8d0', 'Strategy signal that triggered entry')
    +'</div></div>';

  var exitHtml='<div style="background:#0c0608;border:1px solid #3a0d12;border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
    +'<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:#f87171;margin-bottom:8px;font-weight:700;">\ud83d\udd34 Exit</div>'
    +'<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">'
    +cell('Exit Time',      t.exit||'\u2014',    '#c8d8f0')
    +cell('NIFTY Spot @ Exit', fmt(t.xPrice), '#fff', 'Spot price at exit')
    +cell('NIFTY Move (pts)', pnlPts!=null?(pnlPts>=0?'+':'')+pnlPts+' pts':'\u2014', pnlPts!=null?(pnlPts>=0?'#10b981':'#ef4444'):'#c8d8f0', t.side==='PE'?'Entry\u2212Exit (PE profits on fall)':'Exit\u2212Entry (CE profits on rise)')
    +cell('PnL',           t.pnl!=null?(t.pnl>=0?'+':'-')+( OPT_SIM ? '\u20b9'+Math.abs(t.pnl).toLocaleString('en-IN',{maximumFractionDigits:0}) : Math.abs(t.pnl).toFixed(2)+' pts' ):'\u2014', pc, OPT_SIM ? 'Option sim: spot\u00d7\u03b4\u2212\u03b8\u2212brok (see pnlMode)' : 'Raw NIFTY index pts')
    +cell('Spot PnL (pts)',t.spotPts!=null?(t.spotPts>=0?'+':'')+t.spotPts.toFixed(2)+' pts':'\u2014', t.spotPts!=null?(t.spotPts>=0?'#10b981':'#ef4444'):'#4a6080', 'Raw NIFTY index point move')
    +cell('Held (candles)',t.held!=null?t.held+' candles':'\u2014', '#94a3b8', 'Candles held \u2014 affects theta decay')
    +cell('PnL Method',   t.pnlMode||'\u2014', '#4a6080', 'How PnL was calculated')
    +cell('R:R Ratio',     t.rr||'\u2014', t.pnl!=null&&t.pnl>=0?'#10b981':'#ef4444', 'Reward \u00f7 Risk')
    +'</div></div>';

  var reasonHtml='<div style="background:#060910;border:1px solid #1a2236;border-radius:10px;padding:12px 14px;">'
    +'<div style="font-size:0.55rem;text-transform:uppercase;letter-spacing:1.5px;color:var(--muted-2,#6d85a8);margin-bottom:6px;font-weight:700;">\ud83d\udccc Exit Reason</div>'
    +'<div style="font-size:0.82rem;color:#a0b8d0;line-height:1.6;font-family:monospace;">'+(t.reason||'\u2014')+'</div>'
    +'</div>';

  document.getElementById('btm-grid').innerHTML=entryHtml+exitHtml+reasonHtml;
  document.getElementById('btm-reason').style.display='none';
  var m=document.getElementById('btModal');
  m.style.display='flex';
}
document.getElementById('btModal').addEventListener('click',function(e){
  if(e.target===this) this.style.display='none';
});
</script>
</div></div>
</body>
</html>`);

  } catch (err) {
    console.error("BB_RSI backtest error:", err);
    res.status(500).send(errorPage("Backtest Failed", err.message));
  }
});

module.exports = router;
// The unified /backtest page's hook (see services/backtestPage.js).
// MCX (no spot index / rule expiry in backtestMarket yet) and stocks stay "coming soon".
module.exports.backtestPage = {
  markets: ["NIFTY", "BANKNIFTY", "SENSEX", "NIFTY_FUT"],
  resolution: { options: ["3", "5", "15"], default: () => _jobParams({}).resolution },
  run: (id, p) => _runJob(id, Object.assign({ from: p.from, to: p.to, market: p.market }, _jobParams({ resolution: p.resolution }))),
  view: (r, p) => {
    const v = engineResultView({
      result: r, rows: _tradeRows(r.trades || []), mode: "BB_RSI", accent: "#10b981", strategyName: "BB_RSI",
      endpoint: "/bb_rsi-backtest", activePage: "bbRsiBacktest", from: p.from, to: p.to,
      extraTradeColumns: [{ key: "spotPts", label: "Spot (pt)" }, { key: "risk_pts", label: "Risk (pt)" }, { key: "rr", label: "R:R" }, { key: "held", label: "Held" }],
    });
    const mk = (r.meta && r.meta.market) || (p.market && p.market !== "NIFTY" ? p.market : null);
    if (mk) {
      const M = backtestMarket.context(mk);
      const esc = (x) => String(x == null ? "" : x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      v.notes = `<b>MARKET: ${esc(M.label)}</b> — ${esc(M.spotSymbol)} candles, lot ${M.lotQty}, ${esc(M.exchange)} charges. ` +
        (M.isFutures ? "<b>FUTURES MODE</b> — P&L is index points × lot with futures charges, no δ/θ; a PE is a SHORT. " : "") +
        (v.notes || "");
    }
    return v;
  },
};
