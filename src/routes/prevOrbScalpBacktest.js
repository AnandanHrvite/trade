/**
 * PREV ORB SCALP BACKTEST — /prev-orb-scalp-backtest
 * ─────────────────────────────────────────────────────────────────────────────
 * Date-range backtest on 3-minute NIFTY 50 INDEX spot candles. The setup (09:15
 * 15-min candle vs yesterday's high/low) and the first-break entry come from the
 * SAME engine the paper route uses (src/strategies/prev_orb_scalp.js). This file
 * only walks bars and re-implements paper's exit (the global profit lock) on bar
 * data.
 *
 *   for each closed bar (only until the day's question is settled):
 *     getSignal(yesterday + today up to this bar)  → BUY_CE / BUY_PE / NONE
 *   fill: the NEXT bar's OPEN (paper fills on the first tick after the close)
 *   exit: the global profit lock on the simulated premium, walked per bar
 *         open → adverse extreme → favourable extreme → close; else the day's
 *         last bar (paper's session teardown).
 *
 * PROFIT LOCK (tradeGuards.checkProfitLock) is the ONLY automatic exit, as in
 * paper — no stop, target, trail or early square-off. The peak only rises on
 * the open and the favourable leg, so a bar never locks a gain it had not yet
 * printed; a floor crossed on the adverse leg fills at the floor's spot level,
 * never better than the open.
 *
 * PERFORMANCE: each getSignal call is handed only yesterday + today (≤ ~250
 * bars), and evaluation stops for the day as soon as the setup is dead, spent
 * or traded — a 90-day run is a few thousand cheap calls.
 *
 * There is NO historical option chain: premium is δ+θ simulated with a
 * slippage haircut each way. Treat ₹ as DIRECTIONAL, not exact.
 *
 * MARKETS. This page is NIFTY; the unified /backtest page runs the SAME loop on
 * BANKNIFTY, SENSEX and NIFTY futures through `backtestPage` (exported below):
 * the market's spot candles, lot, exchange charges (BSE for SENSEX) and, for
 * NIFTY_FUT, futures pricing come from services/backtestMarket.js; the market's
 * pair settings (config/pairs.js: own key, else NIFTY's, else the default) are
 * mapped onto the PREV_ORB_SCALP_* keys the engine reads, for that run only
 * (utils/scopedEnv.js). With market NIFTY nothing changes. MCX is not offered
 * (the setup needs the 09:15 index open) and SAIL stays "coming soon".
 */

const express = require("express");
const router  = express.Router();
const strat = require("../strategies/prev_orb_scalp");
const { fetchCandlesCachedBT } = require("../services/backtestEngine");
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
function _futStopLvl(entry, peak, g) { return g.futuresStopLevel("CE", entry, peak - entry); }
function _futStopMsg(entry, px, peak, g) {
  const lvl = _futStopLvl(entry, peak, g);
  if (lvl == null || px > lvl) return null;
  return g.premiumStopSpotReason(Math.round((lvl - entry) * 100) / 100, peak - entry);
}
const backtestCosts = require("../config/backtestCosts");
const backtestMarket = require("../services/backtestMarket");

const ACCENT = "#e879f9";
const ENDPOINT = "/prev-orb-scalp-backtest";
const RESULT_KEY = "PREV_ORB_SCALP_BACKTEST";
const LOG = "[PREV-ORB-SCALP-BACKTEST]";
const SPOT_SYMBOL = "NSE:NIFTY50-INDEX";

function istDateOf(unixSec) {
  const d = new Date((unixSec + 19800) * 1000);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
}
function istHHMMSS(unixSec) {
  const d = new Date((unixSec + 19800) * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
}
function entryTsStr(unixSec) { return `${istDateOf(unixSec)}, ${istHHMMSS(unixSec)}`; }
function escHtml(x) {
  return String(x == null ? "" : x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function _r2(x) { return Math.round(x * 100) / 100; }

/** Calendar days prepended so the first requested day has a "yesterday". */
function _warmupDays() {
  const v = parseInt(process.env.PREV_ORB_SCALP_WARMUP_DAYS, 10);
  return Number.isFinite(v) && v >= 2 && v <= 30 ? v : 7;
}
function shiftDateStr(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
function warmupRange(from, to) {
  return { fetchFrom: shiftDateStr(from, _warmupDays()), fetchTo: to, warmupDays: _warmupDays() };
}

// ── The backtest ─────────────────────────────────────────────────────────────
/**
 * @param {Array}  intraday  PREV_ORB_SCALP_RESOLUTION-minute NIFTY spot candles,
 *                           ascending, INCLUDING the warm-up runway.
 * @param {string} rangeFrom "YYYY-MM-DD" IST — the first day a trade may open.
 * @param {object} [opts]    { cfg, lock: { enabled, armPct, floorPct } } — test hooks;
 *                           { market } a backtestMarket.context(): the market's lot,
 *                           exchange and futures flag. Omitted = NIFTY, exactly as
 *                           before markets existed.
 */
async function runPrevOrbScalpBacktest(intraday, rangeFrom, opts) {
  const o = opts || {};
  const funnel = {
    days: 0, noPrevDay: 0, incomplete: 0, insideRange: 0, peDays: 0, ceDays: 0,
    noBreak: 0, spentLate: 0, breaks: 0, entries: 0,
  };
  const empty = { trades: [], days: 0, skipped: [], funnel, exitReasons: {}, candleSizes: [] };
  if (!Array.isArray(intraday) || !intraday.length) return empty;

  const cfg = o.cfg || strat.getConfig();
  const M = o.market || backtestMarket.context("NIFTY");
  const HOME = M.key === "NIFTY";
  // This run's guards: PREV_ORB_SCALP's own Common Rules on NIFTY, the common set elsewhere.
  const tradeGuards = require("../utils/tradeGuards").forStrategy(HOME ? "PREV_ORB_SCALP" : null);
  // NIFTY: the global instrument switch, as always; another market: its own kind.
  const IS_FUT       = HOME ? instrumentConfig.INSTRUMENT === "NIFTY_FUTURES" : M.isFutures === true;
  const DELTA        = IS_FUT ? 1.0 : parseFloat(process.env.BACKTEST_DELTA || "0.55");
  const THETA_DAY    = IS_FUT ? 0   : parseFloat(process.env.BACKTEST_THETA_DAY || "8");
  const LOT_SIZE     = HOME ? instrumentConfig.getLotQty(undefined, undefined, "PREV_ORB_SCALP") : M.lotQty;
  // NIFTY keeps its Zerodha book; another market's pair trades on the Fyers book.
  const BROKER       = HOME ? "zerodha" : "fyers";
  const EXCHANGE     = M.exchange;
  const SEED_PREMIUM = backtestCosts.seedPremium();
  const SLIPPAGE_PTS = backtestCosts.slippagePts();
  const RES          = cfg.resolutionMins;
  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES), unix secs.
  // A lock exit inside the bar is measured from the exit bar's open, one at the
  // bar's close from its close. Can only bite if a second
  // entry per day is ever allowed — today the first break settles the day.
  const _REENTRY_COOLDOWN_SECS = tradeGuards.reentryCooldownMs(RES) / 1000;
  // Paper's session auto-stop (TRADE_STOP_TIME, NSE / BSE for every market here):
  // it closes an open trade and ends the day, so no bar closing after it is walked.
  const STOP_MIN = strat._parseHHMM(process.env.TRADE_STOP_TIME || "15:30", 15 * 60 + 30);
  // Another market's <PAIR>_EXPIRY_DAY_ONLY (paper: rt.expiryDayOnly() at /start,
  // checked against THAT market's expiry calendar). NIFTY has no expiry-day rule.
  const _pairRt = HOME ? null : require("../utils/pairRuntime").forStrategy("prevOrbScalp", M.key);
  const EXPIRY_ONLY = !!(_pairRt && _pairRt.expiryDayOnly());
  const lock = o.lock || {
    enabled: tradeGuards.PROFIT_LOCK_ENABLED,
    armPct: tradeGuards.PROFIT_LOCK_ARM_PCT,
    floorPct: tradeGuards.PROFIT_LOCK_FLOOR_PCT,
    trailPct: tradeGuards.PROFIT_LOCK_TRAIL_PCT,
  };
  // checkProfitLock options — an undefined key falls back to the live default.
  const lockOpts = { enabled: !!lock.enabled, armPct: lock.armPct, floorPct: lock.floorPct, trailPct: lock.trailPct };

  const sorted = intraday.filter(c => c && typeof c.time === "number").sort((a, b) => a.time - b.time);

  // Day buckets with global indices, so each call can be handed yesterday+today.
  const dayKeys = [];
  const byDay = new Map();
  for (let i = 0; i < sorted.length; i++) {
    const k = strat._istDayOf(sorted[i].time);
    if (!byDay.has(k)) { byDay.set(k, []); dayKeys.push(k); }
    byDay.get(k).push(i);
  }

  const trades = [];
  const skipped = [];
  const exitReasons = {};
  const candleSizes = [];

  for (let d = 0; d < dayKeys.length; d++) {
    // Yield once per session so live ticks/orders sharing this process are not
    // starved while a long backtest runs.
    await new Promise(resolve => setImmediate(resolve));
    const k = dayKeys[d];
    const idxs = byDay.get(k);
    const dayTs = sorted[idxs[0]].time;
    const dayStr = strat._istDateStr(dayTs);
    if (rangeFrom && dayStr < rangeFrom) continue;
    funnel.days++;
    if (EXPIRY_ONLY && !_pairRt.isExpiryDay(Date.parse(`${dayStr}T09:15:00+05:30`))) {
      skipped.push({ date: istDateOf(dayTs), reason: `not a ${M.label} expiry day — expiry-day-only` });
      continue;
    }

    // The window starts at the previous day that has bars (the engine picks
    // "yesterday" as the latest earlier day present, same as paper).
    const winStart = d > 0 ? byDay.get(dayKeys[d - 1])[0] : idxs[0];

    let pos = null;
    let pending = null;
    let settled = false;      // the day's entry question is answered — stop calling getSignal
    let dayTrades = 0;
    let dayBreak = false;
    let daySpent = false;
    let dayNote = null;
    let reentryBlockUntil = 0;   // wait-after-any-exit cooldown, reset per day like paper's /start
    let closedToday = 0;         // MAX_TRADES_PER_DAY count — this day's closed trades
    // The day's bars up to paper's auto-stop (yesterday's levels still read the full day).
    const sess = idxs.filter(gi => strat._utcSecToIstMins(sorted[gi].time) + RES <= STOP_MIN);

    const barsPerDay = Math.max(1, Math.round(375 / RES));
    function premAt(spotPx, t) {
      const barsHeld = Math.max(0, (t - pos.entryTime) / 60 / RES);
      const thetaCost = (THETA_DAY * barsHeld) / barsPerDay;
      const move = pos.side === "CE" ? (spotPx - pos.entrySpot) : (pos.entrySpot - spotPx);
      return Math.max(0.05, pos.optionEntryLtp + move * DELTA - thetaCost / LOT_SIZE);
    }
    function close(exitPx, exitTime, reason, code, atBarClose) {
      const raw = premAt(exitPx, exitTime);
      const exitPrem = Math.max(0.05, raw - 2 * SLIPPAGE_PTS);
      const charges = getCharges({ broker: BROKER, isFutures: IS_FUT, exchange: EXCHANGE, entryPremium: pos.optionEntryLtp, exitPremium: exitPrem, qty: LOT_SIZE });
      const pnl = _r2((exitPrem - pos.optionEntryLtp) * LOT_SIZE - charges);
      exitReasons[code] = (exitReasons[code] || 0) + 1;
      trades.push({
        side: pos.side,
        entry: entryTsStr(pos.entryTime), exit: entryTsStr(exitTime),
        entryTs: pos.entryTime, exitTs: exitTime,
        ePrice: pos.entrySpot, xPrice: _r2(exitPx),
        sl: null, target: null,
        candleSize: pos.candleSize,
        prevHigh: pos.prevHigh, prevLow: pos.prevLow, orClose: pos.orClose,
        peakPremium: _r2(pos.peakPrem),
        exitCode: code,
        pnl, reason, entryReason: pos.entryReason,
        strength: "STRONG",
        eOpt: pos.optionEntryLtp, xOpt: _r2(exitPrem),
        held: Math.round(Math.max(0, (exitTime - pos.entryTime) / 60 / RES)),
      });
      pos = null;
      if (_REENTRY_COOLDOWN_SECS > 0) reentryBlockUntil = exitTime + (atBarClose ? RES * 60 : 0) + _REENTRY_COOLDOWN_SECS;
      // MAX_TRADES_PER_DAY — paper (reentryCooldownUntil(…, MODE)) blocks every new
      // entry for the rest of the IST day once N trades have closed.
      if (tradeGuards.dayCapReached(++closedToday)) reentryBlockUntil = Infinity;
    }

    /** The global profit lock on one bar — options only (futures mirror spot). */
    function lockExit(c) {
      // Futures: paper skips the profit lock but runs the common stop in index
      // points. The "premium" here IS the futures price (DELTA 1, no theta), so
      // the same walk applies with that stop alone.
      const lockAt  = IS_FUT ? (e, px, pk) => _futStopMsg(e, px, pk, tradeGuards) : tradeGuards.checkProfitLock;
      const levelAt = IS_FUT ? (e, pk) => _futStopLvl(e, pk, tradeGuards) : tradeGuards.exitLevelLtp;
      const isCE = pos.side === "CE";
      const entry = pos.optionEntryLtp;
      const pOpen = premAt(c.open, c.time);
      if (pOpen > pos.peakPrem) pos.peakPrem = pOpen;
      let msg = lockAt(entry, pOpen, pos.peakPrem, lockOpts);
      if (msg) { close(c.open, c.time, `${msg} (bar opened through it — filled at the open)`, "PROFIT_LOCK"); return; }
      msg = lockAt(entry, premAt(isCE ? c.low : c.high, c.time), pos.peakPrem, lockOpts);
      if (msg) {
        const floor = levelAt(entry, pos.peakPrem, lockOpts);
        const raw = pos.entrySpot + (isCE ? 1 : -1) * (floor - entry) / DELTA;
        close(isCE ? Math.min(c.open, raw) : Math.max(c.open, raw), c.time, msg, "PROFIT_LOCK");
        return;
      }
      const pFav = premAt(isCE ? c.high : c.low, c.time);
      if (pFav > pos.peakPrem) pos.peakPrem = pFav;
      msg = lockAt(entry, premAt(c.close, c.time), pos.peakPrem, lockOpts);
      if (msg) close(c.close, c.time, `${msg} (armed and given back inside the bar — filled at the close)`, "PROFIT_LOCK", true);
    }

    for (let j = 0; j < sess.length; j++) {
      const gi = sess[j];
      const c = sorted[gi];

      // ── 1. Fill a pending entry at THIS bar's open. ─────────────────────────
      if (pending && !pos) {
        const sig = pending;
        pending = null;
        // Wait-after-exit / day cap: paper's _retryPendingEntry drops a blocked setup.
        if (c.time < reentryBlockUntil) continue;
        if (typeof c.open === "number" && Number.isFinite(c.open)) {
          pos = {
            side: sig.side, entryTime: c.time, entrySpot: _r2(c.open),
            optionEntryLtp: IS_FUT ? _r2(c.open) : SEED_PREMIUM,
            candleSize: sig.candleSize, peakPrem: null,
            prevHigh: sig.prevHigh, prevLow: sig.prevLow, orClose: sig.orClose,
            signalBarTime: sig.signalBarTime, entryReason: sig.reason,
          };
          pos.peakPrem = pos.optionEntryLtp;
          dayTrades++; funnel.entries++;
        }
      }

      // ── 2. Manage an open position on this bar — the profit lock only. ──────
      if (pos) lockExit(c);

      // ── 3. The entry question, on this bar's close. ─────────────────────────
      if (!pos && !pending && !settled) {
        const sig = strat.getSignal(sorted.slice(winStart, gi + 1), { cfg, silent: true });
        if (sig.signal !== "NONE" && sig.side) {
          // Wait-after-any-exit cooldown: paper refuses the entry and queues no retry.
          if (c.time < reentryBlockUntil) continue;
          funnel.breaks++;
          dayBreak = true;
          candleSizes.push(sig.candleSize);
          if (j === sess.length - 1) dayNote = "break on the day's last bar — nothing to fill on";
          else pending = sig;
          // Only the FIRST break can ever trade, so the day is settled here.
          settled = true;
          continue;
        }
        if (sig.warmup) {
          if (/incomplete/.test(sig.skipReason)) funnel.incomplete++; else funnel.noPrevDay++;
          dayNote = sig.skipReason; settled = true;
        } else if (sig.dayDead) {
          if (/inside yesterday's range/.test(sig.skipReason)) funnel.insideRange++; else funnel.incomplete++;
          dayNote = sig.skipReason; settled = true;
        } else if (sig.spent) {
          funnel.spentLate++;
          daySpent = true;
          dayNote = sig.skipReason; settled = true;
        }
        if (sig.setupSide && !dayNote) dayNote = sig.skipReason;
      }
    }

    // A position still open at the last bar is closed there — the backtest's
    // stand-in for paper's session teardown.
    if (pos) {
      const last = sorted[sess[sess.length - 1]];
      close(last.close, last.time, "Session end (last candle of the day)", "SESSION_END", true);
    }

    // Side tally from the engine's own levels for this day.
    const lv = strat.dayLevels(sorted.slice(winStart, idxs[idxs.length - 1] + 1), { cfg });
    const side = strat.setupSide(lv);
    if (side === "PE") funnel.peDays++;
    else if (side === "CE") funnel.ceDays++;
    if (side && !dayBreak && !daySpent) funnel.noBreak++;

    if (!dayTrades) skipped.push({ date: istDateOf(dayTs), reason: dayNote || "no setup" });
  }

  return { trades, days: funnel.days, skipped, funnel, exitReasons, candleSizes };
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

router.get("/result", (req, res) => {
  const job = req.query.jobId ? backtestJobs.getJob(req.query.jobId) : null;
  if (!job) return res.status(404).json({ error: "not_found" });
  if (job.status !== "done") return res.json({ status: job.status, error: job.error || null });
  const { trades, stats, from, to, meta } = job.result;
  return res.json({ status: "done", from, to, stats, meta, trades });
});

const MOBILE_CSS = `<style>
@media(max-width:640px){
  html,body{max-width:100%;overflow-x:hidden;}
  .main-content{padding-left:10px;padding-right:10px;}
  table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch;white-space:nowrap;}
  a,button,select,input{min-height:44px;}
  body{padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right);}
}
</style>`;

function _median(a) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : _r2((s[m - 1] + s[m]) / 2);
}

/**
 * The results-page options for one finished run: this page and the unified
 * /backtest page render the same view. `meta.market` is the run's market key
 * (absent on a NIFTY run).
 */
function _resultsView(from, to, trades, stats, meta) {
  const inf = (x) => x === Infinity ? "∞" : x;
  const cfg = strat.getConfig();
  const M   = backtestMarket.context(meta.market || "NIFTY");
  const home = M.key === "NIFTY";
  const f = meta.funnel || {};
  const xr = meta.exitReasons || {};
  const exitMix = Object.keys(xr).length ? Object.entries(xr).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ") : "—";
  const sizes = meta.candleSizes || [];

  return {
    mode: "PREV_ORB_SCALP",
    accent: ACCENT,
    strategyName: strat.NAME,
    endpoint: ENDPOINT,
    from, to,
    summary: stats,
    trades,
    activePage: "prevOrbScalpBacktest",
    strategyId: "prevOrbScalp",
    extraTradeColumns: [
      { key: "prevHigh", label: "Yday H" },
      { key: "prevLow", label: "Yday L" },
      { key: "orClose", label: "09:15 C" },
      { key: "candleSize", label: "Candle pt" },
      { key: "exitCode", label: "Exit" },
      { key: "held", label: "Held" },
    ],
    extraStats: [
      { label: "Profit Factor", value: inf(stats.profitFactor) },
      { label: "Expectancy /trade", value: `₹${stats.expectancy}` },
      { label: "Max Drawdown", value: `₹${stats.maxDrawdown}` },
      { label: "Sessions scanned", value: meta.days },
      { label: "PE days / CE days", value: `${f.peDays || 0} / ${f.ceDays || 0}` },
      { label: "Inside yesterday's range", value: f.insideRange || 0 },
      { label: "Setup, no break", value: f.noBreak || 0 },
      { label: "Breaks → entries", value: `${f.breaks || 0} → ${f.entries || 0}` },
      { label: "Median break-candle size", value: sizes.length ? `${_median(sizes)}pt` : "—" },
      { label: "Exit mix", value: exitMix },
      { label: "Trade frequency", value: meta.days ? `${((trades.length / meta.days) * 100).toFixed(1)}% of sessions` : "—" },
    ],
    notes: `${home ? "" : `<b>MARKET: ${escHtml(M.label)}</b> — ${escHtml(M.spotSymbol)} candles, lot ${M.lotQty}, ${escHtml(M.exchange)} charges${M.isFutures ? "; FUTURES — P&L is index points × lot with futures charges, no δ/θ and no profit lock (the common stop in index points instead); a PE is a SHORT" : ""}. `}<b>Chart:</b> ${home ? "NIFTY 50" : escHtml(M.label)} INDEX spot (<code>${escHtml(home ? SPOT_SYMBOL : M.spotSymbol)}</code>) ${cfg.resolutionMins}-min. The ${strat._fmtMins(cfg.sessionStartMin)} ${cfg.orMins}-min candle is built from those bars. <b>Setup:</b> it closes below yesterday's LOW → PE day, above yesterday's HIGH → CE day. <b>Entry:</b> the FIRST ${cfg.resolutionMins}-min close beyond that candle's low/high, filled at the NEXT bar's open (paper fills on the first tick after the close), until ${strat._fmtMins(cfg.entryEndMin)}. <b>Exit:</b> the global profit lock (${lockText(tradeGuards.forStrategy(home ? "PREV_ORB_SCALP" : null))}) is the ONLY automatic exit — no stop, target, trail or early square-off — simulated on the δ premium, each bar walked open → adverse → favourable → close; a trade still open at the day's last candle is closed there. Warm-up: ${escHtml(String(meta.warmupDays))} calendar day(s) fetched before ${escHtml(from)} so day one has a yesterday. Premium is δ+θ simulated (BACKTEST_DELTA ${escHtml(process.env.BACKTEST_DELTA || "0.55")}) seeded at ₹${escHtml(backtestCosts.seedPremium())} with ${escHtml(backtestCosts.slippagePts())}pt slippage each way — treat ₹ as directional. <b>Never traded live or on paper; nothing here is validated.</b>`,
  };
}

function _renderResults(res, from, to, trades, stats, meta) {
  const html = renderBacktestResults(_resultsView(from, to, trades, stats, meta));
  res.send(html.replace("</body>", `${MOBILE_CSS}</body>`));
}

function lockText(g) {
  return g.PROFIT_LOCK_ENABLED ? `arm +${g.PROFIT_LOCK_ARM_PCT}% / floor +${g.PROFIT_LOCK_FLOOR_PCT}%` : "OFF";
}

/**
 * One run, start to finish, on job `id` — fetch, simulate, save, then
 * completeJob / failJob. This page and the unified /backtest page both call it.
 */
async function _runJob(id, p) {
  const { from, to } = p;
  const M = backtestMarket.context(p.market || "NIFTY");
  const home = M.key === "NIFTY";
  // The candles the run reads: NIFTY 50 as always, else the market's own spot
  // (NIFTY_FUT signals off the NIFTY index, priced as the future).
  const SPOT = home ? SPOT_SYMBOL : M.spotSymbol;
  try {
    const cfg = strat.getConfig();
    const { fetchFrom, fetchTo, warmupDays } = warmupRange(from, to);
    backtestJobs.updateProgress(id, { phase: `Fetching ${SPOT} ${cfg.resolutionMins}-min candles (${fetchFrom} → ${fetchTo})…`, pct: 10 });
    let intraday;
    try {
      intraday = await fetchCandlesCachedBT(SPOT, String(cfg.resolutionMins), fetchFrom, fetchTo, false,
        (p) => backtestJobs.updateProgress(id, { phase: p && p.phase ? p.phase : `Fetching ${SPOT}…`, pct: Math.min(65, 10 + Math.round((p && p.pct ? p.pct : 0) * 0.55)) }));
    } catch (err) {
      const msg = fyersErrText(err);
      backtestJobs.failJob(id, `Fyers refused the ${SPOT} history request for ${fetchFrom} → ${fetchTo}: ${msg.slice(0, 200)}. "Could not authenticate the user" means the Fyers session needs re-login.`);
      return;
    }
    intraday = Array.isArray(intraday) ? intraday : [];
    if (!intraday.length) {
      backtestJobs.failJob(id, `Fyers returned no historical candles for ${SPOT} ${fetchFrom} → ${fetchTo}. Most often the Fyers session needs re-login — an expired token returns no data rather than an auth error.`);
      return;
    }
    backtestJobs.updateProgress(id, { phase: `Running Prev ORB Scalp backtest (${intraday.length.toLocaleString()} candles)…`, pct: 75 });
    const result = await runPrevOrbScalpBacktest(intraday, from, home ? undefined : { market: M });
    const stats = computeBacktestStats(result.trades);
    stats.optionSim = home ? true : !M.isFutures;
    stats.delta = parseFloat(process.env.BACKTEST_DELTA || "0.55");
    stats.thetaPerDay = parseFloat(process.env.BACKTEST_THETA_DAY || "8");
    if (!home && M.isFutures) stats.isFutures = true;   // ₹ (index pts × lot − charges), not raw pts
    // The legacy last-run slot (/all-backtest) is NIFTY's; other markets are
    // kept by the /backtest page's own saved runs.
    if (home) {
      try { saveResult(RESULT_KEY, { summary: stats, params: { from, to, resolution: String(cfg.resolutionMins) } }); }
      catch (e) { console.warn(`${LOG} saveResult failed: ${e.message}`); }
    }
    const fn = result.funnel;
    console.log(`${LOG} ${from}→${to}${home ? "" : ` on ${M.key}`}: ${fn.days} days | PE ${fn.peDays} / CE ${fn.ceDays} / inside ${fn.insideRange} | breaks ${fn.breaks} → entries ${fn.entries} | exits ${JSON.stringify(result.exitReasons)}`);
    backtestJobs.completeJob(id, {
      trades: result.trades, stats, from, to,
      meta: Object.assign({ days: result.days, skipped: result.skipped, funnel: result.funnel, exitReasons: result.exitReasons, candleSizes: result.candleSizes, warmupDays, fetchFrom, candles: intraday.length },
        home ? {} : { market: M.key }),
    });
  } catch (err) {
    console.error(`${LOG} job error:`, err);
    backtestJobs.failJob(id, err.message);
  }
}

router.get("/", async (req, res) => {
  let { from, to } = req.query;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!from || !to || !dateRe.test(from) || !dateRe.test(to)) {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    return res.redirect(`${ENDPOINT}?from=${shiftDateStr(today, 90)}&to=${today}`);
  }

  const jobId = req.query.jobId;
  if (!jobId) {
    if (backtestJobs.getActiveJob()) return res.send(backtestJobs.buildQueuePage(ENDPOINT, "Prev ORB Scalp Backtest"));
    const { id } = backtestJobs.createJob("prev_orb_scalp");
    _runJob(id, { from, to });
    return res.send(backtestJobs.buildProgressPage(id, ENDPOINT, "Prev ORB Scalp Backtest"));
  }

  const job = backtestJobs.getJob(jobId);
  if (!job) return res.redirect(ENDPOINT);
  if (job.status === "running") return res.send(backtestJobs.buildProgressPage(jobId, ENDPOINT, "Prev ORB Scalp Backtest"));
  if (job.status === "error")   return res.status(500).send(renderErrorPage(job.error, from, to));
  const { trades, stats, meta } = job.result;
  return _renderResults(res, from, to, trades, stats, meta || { days: 0, funnel: {}, exitReasons: {}, warmupDays: _warmupDays() });
});

function renderErrorPage(msg, from, to) {
  const light = require("../utils/theme").resolveTheme() === "light" ? ' data-theme="light"' : "";
  return `<!DOCTYPE html><html${light}><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>${faviconLink()}<title>Prev ORB Scalp — Backtest Error</title>
<style>body{font-family:'IBM Plex Mono',monospace;background:#060810;color:#a0b8d8;padding:40px;text-align:center;}
h2{color:#ef4444;margin-bottom:12px;}p{margin-bottom:18px;word-break:break-word;}
a{color:${ACCENT};text-decoration:none;border:0.5px solid #0e1428;padding:8px 14px;border-radius:6px;display:inline-flex;min-height:44px;align-items:center;}
:root[data-theme="light"] body{background:#f4f6f9;color:#334155;}
@media(max-width:768px){body{padding:24px 14px;}}</style>
</head><body><h2>Prev ORB Scalp Backtest Failed</h2><p>${escHtml(msg)}</p><p><b>${escHtml(from || "")}</b> → <b>${escHtml(to || "")}</b></p><a href="${ENDPOINT}">← Back</a></body></html>`;
}

module.exports = router;
// The unified /backtest page's hook (see services/backtestPage.js).
module.exports.backtestPage = {
  markets: ["NIFTY", "BANKNIFTY", "SENSEX", "NIFTY_FUT"],
  resolution: null,
  run: (id, p) => _runJob(id, { from: p.from, to: p.to, market: p.market }),
  view: (r, p) => _resultsView(r.from || p.from, r.to || p.to, r.trades, r.stats, r.meta || { days: 0, funnel: {}, exitReasons: {}, warmupDays: _warmupDays() }),
};
module.exports.runPrevOrbScalpBacktest = runPrevOrbScalpBacktest;
module.exports.warmupRange = warmupRange;
module.exports.shiftDateStr = shiftDateStr;
