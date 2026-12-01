/**
 * RSI_PIVOT_ST BACKTEST — /rsi-pivot-st-backtest
 * ─────────────────────────────────────────────────────────────────────────────
 * Date-range backtest on 5-minute NIFTY 50 INDEX candles. The RSI, the pivot
 * levels, the cross test, the strike choice and the SuperTrend filter all come
 * from the SAME engine the paper route uses (src/strategies/rsi_pivot_st.js) —
 * there is no second copy of the rules here. This file only re-implements the
 * paper route's exits, because paper is canonical:
 *
 *   for each IST day:
 *     pivots = computePivots(daily bars, { forDayKey: this day })   ← yesterday's
 *     for each closed 5-min bar:
 *       getSignal(bars so far, { pivots })  → BUY_CE / BUY_PE / NONE
 *   exit: the global profit lock on the simulated premium, else the day's last bar
 *
 * TWO SERIES ARE FETCHED. The intraday 5-min bars drive every decision; a
 * separate DAILY series supplies each session's pivots. The daily series is
 * requested from a week BEFORE the range so the first day in the range still has
 * a yesterday to compute R1/S1 from — without that padding the first session of
 * every run would silently take no trades.
 *
 * THE PROFIT LOCK (tradeGuards.checkProfitLock) is the ONLY automatic exit, as
 * in paper. There is no historical option chain, so it is applied to a δ+θ
 * simulated premium. Each bar is walked open → adverse extreme → favourable
 * extreme → close: the peak only rises on the open and the favourable leg, so a
 * bar can never lock in a gain it had not yet printed. A trade still open at the
 * day's last bar is closed there (paper's session teardown).
 *
 * A spread/slippage haircut of BACKTEST_SLIPPAGE_PTS is applied EACH way —
 * without it a backtest of option BUYING always flatters.
 *
 * MARKETS. This page is NIFTY; the unified /backtest page runs the SAME loop on
 * BANKNIFTY, SENSEX and NIFTY futures through `backtestPage` (exported below):
 * the market's spot candles (intraday AND the daily pivot series), lot, strike
 * grid, exchange charges (BSE for SENSEX) and, for NIFTY_FUT, futures pricing
 * come from services/backtestMarket.js; the market's pair settings
 * (config/pairs.js: own key, else NIFTY's, else the default) are mapped onto the
 * RSI_PIVOT_ST_* keys the engine reads, for that run only (utils/scopedEnv.js).
 * A pair's charges use Fyers, its paper broker. With market NIFTY nothing
 * changes. MCX and SAIL stay "coming soon": backtestMarket has no MCX spot
 * series or rule expiry, and SAIL is not one of its backtest markets yet.
 */

const express = require("express");
const router  = express.Router();
const rsiPivotStrategy = require("../strategies/rsi_pivot_st");
const { fetchCandlesCachedBT: fetchCandles } = require("../services/backtestEngine");
const { fyersErrText } = require("../utils/fyersErr");
const { faviconLink } = require("../utils/sharedNav");
const { getCharges } = require("../utils/charges");
const { renderBacktestResults, computeBacktestStats, backtestTradesHandler } = require("../utils/backtestUI");
const { saveResult } = require("../utils/resultStore");
const backtestJobs = require("../utils/backtestJobManager");
const instrumentConfig = require("../config/instrument");
const tradeGuards = require("../utils/tradeGuards");

// Futures stop on the long-equivalent futures "premium" (entry, price and peak
// all in index points): tradeGuards.futuresStopLevel with best move = peak − entry.
// `g` = the run's guards (RSI_PIVOT_ST's own Common Rules on a NIFTY run).
function _futStopLvl(entry, peak, g = tradeGuards) { return g.futuresStopLevel("CE", entry, peak - entry); }
function _futStopMsg(entry, px, peak, g = tradeGuards) {
  const lvl = _futStopLvl(entry, peak, g);
  if (lvl == null || px > lvl) return null;
  return g.premiumStopSpotReason(Math.round((lvl - entry) * 100) / 100, peak - entry);
}
const backtestCosts = require("../config/backtestCosts");
const backtestMarket = require("../services/backtestMarket");

const ACCENT = "#c2410c";
const ENDPOINT = "/rsi-pivot-st-backtest";
const RESULT_KEY = "RSI_PIVOT_ST_BACKTEST";
const SPOT_SYMBOL = "NSE:NIFTY50-INDEX";

function _utcSecToIstMins(unixSec) { return Math.floor((unixSec + 19800) / 60) % 1440; }
function _resMin() { return rsiPivotStrategy.getConfig().resolutionMins; }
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

/** `from` shifted back by `days`, as YYYY-MM-DD. Used to pad the daily series. */
function _shiftDate(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * @param {object} [mkt] a backtestMarket.context(): the market's lot, strike
 *        grid, exchange and futures flag. Omitted = NIFTY, exactly as before
 *        markets existed.
 */
async function runRsiPivotStBacktest(intraday, daily, mkt) {
  const empty = {
    trades: [], days: 0, skipped: [],
    gateStats: { noPivots: 0, crossNoRsi: 0, rsiNoCross: 0, noSuperTrend: 0, setups: 0 },
  };
  if (!intraday || !intraday.length) return empty;

  const M    = mkt || backtestMarket.context("NIFTY");
  const HOME = M.key === "NIFTY";
  // NIFTY run: RSI_PIVOT_ST's own Common Rules (when its toggle is on); another market: the common set.
  const tradeGuards = require("../utils/tradeGuards").forStrategy(HOME ? "RSI_PIVOT_ST" : null);
  const cfg = rsiPivotStrategy.getConfig();
  // Another market's strike grid (100 on SENSEX / BANKNIFTY); NIFTY keeps 50.
  if (!HOME && M.strikeStep > 0) cfg.strikeStep = M.strikeStep;
  // FUTURES MODE — index points are rupees 1:1: no delta, no theta, and the
  // "premium" the sim carries IS the spot level (see instrumentMode.js). NIFTY
  // follows the global instrument mode as it always did; another market is
  // futures only as NIFTY_FUT.
  const IS_FUT       = HOME ? instrumentConfig.INSTRUMENT === "NIFTY_FUTURES" : M.isFutures === true;
  const DELTA        = IS_FUT ? 1.0 : parseFloat(process.env.BACKTEST_DELTA || "0.55");
  const THETA_DAY    = IS_FUT ? 0   : parseFloat(process.env.BACKTEST_THETA_DAY || "8");
  const LOT_SIZE     = HOME ? instrumentConfig.getLotQty(undefined, undefined, "RSI_PIVOT_ST") : M.lotQty;
  // Charges as the paper engine books them: NIFTY Zerodha, a pair Fyers on its exchange.
  const CHARGE_OPTS  = HOME ? { broker: "zerodha" } : { broker: "fyers", exchange: M.exchange };
  const SEED_PREMIUM = backtestCosts.seedPremium();
  // In futures the entry "premium" is the entry SPOT — seeded per trade below.
  const SLIPPAGE_PTS = backtestCosts.slippagePts();
  const RES          = cfg.resolutionMins;
  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES), secs.
  // Paper measures it from the exit's clock time — every exit is a tick INSIDE
  // bar k, even one filled near its close — and tests it at the entry fill
  // (a bar's CLOSE). Here both ends sit one bar earlier: the wait runs from the
  // exit bar's OPEN and is tested against the signal bar's OPEN, so N=2 refuses
  // the k+1 close and allows the k+2 close, exactly as paper.
  const REENTRY_COOLDOWN_SECS = tradeGuards.reentryCooldownMs(RES) / 1000;
  // Paper's session auto-stop (TRADE_STOP_TIME, NSE / BSE for every market here):
  // it closes an open trade and ends the day, so no bar closing after it is walked.
  const STOP_MIN = rsiPivotStrategy._parseHHMM(process.env.TRADE_STOP_TIME || "15:30", 15 * 60 + 30);
  // Another market's <PAIR>_EXPIRY_DAY_ONLY (paper: rt.expiryDayOnly() at /start,
  // checked against THAT market's expiry calendar). NIFTY has no expiry-day rule.
  const _pairRt = HOME ? null : require("../utils/pairRuntime").forStrategy("rsiPivotSt", M.key);
  const EXPIRY_ONLY = !!(_pairRt && _pairRt.expiryDayOnly());

  const sorted = intraday.slice().sort((a, b) => a.time - b.time);
  const dailySorted = Array.isArray(daily) ? daily.slice().sort((a, b) => a.time - b.time) : [];

  // Group by IST day. Each session is evaluated against its OWN bars only: RSI
  // and SuperTrend are seeded from the day's own history exactly as the paper
  // route does after its preload, and the pivots come from the previous DAILY
  // bar rather than from yesterday's intraday tail.
  const dayKeys = [];
  const byDay = new Map();
  for (let i = 0; i < sorted.length; i++) {
    const k = rsiPivotStrategy._istDayOf(sorted[i].time);
    if (!byDay.has(k)) { byDay.set(k, []); dayKeys.push(k); }
    byDay.get(k).push(sorted[i]);
  }

  const trades = [];
  const skipped = [];
  let days = 0;
  const gateStats = { noPivots: 0, crossNoRsi: 0, rsiNoCross: 0, noSuperTrend: 0, setups: 0 };

  for (const k of dayKeys) {
    // Yield once per session so live ticks/orders sharing this process are not
    // starved while a long backtest runs.
    await new Promise(resolve => setImmediate(resolve));
    // The day's bars up to paper's auto-stop. Truncating the END never changes an
    // earlier bar's RSI / SuperTrend (each call reads bars 0..i only).
    const bars = (byDay.get(k) || []).filter(c => _utcSecToIstMins(c.time) + RES <= STOP_MIN);
    if (!bars || bars.length < 3) continue;
    days++;
    const dayTs = bars[0].time;
    if (EXPIRY_ONLY && !_pairRt.isExpiryDay(Date.parse(`${istDateOf(dayTs)}T09:15:00+05:30`))) {
      skipped.push({ date: istDateOf(dayTs), reason: `not a ${M.label} expiry day — expiry-day-only` });
      continue;
    }

    // The day's levels, from the newest daily bar strictly BEFORE this day. This
    // is the no-lookahead guarantee: the engine is handed the day key and picks
    // its own yesterday, so a run walking through history can never read the
    // session it is currently trading.
    const pivots = rsiPivotStrategy.computePivots(dailySorted, { forDayKey: k });
    if (!pivots) {
      gateStats.noPivots++;
      skipped.push({ date: istDateOf(dayTs), reason: "no previous daily candle — R1/S1 could not be computed" });
      continue;
    }

    let pos = null;
    let sawSetup = false;
    let reentryBlockUntil = 0;   // wait-after-any-exit cooldown (unix secs)
    let closedToday = 0;         // MAX_TRADES_PER_DAY count — this day's closed trades

    /**
     * Simulated premium at a given spot, with theta decay. This is also what the
     * profit lock is measured against — see the header note.
     */
    function premiumAt(exitPx, exitTime) {
      const barsHeld = Math.max(0, (exitTime - pos.entryTime) / 60 / RES);
      const barsPerDay = Math.max(1, Math.round(375 / RES));
      const thetaCost = (THETA_DAY * barsHeld) / barsPerDay;
      const move = pos.side === "CE" ? (exitPx - pos.entrySpot) : (pos.entrySpot - exitPx);
      return Math.max(0.05, pos.optionEntryLtp + move * DELTA - thetaCost / LOT_SIZE);
    }

    function priceAt(exitPx, exitTime) {
      const raw = premiumAt(exitPx, exitTime);
      const exitPrem = Math.max(0.05, raw - 2 * SLIPPAGE_PTS);   // buy high + sell low
      const charges = getCharges(Object.assign({}, CHARGE_OPTS, { isFutures: IS_FUT, entryPremium: pos.optionEntryLtp, exitPremium: exitPrem, qty: LOT_SIZE }));
      return {
        pnl: parseFloat(((exitPrem - pos.optionEntryLtp) * LOT_SIZE - charges).toFixed(2)),
        exitPrem: parseFloat(exitPrem.toFixed(2)),
        held: Math.round((exitTime - pos.entryTime) / 60 / RES),
      };
    }

    function close(exitPx, exitTime, reason) {
      // From the exit BAR's open (`exitTime` is that open on every call here).
      if (REENTRY_COOLDOWN_SECS > 0) reentryBlockUntil = exitTime + REENTRY_COOLDOWN_SECS;
      // MAX_TRADES_PER_DAY — paper (reentryCooldownUntil(…, MODE)) blocks every new
      // entry for the rest of the IST day once N trades have closed.
      if (tradeGuards.dayCapReached(++closedToday)) reentryBlockUntil = Infinity;
      const p = priceAt(exitPx, exitTime);
      trades.push({
        side: pos.side,
        entry: entryTsStr(pos.entryTime), exit: entryTsStr(exitTime),
        entryTs: pos.entryTime, exitTs: exitTime,
        ePrice: pos.entrySpot, xPrice: parseFloat(exitPx.toFixed(2)),
        sl: null, target: null,
        rsi: pos.rsi, pp: pos.pp, r1: pos.r1, s1: pos.s1,
        crossedLevel: pos.crossedLevel, pivotFrom: pos.pivotFrom,
        strike: pos.strike, strikeMode: pos.strikeMode,
        peakPremium: parseFloat(pos.peakPremium.toFixed(2)),
        pnl: p.pnl, reason, entryReason: pos.entryReason,
        strength: "STRONG",
        eOpt: pos.optionEntryLtp, xOpt: p.exitPrem, held: p.held,
      });
      pos = null;
    }

    /**
     * The global profit lock on one bar, walked open → adverse → favourable →
     * close. Options only — paper skips it in futures mode, where the "premium"
     * is the spot itself.
     */
    function lockExit(c) {
      // Futures: paper skips the profit lock but runs the common stop in index
      // points. The "premium" here IS the futures price (DELTA 1, no theta), so
      // the same walk applies with that stop alone.
      const lockAt  = IS_FUT ? (e, px, pk) => _futStopMsg(e, px, pk, tradeGuards) : tradeGuards.checkProfitLock;
      const levelAt = IS_FUT ? (e, pk) => _futStopLvl(e, pk, tradeGuards) : tradeGuards.exitLevelLtp;
      const isCE = pos.side === "CE";
      const entry = pos.optionEntryLtp;
      const pOpen = premiumAt(c.open, c.time);
      if (pOpen > pos.peakPremium) pos.peakPremium = pOpen;
      let msg = lockAt(entry, pOpen, pos.peakPremium);
      if (msg) { close(c.open, c.time, `${msg} (bar opened through it — filled at the open)`); return; }
      msg = lockAt(entry, premiumAt(isCE ? c.low : c.high, c.time), pos.peakPremium);
      if (msg) {
        // Fill at the spot that produces the locked floor, never better than the open.
        const floor = levelAt(entry, pos.peakPremium);
        const raw = pos.entrySpot + (isCE ? 1 : -1) * ((floor - entry) / DELTA);
        close(isCE ? Math.min(c.open, raw) : Math.max(c.open, raw), c.time, msg);
        return;
      }
      const pFav = premiumAt(isCE ? c.high : c.low, c.time);
      if (pFav > pos.peakPremium) pos.peakPremium = pFav;
      msg = lockAt(entry, premiumAt(c.close, c.time), pos.peakPremium);
      if (msg) close(c.close, c.time, `${msg} (armed and given back inside the bar — filled at the close)`);
    }

    for (let i = 0; i < bars.length; i++) {
      const c = bars[i];
      const istMin = _utcSecToIstMins(c.time);

      // ── Manage an open position on THIS bar — the profit lock only. ────────
      if (pos) lockExit(c);

      // ── Look for a new entry on this bar's close. ──────────────────────────
      if (!pos) {
        const closeMins = istMin + RES;
        if (closeMins > cfg.entryEndMin) continue;
        const sig = rsiPivotStrategy.getSignal(bars.slice(0, i + 1), { cfg, pivots, silent: true });

        if (sig.signal === "NONE") {
          // Attribute the near-misses so a zero-trade run can be explained.
          const why = String(sig.skipReason || "");
          if (/not above|not below/.test(why)) gateStats.crossNoRsi++;
          else if (/no fresh cross/.test(why)) gateStats.rsiNoCross++;
          else if (/SuperTrend/.test(why)) gateStats.noSuperTrend++;
          continue;
        }
        if (!sig.side) continue;

        gateStats.setups++;
        sawSetup = true;
        // Wait-after-any-exit cooldown: paper's simulateBuy rejects both sides.
        if (c.time < reentryBlockUntil) continue;

        const entryPrem = IS_FUT ? sig.entrySpot : SEED_PREMIUM;
        pos = {
          side: sig.side,
          entryTime: c.time,
          entrySpot: sig.entrySpot,          // the bar's CLOSE — same as paper
          optionEntryLtp: entryPrem,
          peakPremium: entryPrem,
          rsi: sig.rsi, pp: sig.pp, r1: sig.r1, s1: sig.s1,
          crossedLevel: sig.crossedLevel,
          pivotFrom: pivots.from,
          strike: sig.strike, strikeMode: sig.strikeMode,
          entryReason: sig.reason,
        };
      }
    }

    if (pos) {
      const last = bars[bars.length - 1];
      close(last.close, last.time, "Session end (last candle of the day)");
    }
    if (!sawSetup) {
      skipped.push({ date: istDateOf(dayTs), reason: `no RSI+pivot cross all session (R1 ${pivots.r1}, S1 ${pivots.s1})` });
    }
  }

  return { trades, days, skipped, gateStats };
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

/**
 * The results-page options for one finished run: this page and the unified
 * /backtest page render the same view. `meta.market` is the run's market key
 * (absent on a NIFTY run).
 */
function _resultsView(from, to, trades, stats, meta) {
  const inf = (x) => x === Infinity ? "∞" : x;
  const cfg = rsiPivotStrategy.getConfig();
  const M   = backtestMarket.context(meta.market || "NIFTY");
  const HOME = M.key === "NIFTY";
  const IS_FUT = HOME ? instrumentConfig.INSTRUMENT === "NIFTY_FUTURES" : M.isFutures === true;
  const gs = meta.gateStats || { noPivots: 0, crossNoRsi: 0, rsiNoCross: 0, noSuperTrend: 0, setups: 0 };
  return {
    mode: "RSI_PIVOT_ST",
    accent: ACCENT,
    strategyName: rsiPivotStrategy.NAME,
    endpoint: ENDPOINT,
    from, to,
    summary: stats,
    trades,
    activePage: "rsiPivotStBacktest",
    strategyId: "rsiPivotSt",
    extraTradeColumns: [
      { key: "rsi", label: "RSI" },
      { key: "crossedLevel", label: "Level" },
      { key: "strike", label: "Strike" },
      { key: "held", label: "Held" },
    ],
    extraStats: [
      { label: "Profit Factor", value: inf(stats.profitFactor) },
      { label: "Expectancy /trade", value: `₹${stats.expectancy}` },
      { label: "Max Drawdown", value: `₹${stats.maxDrawdown}` },
      { label: "Sessions scanned", value: meta.days },
      { label: "Setups taken", value: gs.setups },
      { label: "Skipped — no pivot levels", value: gs.noPivots },
      { label: "Skipped — crossed, RSI failed", value: gs.crossNoRsi },
      { label: "Skipped — RSI ok, no fresh cross", value: gs.rsiNoCross },
      { label: "Skipped — SuperTrend disagreed", value: gs.noSuperTrend },
      { label: "Trade frequency", value: meta.days ? `${((trades.length / meta.days) * 100).toFixed(1)}% of sessions` : "—" },
    ],
    notes: `${HOME ? "" : `<b>MARKET: ${escHtml(M.label)}</b> — ${escHtml(M.spotSymbol)} candles, lot ${M.lotQty}, ${escHtml(M.exchange)} charges (Fyers)${M.isFutures ? "" : `, strikes every ${M.strikeStep}pt`}. `}${IS_FUT ? "FUTURES MODE — P&L is index points × lot with futures charges, no δ/θ and no profit lock (it is defined on option premium); a PE is a SHORT. " : ""}<b>Chart:</b> ${HOME ? "NIFTY 50 INDEX" : escHtml(M.spotSymbol)} ${cfg.resolutionMins}-min for every decision, plus a DAILY series (padded a week before the range) for the pivots. <b>Levels:</b> Standard/floor pivots from the PREVIOUS day's high/low/close — PP=(H+L+C)/3, R1=2·PP−L, S1=2·PP−H. They are fixed for the whole session and the engine picks each day's own yesterday, so no run can read the session it is trading. <b>Setup:</b> CE = RSI(${cfg.rsiPeriod}) &gt; ${cfg.rsiCeMin} AND a candle that CROSSES and CLOSES above R1 (the previous close must have been at or below it — a bar already above R1 is not a cross); PE = RSI &lt; ${cfg.rsiPeMax} AND a cross-and-close below S1${cfg.pivotBufferPts ? `, with a ${cfg.pivotBufferPts}pt buffer` : ""}. <b>Strike:</b> ${cfg.strikeMode} at ${cfg.strikePct}% of spot, rounded to the nearest ${HOME ? 50 : M.strikeStep}. <b>SuperTrend filter:</b> SuperTrend(${cfg.stPeriod},${cfg.stMultiplier}) must agree with the trade on <b>${cfg.stSides}</b> (<code>RSI_PIVOT_ST_ST_SIDES</code>) — bullish for a CE, bearish for a PE. <b>Exit:</b> the global profit lock is the ONLY automatic exit — there is no stop loss, trail, target or day-loss limit; a trade still open at the day's last candle is closed there. Each bar is walked open → adverse extreme → favourable extreme → close. There is no historical option chain, so premium is δ+θ simulated (BACKTEST_DELTA ${process.env.BACKTEST_DELTA || "0.55"}, θ ₹${process.env.BACKTEST_THETA_DAY || "8"}/day) seeded at ₹${backtestCosts.seedPremium()}, and the lock is measured against that simulated number rather than a real quote, PLUS ${backtestCosts.slippagePts()}pt slippage EACH way. Treat ₹ as directional, not exact. <b>This strategy has NEVER traded live or on paper, and no threshold in it has been fitted or validated.</b>`,
  };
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
  const M = backtestMarket.context(p.market || "NIFTY");
  const home = M.key === "NIFTY";
  const SPOT = home ? SPOT_SYMBOL : M.spotSymbol;
  try {
    console.log(`🔍 RSI_PIVOT_ST Backtest job ${id}: ${from} → ${to}${home ? "" : ` on ${M.key}`}`);
    backtestJobs.updateProgress(id, { phase: `Fetching ${_resMin()}-min ${home ? "NIFTY" : M.shortLabel} candles…`, pct: 20 });

    let intraday = [];
    try {
      intraday = await fetchCandles(SPOT, String(_resMin()), from, to);
    } catch (err) {
      backtestJobs.failJob(id, `Fyers refused the intraday request for ${from} → ${to}: ${fyersErrText(err).slice(0, 300)}`);
      return;
    }
    if (!Array.isArray(intraday) || intraday.length < 50) {
      backtestJobs.failJob(id, (!intraday || !intraday.length)
        ? `Fyers returned no historical candles for ${from} → ${to}. Most often the Fyers session needs re-login — an expired token returns no data (NOT an auth error). Log in to Fyers again, then retry.`
        : `Only ${intraday.length} candle(s) for ${from} → ${to} — widen the range.`);
      return;
    }

    // The DAILY series for the pivots, padded back a week so the first
    // session in the range still has a yesterday to compute R1/S1 from.
    backtestJobs.updateProgress(id, { phase: "Fetching daily candles for the pivot levels…", pct: 45 });
    let daily = [];
    try {
      daily = await fetchCandles(SPOT, "D", _shiftDate(from, -10), to);
    } catch (err) {
      backtestJobs.failJob(id, `Intraday candles fetched, but the DAILY series (needed for R1/S1) was refused: ${fyersErrText(err).slice(0, 300)}`);
      return;
    }
    if (!Array.isArray(daily) || daily.length < 2) {
      backtestJobs.failJob(id, `No usable daily candles for ${_shiftDate(from, -10)} → ${to}. Standard pivots are computed from the PREVIOUS day's high/low/close, so without a daily series this strategy cannot produce a single trade.`);
      return;
    }

    backtestJobs.updateProgress(id, { phase: `Running RSI Pivot ST backtest (${intraday.length.toLocaleString()} candles, ${daily.length} daily bars)…`, pct: 75 });
    const result = await runRsiPivotStBacktest(intraday, daily, M);
    const stats = computeBacktestStats(result.trades);
    stats.optionSim = home ? true : !M.isFutures;
    stats.delta = parseFloat(process.env.BACKTEST_DELTA || "0.55");
    stats.thetaPerDay = parseFloat(process.env.BACKTEST_THETA_DAY || "8");
    if (!home && M.isFutures) stats.isFutures = true;   // ₹ (index pts × lot − charges), not raw pts

    // The legacy last-run slot (/all-backtest) is NIFTY's; other markets are
    // kept by the /backtest page's own saved runs.
    if (home) {
      try { saveResult(RESULT_KEY, { summary: stats, params: { from, to, resolution: String(_resMin()) } }); }
      catch (e) { console.warn("[rsi-pivot-st-backtest] saveResult failed:", e.message); }
    }

    const meta = { days: result.days, skipped: result.skipped, gateStats: result.gateStats };
    if (!home) meta.market = M.key;
    backtestJobs.completeJob(id, { trades: result.trades, stats, from, to, meta });
    console.log(`✅ RSI_PIVOT_ST Backtest job ${id} complete — ${result.trades.length} trades over ${result.days} sessions`);
  } catch (err) {
    console.error("[rsi-pivot-st-backtest] job error:", err);
    backtestJobs.failJob(id, err.message);
  }
}

router.get("/", async (req, res) => {
  let { from, to } = req.query;
  if (!from || !to) {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    return res.redirect(`${ENDPOINT}?from=${_shiftDate(today, -90)}&to=${today}`);
  }

  const jobId = req.query.jobId;
  if (!jobId) {
    const activeJob = backtestJobs.getActiveJob();
    if (activeJob) return res.send(backtestJobs.buildQueuePage(ENDPOINT, "RSI Pivot ST Backtest"));
    const { id } = backtestJobs.createJob("rsi_pivot_st");
    _runJob(id, { from, to });
    return res.send(backtestJobs.buildProgressPage(id, ENDPOINT, "RSI Pivot ST Backtest"));
  }

  const job = backtestJobs.getJob(jobId);
  if (!job) return res.redirect(ENDPOINT);
  if (job.status === "running") return res.send(backtestJobs.buildProgressPage(jobId, ENDPOINT, "RSI Pivot ST Backtest"));
  if (job.status === "error")   return res.status(500).send(renderErrorPage(job.error, from, to));
  const { trades, stats, meta } = job.result;
  return _renderResults(res, from, to, trades, stats, meta || { days: 0, skipped: [], gateStats: {} });
});

function _errLightAttr() {
  return require("../utils/theme").resolveTheme() === "light" ? ' data-theme="light"' : "";
}

function renderErrorPage(msg, from, to) {
  return `<!DOCTYPE html><html${_errLightAttr()}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>RSI Pivot ST Backtest — error</title>${faviconLink()}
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
  markets: ["NIFTY", "BANKNIFTY", "SENSEX", "NIFTY_FUT"],
  resolution: null,
  run: (id, p) => _runJob(id, { from: p.from, to: p.to, market: p.market }),
  view: (r, p) => _resultsView(r.from || p.from, r.to || p.to, r.trades, r.stats, r.meta || { days: 0, skipped: [], gateStats: {} }),
};
