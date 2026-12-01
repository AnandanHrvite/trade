/**
 * SAIL_VWAP_ST BACKTEST — /sail_vwap_st-backtest
 * ─────────────────────────────────────────────────────────────────────────────
 * Date-range backtest on SAIL 5-minute candles (NSE:SAIL-EQ, SAIL_VWAP_ST_TF).
 * Every RULE — the session VWAP, the cross, the breakout confirmation, the
 * SuperTrend agreement and the entry window — comes from the SAME engine the
 * paper route uses (src/strategies/sail_vwap_st.js). There is no second copy of
 * the rules here. This file only re-creates the paper route's FILLS and its
 * ONLY automatic exit (the profit lock), because paper
 * (src/routes/sailVwapStPaper.js) is canonical:
 *
 *   for each closed bar i (indicators computed ONCE over the whole array — both
 *   are causal, so this equals paper recomputing on the bars so far):
 *     in a position → the profit lock inside bar i (below); a position still
 *        open on the day's last bar closes at that bar's close (paper's
 *        TRADE_STOP_TIME session teardown).
 *     flat → engine.getSignal() on bar i's close → BUY_CE / BUY_PE
 *        → filled at bar i+1's OPEN.
 *
 * FILLS — paper fills an entry at the first tick after the candle closes. The
 * backtest uses the NEXT bar's OPEN: the same market moment. When there is no
 * next bar the same IST day (data ends), an entry is not taken.
 * SAIL_VWAP_ST_BT_SLIPPAGE_PTS (₹ of SAIL SPOT, default 0.05) is applied
 * ADVERSELY on both the entry and the exit fill.
 *
 * THE OPTION PREMIUM IS SIMULATED — THERE IS NO HISTORICAL OPTION CHAIN.
 *   premium(spot, t) = SEED + δ × (spot − entry spot, in the trade's direction)
 *                      − θ × (market minutes held / 375)
 *   SEED  = SAIL_VWAP_ST_BT_SEED_PREMIUM (₹5 / share), δ = SAIL_VWAP_ST_BT_DELTA
 *   (0.5), θ = SAIL_VWAP_ST_BT_THETA_DAY (₹0.1 / share / trading day). These are
 *   SAIL-specific on purpose: the global BACKTEST_DELTA / BACKTEST_THETA_DAY are
 *   NIFTY-scaled and would be nonsense on a ₹170 stock's ₹5 option. The P&L and
 *   the profit lock are both measured on this SIMULATED premium (peak tracked
 *   bar by bar). Treat ₹ as directional, not exact.
 *
 * PROFIT LOCK (paper runs tradeGuards.checkProfitLock on every tick, on the
 * option premium). A bar's tick path is unknown, so it is walked CONSERVATIVELY:
 *     open → ADVERSE extreme (low for a CE, high for a PE) → favourable extreme
 *          → close
 *   • open: the premium at the open is tested first — a bar that OPENS beyond
 *     the floor fills at the open, never at the better level;
 *   • open → adverse: the premium falls; an armed floor is crossed and fills AT
 *     that level (tradeGuards.exitLevelLtp gives the level, the same helper
 *     paper's checkProfitLock uses);
 *   • adverse → favourable: the peak premium rises; nothing exits on a rise;
 *   • favourable → close: a lock armed by THIS bar's peak and given back by the
 *     close fills at the CLOSE (worse than the level — the path is unknown, so
 *     the level is not credited).
 *   SESSION END: a position still open on the day's last bar closes at that
 *   bar's close (paper's TRADE_STOP_TIME teardown), so every trade's P&L is defined.
 *
 * SESSION — entry window inside the engine and the wait-after-exit cooldown,
 * exactly as paper. Size = SAIL_VWAP_ST_LOTS × SAIL lot (4700), the lot count
 * clamped by MAX_LOT_MULTIPLIER like paper's sailLotQty().
 *
 * WARM-UP — a runway of calendar days BEFORE `from` (sized like paper's own
 * preload fetch) is fetched so SuperTrend has a history on the first session;
 * no trade is ever taken in the runway. SuperTrend is path-dependent, so its
 * values can differ in the second decimal from paper's (which seeds on exactly
 * SAIL_VWAP_ST_WARMUP_DAYS sessions); it converges within a session.
 *
 * OTHER MARKETS (the unified /backtest page): NIFTY, BANKNIFTY, SENSEX and NIFTY
 * futures run the same rules on that market's INDEX candles, exactly as its
 * paper pair does: the session VWAP is EQUAL-WEIGHTED (an index has no traded
 * volume — engine forPrefix), the size is SAIL_VWAP_ST_LOTS × that market's lot
 * (its pair settings arrive mapped onto the SAIL_VWAP_ST_* keys), and the
 * premium is the repo's index model — seed ₹200, δ BACKTEST_DELTA, θ
 * BACKTEST_THETA_DAY, BACKTEST_SLIPPAGE_PTS of index slippage each way — with
 * that exchange's charges on the Fyers schedule. NIFTY futures trade the month
 * future at the index level (δ 1, no theta) and exit on the common futures stop
 * (the premium stop on a ₹200 base, no profit lock), as paper's futures pair
 * does. A SAIL run never touches any of this. MCX stays "coming soon".
 *
 * NOT MARKET-VALIDATED. This strategy has never traded, paper or live.
 */

const express = require("express");
const router  = express.Router();
const engine  = require("../strategies/sail_vwap_st");
const tradeGuards = require("../utils/tradeGuards");
const { fetchCandlesCachedBT: fetchCandles } = require("../services/backtestEngine");
const { fyersErrText } = require("../utils/fyersErr");
const { faviconLink } = require("../utils/sharedNav");
const { getCharges } = require("../utils/charges");
const { renderBacktestResults, computeBacktestStats, backtestTradesHandler } = require("../utils/backtestUI");
const { saveResult } = require("../utils/resultStore");
const backtestJobs = require("../utils/backtestJobManager");
const instrumentConfig = require("../config/instrument");
const backtestMarket = require("../services/backtestMarket");

const ACCENT = "#0e7490";
const ENDPOINT = "/sail_vwap_st-backtest";
const RESULT_KEY = "SAIL_VWAP_ST_BACKTEST";
const TITLE = "VWAP_ST Backtest";

/** The resolved SAIL row, read LIVE so a Settings save (lot size) lands on the next run. */
function _u() { return instrumentConfig.underlyingOf(engine.UNDERLYING); }
const SAIL_SPOT_SYMBOL = _u().spot;   // NSE:SAIL-EQ

/** Exit-reason categories — every trade's exitReason is exactly one of these. */
const EXIT = {
  LOCK:      "profit lock",
  EOD:       "session end",
};

// ── Env readers — the same finite/range guards the engine uses ───────────────
function _numEnv(key, def, min, max) {
  const v = parseFloat(process.env[key]);
  if (!Number.isFinite(v)) return def;
  if (min != null && v < min) return def;
  if (max != null && v > max) return def;
  return v;
}
/** The simulation's own knobs (SAIL-scaled; NOT the NIFTY BACKTEST_* keys). */
function btConfig() {
  return {
    SLIPPAGE_PTS: _numEnv("SAIL_VWAP_ST_BT_SLIPPAGE_PTS", 0.05, 0, 5),
    SEED_PREMIUM: _numEnv("SAIL_VWAP_ST_BT_SEED_PREMIUM", 5, 0.05, 1000),
    DELTA:        _numEnv("SAIL_VWAP_ST_BT_DELTA", 0.5, 0.05, 1),
    THETA_DAY:    _numEnv("SAIL_VWAP_ST_BT_THETA_DAY", 0.1, 0, 100),
  };
}
/** The repo-wide profit lock, read live from tradeGuards (the getters paper's call uses). */
function guardConfig() {
  return {
    lockEnabled:   tradeGuards.PROFIT_LOCK_ENABLED,
    lockArmPct:    tradeGuards.PROFIT_LOCK_ARM_PCT,
    lockFloorPct:  tradeGuards.PROFIT_LOCK_FLOOR_PCT,
    lockTrailPct:  tradeGuards.PROFIT_LOCK_TRAIL_PCT,
    lockTiers:     tradeGuards.PROFIT_LOCK_TRAIL_TIERS,
  };
}
/** Contracts per trade — engine.lotQty() with paper's MAX_LOT_MULTIPLIER clamp on the lot count. */
function qtyFor(cfg) {
  let maxMult = parseInt(process.env.MAX_LOT_MULTIPLIER || "10", 10);
  if (!Number.isFinite(maxMult) || maxMult < 1) maxMult = 10;
  return engine.lotQty(Object.assign({}, cfg, { LOTS: Math.min(cfg.LOTS, maxMult) }));
}

// ── Time helpers ─────────────────────────────────────────────────────────────
function _r2(x) { return Math.round(x * 100) / 100; }
function _fmtMins(mins) { return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`; }
function istDateOf(unixSec) {
  const d = new Date((unixSec + 19800) * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function istHHMMSS(unixSec) {
  const d = new Date((unixSec + 19800) * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
}
function entryTsStr(unixSec) { return `${istDateOf(unixSec)}, ${istHHMMSS(unixSec)}`; }
function escHtml(x) {
  return String(x == null ? "" : x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
/** `dateStr` shifted by `days`, as YYYY-MM-DD. */
function _shiftDate(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
/** Calendar days of runway fetched before `from` — the same sizing as paper's preload fetch. */
function runwayCalendarDays() { return engine.warmupDays() * 2 + 7; }

// ── MARKETS ─────────────────────────────────────────────────────────────────
/** A backtestMarket context for another market, or null for SAIL (the home) / none. */
function _pairMarket(m) {
  if (!m) return null;
  const M = typeof m === "string" ? backtestMarket.context(m) : m;
  return M && M.key !== "SAIL" ? M : null;
}
/** The engine for a market run: the SAIL_VWAP_ST_* keys (the pair's arrive mapped
 *  onto them), the session VWAP equal-weighted on an index (no volume). */
function _engineFor(M) {
  if (!M) return engine;
  return engine.forPrefix(engine.PREFIX, { equalWeightVwap: true, label: M.shortLabel });
}
/** The index premium model on another market (futures: the index level, δ 1, no theta). */
function _pairBtConfig(M) {
  const num = (k, d) => { const v = parseFloat(process.env[k]); return Number.isFinite(v) ? v : d; };
  return {
    SLIPPAGE_PTS: num("BACKTEST_SLIPPAGE_PTS", 1.5),
    SEED_PREMIUM: 200,
    DELTA:        M.isFutures ? 1 : num("BACKTEST_DELTA", 0.55),
    THETA_DAY:    M.isFutures ? 0 : num("BACKTEST_THETA_DAY", 8),
  };
}
/** Contracts per trade on another market: the lot count (clamped like paper) × its lot. */
function _pairQty(cfg, M) {
  let maxMult = parseInt(process.env.MAX_LOT_MULTIPLIER || "10", 10);
  if (!Number.isFinite(maxMult) || maxMult < 1) maxMult = 10;
  return Math.max(1, Math.min(cfg.LOTS, maxMult) * instrumentConfig.underlyingOf(M.underlying).lotSize);
}

/**
 * simulate(candles, opts) — PURE. No broker, no network, no disk. Synchronous
 * and O(n): indicators are computed once, getSignal reads them through its
 * `precomputed` option.
 *
 *   candles — ascending closed bars { time (unix s), open, high, low, close, volume }
 *             on the trade timeframe, INCLUDING the warm-up runway.
 *   opts.tradeFrom    — "YYYY-MM-DD": the first IST day a trade may be taken.
 *                       Default: the first day with engine.warmupDays() earlier
 *                       sessions in the array (so a bare array still has a runway).
 *   opts.tradeTo      — "YYYY-MM-DD": the last IST day a trade may be ENTERED.
 *   opts.cfgOverrides — merged over engine.getConfig() (e.g. { BREAKOUT_BARS: 2 }).
 *   opts.bt           — merged over btConfig() (SLIPPAGE_PTS/SEED_PREMIUM/DELTA/THETA_DAY).
 *   opts.guards       — merged over guardConfig() (profit lock).
 *   opts.market       — another market's backtestMarket context (or key): its
 *                       index model, lot and charges (see MARKETS). Absent /
 *                       SAIL = exactly as before.
 *
 * Returns { trades, stats, days, funnel, exitMix, params }.
 */
function simulate(candles, opts) {
  const o = opts || {};
  const MKT = _pairMarket(o.market);
  const E   = _engineFor(MKT);
  const FUT = !!(MKT && MKT.isFutures);
  const cfg = Object.assign({}, E.getConfig(), o.cfgOverrides || {});
  const bt  = Object.assign({}, MKT ? _pairBtConfig(MKT) : btConfig(), o.bt || {});
  const g   = Object.assign({}, guardConfig(), o.guards || {});
  const RES = cfg.TRADE_RES;
  const QTY = MKT ? _pairQty(cfg, MKT) : qtyFor(cfg);
  const SLIP = bt.SLIPPAGE_PTS, SEED = bt.SEED_PREMIUM, DELTA = bt.DELTA, THETA = bt.THETA_DAY;
  // A futures leg has no profit lock: paper's futures pair exits on the common
  // futures stop only (the premium stop on a ₹200 base, δ 1).
  const lockOpts = { enabled: FUT ? false : g.lockEnabled, armPct: g.lockArmPct, floorPct: g.lockFloorPct, trailPct: g.lockTrailPct, tiers: g.lockTiers };

  const bars = (Array.isArray(candles) ? candles : [])
    .filter(c => c && Number.isFinite(c.time) && Number.isFinite(c.open) && Number.isFinite(c.high) &&
                 Number.isFinite(c.low) && Number.isFinite(c.close))
    .slice().sort((a, b) => a.time - b.time);
  const n = bars.length;
  const funnel = {
    sessions: 0, runwaySessions: 0, confirmed: 0, entries: 0,
    skipWindow: 0, skipStDisagrees: 0, noNextBar: 0, blockedReentry: 0,
  };
  const empty = { trades: [], stats: computeBacktestStats([]), days: 0, funnel, exitMix: {}, params: { cfg, bt, guards: g, qty: QTY } };
  if (!n) return empty;

  const dayOf = bars.map(c => engine._istDayOf(c.time));
  // tradeFrom default: the first day with warmupDays() earlier sessions present.
  const dayList = [...new Set(dayOf)];
  let fromDay;
  if (o.tradeFrom) fromDay = Math.floor((Date.parse(`${o.tradeFrom}T00:00:00Z`) / 1000) / 86400);
  else fromDay = dayList.length > E.warmupDays() ? dayList[E.warmupDays()] : Infinity;
  const toDay = o.tradeTo ? Math.floor((Date.parse(`${o.tradeTo}T00:00:00Z`) / 1000) / 86400) : Infinity;
  for (const k of dayList) { if (k < fromDay) funnel.runwaySessions++; else if (k <= toDay) funnel.sessions++; }

  const series = E.computeSeries(bars, cfg);
  const pre = { series, endIdx: 0, cfg };

  const trades = [];
  let pos = null;
  let curDay = null;
  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES), unix secs.
  // Paper measures it from the exit's clock time: a tick exit happens INSIDE the
  // bar (≈ bar open here).
  const _REENTRY_COOLDOWN_SECS = tradeGuards.reentryCooldownMs(RES) / 1000;
  let _reentryBlockUntilTs = 0;
  // MAX_TRADES_PER_DAY — trades closed this IST day (reset with the block each day).
  let _closedToday = 0;

  /** Simulated MARKET premium at a raw spot and time (no slippage). */
  function premAt(spot, t) {
    const dir = pos.side === "CE" ? 1 : -1;
    const mins = Math.max(0, (t - pos.entryTime) / 60);
    // Rounded to paise like a real LTP, so the guard thresholds see a quotable price.
    return Math.max(0.05, _r2(SEED + dir * DELTA * (spot - pos.entrySpot) - THETA * mins / 375));
  }
  /** Inverse of premAt: the raw spot at which the premium equals `prem`. */
  function spotForPrem(prem, t) {
    const dir = pos.side === "CE" ? 1 : -1;
    const mins = Math.max(0, (t - pos.entryTime) / 60);
    return pos.entrySpot + dir * (prem - SEED + THETA * mins / 375) / DELTA;
  }

  function close(rawSpot, t, exitBarTime, kind, detail) {
    const dir = pos.side === "CE" ? 1 : -1;
    const exitSpot = _r2(rawSpot - dir * SLIP);            // sell into the adverse side
    const exitPrem = _r2(premAt(exitSpot, t));
    const charges = !MKT
      ? getCharges({ isFutures: false, entryPremium: SEED, exitPremium: exitPrem, qty: QTY })
      : FUT
        ? getCharges({ isFutures: FUT, exchange: MKT.exchange, entryPremium: pos.entrySpot, exitPremium: exitSpot, qty: QTY, broker: "fyers" })
        : getCharges({ isFutures: false, exchange: MKT.exchange, entryPremium: SEED, exitPremium: exitPrem, qty: QTY, broker: "fyers" });
    // A futures leg is priced at the index level itself (no premium to round).
    const pnl = FUT
      ? _r2((exitSpot - pos.entrySpot) * dir * QTY - charges)
      : _r2((exitPrem - SEED) * QTY - charges);
    trades.push({
      side: pos.side,
      signalBarTime: pos.signalBarTime, entryBarTime: pos.entryTime, exitBarTime,
      entrySpot: pos.entrySpot, exitSpot,
      entryPremium: SEED, exitPremium: exitPrem, peakPremium: _r2(pos.peak),
      qty: QTY, pnl, charges, exitReason: kind, exitDetail: detail,
      vwap: pos.vwap, crossLevel: pos.crossLevel,
      held: Math.max(0, Math.round((exitBarTime - pos.entryTime) / 60 / RES)),
      // backtestUI columns
      entry: entryTsStr(pos.entryTime), exit: entryTsStr(exitBarTime),
      entryTs: pos.entryTime, exitTs: exitBarTime,
      ePrice: pos.entrySpot, xPrice: exitSpot, sl: null, target: null,
      reason: `${kind} — ${detail}`, entryReason: pos.entryReason, strength: "STRONG",
      eOpt: SEED, xOpt: exitPrem,
      ...(MKT ? { market: MKT.key, isFutures: FUT } : {}),
    });
    pos = null;
    // Wait-after-any-exit cooldown — every exit reason, both sides. exitBarTime is
    // the bar's open for a profit-lock exit.
    if (_REENTRY_COOLDOWN_SECS > 0) _reentryBlockUntilTs = exitBarTime + _REENTRY_COOLDOWN_SECS;
    // MAX_TRADES_PER_DAY — paper (reentryCooldownUntil(…, MODE)) blocks every new
    // entry for the rest of the IST day once N trades have closed. The day reset clears it.
    _closedToday++;
    if (tradeGuards.dayCapReached(_closedToday)) _reentryBlockUntilTs = Infinity;
  }

  /** The profit lock on one simulated tick. Returns { kind, detail } or null. */
  function tickExitKind(cur) {
    const lock = tradeGuards.checkProfitLock(SEED, cur, pos.peak, lockOpts);
    if (lock) return { kind: EXIT.LOCK, detail: lock };
    return null;
  }
  /** The premium level the lock fills at when crossed on the way down (open → adverse leg). */
  function levelFor() {
    return tradeGuards.exitLevelLtp(SEED, pos.peak, lockOpts);
  }

  for (let i = 0; i < n; i++) {
    const c = bars[i];
    const day = dayOf[i];
    if (day !== curDay) { curDay = day; _reentryBlockUntilTs = 0; _closedToday = 0; }
    const barEnd = c.time + RES * 60;

    // ── 1. The profit lock inside this bar (the position may have opened at its open). ──
    if (pos) {
      const isCE = pos.side === "CE";
      // a) the open
      const pOpen = premAt(c.open, c.time);
      if (pOpen > pos.peak) pos.peak = pOpen;
      let hit = tickExitKind(pOpen);
      if (hit) {
        close(c.open, c.time, c.time, hit.kind, `${hit.detail} (bar opened through it — filled at the open ${c.open})`);
      } else {
        // b) open → adverse extreme: an armed floor is crossed on the way down.
        const adv = isCE ? c.low : c.high;
        const pAdv = premAt(adv, barEnd);
        hit = tickExitKind(pAdv);
        if (hit) {
          const lvl = levelFor();
          const raw = spotForPrem(lvl, barEnd);
          // Never better than the open (the open did not trigger, so the level lies past it).
          const fill = isCE ? Math.min(c.open, raw) : Math.max(c.open, raw);
          close(fill, barEnd, c.time, hit.kind, `${hit.detail} — level premium ₹${_r2(lvl)} ≈ spot ${_r2(raw)}`);
        } else {
          // c) adverse → favourable extreme: the peak rises, nothing exits.
          const pFav = premAt(isCE ? c.high : c.low, c.time);
          if (pFav > pos.peak) pos.peak = pFav;
          // d) favourable → close: a lock armed by THIS peak and given back.
          const pClose = premAt(c.close, barEnd);
          hit = tickExitKind(pClose);
          if (hit) close(c.close, barEnd, c.time, hit.kind, `${hit.detail} (armed and given back inside the bar — filled at the close ${c.close})`);
        }
      }
    }

    // ── 2. Session end: the day's last bar closes anything still open (paper's
    //    TRADE_STOP_TIME teardown), so every trade's P&L is defined.
    const next = i + 1 < n && dayOf[i + 1] === day ? bars[i + 1] : null;
    if (pos && !next) {
      close(c.close, barEnd, barEnd, EXIT.EOD, `session end — the day's last candle closed at ${istHHMMSS(barEnd)}, filled at its close ${c.close}`);
    }

    // ── 3. The entry question on this bar's close. ────────────────────────────
    if (pos) continue;
    if (day < fromDay || day > toDay) continue;          // never trade the warm-up runway
    pre.endIdx = i;
    const sig = E.getSignal(bars, { precomputed: pre, silent: true });
    if (sig.signal !== "BUY_CE" && sig.signal !== "BUY_PE") {
      if (sig.skipReason === "window") funnel.skipWindow++;
      else if (sig.skipReason === "st_disagrees") funnel.skipStDisagrees++;
      continue;
    }
    funnel.confirmed++;
    if (!next) { funnel.noNextBar++; continue; }
    // Paper's simulateBuy checks the cooldown at the fill — the next bar's open.
    if (next.time < _reentryBlockUntilTs) { funnel.blockedReentry++; continue; }

    const side = sig.signal === "BUY_CE" ? "CE" : "PE";
    const dir = side === "CE" ? 1 : -1;
    const entrySpot = _r2(next.open + dir * SLIP);         // buy into the adverse side
    pos = {
      side, signalBarTime: c.time, entryTime: next.time, entrySpot, peak: SEED,
      vwap: sig.vwap, crossLevel: sig.crossLevel, entryReason: sig.reason,
    };
    funnel.entries++;
  }
  // The array ended with a position open (cannot happen once each day's last bar closes it).
  if (pos) {
    const c = bars[n - 1];
    close(c.close, c.time + RES * 60, c.time + RES * 60, EXIT.EOD, "data ended — filled at the last close");
  }

  const exitMix = {};
  for (const t of trades) exitMix[t.exitReason] = (exitMix[t.exitReason] || 0) + 1;
  return {
    trades,
    stats: computeBacktestStats(trades),
    days: funnel.sessions,
    funnel, exitMix,
    params: { cfg, bt, guards: g, qty: QTY },
  };
}

// ── Routes ──────────────────────────────────────────────────────────────────
// One filtered/sorted page of a rendered run's trade table (see backtestUI.js).
router.get("/trades", backtestTradesHandler);

router.get("/status", (req, res) => {
  const job = backtestJobs.getJob(req.query.jobId);
  if (!job) return res.json({ status: "not_found" });
  res.json({ status: job.status, progress: job.progress, elapsed: Date.now() - job.startedAt, error: job.error });
});

router.get("/idle", (req, res) => {
  if (req.accepts(["json", "html"]) === "json" || req.query.json === "1") return res.json({ idle: backtestJobs.isIdle() });
  return res.redirect(ENDPOINT);
});

function _resultsView(from, to, trades, stats, meta) {
  const inf = (x) => x === Infinity ? "∞" : x;
  const MKT = _pairMarket(meta && meta.market);
  const cfg = _engineFor(MKT).getConfig();
  const bt = MKT ? _pairBtConfig(MKT) : btConfig();
  const f = meta.funnel || {};
  const mix = meta.exitMix || {};
  const u = _u();
  return {
    mode: "SAIL_VWAP_ST",
    accent: ACCENT,
    strategyName: "VWAP_ST",
    endpoint: ENDPOINT,
    from, to,
    summary: stats,
    trades,
    activePage: "sailVwapStBacktest",
    strategyId: "sailVwapSt",
    extraTradeColumns: [
      { key: "vwap", label: "VWAP" },
      { key: "crossLevel", label: "Cross lvl" },
      { key: "exitReason", label: "Exit" },
      { key: "held", label: "Held" },
    ],
    extraStats: [
      { label: "Profit Factor", value: inf(stats.profitFactor) },
      { label: "Expectancy /trade", value: `₹${stats.expectancy}` },
      { label: "Max Drawdown", value: `₹${stats.maxDrawdown}` },
      { label: "Sessions scanned", value: f.sessions || 0, sub: `${f.runwaySessions || 0} warm-up session(s) before ${escHtml(from)} — never traded` },
      { label: "Breakouts confirmed", value: f.confirmed || 0, sub: `${f.entries || 0} entered · ${f.blockedReentry || 0} wait-after-exit` },
      { label: "Skipped — outside window", value: f.skipWindow || 0 },
      { label: "Skipped — SuperTrend disagreed", value: f.skipStDisagrees || 0 },
      { label: "Exit mix", value: Object.keys(mix).length ? Object.entries(mix).map(([k, v]) => `${escHtml(k)} ${v}`).join(" · ") : "—" },
    ],
    notes: MKT ? _pairNotes(MKT, cfg, bt, meta) : `<b>Instrument:</b> ${escHtml(u.label)} stock (<code>${escHtml(u.spot)}</code>) ${cfg.TRADE_RES}-min candles with volume; ATM monthly SAIL options, lot ${u.lotSize} × ${cfg.LOTS} lot(s). <b>Entry:</b> a candle closes across the session VWAP (hlc3, volume-weighted, restarts daily), then within ${cfg.BREAKOUT_BARS} candles one closes beyond the cross candle's high (CE) / low (PE) with every close staying on that side of VWAP, and SuperTrend(${cfg.ST_PERIOD},${cfg.ST_MULT}) agrees. Signal-candle close ${_fmtMins(cfg.ENTRY_START)}–${_fmtMins(cfg.ENTRY_END)}; filled at the NEXT bar's open (= paper's first tick after the close). <b>Exit:</b> the profit lock only (on the simulated premium, peak tracked bar by bar); anything still open closes at the day's last candle (paper's session teardown). No stop loss, trail, target, signal exit or daily limit. <b>THE OPTION PREMIUM IS SIMULATED</b> — there is no historical option chain: premium = ₹${bt.SEED_PREMIUM} seed + δ ${bt.DELTA} × spot move − θ ₹${bt.THETA_DAY}/day (<code>SAIL_VWAP_ST_BT_SEED_PREMIUM</code> / <code>_BT_DELTA</code> / <code>_BT_THETA_DAY</code>), and the P&amp;L and the profit lock are both measured on that number, plus ₹${bt.SLIPPAGE_PTS} of SAIL spot slippage EACH way (<code>SAIL_VWAP_ST_BT_SLIPPAGE_PTS</code>). <b>Intra-bar ordering is conservative:</b> the adverse extreme is walked before the favourable one, a bar that opens through a level fills at the open, and a lock armed and given back inside one bar fills at the close. Treat ₹ as directional, not exact. <b>This strategy has NEVER traded, paper or live, and no threshold in it has been fitted.</b>`,
  };
}

/** The results notes of another market's run. */
function _pairNotes(M, cfg, bt, meta) {
  return `<b>MARKET: ${escHtml(M.label)}</b> — ${escHtml(M.spotSymbol)} ${cfg.TRADE_RES}-min index candles; ` +
    (M.isFutures
      ? `the month future traded at the index level (δ 1, no theta), exits on the common futures stop (premium stop on a ₹200 base — no profit lock), futures charges. `
      : `ATM ${escHtml(M.shortLabel)} options, P&amp;L from the index premium model (seed ₹${bt.SEED_PREMIUM}, δ ${bt.DELTA} <code>BACKTEST_DELTA</code>, θ ₹${bt.THETA_DAY}/day <code>BACKTEST_THETA_DAY</code>), exit on the profit lock. `) +
    `Qty ${escHtml((meta && meta.qty) || "—")} (${cfg.LOTS} lot(s) × the ${escHtml(M.shortLabel)} lot), ₹${bt.SLIPPAGE_PTS} index slippage each way (<code>BACKTEST_SLIPPAGE_PTS</code>), ${escHtml(M.exchange)} charges on the Fyers schedule. ` +
    `<b>The session VWAP is equal-weighted</b> (each candle's hlc3 once) — an index has no traded volume, so paper's pair computes it the same way. ` +
    `Every rule comes from this market's VWAP_ST pair settings. <b>This strategy has NEVER traded, paper or live.</b>`;
}

function _renderResults(res, from, to, trades, stats, meta) {
  const html = renderBacktestResults(_resultsView(from, to, trades, stats, meta));
  res.send(html);
}

/**
 * One run, start to finish, on job `id` — fetch, simulate, save, then
 * completeJob / failJob. This page and the unified /backtest page both call it.
 */
async function _runJob(id, p) {
  const { from, to } = p;
  // p.market: another market (its index, lot and charges) — see MARKETS.
  const MKT = _pairMarket(p.market);
  try {
    const E = _engineFor(MKT);
    const cfg = E.getConfig();
    const res_ = String(cfg.TRADE_RES);
    const SYM = MKT ? MKT.spotSymbol : SAIL_SPOT_SYMBOL;
    const runwayFrom = _shiftDate(from, -(MKT ? E.warmupDays() * 2 + 7 : runwayCalendarDays()));
    console.log(`🔍 VWAP_ST Backtest job ${id}: ${from} → ${to} (warm-up runway from ${runwayFrom}, never traded)`);
    if (MKT) {
      const b = _pairBtConfig(MKT);
      console.log(`   └ market: ${MKT.label} (${SYM}) ${res_}-min, qty ${_pairQty(cfg, MKT)} — ${MKT.isFutures ? "month future at the index level (δ 1)" : `premium SIMULATED (seed ₹${b.SEED_PREMIUM}, δ ${b.DELTA}, θ ₹${b.THETA_DAY}/day)`}, equal-weighted VWAP, ${MKT.exchange} charges`);
    } else {
      console.log(`   └ instrument: ${_u().label} (${SAIL_SPOT_SYMBOL}) ${res_}-min, lot ${_u().lotSize} — premium SIMULATED (seed ₹${btConfig().SEED_PREMIUM}, δ ${btConfig().DELTA}, θ ₹${btConfig().THETA_DAY}/day)`);
    }
    backtestJobs.updateProgress(id, { phase: `Fetching ${res_}-min ${MKT ? MKT.label : _u().label} candles (${SYM})…`, pct: 25 });

    let candles = [];
    try {
      candles = await fetchCandles(SYM, res_, runwayFrom, to);
    } catch (err) {
      backtestJobs.failJob(id, `Fyers refused the request for ${SYM} ${runwayFrom} → ${to}: ${fyersErrText(err).slice(0, 300)}`);
      return;
    }
    if (!Array.isArray(candles) || candles.length < 50) {
      backtestJobs.failJob(id, (!candles || !candles.length)
        ? `Fyers returned no historical candles for ${SYM} ${runwayFrom} → ${to}. Most often the Fyers session needs re-login — an expired token returns no data (NOT an auth error). Log in to Fyers again, then retry.`
        : `Only ${candles.length} candle(s) for ${runwayFrom} → ${to} — widen the range.`);
      return;
    }
    // VWAP is volume-weighted on SAIL: a series with no volume cannot produce one
    // signal. (An index market's VWAP is equal-weighted — it needs no volume.)
    if (!MKT && !candles.some(c => Number.isFinite(c.volume) && c.volume > 0)) {
      backtestJobs.failJob(id, `The ${SAIL_SPOT_SYMBOL} candles carry no volume, so the session VWAP cannot be computed and this strategy cannot take a single trade.`);
      return;
    }

    backtestJobs.updateProgress(id, { phase: `Running VWAP_ST backtest (${candles.length.toLocaleString()} candles)…`, pct: 70 });
    await new Promise(resolve => setImmediate(resolve));
    const result = MKT ? simulate(candles, { tradeFrom: from, tradeTo: to, market: MKT }) : simulate(candles, { tradeFrom: from, tradeTo: to });
    const stats = result.stats;
    stats.optionSim = true;
    stats.delta = result.params.bt.DELTA;
    stats.thetaPerDay = result.params.bt.THETA_DAY;
    for (const t of result.trades) {
      console.log(`   ${t.pnl >= 0 ? "🟢" : "🔴"} ${t.entry} ${t.side} | spot ${t.entrySpot} → ${t.exitSpot}` +
                  ` | prem ₹${t.entryPremium} → ₹${t.exitPremium} | ₹${t.pnl} | ${t.exitReason}`);
    }

    // The legacy last-run slot (/all-backtest) is SAIL's; other markets are kept
    // by the /backtest page's own saved runs.
    if (!MKT) {
      try { saveResult(RESULT_KEY, { summary: stats, params: { from, to, resolution: res_ } }); }
      catch (e) { console.warn("[sail_vwap_st-backtest] saveResult failed:", e.message); }
    }

    backtestJobs.completeJob(id, { trades: result.trades, stats, from, to, meta: MKT
      ? { days: result.days, funnel: result.funnel, exitMix: result.exitMix, market: MKT.key, qty: result.params.qty }
      : { days: result.days, funnel: result.funnel, exitMix: result.exitMix } });
    console.log(`✅ VWAP_ST Backtest job ${id} complete — ${result.trades.length} trades over ${result.days} sessions`);
  } catch (err) {
    console.error("[sail_vwap_st-backtest] job error:", err);
    backtestJobs.failJob(id, err.message);
  }
}

router.get("/", async (req, res) => {
  let { from, to } = req.query;
  if (!from || !to) {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    return res.redirect(`${ENDPOINT}?from=${_shiftDate(today, -60)}&to=${today}`);
  }

  const jobId = req.query.jobId;
  if (!jobId) {
    const activeJob = backtestJobs.getActiveJob();
    if (activeJob) return res.send(backtestJobs.buildQueuePage(ENDPOINT, TITLE));
    const { id } = backtestJobs.createJob("sail_vwap_st");
    _runJob(id, { from, to });
    return res.send(backtestJobs.buildProgressPage(id, ENDPOINT, TITLE));
  }

  const job = backtestJobs.getJob(jobId);
  if (!job) return res.redirect(ENDPOINT);
  if (job.status === "running") return res.send(backtestJobs.buildProgressPage(jobId, ENDPOINT, TITLE));
  if (job.status === "error")   return res.status(500).send(renderErrorPage(job.error, from, to));
  const { trades, stats, meta } = job.result;
  return _renderResults(res, from, to, trades, stats, meta || { days: 0, funnel: {}, exitMix: {} });
});

function _errLightAttr() {
  return require("../utils/theme").resolveTheme() === "light" ? ' data-theme="light"' : "";
}

function renderErrorPage(msg, from, to) {
  return `<!DOCTYPE html><html${_errLightAttr()}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${TITLE} — error</title>${faviconLink()}
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0b1220;color:#e2e8f0;margin:0;padding:40px 16px}
.box{max-width:640px;margin:0 auto;background:#111827;border:1px solid #1e293b;border-radius:12px;padding:24px}
h1{font-size:1.1rem;margin:0 0 12px;color:#f87171}
p{color:#cbd5e1;line-height:1.65;font-size:0.9rem}
a{display:inline-block;margin-top:16px;background:${ACCENT};color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-size:0.85rem}
</style></head><body><div class="box">
<h1>Backtest could not run</h1>
<p>${escHtml(msg)}</p>
<a href="${ENDPOINT}?from=${escHtml(from || "")}&to=${escHtml(to || "")}">← Try again</a>
</div></body></html>`;
}

module.exports = router;
// The unified /backtest page's hook (see services/backtestPage.js).
module.exports.backtestPage = {
  // SAIL is home; the index + futures markets run as described under MARKETS.
  markets: ["SAIL", "NIFTY", "BANKNIFTY", "SENSEX", "NIFTY_FUT"],
  resolution: null,
  run: (id, p) => (_pairMarket(p.market) ? _runJob(id, { from: p.from, to: p.to, market: p.market }) : _runJob(id, { from: p.from, to: p.to })),
  view: (r, p) => _resultsView(r.from || p.from, r.to || p.to, r.trades, r.stats, r.meta || { days: 0, funnel: {}, exitMix: {} }),
};
// Offline / test entry point — pure, no broker or network call.
module.exports.simulate = simulate;
module.exports.EXIT = EXIT;
module.exports.btConfig = btConfig;
