/**
 * EARLYBIRD BACKTEST — /early-bird-backtest
 * ─────────────────────────────────────────────────────────────────────────────
 * Date-range backtest of the EarlyBird strategy over a stock universe. Every
 * entry rule — the signal-candle shape test, the NIFTY direction filter, the 2%
 * gap rule, the entry level and the trigger test — comes from
 * src/strategies/early_bird.js. The ONLY exit is the global profit lock
 * (tradeGuards.checkProfitLock), applied per bar to the price the P&L is made
 * of (see _lockExitOnBar); anything still open at the end of the day's bars is
 * closed on the last candle, mirroring paper's session teardown.
 *
 * ── WHAT IS BEING SIMULATED ─────────────────────────────────────────────────
 * CASH EQUITY intraday on F&O stocks. There is no strike, no expiry, no option
 * premium and no ITM step anywhere on this page. NIFTY is fetched, but NIFTY is
 * never traded — its 09:15 candle only decides whether the day is a LONG day or
 * a SHORT day. A SHORT here is a real intraday short sale in the cash segment.
 * Flat EARLYBIRD_QTY (default 100) shares per stock, up to
 * EARLYBIRD_MAX_CONCURRENT (default 5) names open at once.
 *
 * ── ONE SIMULATED DAY ───────────────────────────────────────────────────────
 *   1. NIFTY's 09:15 15-minute candle + every universe symbol's 09:15 candle
 *      and its PREVIOUS DAY'S DAILY CLOSE (the gap rule needs it).
 *   2. earlyBird.buildDayPlan(...) → tradeable / not, plus the whole funnel.
 *      A day the plan refuses is recorded with plan.reason and nothing else
 *      happens — no second-guessing, no partial trading of a rejected day.
 *   3. The plan's candidates are ALREADY sorted tightest-candle-first by the
 *      engine; the first maxConcurrent of them are taken as pending orders.
 *   4. Every 15-minute bar from EARLYBIRD_ENTRY_START onward is walked per
 *      candidate: isEntryTriggeredOnBar() to fill, the profit lock to exit.
 *   5. computePnl(side, entry, exit, qty), then slippage, then charges.
 *
 * ── FILL SEMANTICS (identical to Paper/Live by construction) ────────────────
 * The entry is a PENDING STOP ORDER at a frozen level. A bar whose high reaches
 * a LONG entry (or whose low reaches a SHORT entry) fills AT THE LEVEL — never
 * at the bar's high/low, which would hand the backtest a price the market never
 * offered. Entries are gated on the bar's CLOSE time (bar start + resolution),
 * so no entry is taken on a bar that closes after EARLYBIRD_ENTRY_END.
 *
 * ── PROFIT LOCK ORDERING INSIDE ONE BAR ─────────────────────────────────────
 * The floor is set by the best price seen on EARLIER bars. Each bar first tests
 * its open (a gap through the floor fills at the open) and its adverse extreme
 * (fills at the floor) against that floor; only then is the bar's favourable
 * extreme allowed to raise the peak, after which the bar's close is tested
 * against the raised floor. A bar's own high is never assumed to have printed
 * before its own low. The entry bar skips the open/adverse test — its open
 * printed before the fill.
 *
 * ── SETUPS THAT NEVER TRIGGERED ─────────────────────────────────────────────
 * A confirmed, taken setup whose pending order was never touched all session is
 * NOT a trade and NOT a loss — but it IS the statistic that decides whether this
 * strategy is worth running. It is counted per day and in the headline stats,
 * and it is never folded into the trade list to make the win rate look better.
 *
 * ── COSTS ───────────────────────────────────────────────────────────────────
 * SLIPPAGE: EARLYBIRD_BT_SLIPPAGE_PTS, default 0.05, applied BOTH ways (worse
 * entry, worse exit). This is RUPEES ON A STOCK PRICE, not NIFTY points — 5
 * paise per side on a liquid F&O cash name is one tick, which is the honest
 * floor for a marketable stop order. It is deliberately a floor, not a claim:
 * raise it to test whether the edge survives a wider touch.
 *
 * CHARGES — READ THIS, IT IS A KNOWN GAP. src/utils/charges.js has exactly TWO
 * paths, options and futures (`isFutures`), and NO cash-equity-intraday path.
 * Equity intraday differs on both the pieces that matter: STT is 0.025% on the
 * sell side (vs 0.15% of options premium) and the NSE equity transaction charge
 * is ~0.00297% of turnover (vs 0.03553% of options premium turnover). Rather
 * than silently billing option rates against ₹-lakh equity turnover — which
 * would overstate costs by an order of magnitude and make any result meaningless
 * — this file computes equity-intraday charges LOCALLY, from EARLYBIRD_CHG_*
 * env keys, and says so in the results notes. That is the one piece of arithmetic
 * in here that is not strategy logic; it is a cost model, not a trading rule.
 * If charges.js ever grows an `isEquityIntraday` path, delete _equityCharges()
 * and call it instead.
 *
 * ── PERFORMANCE ─────────────────────────────────────────────────────────────
 * A wide range over ~220 F&O names is a lot of history calls. So:
 *   • each symbol's intraday series is fetched ONCE for the WHOLE range, never
 *     per day, and the same for its daily series (the prevClose source);
 *   • everything is disk-cached under ~/trading-data/early_bird_bt_cache/,
 *     keyed by symbol+resolution+range, mirroring swingScanner's approach;
 *   • fetches are bounded by EARLYBIRD_BT_CONCURRENCY (default 4, the same
 *     limit swingScanner uses) and paced under Fyers' per-second/per-minute
 *     history caps by EARLYBIRD_BT_RPS / EARLYBIRD_BT_RPM;
 *   • it runs as a background JOB with progress polling — the repo's existing
 *     pattern (backtestJobManager), because a 220-symbol fetch would time out a
 *     request/response page long before it finished.
 * The default range is 1 MONTH. A multi-year run over the full F&O universe is
 * supported but slow on a cold cache, and the form says so.
 *
 * ── NO BROKER TOKEN NEEDED ──────────────────────────────────────────────────
 * History only. But an EXPIRED Fyers token returns no_data — ZERO candles — not
 * an auth error, so "0 candles" is reported as "Fyers token likely expired"
 * rather than as a valid empty backtest.
 *
 * ── DELIBERATELY ABSENT ─────────────────────────────────────────────────────
 * No VIX gate, no OI, no ADX, no RSI, no volume filter, no moving average, no
 * stop, no target, no trailing stop, no breakeven, no partials, no time exit,
 * no re-entry. The global profit lock is the only exit.
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use strict";

const fs   = require("fs");
const path = require("path");
const os   = require("os");

const express = require("express");
const router  = express.Router();
const { engineResultView, registerTradesRun, backtestTradesHandler, tradesPagerClientJS } = require("../utils/backtestUI");

const earlyBird = require("../strategies/early_bird");
const fyers     = require("../config/fyers");
const universe  = require("../utils/stockUniverse");
const { fyersErrText } = require("../utils/fyersErr");
const { faviconLink, buildSidebar, sidebarCSS, modalCSS, modalJS,
        clearCacheButtonHTML, clearCacheJS, settingsButtonHTML } = require("../utils/sharedNav");
const { saveResult } = require("../utils/resultStore");
const { aiExportButton, aiExportScriptTag } = require("../utils/backtestAiExport");
const backtestJobs = require("../utils/backtestJobManager");
const instrumentConfig = require("../config/instrument");
const { getCharges } = require("../utils/charges");
const tradeGuards = require("../utils/tradeGuards");
const backtestMarket = require("../services/backtestMarket");

const ACCENT     = "#22d3ee";
const ENDPOINT   = "/early-bird-backtest";
const RESULT_KEY = "EARLY_BIRD_BACKTEST";
const LOG        = "[EARLYBIRD-BT]";
const NIFTY_SYMBOL = "NSE:NIFTY50-INDEX";

const CACHE_DIR = path.join(os.homedir(), "trading-data", "early_bird_bt_cache");

const IST_OFFSET_SEC = 19800;
const MKT_OPEN_MIN   = 9 * 60 + 15;
const MKT_CLOSE_MIN  = 15 * 60 + 30;

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers. Numeric guards are always the full
// `typeof x === "number" && Number.isFinite(x)` — a bare truthiness test would
// let 0 and NaN through into a price comparison.
// ─────────────────────────────────────────────────────────────────────────────
function _num(x) { return typeof x === "number" && Number.isFinite(x); }
function _r2(x)  { return Math.round(x * 100) / 100; }

function escHtml(x) {
  return String(x == null ? "" : x)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function istMinutes(unixSec) { return Math.floor((unixSec + IST_OFFSET_SEC) / 60) % 1440; }
// TRADE_STOP_TIME in IST minutes — paper's scheduleAutoStop (MCX is not backtestable).
function _stopMin() {
  const [h, m] = String(process.env.TRADE_STOP_TIME || "15:30").split(":").map(Number);
  const v = h * 60 + (isNaN(m) ? 0 : m);
  return Number.isFinite(v) ? v : MKT_CLOSE_MIN;
}
function istDayKey(unixSec)  { return Math.floor((unixSec + IST_OFFSET_SEC) / 86400); }

function istDateStr(unixSec) {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function istDMY(unixSec) {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
}
function istHHMMSS(unixSec) {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
}
function stampStr(unixSec) { return `${istDMY(unixSec)}, ${istHHMMSS(unixSec)}`; }

function todayIST() { return istDateStr(Math.floor(Date.now() / 1000)); }

/** "YYYY-MM-DD" shifted by `days` calendar days (negative = backwards). */
function shiftDateStr(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─────────────────────────────────────────────────────────────────────────────
// Backtest-only knobs. Read live from process.env on every call — the Settings
// page writes process.env at runtime, and a cached copy would run the backtest
// with numbers the UI is no longer showing.
// ─────────────────────────────────────────────────────────────────────────────

/** Rupees of slippage applied EACH way. Stock price, not NIFTY points. */
function slippagePts() {
  const v = parseFloat(process.env.EARLYBIRD_BT_SLIPPAGE_PTS);
  return Number.isFinite(v) && v >= 0 ? v : 0.05;
}

/** Concurrent history fetches. Same ceiling swingScanner uses. */
function concurrency() {
  const v = parseInt(process.env.EARLYBIRD_BT_CONCURRENCY, 10);
  return Number.isFinite(v) && v >= 1 && v <= 16 ? v : 4;
}

/** Fyers meters history per app on two windows; both are honoured below. */
function rateLimits() {
  // Spelled out, not looked up via a computed key: docs/ENV.md is generated by
  // scanning for literal process.env reads and a computed lookup ships invisible.
  const rps = parseInt(process.env.EARLYBIRD_BT_RPS || "8",   10);
  const rpm = parseInt(process.env.EARLYBIRD_BT_RPM || "180", 10);
  return {
    rps: Number.isFinite(rps) && rps >= 1 ? Math.min(rps, 50)   : 8,
    rpm: Number.isFinite(rpm) && rpm >= 1 ? Math.min(rpm, 2000) : 180,
  };
}

/**
 * Memory ceiling for one run, in symbol-days (symbols × trading days).
 *
 * 60000 symbol-days is ~186 MB of candles — about ONE YEAR of the full ~220-name
 * FNO universe, or ~5 years of NIFTY50. The process gets a 620 MB heap and
 * shares it with any live/paper session, so this deliberately spends only about
 * a fifth of the budget on raw candles: peak RSS is higher than the candle
 * arrays alone (trade records, per-day rows, and GC headroom on top), and the
 * point of the ceiling is that a backtest must never be the thing that restarts
 * the bot.
 */
/**
 * OPTION-LEG SIMULATION MODEL.
 *
 * The option leg's entry trigger is a NIFTY SPOT level, so its entry needs no
 * premium data; the spot walk is identical to the stock walk. The P&L — and the
 * profit lock, which is applied to that same modelled premium — use exactly the
 * delta/theta model backtestEngine.js has used for EMA_RSI_ST / BB_RSI / PA /
 * EMA9VWAP since it was written (entry premium estimated at ₹200, the same
 * estimate the charges use; futures use the index level itself):
 *
 *   premiumMovePts = spotMovePts × DELTA
 *   thetaDecayPts  = (THETA_PER_DAY / candlesPerDay) × candlesHeld
 *   pnl            = (premiumMovePts − thetaDecayPts) × qty − charges
 *
 * It reads the SAME env keys as every other backtest (BACKTEST_OPTION_SIM /
 * BACKTEST_DELTA / BACKTEST_THETA_DAY), so tuning one tunes them all and no new
 * key is introduced. With the sim off, P&L falls back to raw spot points × qty.
 *
 * This is a model, not a replay of real premiums — it cannot capture an IV
 * crush or a strike-specific skew, and it is labelled as a simulation on the
 * page. The alternative (reporting NO TRADE for the whole mode) told the user
 * nothing at all.
 */
function optionSimCfg() {
  // FUTURES MODE — index points are rupees 1:1: δ=1, no theta. The premium sim
  // still runs so the code path is shared, it just becomes an identity.
  const isFut = instrumentConfig.INSTRUMENT === "NIFTY_FUTURES";
  if (isFut) return { on: true, isFutures: true, delta: 1.0, thetaPerDay: 0 };
  return _optionModel();
}

/** The delta / theta premium model (BACKTEST_OPTION_SIM / _DELTA / _THETA_DAY). */
function _optionModel() {
  const on    = process.env.BACKTEST_OPTION_SIM !== "false";   // on by default
  const delta = parseFloat(process.env.BACKTEST_DELTA    || "0.55");
  const theta = parseFloat(process.env.BACKTEST_THETA_DAY || "10");
  return {
    on,
    isFutures: false,
    delta: Number.isFinite(delta) && delta > 0 ? delta : 0.55,
    thetaPerDay: Number.isFinite(theta) && theta >= 0 ? theta : 10,
  };
}

/** Contracts per option trade — mirrors earlyBirdPaper's _optionQty exactly. */
function optionQty(cfg) {
  const lots = (cfg && cfg.optionLots) || earlyBird.getConfig().optionLots;
  const base = instrumentConfig.getLotQty(undefined, undefined, "EARLYBIRD");
  return Math.max(1, lots * base);
}

// ── MARKETS ─────────────────────────────────────────────────────────────────
// The unified /backtest page also runs this backtest on BANKNIFTY, SENSEX and
// NIFTY futures (backtestPage.markets below). There, exactly as on that
// market's paper pair, ONLY the index option leg runs (the stock leg is NIFTY-50
// cash equity): the opening candle is that market's own index, the lot is its
// own, a futures market trades the month future at the index level (δ 1, no
// theta), and charges are that exchange's on the Fyers schedule. The market's
// pair settings arrive mapped onto the EARLYBIRD_* keys (services/backtestPage).
// A NIFTY run never touches any of this.

/** A backtestMarket context for another market, or null for NIFTY / none. */
function _pairMarket(m) {
  if (!m) return null;
  const M = typeof m === "string" ? backtestMarket.context(m) : m;
  return M && M.key !== "NIFTY" ? M : null;
}

/** The engine config for a run: NIFTY's getConfig(), else the option leg only on M's index. */
function _btCfg(M) {
  const cfg = earlyBird.getConfig();
  if (!M) return cfg;
  cfg.tradeMode  = "option";
  cfg.indexLabel = M.shortLabel;
  return cfg;
}

/**
 * The option-leg price model on another market: optionSimCfg's delta / theta
 * model for options (NIFTY's own instrument setting never turns them into
 * futures), δ 1 / no theta for a futures market; plus its exchange and label.
 */
function _pairOptionSimCfg(M) {
  const tag = { exchange: M.exchange, label: M.shortLabel };
  if (M.isFutures) return Object.assign({ on: true, isFutures: !!M.isFutures, delta: 1.0, thetaPerDay: 0 }, tag);
  return Object.assign(_optionModel(), tag);
}

/**
 * Book one option trade. The SPOT move is what the strategy actually decided on;
 * the premium move is modelled from it. Slippage is already in entryFill/exitFill
 * (both applied in the adverse direction by the caller, as on the stock leg).
 */
function _bookOptionTrade(pos, exitFill, exitType, exitReason, exitTime, heldBars,
                          os, qty, OPT, cfg, dayStr) {
  const spotPts = _r2(earlyBird.computePnl(pos.side, pos.entryFill, exitFill, 1));

  let gross, charges, pnlMode;
  if (OPT.on) {
    // Premium points, not spot points. A bought PE gains as spot falls, which is
    // exactly what computePnl already encodes in spotPts for a SHORT.
    const candlesPerDay  = Math.max(1, Math.round(390 / cfg.resolutionMins));
    const premiumMovePts = spotPts * OPT.delta;
    const thetaPts       = _r2((OPT.thetaPerDay / candlesPerDay) * heldBars);
    const netPremiumPts  = _r2(premiumMovePts - thetaPts);
    gross = _r2(netPremiumPts * qty);
    // Charges need a premium level to bill against. The real entry premium is
    // unknown (no premium history), so estimate an ATM premium and move it by
    // the modelled amount — the same approach backtestEngine.js takes.
    // Futures bill against the real index level (it IS the traded price); options
    // have no premium history, so an ATM estimate is moved by the modelled amount.
    const estEntry = OPT.isFutures ? pos.entryFill : 200;
    const estExit  = OPT.isFutures ? exitFill      : Math.max(0.05, _r2(estEntry + netPremiumPts));
    charges = OPT.exchange
      ? _r2(getCharges({ isFutures: !!OPT.isFutures, exchange: OPT.exchange, entryPremium: estEntry, exitPremium: estExit, qty, broker: "fyers" }))
      : _r2(getCharges({ isFutures: !!OPT.isFutures, entryPremium: estEntry, exitPremium: estExit, qty, broker: "fyers" }));
    pnlMode = OPT.isFutures
      ? `futures (spot ${spotPts}pt, 1:1) × ${qty}`
      : `opt_sim (spot ${spotPts}pt × δ${OPT.delta} = ${_r2(premiumMovePts)}pt − θ${thetaPts}pt) × ${qty}`;
  } else {
    gross   = _r2(spotPts * qty);
    charges = OPT.exchange
      ? _r2(getCharges({ isFutures: false, exchange: OPT.exchange, entryPremium: 200, exitPremium: 200, qty, broker: "fyers" }))
      : _r2(getCharges({ isFutures: false, entryPremium: 200, exitPremium: 200, qty, broker: "fyers" }));
    pnlMode = `raw spot points × ${qty} (BACKTEST_OPTION_SIM=false)`;
  }
  const net = _r2(gross - charges);

  console.log(`${LOG} ${dayStr} ${istHHMMSS(exitTime)} EXIT  OPTION ${os.optionSide} @ spot ` +
    `${_r2(exitFill)} → ${exitType} | ${exitReason} | ${pnlMode} | gross ₹${gross} − charges ₹${charges} = ₹${net}`);

  return {
    symbol: `${OPT.label || "NIFTY"} ${os.optionSide}`,
    isOption: true,
    side: pos.side,
    entry: stampStr(pos.entryTime),
    exit:  stampStr(exitTime),
    entryTs: pos.entryTime,
    exitTs:  exitTime,
    ePrice: pos.entryFill,
    xPrice: _r2(exitFill),
    entryLevel: pos.entryLevel,
    rangePts: os.rangePts,
    gapPct: null,
    prevClose: null,
    qty,
    exitType,
    reason: exitReason,
    entryReason: os.reason,
    grossPnl: gross,
    charges,
    pnl: net,
    held: heldBars,
    spotPts,
    pnlMode,
    strength: "STRONG",
  };
}

function maxSymbolDays() {
  const v = parseInt(process.env.EARLYBIRD_BT_MAX_SYMBOL_DAYS, 10);
  return Number.isFinite(v) && v >= 100 ? v : 60000;
}

/** Days a cache file survives. */
function cacheRetainDays() {
  const v = parseInt(process.env.EARLYBIRD_BT_CACHE_DAYS, 10);
  return Number.isFinite(v) && v >= 1 ? v : 30;
}

// ─────────────────────────────────────────────────────────────────────────────
// Charges — EQUITY INTRADAY. See the header: charges.js has no equity path, so
// this is computed here from its own env keys rather than billing option rates.
// This is a cost model, not a trading rule.
// ─────────────────────────────────────────────────────────────────────────────
function _chgEnv(raw, def) {
  const v = parseFloat(raw);
  return Number.isFinite(v) && v >= 0 ? v : def;
}

/**
 * @param {number} entry  fill price (already slipped)
 * @param {number} exit   exit price (already slipped)
 * @param {number} qty    shares
 * @returns {{ stt:number, exchangeTxn:number, sebi:number, gst:number, stampDuty:number, brokerage:number, total:number }}
 */
function _equityCharges(entry, exit, qty) {
  const sttPct     = _chgEnv(process.env.EARLYBIRD_CHG_STT_PCT,          0.025);   // % of sell-side turnover
  const exchPct    = _chgEnv(process.env.EARLYBIRD_CHG_EXCHANGE_PCT,     0.00297); // % of total turnover (NSE equity)
  const sebiPerCr  = _chgEnv(process.env.EARLYBIRD_CHG_SEBI_PER_CRORE,  10);       // ₹ per crore of turnover
  const gstPct     = _chgEnv(process.env.EARLYBIRD_CHG_GST_PCT,         18);       // % on brokerage + exch + sebi
  const stampPct   = _chgEnv(process.env.EARLYBIRD_CHG_STAMP_PCT,        0.003);   // % of buy-side turnover
  const brokPct    = _chgEnv(process.env.EARLYBIRD_CHG_BROKERAGE_PCT,    0.03);    // % of turnover per leg…
  const brokCap    = _chgEnv(process.env.EARLYBIRD_CHG_BROKERAGE_CAP,   20);       // …capped at ₹ per leg

  if (!_num(entry) || !_num(exit) || !_num(qty)) {
    return { stt: 0, exchangeTxn: 0, sebi: 0, gst: 0, stampDuty: 0, brokerage: 0, total: 0 };
  }

  // Which leg is the SELL depends on direction: a SHORT sells first and buys
  // back. STT and stamp duty are one-sided taxes, so the sides must not be
  // assumed — turnover per leg is what is actually used.
  const buyTurnover  = entry * qty;
  const sellTurnover = exit  * qty;
  const totalTurnover = buyTurnover + sellTurnover;

  const stt         = _r2((sttPct   / 100) * sellTurnover);
  const exchangeTxn = _r2((exchPct  / 100) * totalTurnover);
  const sebi        = _r2((sebiPerCr / 10000000) * totalTurnover);
  const brokerage   = _r2(
    Math.min(brokCap, (brokPct / 100) * buyTurnover) +
    Math.min(brokCap, (brokPct / 100) * sellTurnover)
  );
  const gst         = _r2((gstPct / 100) * (brokerage + exchangeTxn + sebi));
  const stampDuty   = _r2((stampPct / 100) * buyTurnover);
  const total       = _r2(stt + exchangeTxn + sebi + gst + stampDuty + brokerage);

  return { stt, exchangeTxn, sebi, gst, stampDuty, brokerage, total };
}

// ─────────────────────────────────────────────────────────────────────────────
// History fetch — local, rate-limited, chunked, disk-cached.
//
// Local rather than backtestEngine.fetchCandles for the same reason swingScanner
// keeps its own: that one logs a line per chunk per symbol, and console.log here
// is piped to the /logs SSE stream. A 220-symbol × 2-resolution fetch would push
// well over a thousand lines into the live log and bury every running strategy.
// This one logs once per phase, plus failures.
// ─────────────────────────────────────────────────────────────────────────────

// Swappable so an offline test can drive the whole backtest off fixtures with no
// Fyers token. Production never calls the setter.
let _historyFn = (params) => fyers.getHistory(params);
let _historyStubbed = false;
function _setHistoryFn(fn) { _historyFn = fn; _historyStubbed = true; }
function _resetHistoryFn()  { _historyFn = (params) => fyers.getHistory(params); _historyStubbed = false; }

/** Fyers caps one history request by resolution. Mirrors swingScanner. */
function maxDaysForResolution(resolution) {
  if (["D", "W", "M"].includes(String(resolution))) return 366;
  if (["1", "2", "3"].includes(String(resolution))) return 30;
  return 100;
}

const _reqLog = [];
let   _gate   = Promise.resolve();

/**
 * Resolve once one more history call fits inside BOTH the per-second and the
 * per-minute window, having booked its slot. Serialised through `_gate`: workers
 * that each read the log independently all conclude there is room and all fire
 * at once, which is the exact burst this exists to prevent. A rate-limited
 * symbol is indistinguishable from a delisted one in the results, so pacing is
 * correctness here, not politeness.
 */
function acquireSlot() {
  if (_historyStubbed) return Promise.resolve();
  const booked = _gate.then(async () => {
    const { rps, rpm } = rateLimits();
    for (;;) {
      const now = Date.now();
      while (_reqLog.length && now - _reqLog[0] >= 60000) _reqLog.shift();
      let wait = 0;
      if (_reqLog.length >= rps) wait = Math.max(wait, _reqLog[_reqLog.length - rps] + 1000  - now);
      if (_reqLog.length >= rpm) wait = Math.max(wait, _reqLog[_reqLog.length - rpm] + 60000 - now);
      if (wait <= 0) { _reqLog.push(now); return; }
      await sleep(wait);
    }
  });
  // Advance the gate even on failure — otherwise one throw parks every worker
  // queued behind it forever.
  _gate = booked.catch(() => {});
  return booked;
}

function _resetRateLimiter() { _reqLog.length = 0; _gate = Promise.resolve(); }

const RETRYABLE = /(request limit|rate ?limit|too many requests|\b429\b|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up)/i;
function retryDelays() { return _historyStubbed ? [0, 0, 0] : [1200, 3000, 7000]; }

/**
 * One raw history response → candles, empty, or a throw.
 * ORDER MATTERS: an error response carries no `candles` key, so an emptiness
 * check placed first swallows it and reports the symbol as "no data", which
 * reads as "delisted". The failure that actually happens is an expired Fyers
 * token, and it fails EVERY symbol at once.
 */
function parseHistory(res) {
  if (res && res.s === "error") throw new Error(fyersErrText(res));
  if (!res || res.s === "no_data") return [];
  if (!res.candles || !res.candles.length) return [];
  if (res.s !== "ok") throw new Error(fyersErrText(res));
  return res.candles.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));
}

async function fetchChunk(fyersSym, resolution, from, to) {
  const params = {
    symbol: fyersSym, resolution: String(resolution), date_format: "1",
    range_from: from, range_to: to, cont_flag: "1",
  };
  const delays = retryDelays();
  for (let attempt = 0; ; attempt++) {
    await acquireSlot();
    try {
      return parseHistory(await _historyFn(params));
    } catch (err) {
      // On an HTTP failure the SDK rejects with Fyers' raw BODY — a plain
      // object, not an Error — so err.message is undefined and String(err)
      // collapses to "[object Object]". Convert here, where the shape is known.
      const e = err instanceof Error ? err : new Error(fyersErrText(err));
      if (attempt >= delays.length || !RETRYABLE.test(e.message)) throw e;
      await sleep(delays[attempt]);
    }
  }
}

/**
 * Contiguous chunked fetch for ONE symbol over the WHOLE range, deduped and
 * sorted ascending. Intraday output is filtered to the regular session
 * (09:15 ≤ IST < 15:30): the pre-open auction bar is a wild wide-range print and
 * it would be mistaken for the 09:15 signal candle. Daily bars are stamped
 * 00:00 IST and are never filtered.
 */
async function fetchSeries(fyersSym, resolution, fromDate, toDate) {
  const maxDays = maxDaysForResolution(resolution);
  const seen = new Set();
  const out  = [];
  const end  = new Date(Math.min(new Date(toDate).getTime(), new Date(todayIST()).getTime()));
  let cursor = new Date(fromDate);
  while (cursor <= end) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setDate(chunkEnd.getDate() + maxDays - 1);
    if (chunkEnd > end) chunkEnd.setTime(end.getTime());
    const candles = await fetchChunk(
      fyersSym, resolution,
      cursor.toISOString().split("T")[0], chunkEnd.toISOString().split("T")[0],
    );
    for (const c of candles) {
      if (!seen.has(c.time)) { seen.add(c.time); out.push(c); }
    }
    cursor = new Date(chunkEnd);
    cursor.setDate(cursor.getDate() + 1);
  }
  out.sort((a, b) => a.time - b.time);
  const intraday = /^\d+$/.test(String(resolution));
  if (!intraday) return out;
  return out.filter(c => { const m = istMinutes(c.time); return m >= MKT_OPEN_MIN && m < MKT_CLOSE_MIN; });
}

// ── Disk cache ───────────────────────────────────────────────────────────────
// Keyed by symbol + resolution. A cached file serves a request only when it
// COVERS it (cached.from ≤ wanted.from and cached.to ≥ wanted.to), so widening
// the range refetches while narrowing it is free. Unlike the scanner's cache
// there is no market-hours TTL: this page requests a CLOSED historical range, and
// closed history does not change. The only exception is a range whose `to` is
// today — that day is still forming, so those files carry a short TTL.

function ensureCacheDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function cacheFile(fyersSym, resolution) {
  return path.join(CACHE_DIR, `${String(fyersSym).replace(/[:/\\]/g, "_")}_${resolution}.json`);
}

function readCache(fyersSym, resolution, fromDate, toDate) {
  try {
    const p = cacheFile(fyersSym, resolution);
    if (!fs.existsSync(p)) return null;
    const d = JSON.parse(fs.readFileSync(p, "utf-8"));
    if (!d || !Array.isArray(d.candles)) return null;
    if (!d.from || !d.to) return null;
    // Must COVER the wanted window, not merely overlap it.
    if (d.from > fromDate || d.to < toDate) return null;
    // A file whose range reaches today captured a session still in progress.
    if (d.to >= todayIST() && Date.now() - (d.fetchedAt || 0) > 15 * 60000) return null;
    return d.candles;
  } catch (_) { return null; }
}

function writeCache(fyersSym, resolution, fromDate, toDate, candles) {
  try {
    ensureCacheDir();
    const p   = cacheFile(fyersSym, resolution);
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: Date.now(), from: fromDate, to: toDate, candles }));
    fs.renameSync(tmp, p);
  } catch (e) {
    console.warn(`${LOG} cache write failed for ${fyersSym} ${resolution}: ${e.message}`);
  }
}

/** Delete cache files not touched in `days`. Called at job start; never throws. */
function pruneCache(days) {
  try {
    if (!fs.existsSync(CACHE_DIR)) return 0;
    const cutoff = Date.now() - days * 86400000;
    let n = 0;
    for (const f of fs.readdirSync(CACHE_DIR)) {
      const p = path.join(CACHE_DIR, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); n++; } } catch (_) {}
    }
    return n;
  } catch (_) { return 0; }
}

/** Cached whole-range series fetch. ONE call per symbol per resolution per run. */
async function getSeries(fyersSym, resolution, fromDate, toDate) {
  const hit = readCache(fyersSym, resolution, fromDate, toDate);
  if (hit) return { candles: hit, cached: true };
  const bars = await fetchSeries(fyersSym, resolution, fromDate, toDate);
  if (bars.length) writeCache(fyersSym, resolution, fromDate, toDate, bars);
  return { candles: bars, cached: false };
}

/**
 * Run `worker` over `items` with a fixed pool pulling from a shared cursor. A
 * worker that throws records the failure and moves on — one delisted symbol
 * must not end a 220-symbol run.
 */
async function mapLimit(items, limit, worker, onProgress) {
  const results = new Array(items.length);
  let cursor = 0, done = 0;
  async function run() {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      try { results[i] = { ok: true, value: await worker(items[i], i) }; }
      catch (err) { results[i] = { ok: false, error: fyersErrText(err) }; }
      done++;
      if (onProgress) onProgress(done, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// Series → per-day index
//
// Every symbol's whole-range intraday series is grouped ONCE into
// Map<istDayKey, bar[]>, so the day loop is a lookup rather than a scan. Same
// for the daily series: Map<istDayKey, close>, plus the ordered day list needed
// to find "the previous trading day's close" without assuming yesterday traded.
// ─────────────────────────────────────────────────────────────────────────────

function groupIntradayByDay(candles) {
  const byDay = new Map();
  if (!Array.isArray(candles)) return byDay;
  for (const c of candles) {
    if (!c || !_num(c.time)) continue;
    const k = istDayKey(c.time);
    let arr = byDay.get(k);
    if (!arr) { arr = []; byDay.set(k, arr); }
    arr.push(c);
  }
  for (const arr of byDay.values()) arr.sort((a, b) => a.time - b.time);
  return byDay;
}

/**
 * Daily closes as an ascending [dayKey, close] list plus a lookup for
 * "the close of the last daily bar STRICTLY BEFORE this day". Binary search, so
 * a multi-year run does not become quadratic in the number of days.
 */
function buildPrevCloseIndex(dailyCandles) {
  const days = [];
  if (Array.isArray(dailyCandles)) {
    for (const c of dailyCandles) {
      if (!c || !_num(c.time) || !_num(c.close)) continue;
      days.push({ day: istDayKey(c.time), close: c.close });
    }
  }
  days.sort((a, b) => a.day - b.day);
  return {
    /** Close of the newest daily bar strictly before `dayKey`, or null. */
    prevCloseFor(dayKey) {
      let lo = 0, hi = days.length - 1, best = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (days[mid].day < dayKey) { best = days[mid].close; lo = mid + 1; }
        else hi = mid - 1;
      }
      return _num(best) ? best : null;
    },
    count: days.length,
  };
}

// ── The profit lock, on the price the P&L is made of ───────────────────────────
/**
 * Map a raw bar price to the "lock price" — a number that RISES when the trade
 * is winning, which is what tradeGuards.checkProfitLock is defined on — and back.
 *   stock  : the share price; a SHORT is mirrored around its entry fill.
 *   option : the modelled premium, base + spot move × δ − θ (see optionSimCfg);
 *            base is the ₹200 ATM estimate the charges use, or the index level
 *            itself for futures (δ 1, no θ).
 */
function _lockSpace(side, entryFill, opt, cfg) {
  const dir = side === "SHORT" ? -1 : 1;
  if (!opt) {
    return {
      E: entryFill,
      toL: (px) => entryFill + dir * (px - entryFill),
      toPx: (L) => entryFill + dir * (L - entryFill),
    };
  }
  const base  = opt.isFutures ? entryFill : 200;
  const delta = opt.on ? opt.delta : 1;
  const thetaBar = opt.on ? opt.thetaPerDay / Math.max(1, Math.round(390 / cfg.resolutionMins)) : 0;
  return {
    E: base,
    toL: (px, held) => base + dir * (px - entryFill) * delta - thetaBar * held,
    toPx: (L, held) => entryFill + dir * (L - base + thetaBar * held) / delta,
  };
}

/** The lock's live settings, read once per run (the Settings page edits them live). */
function _lockOpts(g) {
  return {
    enabled:  g.PROFIT_LOCK_ENABLED,
    armPct:   g.PROFIT_LOCK_ARM_PCT,
    floorPct: g.PROFIT_LOCK_FLOOR_PCT,
    trailPct: g.PROFIT_LOCK_TRAIL_PCT,
    tiers:    g.PROFIT_LOCK_TRAIL_TIERS,
  };
}

/**
 * One bar of the profit lock. `pos.best` is the best lock price seen so far and
 * is raised here. Returns { price (raw bar units, before slippage), reason,
 * atClose } or null. Ordering: see the header (PROFIT LOCK ORDERING).
 */
function _lockExitOnBar(ls, pos, bar, held, isEntryBar, lock, g) {
  const L = (px) => Math.max(0.05, ls.toL(px, held));
  const fav = pos.side === "SHORT" ? bar.low  : bar.high;
  const adv = pos.side === "SHORT" ? bar.high : bar.low;
  if (!isEntryBar) {
    let msg = g.checkProfitLock(ls.E, L(bar.open), pos.best, lock);
    if (msg) return { price: bar.open, reason: `${msg} — bar opened through the floor`, atClose: false };
    msg = g.checkProfitLock(ls.E, L(adv), pos.best, lock);
    if (msg) {
      const floor = g.exitLevelLtp(ls.E, pos.best, lock);
      return { price: _r2(ls.toPx(floor, held)), reason: msg, atClose: false };
    }
  }
  if (L(fav) > pos.best) pos.best = L(fav);
  const msg = g.checkProfitLock(ls.E, L(bar.close), pos.best, lock);
  if (msg) return { price: bar.close, reason: `${msg} (on the bar's close, after its peak)`, atClose: true };
  return null;
}

/**
 * Walk ONE leg (a stock setup or the option setup) through the day's bars:
 * fill at the frozen level on the first triggering bar, then the profit lock,
 * then — if still open when the bars run out — the session-end close on the
 * last candle. Returns null when the order was never touched, else
 * { pos, exit: { bar, price, type, reason, held, atClose } } (prices raw,
 * slippage NOT applied — the caller applies it to the fills).
 */
function _walkLeg(setup, bars, cfg, ctx) {
  // Paper's session auto-stops at TRADE_STOP_TIME (default 15:30) and squares off
  // whatever is open: drop the bars that START at/after it, so the session-end
  // close below lands on the bar that ends there. At 15:30 nothing is dropped.
  const _stop = _stopMin();
  if (bars.some(b => b && _num(b.time) && istMinutes(b.time) >= _stop)) {
    bars = bars.filter(b => !(b && _num(b.time) && istMinutes(b.time) >= _stop));
  }
  let pos = null, ls = null, entryIdx = -1;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!_num(bar.time)) continue;
    // Bars are gated on their CLOSE time (bar start + resolution). The signal
    // candle itself can never trigger its own breakout: entries only open from
    // EARLYBIRD_ENTRY_START, which is the bar AFTER 09:15.
    const barCloseMins = istMinutes(bar.time) + cfg.resolutionMins;
    if (barCloseMins <= cfg.entryStartMin) continue;
    if (!pos) {
      if (barCloseMins > cfg.entryEndMin) return null;   // window closed, order untouched
      if (!earlyBird.isEntryTriggeredOnBar(setup, bar)) continue;
      // FILL AT THE LEVEL, never at the bar's high/low. Slippage makes it WORSE.
      const fill = setup.side === "LONG" ? setup.entry + ctx.SLIP : setup.entry - ctx.SLIP;
      pos = { side: setup.side, entryLevel: setup.entry, entryFill: _r2(fill), entryTime: bar.time };
      ls = _lockSpace(setup.side, pos.entryFill, ctx.opt, cfg);
      pos.best = ls.E;
      entryIdx = i;
    }
    const held = Math.max(1, Math.round((bar.time - pos.entryTime) / 60 / cfg.resolutionMins) + 1);
    const hit = _lockExitOnBar(ls, pos, bar, held, i === entryIdx, ctx.lockFor ? ctx.lockFor(ls.E) : ctx.lock, ctx.g);
    if (hit && _num(hit.price)) {
      return { pos, exit: { bar, price: hit.price, type: "PROFIT_LOCK", reason: hit.reason, held, atClose: hit.atClose } };
    }
  }
  if (!pos) return null;
  // Still open when the day's bars ran out — the session teardown closes it on
  // the last candle (paper's TRADE_STOP_TIME auto-stop does the same).
  let last = null;
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i] && _num(bars[i].time) && _num(bars[i].close)) { last = bars[i]; break; }
  if (!last) return { pos, exit: null };
  const held = Math.max(1, Math.round((last.time - pos.entryTime) / 60 / cfg.resolutionMins) + 1);
  return { pos, exit: { bar: last, price: last.close, type: "SESSION_END", reason: "Session end — still open on the day's last candle, squared off at its close", held, atClose: true } };
}

// ── Wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES) ─────────────
// Paper treats the whole book (every stock + the option leg) as ONE position for
// this rule: once the book goes flat, a setup that triggers before the wait is
// over is consumed, not filled. That couples legs the day walks below treat as
// independent, so it is resolved first: each leg's own trigger / exit time from
// the same _walkLeg, then accepted or dropped in time order. An exit fired on a
// bar's open or adverse leg is stamped at its bar's OPEN, one fired on the close
// (or the session end) at its bar's CLOSE; an entry on a bar whose open is
// inside the wait is dropped.
function _legTimes(setup, bars, cfg, ctx) {
  const resSec = cfg.resolutionMins * 60;
  const r = _walkLeg(setup, bars, cfg, ctx(setup));
  if (!r) return null;
  if (!r.exit) return { trig: r.pos.entryTime, exitTs: bars[bars.length - 1].time + resSec };
  return { trig: r.pos.entryTime, exitTs: r.exit.atClose ? r.exit.bar.time + resSec : r.exit.bar.time };
}
// MAX_TRADES_PER_DAY rides the same block: paper's _armReentryBlock calls
// reentryCooldownUntil(…, MODE) — which counts toward the day cap — only when the
// book goes FLAT, so the day's count is the number of book-flat events, not of
// closed legs. Once it reaches the cap the block runs to the end of the day.
/** The setups (by reference) the cooldown / day cap drops on this day. */
function _reentryDropSet(legs, cfg, cooldownSecs, ctxFor, g) {
  const dropped = new Set();
  if (!(cooldownSecs > 0) && !(g.MAX_TRADES_PER_DAY > 0)) return dropped;
  const timed = legs.map(l => ({ setup: l.setup, t: _legTimes(l.setup, l.bars, cfg, ctxFor) }))
    .filter(x => x.t).sort((a, b) => a.t.trig - b.t.trig);
  const accepted = [];
  let flats = 0;   // book-flat events counted so far today (paper's day-cap count)
  for (const x of timed) {
    // Every accepted leg triggered at or before this one; the book is flat when
    // all of them have exited, and went flat at the latest of those exits.
    const open = accepted.some(a => a.exitTs > x.t.trig);
    if (!open && accepted.length) {
      if (g.dayCapReached(flats + 1)) { dropped.add(x.setup); continue; }
      if (x.t.trig < Math.max(...accepted.map(a => a.exitTs)) + cooldownSecs) { dropped.add(x.setup); continue; }
      flats += 1;   // that flat event is behind us; this leg opens a new book
    }
    accepted.push(x.t);
  }
  return dropped;
}

// ─────────────────────────────────────────────────────────────────────────────
// THE BACKTEST
//
// Pure function of already-fetched data: no I/O, no clock, no env beyond the
// engine's own getConfig() and the backtest-only slippage/charges knobs. That is
// what makes it unit-testable without a Fyers token.
//
// @param {Object} data
//   data.niftyByDay  Map<dayKey, bar[]>            NIFTY intraday, grouped
//   data.stocks      Array<{ symbol, byDay, prevIdx }>
//   data.dayKeys     number[] ascending — the days to simulate
// ─────────────────────────────────────────────────────────────────────────────
async function runEarlyBirdBacktest(data, onProgress) {
  // data.market: another market's backtestMarket context (or key) — the option
  // leg only, on that market's index. Absent / NIFTY = exactly as before.
  const MKT  = _pairMarket(data && data.market);
  const cfg  = MKT ? _btCfg(MKT) : earlyBird.getConfig();
  // This run's guards: EARLYBIRD's own Common Rules on NIFTY, the common set elsewhere.
  const tradeGuards = require("../utils/tradeGuards").forStrategy(MKT ? null : "EARLYBIRD");
  const SLIP = slippagePts();
  const REENTRY_COOLDOWN_SECS = tradeGuards.reentryCooldownMs(cfg.resolutionMins) / 1000;
  // Another market's pair runtime — its EXPIRY_DAY_ONLY switch + expiry calendar.
  let PAIR_RT = null;
  if (MKT) { try { PAIR_RT = require("../utils/pairRuntime").forStrategy("earlyBird", MKT.key); } catch (_) { PAIR_RT = null; } }

  // ── BOTH LEGS ARE BACKTESTED ────────────────────────────────────────────
  // The entry level is a NIFTY SPOT level on both legs, so the option leg's
  // entry needs no premium history — its P&L and profit lock use the same
  // delta/theta model the other four strategies use. See optionSimCfg.
  const OPT = MKT ? _pairOptionSimCfg(MKT) : optionSimCfg();
  const optQty = MKT ? Math.max(1, cfg.optionLots * MKT.lotQty) : optionQty(cfg);
  const LOCK = _lockOpts(tradeGuards);
  // Per-leg walk context: the option leg locks on its modelled premium, a stock
  // leg on its share price.
  // The stop is sized per leg, the same as paper: a stock leg uses the stock stop,
  // a futures leg the futures stop, a premium leg the premium stop.
  const ctxFor = (setup) => {
    const opt = setup && setup.optionSide ? OPT : null;
    const lockFor = !opt ? (E) => Object.assign({}, LOCK, tradeGuards.stockStopOpts(E))
      : opt.isFutures ? (E) => Object.assign({}, LOCK, tradeGuards.futuresStopOpts(E))
      : null;
    return { SLIP, lock: LOCK, lockFor, opt, g: tradeGuards };
  };
  if (earlyBird.tradesOption(cfg)) {
    console.log(`${LOG} EARLYBIRD_TRADE_MODE="${cfg.tradeMode}" — ${MKT ? MKT.shortLabel : "NIFTY"} ${MKT && MKT.isFutures ? "futures" : "option"} leg is simulated: ` +
      (OPT.on
        ? `delta=${OPT.delta}, theta=₹${OPT.thetaPerDay}/day, qty=${optQty}. All levels are SPOT levels; ` +
          `only the P&L conversion (and the profit lock on it) is modelled.`
        : `BACKTEST_OPTION_SIM=false — reporting RAW SPOT POINTS × ${optQty}, no delta/theta.`));
  }
  if (!earlyBird.tradesStock(cfg)) {
    console.log(`${LOG} EARLYBIRD_TRADE_MODE="${cfg.tradeMode}" trades no stock leg — ` +
      `stock scanning is skipped and only the NIFTY option leg is simulated.`);
  }

  const trades   = [];
  const dayRows  = [];
  const noTrade  = [];
  const perSymbol = new Map();   // symbol → { symbol, trades, wins, pnl, triggered, untriggered }

  const funnel = {
    daysSeen: 0, tradeableDays: 0, noSignalDays: 0,
    scanned: 0, confirmed: 0, taken: 0, triggered: 0, untriggered: 0,
    // Option leg — counted separately so the stock funnel keeps meaning what it
    // meant before, and "0 stocks confirmed" never hides an option trade.
    optTaken: 0, optTriggered: 0, optUntriggered: 0,
    // Triggered inside the wait-after-exit cooldown — consumed, not filled.
    reentryBlocked: 0, optReentryBlocked: 0,
  };
  const exitTypes = { PROFIT_LOCK: 0, SESSION_END: 0 };
  const sides     = { LONG: 0, SHORT: 0 };
  const niftyVerdicts = {};

  const dayKeys  = Array.isArray(data && data.dayKeys) ? data.dayKeys : [];
  const stockDefs = Array.isArray(data && data.stocks) ? data.stocks : [];
  const niftyByDay = (data && data.niftyByDay) || new Map();

  for (let di = 0; di < dayKeys.length; di++) {
    // Yield once per session so live ticks/orders sharing this process are not
    // starved while a long backtest runs.
    await new Promise(resolve => setImmediate(resolve));
    const dayKey = dayKeys[di];
    funnel.daysSeen++;

    const niftyBars = niftyByDay.get(dayKey) || [];
    if (!niftyBars.length) {
      // No NIFTY bars at all = not a trading day in this dataset (holiday), or
      // a hole in the index history. Either way the plan cannot be built, and
      // inventing a direction from the stocks alone is not this strategy.
      const row = {
        dayKey, date: "—", niftyCandle: null, verdict: "NO NIFTY DATA",
        reason: "no NIFTY candles for this day — holiday, or a hole in the index history",
        scanned: 0, confirmed: 0, taken: 0, triggered: 0, untriggered: 0, pnl: 0, trades: 0,
      };
      dayRows.push(row);
      noTrade.push({ date: row.date, reason: row.reason });
      funnel.noSignalDays++;
      console.log(`${LOG} day ${dayKey}: skipped — ${row.reason}`);
      continue;
    }

    const dayStr = istDateStr(niftyBars[0].time);
    const dayDMY = istDMY(niftyBars[0].time);

    // Another market's trade days: paper's /start closes the day when
    // <PAIR>_EXPIRY_DAY_ONLY is on and today is not that market's expiry.
    if (PAIR_RT && PAIR_RT.expiryDayOnly() && !PAIR_RT.isExpiryDay(Date.parse(`${dayStr}T09:20:00+05:30`))) {
      const row = {
        dayKey, date: dayDMY, dateISO: dayStr, niftyCandle: null, verdict: "NOT EXPIRY DAY",
        reason: `not ${MKT.label}'s expiry day (EXPIRY_DAY_ONLY) — no trade today`,
        scanned: 0, confirmed: 0, taken: 0, triggered: 0, untriggered: 0, pnl: 0, trades: 0,
      };
      dayRows.push(row);
      noTrade.push({ date: row.date, reason: row.reason });
      funnel.noSignalDays++;
      if (onProgress) onProgress(di + 1, dayKeys.length);
      continue;
    }

    // ── Assemble the engine's inputs for this day. Each stock contributes its
    //    own 09:15 bar (via its grouped series) and its previous DAILY close.
    const stocksInput = [];
    for (const sd of stockDefs) {
      const bars = sd.byDay.get(dayKey);
      if (!bars || !bars.length) continue;   // no data for this symbol today
      stocksInput.push({
        symbol: sd.symbol,
        candles: bars,
        prevClose: sd.prevIdx.prevCloseFor(dayKey),
      });
    }

    // ── THE ONE DECISION CALL. Every rule lives behind this. ──────────────────
    const plan = earlyBird.buildDayPlan(niftyBars, stocksInput, { cfg, istDay: dayKey });

    const nc = plan.nifty && plan.nifty.candle ? plan.nifty.candle : null;
    const verdict = plan.nifty && plan.nifty.signal
      ? `${plan.nifty.direction} → ${plan.nifty.side}`
      : "NO SIGNAL";
    niftyVerdicts[verdict] = (niftyVerdicts[verdict] || 0) + 1;

    funnel.scanned   += plan.scanned;
    funnel.confirmed += plan.confirmingCount;

    const row = {
      dayKey, date: dayDMY, dateISO: dayStr,
      niftyCandle: nc, verdict,
      niftyDetail: plan.nifty && plan.nifty.detail ? plan.nifty.detail.reason : "",
      reason: plan.reason || "",
      scanned: plan.scanned, confirmed: plan.confirmingCount,
      taken: 0, triggered: 0, untriggered: 0,
      pnl: 0, trades: 0,
      candidates: [], rejectedTop: (plan.rejected || []).slice(0, 5),
    };

    // Wait-after-any-exit cooldown — resolved across both legs before they walk.
    const _reentryDropped = _reentryDropSet([].concat(
      plan.optionTradeable && plan.optionSetup && plan.optionSetup.ok ? [{ setup: plan.optionSetup, bars: niftyBars }] : [],
      plan.tradeable ? plan.candidates.slice(0, cfg.maxConcurrent).map(setup => ({
        setup, bars: (stockDefs.find(s => s.symbol === setup.symbol) || { byDay: new Map() }).byDay.get(dayKey) || [],
      })) : []), cfg, REENTRY_COOLDOWN_SECS, ctxFor, tradeGuards);

    // ── OPTION LEG. Walked on the SAME NIFTY spot bars, with the SAME engine
    //    calls as a stock, before the stock-leg gate below — in option-only mode
    //    plan.tradeable is always false and this is the only leg there is.
    let dayOptPnl = 0, dayOptTrades = 0;
    if (plan.optionTradeable && plan.optionSetup && plan.optionSetup.ok) {
      const os = plan.optionSetup;
      row.optionSetup = {
        side: os.side, optionSide: os.optionSide, entry: os.entry,
        rangePts: os.rangePts, triggered: false,
      };
      funnel.optTaken++;
      console.log(`${LOG} ${dayStr}:   OPTION SETUP ${os.reason}`);

      // Levels are NIFTY spot, so the entry walk is byte-for-byte the stock walk;
      // the lock reads the modelled premium.
      let oblocked = false;
      const r = _walkLeg(os, niftyBars, cfg, ctxFor(os));
      if (r && _reentryDropped.has(os)) {
        oblocked = true;
        funnel.optReentryBlocked++;
        console.log(`${LOG} ${dayStr} ${istHHMMSS(r.pos.entryTime)} OPTION ${os.optionSide} triggered inside the wait-after-exit cooldown — dropped`);
      } else if (r) {
        row.optionSetup.triggered = true;
        funnel.optTriggered++;
        console.log(`${LOG} ${dayStr} ${istHHMMSS(r.pos.entryTime)} ENTER OPTION ${os.optionSide} @ spot ` +
          `${r.pos.entryFill} (level ${os.entry}) | exit = profit lock on the modelled premium | qty ${optQty}`);
        if (r.exit) {
          const ex = r.exit;
          const exitFill = r.pos.side === "LONG" ? ex.price - SLIP : ex.price + SLIP;
          const t = _bookOptionTrade(r.pos, exitFill, ex.type, ex.reason, ex.bar.time, ex.held,
            os, optQty, OPT, cfg, dayStr);
          trades.push(t);
          exitTypes[t.exitType] = (exitTypes[t.exitType] || 0) + 1;
          sides[t.side] = (sides[t.side] || 0) + 1;
          dayOptPnl += t.pnl; dayOptTrades++;
        }
      }
      if (!row.optionSetup.triggered && !oblocked) funnel.optUntriggered++;
    }

    if (!plan.tradeable) {
      row.pnl    = _r2(dayOptPnl);
      row.trades = dayOptTrades;
      dayRows.push(row);
      if (!dayOptTrades) {
        noTrade.push({ date: dayDMY, reason: plan.reason || plan.skipReason || "plan not tradeable" });
        funnel.noSignalDays++;
      }
      console.log(`${LOG} ${dayStr}: ${dayOptTrades ? `option-only day — ${dayOptTrades} trade(s), ₹${_r2(dayOptPnl)}` : `NO TRADE — ${plan.reason || plan.skipReason}`}` +
        (nc ? ` | NIFTY 09:15 O ${nc.open} H ${nc.high} L ${nc.low} C ${nc.close}` : ""));
      if (onProgress) onProgress(di + 1, dayKeys.length);
      continue;
    }

    funnel.tradeableDays++;
    console.log(`${LOG} ${dayStr}: ${plan.reason}`);
    if (nc) {
      console.log(`${LOG} ${dayStr}:   NIFTY 09:15 → O ${nc.open} H ${nc.high} L ${nc.low} C ${nc.close} | ` +
        `${plan.nifty.detail ? plan.nifty.detail.reason : ""}`);
    }

    // ── The engine already sorted candidates tightest-candle-first. Take the cap.
    const taken = plan.candidates.slice(0, cfg.maxConcurrent);
    row.taken = taken.length;
    funnel.taken += taken.length;

    if (plan.candidates.length > taken.length) {
      console.log(`${LOG} ${dayStr}:   ${plan.candidates.length} confirmed, capped at ` +
        `${cfg.maxConcurrent} — dropped: ${plan.candidates.slice(taken.length).map(c => c.symbol).join(", ")}`);
    }

    // ── Per-candidate state. `setup` is the engine's own object, untouched.
    const pending = taken.map(setup => ({
      setup,
      bars: (stockDefs.find(s => s.symbol === setup.symbol) || { byDay: new Map() }).byDay.get(dayKey) || [],
      done: false,
      triggered: false,
      blocked: false,
    }));

    for (const p of pending) {
      const s = p.setup;
      row.candidates.push({
        symbol: s.symbol, side: s.side, entry: s.entry, rangePts: s.rangePts,
        gapPct: s.gapPct, prevClose: s.prevClose, triggered: false,
      });
      console.log(`${LOG} ${dayStr}:   SETUP ${s.reason}`);
    }

    // ── Walk the day's bars for each candidate independently. Positions are
    //    independent (no shared capital model in this strategy), so a per-symbol
    //    walk is exactly equivalent to an interleaved one and far cheaper.
    let dayPnl = 0, dayTrades = 0;

    for (let pi = 0; pi < pending.length; pi++) {
      const p = pending[pi];
      const setup = p.setup;
      const stat = perSymbol.get(setup.symbol) ||
        { symbol: setup.symbol, trades: 0, wins: 0, pnl: 0, triggered: 0, untriggered: 0 };
      perSymbol.set(setup.symbol, stat);

      const r = _walkLeg(setup, p.bars, cfg, ctxFor(setup));
      if (r && _reentryDropped.has(setup)) {
        p.blocked = true;
        funnel.reentryBlocked++;
        console.log(`${LOG} ${dayStr} ${istHHMMSS(r.pos.entryTime)} ${setup.side} ${setup.symbol} triggered inside the wait-after-exit cooldown — dropped`);
      } else if (r) {
        p.triggered = true;
        row.triggered++;
        funnel.triggered++;
        stat.triggered++;
        if (row.candidates[pi]) row.candidates[pi].triggered = true;
        console.log(`${LOG} ${dayStr} ${istHHMMSS(r.pos.entryTime)} ENTER ${setup.side} ${setup.symbol} @ ` +
          `${r.pos.entryFill} (level ${setup.entry} + ${SLIP} slip) | exit = profit lock | qty ${setup.qty}`);
        if (r.exit) {
          const ex = r.exit;
          // Slippage makes the exit WORSE too: a LONG sells lower, a SHORT buys back higher.
          const exitFill = r.pos.side === "LONG" ? ex.price - SLIP : ex.price + SLIP;
          const gross = earlyBird.computePnl(r.pos.side, r.pos.entryFill, exitFill, setup.qty);
          const chg   = _equityCharges(r.pos.entryFill, exitFill, setup.qty);
          const net   = _r2(gross - chg.total);

          trades.push({
            symbol: setup.symbol,
            side: r.pos.side,
            entry: stampStr(r.pos.entryTime),
            exit:  stampStr(ex.bar.time),
            entryTs: r.pos.entryTime,
            exitTs:  ex.bar.time,
            ePrice: r.pos.entryFill,
            xPrice: _r2(exitFill),
            entryLevel: r.pos.entryLevel,
            rangePts: setup.rangePts,
            gapPct: setup.gapPct,
            prevClose: setup.prevClose,
            qty: setup.qty,
            exitType: ex.type,
            reason: ex.reason,
            entryReason: setup.reason,
            grossPnl: gross,
            charges: chg.total,
            pnl: net,
            held: ex.held,
            strength: "STRONG",
          });

          exitTypes[ex.type] = (exitTypes[ex.type] || 0) + 1;
          sides[r.pos.side] = (sides[r.pos.side] || 0) + 1;
          dayPnl += net;
          dayTrades++;
          stat.trades++;
          stat.pnl = _r2(stat.pnl + net);
          if (net > 0) stat.wins++;

          console.log(`${LOG} ${dayStr} ${istHHMMSS(ex.bar.time)} EXIT  ${r.pos.side} ${setup.symbol} @ ` +
            `${_r2(exitFill)} → ${ex.type} | ${ex.reason} | gross ₹${gross} − charges ₹${chg.total} = ₹${net} ` +
            `(${ex.held} bar(s))`);
        }
      }
      p.done = true;   // no re-entry — one attempt per stock per day

      // NEVER TRIGGERED. This is the headline statistic for this strategy and it
      // is counted, not hidden — a pending order the market never touched.
      if (!p.triggered && !p.blocked) {
        row.untriggered++;
        funnel.untriggered++;
        stat.untriggered++;
        console.log(`${LOG} ${dayStr}:   NOT TRIGGERED ${setup.side} ${setup.symbol} — ` +
          `entry ${setup.entry} was never touched between ` +
          `${earlyBird._fmtMins(cfg.entryStartMin)} and ${earlyBird._fmtMins(cfg.entryEndMin)}`);
      }
    }

    // "both" mode: the option leg already ran above, so its P&L and trade count
    // must be added here — not overwritten.
    row.pnl = _r2(dayPnl + dayOptPnl);
    row.trades = dayTrades + dayOptTrades;
    dayRows.push(row);

    console.log(`${LOG} ${dayStr}: DAY DONE — ${row.taken} taken, ${row.triggered} triggered, ` +
      `${row.untriggered} never triggered, ${dayTrades} closed trade(s), day P&L ₹${row.pnl}`);

    if (onProgress) onProgress(di + 1, dayKeys.length);
  }

  // Trades are collected per-symbol, so the flat list is out of time order. The
  // equity curve and the max-drawdown behind it are path-dependent, so the sort
  // is not cosmetic — an unsorted list produces a drawdown that never happened.
  trades.sort((a, b) => (a.entryTs - b.entryTs) || String(a.symbol).localeCompare(String(b.symbol)));

  return {
    trades, dayRows, noTrade, funnel, exitTypes, sides, niftyVerdicts,
    perSymbol: [...perSymbol.values()].sort((a, b) => b.pnl - a.pnl),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Stats. Independent of backtestUI's shared renderer because this page reports
// per-symbol and per-exit-type breakdowns the shared one has no slot for.
// ─────────────────────────────────────────────────────────────────────────────
function computeStats(trades) {
  const wins   = trades.filter(t => _num(t.pnl) && t.pnl > 0);
  const losses = trades.filter(t => _num(t.pnl) && t.pnl < 0);
  const total  = trades.reduce((a, t) => a + (_num(t.pnl) ? t.pnl : 0), 0);
  const grossProfit = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss   = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));

  let eq = 0, peak = 0, maxDD = 0;
  for (const t of trades) {
    eq += (_num(t.pnl) ? t.pnl : 0);
    if (eq > peak) peak = eq;
    if (eq - peak < maxDD) maxDD = eq - peak;
  }

  const avgWin  = wins.length   ? grossProfit / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((a, t) => a + t.pnl, 0) / losses.length : 0;
  const pf = grossLoss > 0 ? _r2(grossProfit / grossLoss) : (grossProfit > 0 ? Infinity : 0);

  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? _r2((wins.length / trades.length) * 100) : 0,
    totalPnl: _r2(total),
    grossProfit: _r2(grossProfit),
    grossLoss: _r2(grossLoss),
    totalCharges: _r2(trades.reduce((a, t) => a + (_num(t.charges) ? t.charges : 0), 0)),
    avgWin: _r2(avgWin),
    avgLoss: _r2(avgLoss),
    profitFactor: pf,
    expectancy: trades.length ? _r2(total / trades.length) : 0,
    maxDrawdown: _r2(maxDD),
    maxProfit: wins.length ? _r2(Math.max(...wins.map(t => t.pnl))) : 0,
    maxLoss: losses.length ? _r2(Math.min(...losses.map(t => t.pnl))) : 0,
  };
}

/** Win rate / net for an arbitrary subset — used by every breakdown table. */
function subsetStats(list) {
  const w = list.filter(t => _num(t.pnl) && t.pnl > 0).length;
  const pnl = list.reduce((a, t) => a + (_num(t.pnl) ? t.pnl : 0), 0);
  return { n: list.length, wins: w, winRate: list.length ? _r2((w / list.length) * 100) : 0, pnl: _r2(pnl) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Data assembly — the fetch phase of one job.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How far back the DAILY fetch reaches beyond `from`. The gap rule needs the
 * close of the trading day BEFORE the first simulated day, and that day may be
 * behind a long weekend or a holiday cluster. 10 calendar days is comfortably
 * more than the longest NSE closure.
 */
function _dailyLookbackDays() {
  const v = parseInt(process.env.EARLYBIRD_BT_DAILY_LOOKBACK_DAYS, 10);
  return Number.isFinite(v) && v >= 1 ? v : 10;
}

async function assembleData(from, to, symbols, cfg, report, market) {
  const res = String(cfg.resolutionMins);
  // Another market: its own index decides the day (no stocks are fetched for it).
  const MKT = _pairMarket(market);
  const IDX_SYMBOL = MKT ? MKT.spotSymbol : NIFTY_SYMBOL;
  const IDX = MKT ? MKT.shortLabel : "NIFTY";
  const dailyFrom = shiftDateStr(from, -_dailyLookbackDays());

  // ── NIFTY first, on its own. If the index has no candles nothing else can be
  //    decided, and failing here gives a far clearer message than 220 symbols
  //    all reporting "no data".
  report(`Fetching ${IDX} ${res}-min candles (${from} → ${to})…`, 6);
  const niftyRes = await getSeries(IDX_SYMBOL, res, from, to);
  const niftyCandles = niftyRes.candles;
  console.log(`${LOG} ${IDX}: ${niftyCandles.length.toLocaleString()} ${res}-min candles` +
    `${niftyRes.cached ? " (disk cache)" : ""}`);

  if (!niftyCandles.length) {
    const err = new Error(
      `0 candles — Fyers token likely expired. ${IDX_SYMBOL} returned no historical candles for ` +
      `${from} → ${to}. In this repo an expired Fyers session returns no_data (zero candles), NOT an ` +
      `auth error, so an empty result here is a login problem far more often than a data problem. ` +
      `Log in to Fyers again, then retry.`
    );
    err.zeroCandles = true;
    throw err;
  }

  // ── Then every stock: ONE intraday call + ONE daily call each, for the WHOLE
  //    range, bounded by the concurrency limit and paced by the rate limiter.
  const limit = concurrency();
  const stocks = [];
  const noData = [];
  const failed = [];
  let cachedCount = 0;

  console.log(`${LOG} fetching ${symbols.length} symbol(s) × 2 series (${res}-min + daily) ` +
    `with ${limit} worker(s), ${rateLimits().rps} req/s / ${rateLimits().rpm} req/min`);

  const results = await mapLimit(symbols, limit, async (sym) => {
    const fySym = universe.fyersSymbol(sym);
    const intra = await getSeries(fySym, res, from, to);
    const daily = await getSeries(fySym, "D", dailyFrom, to);
    return { sym, intra, daily };
  }, (done, total) => {
    // 10% → 70% of the progress bar is the fetch; the walk is the rest.
    report(`Fetching history: ${done}/${total} symbols…`, 10 + Math.round((done / total) * 60));
  });

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const sym = symbols[i];
    if (!r || !r.ok) {
      failed.push({ symbol: sym, reason: (r && r.error) || "unknown fetch failure" });
      continue;
    }
    const { intra, daily } = r.value;
    if (intra.cached && daily.cached) cachedCount++;
    if (!intra.candles.length) { noData.push(sym); continue; }
    stocks.push({
      symbol: sym,
      byDay: groupIntradayByDay(intra.candles),
      prevIdx: buildPrevCloseIndex(daily.candles),
    });
  }

  console.log(`${LOG} fetch done — ${stocks.length} symbol(s) with data, ${noData.length} with none, ` +
    `${failed.length} failed, ${cachedCount} served entirely from disk cache`);
  if (noData.length) {
    console.log(`${LOG} no data (delisted, renamed, or not yet listed): ${noData.slice(0, 25).join(", ")}` +
      `${noData.length > 25 ? ` … +${noData.length - 25} more` : ""}`);
  }
  if (failed.length) {
    console.warn(`${LOG} ${failed.length} symbol(s) failed: ` +
      failed.slice(0, 5).map(f => `${f.symbol} (${String(f.reason).slice(0, 80)})`).join(" | "));
  }

  // ── The days to simulate: NIFTY's own trading days inside [from, to]. Using
  //    the index rather than the union of stock days keeps a single symbol's
  //    stray bar from inventing a session.
  const niftyByDay = groupIntradayByDay(niftyCandles);
  const dayKeys = [...niftyByDay.keys()]
    .filter(k => {
      const bars = niftyByDay.get(k);
      if (!bars || !bars.length) return false;
      const d = istDateStr(bars[0].time);
      return d >= from && d <= to;
    })
    .sort((a, b) => a - b);

  return { niftyByDay, stocks, dayKeys, noData, failed, cachedCount, niftyCandles: niftyCandles.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML
// ─────────────────────────────────────────────────────────────────────────────

const PAGE_CSS = `
:root{--bg:#060810;--panel:#0b1020;--border:#131a30;--text:#a0b8d8;--head:#e2e8f0;--muted:#6d85a8;--accent:${ACCENT};--green:#10b981;--red:#ef4444;}
:root[data-theme="light"]{--bg:#f4f6f9;--panel:#ffffff;--border:#e2e6ee;--text:#334155;--head:#0f172a;--muted:#64748b;}
*{box-sizing:border-box;}
/* sidebarCSS() owns the shell geometry (.app-shell flex, .sidebar fixed 200px,
   .main-content margin-left:200px and its 768px collapse). Everything below
   only paints — no margin-left, no display, no flex on .main-content — so the
   shared sidebar rules stay in force instead of being silently overridden. */
body{margin:0;font-family:'IBM Plex Mono',ui-monospace,monospace;background:var(--bg);color:var(--text);font-size:0.78rem;}
.main-content{padding:18px 22px calc(60px + env(safe-area-inset-bottom));}
h1{color:var(--head);font-size:1.05rem;margin:0 0 4px;}
h2{color:var(--head);font-size:0.82rem;margin:22px 0 8px;letter-spacing:0.04em;text-transform:uppercase;}
.sub{color:var(--muted);font-size:0.7rem;margin:0 0 16px;}
/* Breadcrumb strip — same context bar the other backtest pages carry, so this
   page identifies its mode/strategy/range the way its siblings do. */
.crumbs{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:0 0 12px;}
.crumb{font-size:0.6rem;font-weight:700;padding:2px 8px;border-radius:3px;text-transform:uppercase;letter-spacing:0.5px;white-space:nowrap;}
.crumb-mode{background:rgba(34,211,238,0.12);color:var(--accent);border:0.5px solid rgba(34,211,238,0.25);}
.crumb-strat{background:rgba(16,185,129,0.1);color:#34d399;border:0.5px solid rgba(16,185,129,0.2);}
.crumb-range{background:rgba(245,158,11,0.1);color:#fbbf24;border:0.5px solid rgba(245,158,11,0.2);text-transform:none;}
.crumb-sep{color:var(--muted);font-size:10px;}
.crumb-meta{margin-left:auto;font-size:0.62rem;color:var(--muted);white-space:nowrap;}
.eb-what{background:rgba(34,211,238,0.06);border:1px solid rgba(34,211,238,0.22);border-radius:8px;
  padding:10px 14px;margin-bottom:14px;font-size:0.74rem;line-height:1.6;color:var(--text);}
.eb-what b{color:var(--head);}
.eb-what .eb-what-t{font-weight:700;color:var(--accent);display:block;margin-bottom:3px;font-size:0.72rem;}
.run-bar-note{font-size:0.66rem;color:var(--muted);margin-left:auto;align-self:center;}
.run-bar-note b{color:var(--head);}
.panel{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:14px 16px;margin-bottom:14px;}
.notes{background:rgba(34,211,238,0.06);border:1px solid rgba(34,211,238,0.25);border-radius:8px;padding:10px 14px;font-size:0.7rem;line-height:1.65;color:var(--text);margin-bottom:14px;}
.notes b{color:var(--head);}
.notes details>summary{cursor:pointer;color:var(--accent);font-weight:600;list-style:none;
  display:flex;align-items:center;min-height:32px;user-select:none;}
.notes details>summary::-webkit-details-marker{display:none;}
.notes details>summary::before{content:"▸";display:inline-block;margin-right:7px;
  transition:transform .15s ease;font-size:0.8rem;}
.notes details[open]>summary::before{transform:rotate(90deg);}
.notes details[open]>summary{margin-bottom:6px;}
@media(max-width:640px){.notes details>summary{min-height:44px;}}
.warn{background:rgba(245,158,11,0.08);border-color:rgba(245,158,11,0.35);}
form{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;}
label{display:block;font-size:0.65rem;color:var(--muted);margin-bottom:4px;letter-spacing:0.05em;text-transform:uppercase;}
.run-bar{display:flex;align-items:flex-end;gap:10px;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:11px 14px;margin-bottom:14px;flex-wrap:wrap;}
.run-bar label{font-size:0.58rem;text-transform:uppercase;letter-spacing:1px;color:var(--muted);display:block;margin-bottom:3px;}
input,select{background:#fff;border:1px solid #1e3a8a;color:#0f172a;border-radius:5px;padding:5px 8px;font-family:inherit;font-size:0.75rem;cursor:pointer;color-scheme:light;min-height:34px;}
button{background:#1a3a8a;color:#90c0ff;border:1px solid #2a5ac0;font-weight:700;border-radius:5px;padding:6px 14px;font-family:inherit;font-size:0.7rem;cursor:pointer;white-space:nowrap;min-height:34px;}
button:hover{background:#2563eb;}
:root[data-theme="light"] .run-bar button:not(.preset-btn):not(.cancel-btn){background:#2563eb;color:#fff;border-color:#2563eb;}
:root[data-theme="light"] .run-bar button:not(.preset-btn):not(.cancel-btn):hover{background:#1d4ed8;}
/* Presets keep their outline look in BOTH themes — they are secondary controls,
   and a bare button-element light override (specificity 0,1,1) would beat .preset-btn
   (0,1,0) and paint every date preset solid blue. */
:root[data-theme="light"] .preset-btn{background:rgba(59,130,246,0.08);color:#2563eb;border-color:rgba(59,130,246,0.35);}
:root[data-theme="light"] .preset-btn:hover:not([disabled]){background:rgba(59,130,246,0.18);}
/* Cancel — only visible while a job is in flight. */
.cancel-btn{background:#3a1a1a;color:#f87171;border:1px solid #7f1d1d;}
.cancel-btn:hover{background:#4a2020;}
/* Date presets. min-height 44px is the tap-target floor, NOT decoration: these
   are the densest controls on the page and the ones most often hit on a phone. */
.preset-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:0 0 8px;}
.preset-row-label{font-size:0.58rem;color:var(--muted);text-transform:uppercase;letter-spacing:0.08em;min-width:52px;}
.preset-btn{flex:1 1 auto;text-align:center;font-size:0.65rem;padding:3px 10px;min-height:26px;border-radius:4px;background:rgba(59,130,246,0.08);color:#60a5fa;border:0.5px solid rgba(59,130,246,0.2);cursor:pointer;font-family:inherit;font-weight:600;transition:all 0.15s;}
.preset-btn:hover:not([disabled]){background:rgba(59,130,246,0.2);}
.preset-btn[disabled]{opacity:0.3;cursor:not-allowed;}
.stat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;}
.sc{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:10px 12px;}
.sc-label{font-size:0.6rem;color:var(--muted);text-transform:uppercase;letter-spacing:0.06em;}
.sc-val{font-size:1.05rem;font-weight:700;color:var(--head);margin-top:3px;word-break:break-word;}
.sc-sub{font-size:0.6rem;color:var(--muted);margin-top:2px;}
.tbl-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--border);border-radius:8px;}
table{border-collapse:collapse;width:100%;font-size:0.68rem;}
th{background:rgba(255,255,255,0.03);color:var(--muted);text-align:left;padding:7px 9px;font-weight:600;white-space:nowrap;position:sticky;top:0;}
td{padding:6px 9px;border-top:1px solid var(--border);white-space:nowrap;}
tr:hover td{background:rgba(255,255,255,0.02);}
.g{color:var(--green);}.r{color:var(--red);}.m{color:var(--muted);}
details{margin-bottom:12px;}
summary{cursor:pointer;color:var(--head);font-size:0.75rem;padding:9px 12px;background:var(--panel);border:1px solid var(--border);border-radius:8px;min-height:44px;display:flex;align-items:center;gap:8px;}
summary::-webkit-details-marker{color:var(--accent);}
details[open] summary{border-radius:8px 8px 0 0;}
.det-body{border:1px solid var(--border);border-top:0;border-radius:0 0 8px 8px;padding:10px;}
.pill{display:inline-block;padding:1px 7px;border-radius:99px;font-size:0.6rem;font-weight:700;}
.pill-long{background:rgba(16,185,129,0.15);color:var(--green);}
.pill-short{background:rgba(239,68,68,0.15);color:var(--red);}
.pill-target{background:rgba(16,185,129,0.15);color:var(--green);}
.pill-eod{background:rgba(148,163,184,0.15);color:var(--muted);}
.pill-none{background:rgba(148,163,184,0.12);color:var(--muted);}
/* ── Trade-log toolbar / filters / pagination / analytics ──────────────────
   Every colour below is a var() the page already defines; nothing new is
   introduced. min-height 44px on each control is the tap-target floor, not
   decoration — this toolbar is the densest control cluster on the page. */
.tbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;}
.tbar-label{color:var(--muted);font-size:0.7rem;font-weight:600;text-transform:uppercase;letter-spacing:0.09em;}
.tbar-count{color:var(--muted);font-size:0.7rem;}
.tbar input,.tbar select{background:var(--bg);border:1px solid var(--border);color:var(--text);padding:6px 9px;border-radius:6px;font-size:0.72rem;font-family:inherit;min-height:44px;}
.tbar input:focus,.tbar select:focus{outline:none;border-color:var(--accent);}
.copy-btn{background:var(--bg);border:1px solid var(--border);color:var(--accent);padding:6px 12px;border-radius:6px;font-size:0.68rem;font-weight:600;cursor:pointer;font-family:inherit;white-space:nowrap;min-height:44px;}
.copy-btn:hover{border-color:var(--accent);}
.copy-btn.copied{border-color:var(--green);color:var(--green);}
.tg-btn{background:var(--bg);border:1px solid var(--border);color:var(--accent);border-radius:6px;cursor:pointer;padding:6px 10px;font-size:0.72rem;font-family:inherit;font-weight:600;min-height:44px;white-space:nowrap;}
.tg-btn:hover{border-color:var(--accent);}
.tg-btn.active{border-color:var(--accent);background:rgba(34,211,238,0.12);}
.pag{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:10px;}
.pag button{background:var(--bg);border:1px solid var(--border);color:var(--text);padding:6px 11px;border-radius:6px;font-size:0.72rem;cursor:pointer;font-family:inherit;min-height:44px;min-width:44px;}
.pag button:hover:not([disabled]){border-color:var(--accent);color:var(--accent);}
.pag button.active{border-color:var(--accent);color:var(--accent);font-weight:700;background:rgba(34,211,238,0.1);}
.pag button[disabled]{opacity:0.3;cursor:default;}
.pag-info{font-size:0.7rem;color:var(--muted);padding:0 4px;}
/* Sortable headers. The arrow is appended by JS into a fixed <span>, so the
   label text is never rewritten and cannot accumulate arrows. */
th.sortable{cursor:pointer;user-select:none;}
th.sortable:hover{color:var(--accent);}
th.sortable .arw{color:var(--accent);font-size:0.6rem;margin-left:3px;}
.ana-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px;}
.ana-card{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:12px 14px;}
.ana-card h3{font-size:0.6rem;text-transform:uppercase;letter-spacing:0.1em;color:var(--muted);margin:0 0 9px;font-weight:600;}
.ana-stat{display:flex;align-items:baseline;gap:7px;margin-bottom:6px;}
.ana-stat-val{font-size:0.95rem;font-weight:700;color:var(--head);}
.ana-stat-label{font-size:0.62rem;color:var(--muted);}
/* Pure-CSS distribution bars — no chart library is loaded on this page and one
   is not being added for a histogram. */
.dist-row{display:flex;align-items:center;gap:8px;margin-bottom:4px;font-size:0.62rem;}
.dist-key{color:var(--muted);min-width:84px;text-align:right;white-space:nowrap;}
.dist-bar{height:10px;border-radius:3px;flex:0 0 auto;min-width:2px;}
.dist-n{color:var(--muted);white-space:nowrap;}
.split-row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px;}
.split-row label{display:inline;margin:0;text-transform:none;letter-spacing:0;font-size:0.68rem;color:var(--text);cursor:pointer;}
.split-chk{display:flex;align-items:center;gap:6px;min-height:44px;}
.split-chk input{accent-color:var(--accent);cursor:pointer;width:18px;height:18px;min-height:0;}
/* CSV downloads. Real buttons rather than inline text links: at 440px a bare
   <a> inside a <p> is a ~14px-tall tap target, well under the 44px floor. */
.dl-row{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px;}
.dl-link{display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border-radius:6px;background:var(--panel);border:1px solid var(--border);color:var(--accent);text-decoration:none;font-size:0.72rem;font-weight:600;}
.dl-link:hover{border-color:var(--accent);}
/* ── MOBILE ────────────────────────────────────────────────────────────────
   Target is the user's iPhone 17 Pro Max, ~440px portrait. Two rules matter:
   the PAGE never scrolls sideways, and every wide table scrolls inside its own
   .tbl-scroll box. margin-left is deliberately NOT set here — sidebarCSS()'s
   own 768px block already zeroes it and adds overflow-x:clip; repeating it here
   only creates a second source of truth for the same geometry. */
@media(max-width:768px){
  /* The hamburger buildSidebar() renders is fixed at the top-left of the
     viewport, so the first line of content has to clear it or it prints under
     the bars. 46px is the button's own box. */
  .main-content{padding:14px 12px calc(60px + env(safe-area-inset-bottom));}
  h1{padding-left:46px;min-height:44px;display:flex;align-items:center;}
}
@media(max-width:640px){
  body{padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right);}
  .main-content{padding-left:10px;padding-right:10px;}
  .stat-grid{grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:8px;}
  .sc-val{font-size:0.92rem;}
  /* min-width forces the table WIDER than the phone — that is the point. It
     overflows inside .tbl-scroll, which scrolls, instead of stretching the page. */
  .tbl-scroll table{min-width:640px;}
  form{flex-direction:column;align-items:stretch;}
  form>div{width:100%;}
  form input,form select,form button{width:100%;}
  .crumbs{gap:5px;}
  .crumb{font-size:0.55rem;padding:2px 6px;}
  .crumb-meta{margin-left:0;width:100%;white-space:normal;}
  .run-bar-note{margin-left:0;width:100%;}
  .preset-row{gap:5px;}
  .preset-row-label{width:100%;min-width:0;margin-bottom:-2px;}
  .preset-btn{flex:1 1 auto;min-width:64px;padding:3px 8px;}
  .notes{font-size:0.66rem;}
  .det-body{padding:8px 6px;}
  /* Long free-text cells must wrap rather than push the table wider still. */
  td[style*="white-space:normal"]{min-width:180px;}
  .dl-row{flex-direction:column;}
  .dl-link{width:100%;justify-content:center;}
  /* Toolbar wraps to full-width rows rather than forcing the page sideways. */
  .tbar{gap:6px;}
  .tbar input,.tbar select{flex:1 1 46%;min-width:0;width:auto;}
  .tbar .copy-btn,.tbar .tg-btn{flex:1 1 46%;}
  .tbar-count{width:100%;}
  .ana-grid{grid-template-columns:1fr;}
  .dist-key{min-width:70px;}
}`;

function _lightAttr() {
  try { return require("../utils/theme").resolveTheme() === "light" ? ' data-theme="light"' : ""; }
  catch (_) { return ""; }
}

function pageShell(title, body, activePage) {
  let sidebar = "";
  try { sidebar = buildSidebar(activePage || "earlyBirdBacktest"); } catch (_) { sidebar = ""; }
  return `<!DOCTYPE html><html${_lightAttr()}><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
${faviconLink()}<title>${escHtml(title)}</title>
<style>${sidebarCSS()}${modalCSS()}${PAGE_CSS}</style></head>
<body><div class="app-shell">${sidebar}<div class="main-content">${body}</div></div>
<script>${modalJS()}</script></body></html>`;
}

function fmtMoney(v) {
  if (!_num(v)) return "—";
  const s = `₹${Math.abs(v).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  return v < 0 ? `-${s}` : s;
}
function pnlCell(v) {
  if (!_num(v)) return `<td class="m">—</td>`;
  return `<td class="${v >= 0 ? "g" : "r"}" style="font-weight:700;">${fmtMoney(v)}</td>`;
}
function sidePill(side) {
  return `<span class="pill ${side === "SHORT" ? "pill-short" : "pill-long"}">${escHtml(side)}</span>`;
}
function exitPill(x) {
  const cls = x === "PROFIT_LOCK" ? "pill-target" : "pill-eod";
  return `<span class="pill ${cls}">${escHtml(x)}</span>`;
}
function num(v, dp) {
  return _num(v) ? v.toFixed(dp == null ? 2 : dp) : "—";
}

// ── Date-range presets ───────────────────────────────────────────────────────
// setPreset() is COPIED VERBATIM from src/routes/allBacktest.js so the two pages
// cannot drift on what "last week" or "Mar" means. The only edits are the three
// element ids at the bottom (this page's form has no crumb bar to update).
const PRESET_ROWS_HTML = `
<div class="preset-row">
  <span class="preset-row-label">Recent</span>
  <button type="button" class="preset-btn" onclick="setPreset('thisWeek')">This week</button>
  <button type="button" class="preset-btn" onclick="setPreset('lastWeek')">Last week</button>
  <button type="button" class="preset-btn" onclick="setPreset('thisMonth')">This month</button>
  <button type="button" class="preset-btn" onclick="setPreset('lastMonth')">Last month</button>
  <button type="button" class="preset-btn" onclick="setPreset('last3')">Last 3 months</button>
  <button type="button" class="preset-btn" onclick="setPreset('last6')">Last 6 months</button>
  <button type="button" class="preset-btn" onclick="setPreset('thisYear')">This year</button>
  <button type="button" class="preset-btn" onclick="setPreset('lastYear')">Last year</button>
</div>
<div class="preset-row">
  <span class="preset-row-label">Multi-yr</span>
  <button type="button" class="preset-btn" onclick="setPreset('last2y')">Last 2 yr</button>
  <button type="button" class="preset-btn" onclick="setPreset('last3y')">Last 3 yr</button>
  <button type="button" class="preset-btn" onclick="setPreset('last4y')">Last 4 yr</button>
  <button type="button" class="preset-btn" onclick="setPreset('last5y')">Last 5 yr</button>
  <button type="button" class="preset-btn" onclick="setPreset('last6y')">Last 6 yr</button>
  <button type="button" class="preset-btn" onclick="setPreset('last7y')">Last 7 yr</button>
  <button type="button" class="preset-btn" onclick="setPreset('last8y')">Last 8 yr</button>
</div>`;

/** Per-year and per-month rows. Built per request — the year list moves. */
function presetYearMonthRowsHTML() {
  const cy = new Date().getFullYear();
  const years = Array.from({ length: 8 }, (_, i) => cy - i)
    .map(yr => `<button type="button" class="preset-btn" onclick="setPreset('y${yr}')">${yr}</button>`)
    .join("");
  const keys   = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const labels = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const curMonth = new Date().getMonth();
  // A future month of the current year has no data — disabled, not hidden, so
  // the row keeps a stable 12-button shape.
  const months = keys.map((k, i) => i <= curMonth
    ? `<button type="button" class="preset-btn" onclick="setPreset('${k}')">${labels[i]}</button>`
    : `<button type="button" class="preset-btn" disabled>${labels[i]}</button>`).join("");
  return `
<div class="preset-row"><span class="preset-row-label">Year</span>${years}</div>
<div class="preset-row"><span class="preset-row-label">${cy}</span>${months}</div>`;
}

/**
 * VERBATIM from allBacktest.js setPreset(), except the final three lines: this
 * form's inputs are #eb-from / #eb-to and there is no #crumbRange to update.
 * Do not "tidy" it — matching allBacktest exactly is the point.
 */
const PRESET_JS = `
function setPreset(p){
  var d=new Date(),y=d.getFullYear(),m=d.getMonth(),day=d.getDay();
  function fmt(dt){var yy=dt.getFullYear(),mm=String(dt.getMonth()+1).padStart(2,'0'),dd=String(dt.getDate()).padStart(2,'0');return yy+'-'+mm+'-'+dd;}
  var today=fmt(d);
  var monday=new Date(d); monday.setDate(d.getDate()-(day===0?6:day-1));
  var lastWeekMon=new Date(monday); lastWeekMon.setDate(lastWeekMon.getDate()-7);
  var lastWeekFri=new Date(lastWeekMon); lastWeekFri.setDate(lastWeekFri.getDate()+4);
  var fromVal, toVal;
  var monthMap={jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
  if(monthMap.hasOwnProperty(p)){
    var mi=monthMap[p];
    fromVal=fmt(new Date(y,mi,1));
    toVal=(mi<m)?fmt(new Date(y,mi+1,0)):(mi===m?today:fmt(new Date(y,mi+1,0)));
  } else if(/^y\\d{4}$/.test(p)){
    var yr=parseInt(p.slice(1));
    fromVal=yr+'-01-01';
    toVal=(yr===y)?today:(yr+'-12-31');
  } else {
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
    if(!presets[p]) return;
    fromVal=presets[p][0]; toVal=presets[p][1];
  }
  document.getElementById('eb-from').value=fromVal;
  document.getElementById('eb-to').value=toVal;
  var rl=document.getElementById('eb-range-label');
  if(rl) rl.textContent=fromVal+' \\u2192 '+toVal;
}`;

/**
 * Submit/Cancel wiring. The run itself is a background JOB — the GET navigates
 * to a progress page owned by backtestJobManager — so "Cancel" here can only
 * mean "I have not navigated yet, put the form back". It is shown ONLY between
 * submit and navigation, which is exactly the window in which it can act; once
 * the browser has left the page the progress page owns the run. It is therefore
 * NOT wired to any job-abort endpoint, and it does not pretend to be.
 */
const FORM_JS = `
(function(){
  var form=document.getElementById('eb-form');
  var run=document.getElementById('eb-run');
  var cancel=document.getElementById('eb-cancel');
  if(!form||!run||!cancel) return;
  form.addEventListener('submit',function(){
    run.disabled=true;
    run.textContent='Running\\u2026';
    cancel.style.display='';
  });
  cancel.addEventListener('click',function(){
    // The navigation is already in flight; stopping it is the browser's job.
    try{ window.stop(); }catch(e){}
    run.disabled=false;
    run.textContent='Run Backtest';
    cancel.style.display='none';
  });
})();`;

// ── The form ────────────────────────────────────────────────────────────────
/**
 * One plain-English sentence saying what THIS run actually does, so the page
 * does not rely on the reader knowing what "OPTION MODE" means. Shown on both
 * the empty form and the results page.
 */
function modeExplainerHTML(cfg, universeKey) {
  const c = cfg || earlyBird.getConfig();
  const tf = `${c.resolutionMins}-min`;
  const stock = earlyBird.tradesStock(c);
  const option = earlyBird.tradesOption(c);

  let what;
  if (stock && option) {
    what = `Trades <b>both</b>: the F&amp;O stocks that match NIFTY (${c.qty} shares each, up to ${c.maxConcurrent} at a time) ` +
           `<b>and</b> one NIFTY option (${c.optionLots} lot). The two run separately — the option is taken even if no stock matches.`;
  } else if (option) {
    what = `Buys <b>one NIFTY option</b> (${c.optionLots} lot) — a CE if the candle is green, a PE if it is red. ` +
           `<b>No stocks are looked at</b>, so the stock list makes no difference here.`;
  } else {
    what = `Buys or shorts the <b>F&amp;O stocks</b> that match NIFTY's direction — ${c.qty} shares each, up to ${c.maxConcurrent} at a time` +
           `${universeKey ? `, picked from the <b>${escHtml(universeKey)}</b> list` : ""}. NIFTY itself is only the filter, never traded.`;
  }

  return `<div class="eb-what">
  <span class="eb-what-t">What this run does</span>
  The day's <b>first ${tf} candle</b> (${escHtml(earlyBird._fmtMins(c.sessionStartMin))}–${escHtml(earlyBird._fmtMins(c.sessionStartMin + c.resolutionMins))}) decides everything.
  NIFTY must close with a strong body (at least ${c.minBodyPct}% of the candle) and only a small wick against the move (under ${c.maxOpposingWickPct}%) — green means it goes long, red means it goes short. If it does not, the day is skipped.
  ${what}
  <br/><b>Entry</b> is ₹${c.entryBufferPts} beyond that candle. The only exit is the common <b>profit lock</b> — no stop, no target.
  Nothing new is entered after ${escHtml(earlyBird._fmtMins(c.entryEndMin))}, and anything still open is closed on the day's last candle.
</div>`;
}

function renderForm(from, to, universeKey) {
  const cfg = earlyBird.getConfig();
  let unis = [];
  try { unis = universe.listUniverses().universes || []; } catch (_) { unis = []; }
  if (!unis.length) unis = [{ key: "FNO", label: "F&O universe", count: 0 }];

  const opts = unis.map(u =>
    `<option value="${escHtml(u.key)}"${u.key === universeKey ? " selected" : ""}>${escHtml(u.label)} (${u.count})</option>`
  ).join("");

  const body = `
<div class="crumbs">
  <span class="crumb crumb-mode">EARLYBIRD BACKTEST</span>
  <span class="crumb-sep">›</span>
  <span class="crumb crumb-strat">${escHtml(cfg.tradeMode.toUpperCase())} MODE</span>
  <span class="crumb-sep">›</span>
  <span class="crumb crumb-range">${escHtml(from)} → ${escHtml(to)}</span>
</div>
${modeExplainerHTML(cfg, cfg.tradeMode === "option" ? null : universeKey)}
<form method="GET" action="${ENDPOINT}" id="eb-form" class="run-bar">
  <div><label for="eb-from">From</label><input id="eb-from" type="date" name="from" value="${escHtml(from)}" required/></div>
  <div><label for="eb-to">To</label><input id="eb-to" type="date" name="to" value="${escHtml(to)}" required/></div>
  <div${cfg.tradeMode === "option" ? ' style="display:none;"' : ""}><label for="eb-uni">Universe</label><select id="eb-uni" name="universe">${opts}</select></div>
  <div><button type="submit" id="eb-run">Run Backtest</button></div>
  <div><button type="button" id="eb-cancel" class="cancel-btn" style="display:none;">✕ Cancel</button></div>
  <div>${clearCacheButtonHTML()}</div>
  <div>${settingsButtonHTML("earlyBird")}</div>
  <span class="run-bar-note">Range: <b id="eb-range-label">${escHtml(from)} → ${escHtml(to)}</b></span>
</form>

${PRESET_ROWS_HTML}
${presetYearMonthRowsHTML()}

<script>${PRESET_JS}
${FORM_JS}
${clearCacheJS()}</script>`;
  return pageShell("EarlyBird — Backtest", body, "earlyBirdBacktest");
}

// ── Per-day funnel table ────────────────────────────────────────────────────
function renderDayTable(dayRows) {
  if (!dayRows.length) return `<p class="m">No days simulated.</p>`;
  const rows = dayRows.map(d => {
    const nc = d.niftyCandle;
    const candle = nc
      ? `O ${num(nc.open)} H ${num(nc.high)} L ${num(nc.low)} C ${num(nc.close)}`
      : "—";
    const vpill = d.verdict === "NO SIGNAL" || d.verdict === "NO NIFTY DATA"
      ? `<span class="pill pill-none">${escHtml(d.verdict)}</span>`
      : `<span class="pill ${d.verdict.indexOf("LONG") >= 0 ? "pill-long" : "pill-short"}">${escHtml(d.verdict)}</span>`;
    return `<tr>
<td>${escHtml(d.date)}</td>
<td class="m" style="font-size:0.64rem;">${escHtml(candle)}</td>
<td>${vpill}</td>
<td>${d.scanned}</td>
<td>${d.confirmed}</td>
<td>${d.taken}</td>
<td class="${d.triggered ? "g" : "m"}">${d.triggered}</td>
<td class="${d.untriggered ? "r" : "m"}">${d.untriggered}</td>
<td>${d.trades}</td>
${pnlCell(d.pnl)}
<td class="m" style="font-size:0.62rem;max-width:340px;white-space:normal;">${escHtml(d.reason || "")}</td>
</tr>`;
  }).join("");

  return `<div class="tbl-scroll"><table>
<thead><tr>
<th>Date</th><th>NIFTY ${escHtml(earlyBird._fmtMins(earlyBird.getConfig().sessionStartMin))} candle</th><th>Verdict</th>
<th>Scanned</th><th>Confirmed</th><th>Taken</th><th>Triggered</th><th>Never triggered</th>
<th>Trades</th><th>Day P&amp;L</th><th>Reason</th>
</tr></thead><tbody>${rows}</tbody></table></div>`;
}

// ── Trade list ───────────────────────────────────────────────────────────────
//
// The server still renders a COMPLETE, no-JS table (renderTradeTable) — the CSV
// exports and a browser with JS off must keep working. The toolbar below adds a
// SECOND, client-rendered view over the same rows, driven by one embedded
// `TRADES` array so that filter / sort / paginate / copy / AI-export all read
// from a single source rather than three divergent ones.
//
// NOTHING here recomputes a rule. Every field is copied verbatim off the trade
// objects runEarlyBirdBacktest() produced; the only arithmetic is counting,
// summing and bucketing what is already there.
function renderTradeTable(trades) {
  if (!trades.length) {
    return `<p class="m">No trades. If days were tradeable but nothing filled, look at the
    <b>never triggered</b> column — that is this strategy's characteristic outcome.</p>`;
  }
  const rows = trades.map(t => `<tr>
<td><b>${escHtml(t.symbol)}</b></td>
<td>${sidePill(t.side)}</td>
<td class="m" style="font-size:0.64rem;">${escHtml(t.entry)}</td>
<td class="m" style="font-size:0.64rem;">${escHtml(t.exit)}</td>
<td>${num(t.entryLevel)}</td>
<td>${num(t.ePrice)}</td>
<td>${num(t.xPrice)}</td>
<td>${exitPill(t.exitType)}</td>
<td class="m">${num(t.rangePts)}</td>
<td class="m">${num(t.gapPct)}%</td>
<td class="m">${t.qty}</td>
<td class="${t.spotPts > 0 ? "g" : t.spotPts < 0 ? "r" : "m"}">${t.spotPts == null ? "—" : num(t.spotPts)}</td>
<td class="m">${fmtMoney(t.grossPnl)}</td>
<td class="m">${fmtMoney(t.charges)}</td>
${pnlCell(t.pnl)}
<td class="m">${t.held}</td>
<td class="m" style="font-size:0.62rem;max-width:300px;white-space:normal;">${escHtml(t.reason || "")}</td>
</tr>`).join("");

  return `<div class="tbl-scroll"><table>
<thead><tr>
<th>Symbol</th><th>Side</th><th>Entry time</th><th>Exit time</th>
<th>Level</th><th>Fill</th><th>Exit</th><th>Type</th>
<th title="The signal candle's high-low range.">Range</th><th>Gap</th><th>Qty</th>
<th>Spot pts</th><th>Gross</th><th>Charges</th><th>Net</th><th>Bars</th><th>Exit reason</th>
</tr></thead><tbody>${rows}</tbody></table></div>`;
}

/**
 * Embedded trade array for the client-side toolbar.
 *
 * `</script>` inside any string field (an exit reason is free text) would end the
 * <script> tag early and drop the rest of the JSON into the document as markup.
 * The type="application/json" + JSON.parse pattern is what every other backtest
 * page uses; the escape is the same one emaRsiStBacktest applies.
 *
 * MAX_EMBEDDED_TRADES caps the payload: a multi-year F&O run can produce tens of
 * thousands of trades and the browser has to sort them on every click. The
 * server-rendered table above and the CSV are NOT capped — the summary stats on
 * the page are computed server-side over the full set either way.
 */
const MAX_EMBEDDED_TRADES = 2000;

function tradesJsonTag(trades) {
  const capped = trades.length > MAX_EMBEDDED_TRADES ? trades.slice(-MAX_EMBEDDED_TRADES) : trades;
  const json = JSON.stringify(capped).replace(/<\/script>/gi, "<\\/script>");
  return `<script id="eb-trades-data" type="application/json">${json}</script>`;
}

/**
 * The trade-log toolbar + the client-rendered table it drives.
 * Mirrors the controls on emaRsiStBacktest: Day P&L toggle, Analytics toggle,
 * reason search, side filter, result filter, rows-per-page, copy, AI export,
 * pagination and column sorting.
 */
function tradeToolbarHTML(trades) {
  return `
<div class="tbar">
  <span class="tbar-label">Trade Log</span>
  <button id="ebDwToggle" type="button" class="tg-btn" onclick="ebToggleDayWise()" title="Day-wise P&amp;L summary">👁 Day P&amp;L</button>
  <button id="ebAnaToggle" type="button" class="tg-btn" onclick="ebToggleAnalytics()" title="Performance analytics">📊 Analytics</button>
  <input id="ebSearch" placeholder="Search reason…" oninput="ebFilter()" aria-label="Search symbol or exit reason"/>
  <select id="ebSide" onchange="ebFilter()" aria-label="Filter by side">
    <option value="">All Sides</option>
    <option value="LONG">LONG only</option>
    <option value="SHORT">SHORT only</option>
  </select>
  <select id="ebResult" onchange="ebFilter()" aria-label="Filter by result">
    <option value="">All Results</option>
    <option value="win">Wins only</option>
    <option value="loss">Losses only</option>
  </select>
  <select id="ebPP" onchange="ebFilter()" aria-label="Rows per page">
    <option value="5" selected>5/page</option>
    <option value="10">10/page</option>
    <option value="25">25/page</option>
    <option value="100">100/page</option>
    <option value="999999">All</option>
  </select>
  <span class="tbar-count" id="ebCount"></span>
  <button type="button" class="copy-btn" onclick="ebCopyTradeLog(this)">📋 Copy Trade Log</button>
  ${aiExportButton()}
  <button type="button" class="copy-btn" onclick="ebReset()">Reset</button>
</div>

<div id="ebDayWrap" style="display:none;margin-bottom:14px;">
  <div class="tbar">
    <span class="tbar-label">Day P&amp;L</span>
    <span class="tbar-count" id="ebDayCount"></span>
    <button type="button" class="copy-btn" onclick="ebCopyDayView(this)">📋 Copy Day P&amp;L</button>
  </div>
  <div class="tbl-scroll"><table>
    <thead><tr><th>Date</th><th>Trades</th><th>Wins</th><th>Losses</th><th>Day P&amp;L</th><th>Cumulative</th></tr></thead>
    <tbody id="ebDayBody"></tbody>
  </table></div>
</div>

<div id="ebAnaWrap" style="display:none;margin-bottom:14px;">
  <div class="ana-grid">
    <div class="ana-card"><h3>🔥 Win / loss streaks</h3><div id="ebAnaStreaks"></div></div>
    <div class="ana-card"><h3>📅 Best / worst day</h3><div id="ebAnaDays"></div></div>
    <div class="ana-card"><h3>📊 Net P&amp;L distribution</h3><div id="ebAnaDist"></div></div>
    <div class="ana-card"><h3>🚪 By exit type</h3><div id="ebAnaExit"></div></div>
    <div class="ana-card"><h3>🏷 Top symbols by net P&amp;L</h3><div id="ebAnaSym"></div></div>
    <div class="ana-card"><h3>⏱ By bars held</h3><div id="ebAnaHold"></div></div>
  </div>
  <p class="sub" style="margin:8px 0 0;">Analytics follow the filters above — narrow the log and every panel recomputes over that subset.</p>
</div>

<div class="tbl-scroll"><table id="ebTable" data-own-pager>
<thead><tr>
<th class="sortable" onclick="ebSort('symbol')"     id="ebh-symbol">Symbol<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('side')"       id="ebh-side">Side<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('entry')"      id="ebh-entry">Entry time<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('exit')"       id="ebh-exit">Exit time<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('entryLevel')" id="ebh-entryLevel" title="The price the pending order sat at — the signal candle's high (buy) or low (sell), plus the buffer.">Level<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('ePrice')"     id="ebh-ePrice" title="The price actually paid, after slippage.">Fill<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('xPrice')"     id="ebh-xPrice">Exit<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('exitType')"   id="ebh-exitType" title="How the trade ended: the profit lock, or still open at the session end.">Type<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('rangePts')"   id="ebh-rangePts" title="The signal candle's high-low range.">Range<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('gapPct')"     id="ebh-gapPct" title="How far the stock opened from the previous day's close, in percent.">Gap<span class="arw"></span></th>
<th>Qty</th>
<th class="sortable" onclick="ebSort('spotPts')"    id="ebh-spotPts" title="How far NIFTY itself moved on the trade, in index points.">Spot pts<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('grossPnl')"   id="ebh-grossPnl" title="Profit or loss before brokerage and taxes.">Gross<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('charges')"    id="ebh-charges">Charges<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('pnl')"        id="ebh-pnl" title="Profit or loss after brokerage and taxes — the real number.">Net<span class="arw"></span></th>
<th class="sortable" onclick="ebSort('held')"       id="ebh-held" title="How many candles the trade stayed open.">Bars<span class="arw"></span></th>
<th>Exit reason</th>
</tr></thead><tbody id="ebBody"></tbody></table></div>
<div class="pag" id="ebPag"></div>
${trades.length > MAX_EMBEDDED_TRADES ? `<div class="notes warn" style="margin-top:10px;">Showing the latest
${MAX_EMBEDDED_TRADES.toLocaleString()} of ${trades.length.toLocaleString()} trades in this interactive log for
browser performance. Every headline figure, breakdown and CSV on this page covers <b>all</b>
${trades.length.toLocaleString()} trades.</div>` : ""}`;
}

/**
 * The client script behind the toolbar. Plain ES5 in a template literal, the
 * same shape every other backtest page uses. It reads TRADES and never touches
 * any strategy rule: filtering is string/sign tests, sorting is a comparator,
 * and every analytics panel is a count, a sum or a bucket over t.pnl / t.held /
 * t.exitType / t.symbol as the engine already wrote them.
 */
function tradeToolbarJS(runKey) {
  return `
var TRADES = JSON.parse(document.getElementById('eb-trades-data').textContent);
var ebFiltered = TRADES.slice();
var ebSortCol = 'entry', ebSortDir = 1, ebPage = 1, ebPP = 5, ebPages = 1;
// The log table pages from the server over the FULL trade list (the embed above
// is capped); ebFiltered stays client-side for Day P&L / Analytics / Copy.
var EB_RUN_KEY = '${runKey || ""}', EB_TRADES_URL = '${ENDPOINT}/trades';
var EB_QOPTS = { searchFields: ['symbol','reason','exitType','entryReason'], winIncludesZero: false, defaultDir: 'asc' };
${tradesPagerClientJS()}

function ebMoney(v){
  if(v===null||v===undefined||!isFinite(v)) return '\\u2014';
  var s='\\u20b9'+Math.abs(v).toLocaleString('en-IN',{maximumFractionDigits:2});
  return v<0?'-'+s:s;
}
function ebNum(v,dp){ return (typeof v==='number'&&isFinite(v))?v.toFixed(dp==null?2:dp):'\\u2014'; }
function ebEsc(v){
  return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function ebDayOf(t){ return t.entry?String(t.entry).split(',')[0].trim():'Unknown'; }

function ebFilter(){
  var q=(document.getElementById('ebSearch').value||'').toLowerCase();
  var side=document.getElementById('ebSide').value;
  var res=document.getElementById('ebResult').value;
  ebPP=parseInt(document.getElementById('ebPP').value,10)||5;
  ebPage=1;
  ebFiltered=TRADES.filter(function(t){
    if(side && t.side!==side) return false;
    if(res==='win'  && !(t.pnl>0)) return false;
    if(res==='loss' && !(t.pnl<0)) return false;
    if(q){
      var hay=((t.symbol||'')+' '+(t.reason||'')+' '+(t.exitType||'')+' '+(t.entryReason||'')).toLowerCase();
      if(hay.indexOf(q)<0) return false;
    }
    return true;
  });
  ebApplySort();
}

function ebSort(col){
  if(ebSortCol===col){ ebSortDir*=-1; } else { ebSortCol=col; ebSortDir=1; }
  ebPage=1;
  // The arrow lives in its own <span class="arw">, so the header LABEL is never
  // rewritten — repeated clicks cannot stack arrows onto the text.
  var arws=document.querySelectorAll('#ebTable th .arw');
  for(var i=0;i<arws.length;i++) arws[i].textContent='';
  var h=document.getElementById('ebh-'+col);
  if(h){ var a=h.querySelector('.arw'); if(a) a.textContent=ebSortDir===1?' \\u25b2':' \\u25bc'; }
  ebApplySort();
}

function ebApplySort(){
  // Dates sort on the unix timestamp the engine already stamped, never on the
  // DD/MM/YYYY string — string order would interleave months.
  var key = ebSortCol==='entry' ? 'entryTs' : ebSortCol==='exit' ? 'exitTs' : ebSortCol;
  ebFiltered.sort(function(a,b){
    var av=a[key], bv=b[key];
    if(av==null) av=ebSortDir===1?Infinity:-Infinity;
    if(bv==null) bv=ebSortDir===1?Infinity:-Infinity;
    if(typeof av==='string'||typeof bv==='string'){
      av=String(av); bv=String(bv);
      return av<bv?-ebSortDir:av>bv?ebSortDir:0;
    }
    return (av-bv)*ebSortDir;
  });
  ebRender();
}

function ebRender(){
  btFetchTrades(EB_TRADES_URL, EB_RUN_KEY, {
    page: ebPage, pageSize: btPageSizeParam(ebPP), sort: ebSortCol, dir: ebSortDir===1?'asc':'desc',
    search: document.getElementById('ebSearch').value||'', side: document.getElementById('ebSide').value, result: document.getElementById('ebResult').value
  }, TRADES, EB_QOPTS, ebRenderRows);
}
function ebRenderRows(r){
  ebPage=r.page; ebPages=r.pages;
  var tb=document.getElementById('ebBody');
  document.getElementById('ebCount').textContent=btRangeLabel(r);
  var slice=r.rows;
  if(!slice.length){
    tb.innerHTML='<tr><td colspan="17" class="m" style="text-align:center;padding:18px;">No trades match these filters.</td></tr>';
    document.getElementById('ebPag').innerHTML='';
    if(ebAnaVisible) ebRenderAnalytics();
    return;
  }
  var out='';
  for(var i=0;i<slice.length;i++){
    var t=slice[i];
    var sideCls=t.side==='SHORT'?'pill-short':'pill-long';
    var exCls=t.exitType==='PROFIT_LOCK'?'pill-target':'pill-eod';
    var pc=(t.pnl==null||!isFinite(t.pnl))?'m':(t.pnl>=0?'g':'r');
    out+='<tr>'
      +'<td><b>'+ebEsc(t.symbol)+'</b></td>'
      +'<td><span class="pill '+sideCls+'">'+ebEsc(t.side)+'</span></td>'
      +'<td class="m" style="font-size:0.64rem;">'+ebEsc(t.entry)+'</td>'
      +'<td class="m" style="font-size:0.64rem;">'+ebEsc(t.exit)+'</td>'
      +'<td>'+ebNum(t.entryLevel)+'</td>'
      +'<td>'+ebNum(t.ePrice)+'</td>'
      +'<td>'+ebNum(t.xPrice)+'</td>'
      +'<td><span class="pill '+exCls+'">'+ebEsc(t.exitType)+'</span></td>'
      +'<td class="m">'+ebNum(t.rangePts)+'</td>'
      +'<td class="m">'+ebNum(t.gapPct)+'%</td>'
      +'<td class="m">'+ebEsc(t.qty)+'</td>'
      +'<td class="'+(t.spotPts>0?'g':t.spotPts<0?'r':'m')+'">'+(t.spotPts==null?'—':ebNum(t.spotPts))+'</td>'
      +'<td class="m">'+ebMoney(t.grossPnl)+'</td>'
      +'<td class="m">'+ebMoney(t.charges)+'</td>'
      +'<td class="'+pc+'" style="font-weight:700;">'+ebMoney(t.pnl)+'</td>'
      +'<td class="m">'+ebEsc(t.held)+'</td>'
      +'<td class="m" style="font-size:0.62rem;max-width:300px;white-space:normal;">'+ebEsc(t.reason||'')+'</td>'
      +'</tr>';
  }
  tb.innerHTML=out;
  ebRenderPag();
  if(ebAnaVisible) ebRenderAnalytics();
}

function ebRenderPag(){
  var bar=document.getElementById('ebPag');
  var pages=ebPages;
  if(pages<=1){ bar.innerHTML=''; return; }
  var h='<button type="button" onclick="ebGoPage('+(ebPage-1)+')"'+(ebPage===1?' disabled':'')+'>\\u2190 Prev</button>';
  h+='<span class="pag-info">Page '+ebPage+' of '+pages+'</span>';
  var lo=Math.max(1,ebPage-2), hi=Math.min(pages,ebPage+2);
  for(var p=lo;p<=hi;p++) h+='<button type="button" class="'+(p===ebPage?'active':'')+'" onclick="ebGoPage('+p+')">'+p+'</button>';
  h+='<button type="button" onclick="ebGoPage('+(ebPage+1)+')"'+(ebPage===pages?' disabled':'')+'>Next \\u2192</button>';
  bar.innerHTML=h;
}

function ebGoPage(p){
  var pages=ebPages;
  ebPage=Math.max(1,Math.min(pages,p));
  ebRender();
}

function ebReset(){
  document.getElementById('ebSearch').value='';
  document.getElementById('ebSide').value='';
  document.getElementById('ebResult').value='';
  document.getElementById('ebPP').value='5';
  var arws=document.querySelectorAll('#ebTable th .arw');
  for(var i=0;i<arws.length;i++) arws[i].textContent='';
  ebSortCol='entry'; ebSortDir=1; ebPP=5; ebPage=1;
  ebFiltered=TRADES.slice();
  ebApplySort();
}

// ── Day P&L ────────────────────────────────────────────────────────────────
// Groups the SAME trade rows by entry date. It does not re-derive any per-day
// funnel figure — the server-rendered per-day table above still owns scanned /
// confirmed / taken / triggered, which are plan facts, not trade facts.
function ebBuildDays(){
  var map={}, order=[];
  TRADES.forEach(function(t){
    var d=ebDayOf(t);
    if(!map[d]){ map[d]={date:d,ts:t.entryTs||0,trades:0,wins:0,losses:0,pnl:0}; order.push(d); }
    var r=map[d];
    r.trades++;
    if(typeof t.pnl==='number'&&isFinite(t.pnl)){
      r.pnl+=t.pnl;
      if(t.pnl>0) r.wins++; else if(t.pnl<0) r.losses++;
    }
    if((t.entryTs||0)<r.ts||!r.ts) r.ts=t.entryTs||r.ts;
  });
  var days=order.map(function(d){return map[d];}).sort(function(a,b){return a.ts-b.ts;});
  var cum=0;
  days.forEach(function(d){ cum+=d.pnl; d.cum=cum; });
  return days;
}

function ebRenderDays(){
  var days=ebBuildDays();
  window._ebDays=days;
  var out='';
  days.forEach(function(d){
    out+='<tr><td>'+ebEsc(d.date)+'</td><td>'+d.trades+'</td>'
      +'<td class="g">'+d.wins+'</td><td class="r">'+d.losses+'</td>'
      +'<td class="'+(d.pnl>=0?'g':'r')+'" style="font-weight:700;">'+ebMoney(d.pnl)+'</td>'
      +'<td class="'+(d.cum>=0?'g':'r')+'" style="font-weight:700;">'+ebMoney(d.cum)+'</td></tr>';
  });
  document.getElementById('ebDayBody').innerHTML=out||'<tr><td colspan="6" class="m" style="text-align:center;padding:18px;">No trading days.</td></tr>';
  document.getElementById('ebDayCount').textContent=days.length+' day(s) with a trade';
}

var ebDwVisible=false;
function ebToggleDayWise(){
  ebDwVisible=!ebDwVisible;
  document.getElementById('ebDayWrap').style.display=ebDwVisible?'block':'none';
  document.getElementById('ebDwToggle').classList.toggle('active',ebDwVisible);
  if(ebDwVisible) ebRenderDays();
}

// ── Analytics ──────────────────────────────────────────────────────────────
var ebAnaVisible=false;
function ebToggleAnalytics(){
  ebAnaVisible=!ebAnaVisible;
  document.getElementById('ebAnaWrap').style.display=ebAnaVisible?'block':'none';
  document.getElementById('ebAnaToggle').classList.toggle('active',ebAnaVisible);
  if(ebAnaVisible) ebRenderAnalytics();
}

function ebStat(val,label,cls){
  return '<div class="ana-stat"><span class="ana-stat-val'+(cls?' '+cls:'')+'">'+val+'</span>'
    +'<span class="ana-stat-label">'+label+'</span></div>';
}
// One horizontal bar, width proportional to the biggest count in the panel.
function ebBar(key,n,max,color){
  var pct=max>0?Math.max(2,Math.round((n/max)*100)):2;
  return '<div class="dist-row"><span class="dist-key">'+ebEsc(key)+'</span>'
    +'<span class="dist-bar" style="width:'+pct+'%;background:'+color+';"></span>'
    +'<span class="dist-n">'+n+'</span></div>';
}

function ebRenderAnalytics(){
  // Chronological, because streaks and the equity path are order-dependent.
  var tr=ebFiltered.slice().sort(function(a,b){ return (a.entryTs||0)-(b.entryTs||0); });

  if(!tr.length){
    ['ebAnaStreaks','ebAnaDays','ebAnaDist','ebAnaExit','ebAnaSym','ebAnaHold'].forEach(function(id){
      document.getElementById(id).innerHTML='<p class="m" style="font-size:0.65rem;">No trades in the current filter.</p>';
    });
    return;
  }

  // ── Streaks
  var maxW=0,maxL=0,curW=0,curL=0,wRuns=[],lRuns=[];
  tr.forEach(function(t){
    if(t.pnl>0){ curW++; if(curL>0){lRuns.push(curL);} curL=0; if(curW>maxW) maxW=curW; }
    else if(t.pnl<0){ curL++; if(curW>0){wRuns.push(curW);} curW=0; if(curL>maxL) maxL=curL; }
  });
  if(curW>0) wRuns.push(curW);
  if(curL>0) lRuns.push(curL);
  function avg(a){ return a.length?(a.reduce(function(x,y){return x+y;},0)/a.length).toFixed(1):'0'; }
  // Equity path over the filtered subset — same walk computeStats does server-side.
  var eq=0,peak=0,dd=0;
  tr.forEach(function(t){ eq+=(t.pnl||0); if(eq>peak) peak=eq; if(eq-peak<dd) dd=eq-peak; });
  document.getElementById('ebAnaStreaks').innerHTML=
    ebStat(maxW,'Best win streak','g')
    +ebStat(maxL,'Worst loss streak','r')
    +ebStat(avg(wRuns),'Avg win streak')
    +ebStat(avg(lRuns),'Avg loss streak')
    +ebStat(ebMoney(dd),'Max drawdown (filtered)','r');

  // ── Best / worst day
  var dmap={};
  tr.forEach(function(t){
    var d=ebDayOf(t);
    if(!dmap[d]) dmap[d]={pnl:0,n:0};
    dmap[d].pnl+=(t.pnl||0); dmap[d].n++;
  });
  var dkeys=Object.keys(dmap);
  var best=null,worst=null,green=0,red=0,dsum=0;
  dkeys.forEach(function(k){
    var v=dmap[k].pnl;
    dsum+=v;
    if(v>=0) green++; else red++;
    if(best===null||v>dmap[best].pnl) best=k;
    if(worst===null||v<dmap[worst].pnl) worst=k;
  });
  document.getElementById('ebAnaDays').innerHTML=
    ebStat(ebMoney(dmap[best].pnl),'Best day \\u2014 '+ebEsc(best)+' ('+dmap[best].n+' trades)','g')
    +ebStat(ebMoney(dmap[worst].pnl),'Worst day \\u2014 '+ebEsc(worst)+' ('+dmap[worst].n+' trades)','r')
    +ebStat(green,'Green days ('+Math.round((green/dkeys.length)*100)+'%)','g')
    +ebStat(red,'Red days ('+Math.round((red/dkeys.length)*100)+'%)','r')
    +ebStat(ebMoney(dsum/dkeys.length),'Avg day P&L');

  // ── Net P&L distribution. Buckets are a plain linear split of the observed
  //    range — a presentation choice, not a threshold the strategy uses.
  var vals=tr.map(function(t){ return (typeof t.pnl==='number'&&isFinite(t.pnl))?t.pnl:0; });
  var lo=Math.min.apply(null,vals), hi=Math.max.apply(null,vals);
  var nb=Math.min(10,Math.max(4,Math.ceil(Math.sqrt(vals.length))));
  var span=(hi-lo)||1, step=span/nb;
  var counts=[]; for(var b=0;b<nb;b++) counts.push(0);
  vals.forEach(function(v){
    var idx=Math.floor((v-lo)/step);
    if(idx<0) idx=0; if(idx>=nb) idx=nb-1;
    counts[idx]++;
  });
  var cmax=Math.max.apply(null,counts);
  var dh='';
  for(var k=0;k<nb;k++){
    var b0=lo+k*step, b1=lo+(k+1)*step;
    dh+=ebBar(ebMoney(Math.round(b0))+'\\u2192'+ebMoney(Math.round(b1)),counts[k],cmax,
      (b1<=0?'var(--red)':(b0>=0?'var(--green)':'var(--accent)')));
  }
  document.getElementById('ebAnaDist').innerHTML=dh;

  // ── By exit type
  var xm={};
  tr.forEach(function(t){
    var x=t.exitType||'\\u2014';
    if(!xm[x]) xm[x]={n:0,w:0,pnl:0};
    xm[x].n++; if(t.pnl>0) xm[x].w++; xm[x].pnl+=(t.pnl||0);
  });
  var xk=Object.keys(xm).sort(function(a,b){ return xm[b].n-xm[a].n; });
  var xmax=xk.length?xm[xk[0]].n:0;
  var xh='';
  xk.forEach(function(x){
    var d=xm[x];
    xh+=ebBar(x+' '+Math.round((d.w/d.n)*100)+'% WR',d.n,xmax,d.pnl>=0?'var(--green)':'var(--red)');
    xh+='<div class="dist-row"><span class="dist-key"></span><span class="dist-n '+(d.pnl>=0?'g':'r')+'">'+ebMoney(d.pnl)+'</span></div>';
  });
  document.getElementById('ebAnaExit').innerHTML=xh;

  // ── Top symbols by |net|
  var sm={};
  tr.forEach(function(t){
    var y=t.symbol||'\\u2014';
    if(!sm[y]) sm[y]={n:0,pnl:0};
    sm[y].n++; sm[y].pnl+=(t.pnl||0);
  });
  var sk=Object.keys(sm).sort(function(a,b){ return Math.abs(sm[b].pnl)-Math.abs(sm[a].pnl); }).slice(0,10);
  var smax=0; sk.forEach(function(y){ if(Math.abs(sm[y].pnl)>smax) smax=Math.abs(sm[y].pnl); });
  var sh='';
  sk.forEach(function(y){
    var d=sm[y];
    var pct=smax>0?Math.max(2,Math.round((Math.abs(d.pnl)/smax)*100)):2;
    sh+='<div class="dist-row"><span class="dist-key">'+ebEsc(y)+'</span>'
      +'<span class="dist-bar" style="width:'+pct+'%;background:'+(d.pnl>=0?'var(--green)':'var(--red)')+';"></span>'
      +'<span class="dist-n '+(d.pnl>=0?'g':'r')+'">'+ebMoney(d.pnl)+' ('+d.n+')</span></div>';
  });
  document.getElementById('ebAnaSym').innerHTML=sh;

  // ── By bars held
  var hm={};
  tr.forEach(function(t){
    var h=t.held||0;
    var b= h<=1?'1 bar' : h<=2?'2 bars' : h<=4?'3-4 bars' : h<=8?'5-8 bars' : '9+ bars';
    if(!hm[b]) hm[b]={n:0,w:0,pnl:0};
    hm[b].n++; if(t.pnl>0) hm[b].w++; hm[b].pnl+=(t.pnl||0);
  });
  var order=['1 bar','2 bars','3-4 bars','5-8 bars','9+ bars'].filter(function(b){ return hm[b]; });
  var hmax=0; order.forEach(function(b){ if(hm[b].n>hmax) hmax=hm[b].n; });
  var hh='';
  order.forEach(function(b){
    var d=hm[b];
    hh+=ebBar(b+' '+Math.round((d.w/d.n)*100)+'% WR',d.n,hmax,d.pnl>=0?'var(--green)':'var(--red)');
    hh+='<div class="dist-row"><span class="dist-key"></span><span class="dist-n '+(d.pnl>=0?'g':'r')+'">'+ebMoney(d.pnl)+'</span></div>';
  });
  document.getElementById('ebAnaHold').innerHTML=hh;
}

// ── Clipboard ──────────────────────────────────────────────────────────────
function ebDoCopy(text,btn,label){
  var orig='\\ud83d\\udccb Copy '+label;
  function ok(){
    if(!btn) return;
    btn.classList.add('copied'); btn.textContent='\\u2705 Copied!';
    setTimeout(function(){ btn.classList.remove('copied'); btn.textContent=orig; },2000);
  }
  function fallback(){
    var ta=document.createElement('textarea');
    ta.value=text; ta.style.position='fixed'; ta.style.opacity='0';
    document.body.appendChild(ta); ta.select();
    try{ document.execCommand('copy'); }catch(e){}
    document.body.removeChild(ta); ok();
  }
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(ok).catch(fallback);
  } else fallback();
}

function ebCopyTradeLog(btn){
  var lines=['Symbol\\tSide\\tEntry\\tExit\\tLevel\\tFill\\tExitPrice\\tType\\tRange\\tGap%\\tQty\\tGross\\tCharges\\tNet\\tBars\\tExit reason'];
  ebFiltered.forEach(function(t){
    lines.push([t.symbol,t.side,t.entry,t.exit,t.entryLevel,t.ePrice,t.xPrice,
      t.exitType,t.rangePts,t.gapPct,t.qty,t.grossPnl,t.charges,t.pnl,t.held,t.reason]
      .map(function(v){ return v==null?'':String(v).replace(/[\\t\\r\\n]+/g,' '); }).join('\\t'));
  });
  ebDoCopy(lines.join('\\n'),btn,'Trade Log');
}

function ebCopyDayView(btn){
  var days=window._ebDays||ebBuildDays();
  var lines=['Date\\tTrades\\tWins\\tLosses\\tDay P&L\\tCumulative'];
  days.forEach(function(d){
    lines.push(d.date+'\\t'+d.trades+'\\t'+d.wins+'\\t'+d.losses+'\\t'+d.pnl.toFixed(2)+'\\t'+d.cum.toFixed(2));
  });
  ebDoCopy(lines.join('\\n'),btn,'Day P&L');
}

ebFilter();
`;
}

function renderBreakdown(title, rowsHtml, headers) {
  return `<h2>${escHtml(title)}</h2><div class="tbl-scroll"><table>
<thead><tr>${headers.map(h => `<th>${escHtml(h)}</th>`).join("")}</tr></thead>
<tbody>${rowsHtml}</tbody></table></div>`;
}

/** Universe <option>s for the results page's Run Again form. */
function rerunUniverseOptions(selected) {
  let unis = [];
  try { unis = universe.listUniverses().universes || []; } catch (_) { unis = []; }
  if (!unis.length) unis = [{ key: "FNO", label: "F&O universe", count: 0 }];
  return unis.map(u =>
    `<option value="${escHtml(u.key)}"${u.key === selected ? " selected" : ""}>${escHtml(u.label)} (${u.count})</option>`
  ).join("");
}

/**
 * "Run Again", with optional per-year / per-month splitting.
 *
 * Modelled on emaRsiStBacktest's control, with one difference that matters here:
 * the UNIVERSE is carried through. Dropping it would silently re-run every split
 * tab against EARLYBIRD_UNIVERSE instead of the universe the results on screen
 * were actually produced from, and the two runs would not be comparable.
 *
 * A split opens one tab per period. Each is an independent background job and
 * backtestJobManager serialises them, so the tabs queue rather than fighting for
 * the same memory budget.
 */
const RERUN_JS = `
function ebRunAgain(){
  var f=document.getElementById('rr-from').value;
  var t=document.getElementById('rr-to').value;
  var u=document.getElementById('rr-uni').value;
  if(!f||!t){ alert('Set both From and To dates.'); return; }
  if(f>t){ alert("'From' is after 'To'."); return; }
  var base=${JSON.stringify(ENDPOINT)};
  function url(a,b){
    return base+'?from='+encodeURIComponent(a)+'&to='+encodeURIComponent(b)+'&universe='+encodeURIComponent(u);
  }
  var byYear=document.getElementById('rr-years').checked;
  var byMonth=document.getElementById('rr-months').checked;
  if(byYear){
    var fy=parseInt(f.split('-')[0],10), ty=parseInt(t.split('-')[0],10);
    for(var y=fy;y<=ty;y++){
      var yf=(y===fy)?f:(y+'-01-01');
      var yt=(y===ty)?t:(y+'-12-31');
      window.open(url(yf,yt),'_blank');
    }
    return;
  }
  if(byMonth){
    var fp=f.split('-'), tp=t.split('-');
    var cm=parseInt(fp[0],10)*12+(parseInt(fp[1],10)-1);
    var em=parseInt(tp[0],10)*12+(parseInt(tp[1],10)-1);
    for(var m=cm;m<=em;m++){
      var yr=Math.floor(m/12), mo=m%12;
      var pad=String(mo+1).padStart(2,'0');
      var mf=(m===cm)?f:(yr+'-'+pad+'-01');
      // Day 0 of the NEXT month is the last day of THIS one — leap years included.
      var last=new Date(Date.UTC(yr,mo+1,0)).getUTCDate();
      var mt=(m===em)?t:(yr+'-'+pad+'-'+String(last).padStart(2,'0'));
      window.open(url(mf,mt),'_blank');
    }
    return;
  }
  window.location=url(f,t);
}`;

function renderResults(from, to, universeKey, stats, result, meta) {
  const cfg = earlyBird.getConfig();
  const f = result.funnel;
  const inf = (x) => x === Infinity ? "∞" : x;

  // ── Breakdown by exit type
  const exitRows = ["PROFIT_LOCK", "SESSION_END"].map(x => {
    const s = subsetStats(result.trades.filter(t => t.exitType === x));
    return `<tr><td>${exitPill(x)}</td><td>${s.n}</td><td>${s.wins}</td><td>${s.winRate}%</td>${pnlCell(s.pnl)}</tr>`;
  }).join("");

  // ── Breakdown by side
  const sideRows = ["LONG", "SHORT"].map(x => {
    const s = subsetStats(result.trades.filter(t => t.side === x));
    return `<tr><td>${sidePill(x)}</td><td>${s.n}</td><td>${s.wins}</td><td>${s.winRate}%</td>${pnlCell(s.pnl)}</tr>`;
  }).join("");

  // ── Breakdown per symbol
  const symRows = result.perSymbol.map(s => `<tr>
<td><b>${escHtml(s.symbol)}</b></td><td>${s.trades}</td><td>${s.wins}</td>
<td>${s.trades ? _r2((s.wins / s.trades) * 100) : 0}%</td>
${pnlCell(s.pnl)}<td class="m">${s.triggered}</td><td class="${s.untriggered ? "r" : "m"}">${s.untriggered}</td>
</tr>`).join("") || `<tr><td colspan="7" class="m">No symbol produced a setup.</td></tr>`;

  const verdictMix = Object.entries(result.niftyVerdicts)
    .sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ") || "—";

  const trigRate = f.taken ? _r2((f.triggered / f.taken) * 100) : 0;

  const body = `
<div class="crumbs">
  <span class="crumb crumb-mode">EARLYBIRD BACKTEST</span>
  <span class="crumb-sep">›</span>
  <span class="crumb crumb-strat">${escHtml(cfg.tradeMode.toUpperCase())} MODE</span>
  <span class="crumb-sep">›</span>
  <span class="crumb crumb-range">${escHtml(from)} → ${escHtml(to)}</span>
  <span class="crumb-meta">${cfg.tradeMode === "option"
    ? `NIFTY option · ${f.daysSeen} session(s) · ${cfg.optionLots} lot(s)`
    : `${escHtml(universeKey)} · ${f.daysSeen} session(s) · ${cfg.qty} shares/stock`} · charges ${fmtMoney(stats.totalCharges)}</span>
</div>

${modeExplainerHTML(cfg, cfg.tradeMode === "option" ? null : universeKey)}

<h2>Headline</h2>
<div class="stat-grid">
  <div class="sc"><div class="sc-label">Net P&amp;L</div><div class="sc-val" style="color:${stats.totalPnl >= 0 ? "var(--green)" : "var(--red)"};">${fmtMoney(stats.totalPnl)}</div><div class="sc-sub">after slippage + charges</div></div>
  <div class="sc"><div class="sc-label">Trades</div><div class="sc-val">${stats.totalTrades}</div><div class="sc-sub">${stats.wins}W / ${stats.losses}L</div></div>
  <div class="sc"><div class="sc-label">Win Rate</div><div class="sc-val">${stats.winRate}%</div><div class="sc-sub">of closed trades</div></div>
  <div class="sc"><div class="sc-label">Profit Factor</div><div class="sc-val">${inf(stats.profitFactor)}</div><div class="sc-sub">gross win ÷ gross loss</div></div>
  <div class="sc"><div class="sc-label">Avg Win</div><div class="sc-val g">${fmtMoney(stats.avgWin)}</div><div class="sc-sub">${stats.wins} winners</div></div>
  <div class="sc"><div class="sc-label">Avg Loss</div><div class="sc-val r">${fmtMoney(stats.avgLoss)}</div><div class="sc-sub">${stats.losses} losers</div></div>
  <div class="sc"><div class="sc-label">Max Drawdown</div><div class="sc-val r">${fmtMoney(stats.maxDrawdown)}</div><div class="sc-sub">peak-to-trough equity</div></div>
  <div class="sc"><div class="sc-label">Expectancy</div><div class="sc-val">${fmtMoney(stats.expectancy)}</div><div class="sc-sub">per trade</div></div>
</div>

<h2>Funnel — where the days and the setups went</h2>
<div class="stat-grid">
  <div class="sc"><div class="sc-label">Sessions</div><div class="sc-val">${f.daysSeen}</div><div class="sc-sub">${f.tradeableDays} tradeable · ${f.noSignalDays} no-signal</div></div>
  <div class="sc"><div class="sc-label">Stocks scanned</div><div class="sc-val">${f.scanned.toLocaleString()}</div><div class="sc-sub">symbol-days examined</div></div>
  <div class="sc"><div class="sc-label">Confirmed</div><div class="sc-val">${f.confirmed.toLocaleString()}</div><div class="sc-sub">matched NIFTY's shape + direction</div></div>
  <div class="sc"><div class="sc-label">Taken</div><div class="sc-val">${f.taken}</div><div class="sc-sub">capped at ${cfg.maxConcurrent}/day, tightest risk first</div></div>
  ${earlyBird.tradesOption(cfg) ? `<div class="sc"><div class="sc-label">Option days</div><div class="sc-val">${f.optTaken || 0}</div><div class="sc-sub">${f.optTriggered || 0} triggered · ${f.optUntriggered || 0} never</div></div>` : ""}
  <div class="sc"><div class="sc-label">Triggered</div><div class="sc-val g">${f.triggered}</div><div class="sc-sub">${trigRate}% of taken setups filled</div></div>
  <div class="sc"><div class="sc-label">NEVER triggered</div><div class="sc-val r">${f.untriggered}</div><div class="sc-sub">pending order untouched all session</div></div>
  <div class="sc"><div class="sc-label">NIFTY verdicts</div><div class="sc-val" style="font-size:0.72rem;">${escHtml(verdictMix)}</div><div class="sc-sub">index candle outcome mix</div></div>
  <div class="sc"><div class="sc-label">Data</div><div class="sc-val" style="font-size:0.72rem;">${meta.symbolsWithData}/${meta.symbolsRequested}</div><div class="sc-sub">symbols with history · ${meta.noData} none · ${meta.failed} failed</div></div>
</div>

${renderBreakdown("Breakdown by exit type", exitRows, ["Exit", "Trades", "Wins", "Win rate", "Net P&L"])}
${renderBreakdown("Breakdown by side", sideRows, ["Side", "Trades", "Wins", "Win rate", "Net P&L"])}

<details><summary>Per-symbol breakdown (${result.perSymbol.length} symbol(s) with a setup)</summary>
<div class="det-body"><div class="tbl-scroll"><table>
<thead><tr><th>Symbol</th><th>Trades</th><th>Wins</th><th>Win rate</th><th>Net P&amp;L</th><th>Triggered</th><th>Never triggered</th></tr></thead>
<tbody>${symRows}</tbody></table></div></div></details>

<details open><summary>Per-day funnel (${result.dayRows.length} session(s)) — NIFTY candle, verdict, scanned/confirmed/taken/triggered, day P&amp;L</summary>
<div class="det-body">${renderDayTable(result.dayRows)}</div></details>

<h2>Trade log</h2>
${result.trades.length ? tradeToolbarHTML(result.trades) : renderTradeTable(result.trades)}

<details><summary>Plain table — all ${result.trades.length} trade(s), unfiltered (works with JavaScript off)</summary>
<div class="det-body">${renderTradeTable(result.trades)}</div></details>

<details><summary>No-trade days (${result.noTrade.length}) — why nothing was taken</summary>
<div class="det-body"><div class="tbl-scroll"><table>
<thead><tr><th>Date</th><th>Reason</th></tr></thead><tbody>
${result.noTrade.map(d => `<tr><td>${escHtml(d.date)}</td><td class="m" style="white-space:normal;">${escHtml(d.reason)}</td></tr>`).join("") || `<tr><td colspan="2" class="m">Every session was tradeable.</td></tr>`}
</tbody></table></div></div></details>

<div class="dl-row">
<a class="dl-link" href="${ENDPOINT}/csv?jobId=${escHtml(meta.jobId || "")}">⤓ Download trades CSV</a>
<a class="dl-link" href="${ENDPOINT}/days.csv?jobId=${escHtml(meta.jobId || "")}">⤓ Download per-day funnel CSV</a>
</div>

<h2>Run again</h2>
<div class="panel">
<form method="GET" action="${ENDPOINT}" id="eb-rerun" class="run-bar" style="margin-bottom:0;background:transparent;border:0;padding:0;">
  <div><label for="rr-from">From</label><input id="rr-from" type="date" name="from" value="${escHtml(from)}" required/></div>
  <div><label for="rr-to">To</label><input id="rr-to" type="date" name="to" value="${escHtml(to)}" required/></div>
  <div${cfg.tradeMode === "option" ? ' style="display:none;"' : ""}><label for="rr-uni">Universe</label><select id="rr-uni" name="universe">${rerunUniverseOptions(universeKey)}</select></div>
  <div><button type="button" id="rr-go" onclick="ebRunAgain()">🔄 Run Again</button></div>
</form>
<div class="split-row">
  <span class="preset-row-label">Split</span>
  <span class="split-chk"><input type="checkbox" id="rr-years" onchange="if(this.checked)document.getElementById('rr-months').checked=false;"/><label for="rr-years">Split by years</label></span>
  <span class="split-chk"><input type="checkbox" id="rr-months" onchange="if(this.checked)document.getElementById('rr-years').checked=false;"/><label for="rr-months">Split by months</label></span>
</div>
<p class="sub" style="margin:8px 0 0;">A split opens <b>one new tab per period</b>. Each tab is a separate background job and this
page's own memory ceiling still applies per tab, so a wide split over the full F&amp;O universe will queue —
runs are serialised, one at a time.</p>
</div>`;

  // The embedded trade array + every client behaviour, appended AFTER the markup
  // it drives so the DOM ids exist by the time the script runs (no DOMContentLoaded
  // wrapper needed, matching the other backtest pages).
  const scripts = result.trades.length
    ? `${tradesJsonTag(result.trades)}
${aiExportScriptTag({
  mode: "EARLYBIRD",
  strategyName: "EarlyBird",
  from, to,
  // EarlyBird P&L is REAL RUPEES on a cash-equity position — not NIFTY points,
  // and not a δ+θ option-premium simulation. `optionSim` can only produce those
  // two wrong labels, so the unit is stated explicitly instead; passing `unit`
  // also drops the helper's option-sim disclaimer, which would be false here.
  optionSim: false,
  unit: "₹",
  fullCount: result.trades.length,
})}
<script>${tradeToolbarJS(registerTradesRun(result.trades, { searchFields: ["symbol", "reason", "exitType", "entryReason"], winIncludesZero: false, defaultDir: "asc" }))}
${RERUN_JS}</script>`
    : `<script>${RERUN_JS}</script>`;

  return pageShell(`EarlyBird Backtest — ${from} → ${to}`, body + scripts, "earlyBirdBacktest");
}

function renderErrorPage(msg, from, to) {
  const body = `
<h1 style="color:var(--red);">EarlyBird Backtest Failed</h1>
<div class="panel"><p style="white-space:pre-wrap;word-break:break-word;">${escHtml(msg)}</p>
<p class="m"><b>${escHtml(from || "")}</b> → <b>${escHtml(to || "")}</b></p></div>
<p><a href="${ENDPOINT}" style="color:var(--accent);">← Back</a></p>`;
  return pageShell("EarlyBird — Backtest Error", body, "earlyBirdBacktest");
}

// ─────────────────────────────────────────────────────────────────────────────
// CSV export
// ─────────────────────────────────────────────────────────────────────────────
function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(headers, rows) {
  return [headers.join(","), ...rows.map(r => r.map(csvCell).join(","))].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

// One filtered/sorted page of a rendered run's trade log (see backtestUI.js).
router.get("/trades", backtestTradesHandler);

router.get("/status", (req, res) => {
  const job = backtestJobs.getJob(req.query.jobId);
  if (!job) return res.json({ status: "not_found" });
  res.json({ status: job.status, progress: job.progress, elapsed: Date.now() - job.startedAt, error: job.error });
});

router.get("/idle", (req, res) => {
  if (req.accepts(["json", "html"]) === "json" || req.query.json === "1") {
    return res.json({ idle: backtestJobs.isIdle() });
  }
  return res.redirect(ENDPOINT);
});

router.get("/result", (req, res) => {
  const job = req.query.jobId ? backtestJobs.getJob(req.query.jobId) : null;
  if (!job) return res.status(404).json({ error: "not_found" });
  if (job.status !== "done") return res.json({ status: job.status, error: job.error || null });
  const { stats, from, to, meta, result } = job.result;
  return res.json({
    status: "done", from, to, stats, meta,
    funnel: result.funnel, exitTypes: result.exitTypes, sides: result.sides,
    perSymbol: result.perSymbol, days: result.dayRows, trades: result.trades,
  });
});

router.get("/csv", (req, res) => {
  const job = req.query.jobId ? backtestJobs.getJob(req.query.jobId) : null;
  if (!job || job.status !== "done") return res.status(404).send("No finished run for that jobId.");
  const t = job.result.result.trades;
  const csv = toCsv(
    ["symbol", "side", "entryTime", "exitTime", "entryLevel", "entryFill", "exitPrice",
     "exitType", "exitReason", "rangePts", "gapPct", "prevClose",
     "qty", "grossPnl", "charges", "netPnl", "barsHeld", "entryReason"],
    t.map(x => [x.symbol, x.side, x.entry, x.exit, x.entryLevel, x.ePrice, x.xPrice,
      x.exitType, x.reason, x.rangePts, x.gapPct, x.prevClose,
      x.qty, x.grossPnl, x.charges, x.pnl, x.held, x.entryReason])
  );
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="earlybird_trades_${job.result.from}_${job.result.to}.csv"`);
  res.send(csv);
});

router.get("/days.csv", (req, res) => {
  const job = req.query.jobId ? backtestJobs.getJob(req.query.jobId) : null;
  if (!job || job.status !== "done") return res.status(404).send("No finished run for that jobId.");
  const d = job.result.result.dayRows;
  const csv = toCsv(
    ["date", "niftyOpen", "niftyHigh", "niftyLow", "niftyClose", "verdict",
     "scanned", "confirmed", "taken", "triggered", "neverTriggered", "trades", "dayPnl", "reason"],
    d.map(x => [x.date,
      x.niftyCandle ? x.niftyCandle.open : "", x.niftyCandle ? x.niftyCandle.high : "",
      x.niftyCandle ? x.niftyCandle.low : "", x.niftyCandle ? x.niftyCandle.close : "",
      x.verdict, x.scanned, x.confirmed, x.taken, x.triggered, x.untriggered, x.trades, x.pnl, x.reason])
  );
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="earlybird_days_${job.result.from}_${job.result.to}.csv"`);
  res.send(csv);
});

/**
 * The refusals a run must pass BEFORE it starts — the memory ceiling (see the
 * note below) and an empty universe. { error } when refused, else { symbols }
 * ({ symbols: [], emptyError } for an empty universe). This page and the
 * unified /backtest page both check it.
 */
function _preflight(from, to, universeKey) {
  // ── MEMORY CEILING — this refusal protects the LIVE TRADING PROCESS ────────
  const _estDays = Math.max(1, Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000) + 1);
  const _estTradingDays = Math.max(1, Math.round(_estDays * (250 / 365)));
  const _symbolsForEstimate = universe.getUniverse(universeKey).length || 1;
  const _symbolDays = _symbolsForEstimate * _estTradingDays;
  const _maxSymbolDays = maxSymbolDays();
  if (_symbolDays > _maxSymbolDays) {
    const _estMb = Math.round((_symbolDays * 25 * 130) / 1048576);
    const _maxDaysForUniverse = Math.max(1, Math.floor(_maxSymbolDays / _symbolsForEstimate));
    return { error: (
      `That range is too large to hold in memory. ${_symbolsForEstimate} symbols × ~${_estTradingDays} trading days ` +
      `≈ ${_estMb} MB of candles, and this process is capped at 620 MB heap (t3.micro) — exceeding it would make ` +
      `PM2 restart the whole bot and kill any running paper or live session. ` +
      `With the "${universeKey}" universe (${_symbolsForEstimate} symbols) the safe limit is about ` +
      `${_maxDaysForUniverse} trading days (~${Math.max(1, Math.round(_maxDaysForUniverse / 21))} months). ` +
      `Either shorten the range, pick a smaller universe (NIFTY50 is ~4× lighter than FNO), or raise ` +
      `EARLYBIRD_BT_MAX_SYMBOL_DAYS if you are running on a larger machine.`) };
  }
  const symbols = universe.getUniverse(universeKey);
  return {
    symbols,
    emptyError: `Universe "${universeKey}" is empty or unknown. Known presets: ` +
      `${(universe.listUniverses().universes || []).map(u => u.key).join(", ")}.`,
  };
}

/**
 * One run, start to finish, on job `id` — fetch, simulate, save, then
 * completeJob / failJob. This page and the unified /backtest page both call it.
 */
async function _runJob(id, p) {
  const { from, to, universeKey, symbols } = p;
  // p.market: another market (the option leg only, no stocks) — see MARKETS.
  const MKT = _pairMarket(p.market);
  try {
    const cfg = MKT ? _btCfg(MKT) : earlyBird.getConfig();
    const pruned = pruneCache(cacheRetainDays());
    if (MKT) console.log(`${LOG} job ${id}: ${MKT.label} — the ${MKT.isFutures ? "futures" : "index option"} leg only, off ${MKT.spotSymbol}'s opening candle, lot ${MKT.lotQty}, ${MKT.exchange} charges`);
    console.log(`${LOG} job ${id}: ${from} → ${to} | universe ${universeKey} (${symbols.length} symbols) | ` +
      `${cfg.resolutionMins}-min | qty ${cfg.qty} | max ${cfg.maxConcurrent} concurrent | ` +
      `slippage ₹${slippagePts()}/side` + (pruned ? ` | pruned ${pruned} stale cache file(s)` : ""));
    console.log(`${LOG} job ${id}: rules — body ≥ ${cfg.minBodyPct}%, opposing wick ≤ ${cfg.maxOpposingWickPct}%, ` +
      `gap ≤ ${cfg.maxGapPct}%, buffer ${cfg.entryBufferPts}, ` +
      `entries ${earlyBird._fmtMins(cfg.entryStartMin)}–${earlyBird._fmtMins(cfg.entryEndMin)}, ` +
      `exit = profit lock only`);

    const report = (phase, pct) => backtestJobs.updateProgress(id, { phase, pct });

    let data;
    try {
      data = MKT ? await assembleData(from, to, symbols, cfg, report, MKT) : await assembleData(from, to, symbols, cfg, report);
    } catch (err) {
      const msg = err && err.zeroCandles ? err.message : fyersErrText(err);
      console.warn(`${LOG} job ${id}: fetch refused — ${String(msg).slice(0, 300)}`);
      backtestJobs.failJob(id, String(msg).slice(0, 900));
      return;
    }

    if (!data.dayKeys.length) {
      backtestJobs.failJob(id,
        `No NIFTY trading sessions inside ${from} → ${to}. ${data.niftyCandles} NIFTY candle(s) were ` +
        `returned but none fell in the requested range — check the dates, or widen the range.`);
      return;
    }
    if (!MKT && !data.stocks.length) {
      backtestJobs.failJob(id,
        `0 candles — Fyers token likely expired. Not one of the ${symbols.length} ${universeKey} symbols ` +
        `returned intraday history for ${from} → ${to}. An expired Fyers session returns no_data (zero ` +
        `candles), NOT an auth error, so a universe-wide blank is a login problem far more often than a ` +
        `data problem. ${data.failed.length} symbol(s) failed outright` +
        `${data.failed.length ? `: ${data.failed.slice(0, 3).map(f => `${f.symbol} — ${String(f.reason).slice(0, 90)}`).join(" | ")}` : ""}. ` +
        `Log in to Fyers again, then retry.`);
      return;
    }

    report(`Simulating ${data.dayKeys.length} session(s) over ${data.stocks.length} symbol(s)…`, 72);
    if (MKT) data.market = MKT;
    const result = await runEarlyBirdBacktest(data, (done, total) => {
      report(`Simulating day ${done}/${total}…`, 72 + Math.round((done / total) * 25));
    });

    const stats = computeStats(result.trades);

    console.log(`${LOG} job ${id}: FUNNEL — ${result.funnel.daysSeen} session(s) | ` +
      `${result.funnel.tradeableDays} tradeable / ${result.funnel.noSignalDays} no-signal | ` +
      `${result.funnel.scanned} symbol-days scanned → ${result.funnel.confirmed} confirmed → ` +
      `${result.funnel.taken} taken → ${result.funnel.triggered} triggered, ` +
      `${result.funnel.untriggered} NEVER triggered`);
    console.log(`${LOG} job ${id}: exits — PROFIT_LOCK ${result.exitTypes.PROFIT_LOCK || 0} / ` +
      `SESSION_END ${result.exitTypes.SESSION_END || 0} | ` +
      `sides — LONG ${result.sides.LONG || 0} / SHORT ${result.sides.SHORT || 0}`);
    console.log(`${LOG} job ${id}: RESULT — ${stats.totalTrades} trade(s), ${stats.winRate}% WR, ` +
      `net ₹${stats.totalPnl} (gross ₹${_r2(stats.totalPnl + stats.totalCharges)} − charges ` +
      `₹${stats.totalCharges}), PF ${stats.profitFactor === Infinity ? "∞" : stats.profitFactor}, ` +
      `max DD ₹${stats.maxDrawdown}`);

    // The legacy last-run slot (/all-backtest) is NIFTY's; other markets are
    // kept by the /backtest page's own saved runs.
    if (!MKT) {
      try {
        saveResult(RESULT_KEY, {
          summary: stats,
          params: { from, to, universe: universeKey, resolution: String(cfg.resolutionMins), qty: cfg.qty },
        });
      } catch (e) { console.warn(`${LOG} saveResult failed: ${e.message}`); }
    }

    backtestJobs.completeJob(id, {
      from, to, universeKey, stats, result,
      meta: {
        jobId: id,
        symbolsRequested: symbols.length,
        symbolsWithData: data.stocks.length,
        noData: data.noData.length,
        failed: data.failed.length,
        cachedCount: data.cachedCount,
        niftyCandles: data.niftyCandles,
        slippage: slippagePts(),
        ...(MKT ? { market: MKT.key, optionQty: Math.max(1, cfg.optionLots * MKT.lotQty) } : {}),
      },
    });
    console.log(`${LOG} job ${id} complete.`);
  } catch (err) {
    console.error(`${LOG} job ${id} error:`, err);
    backtestJobs.failJob(id, (err && err.message) || String(err));
  }
}

router.get("/", async (req, res) => {
  const from = typeof req.query.from === "string" ? req.query.from.trim() : "";
  const to   = typeof req.query.to   === "string" ? req.query.to.trim()   : "";
  const universeKey = (typeof req.query.universe === "string" && req.query.universe.trim())
    ? req.query.universe.trim().toUpperCase()
    : earlyBird.getConfig().universe;

  const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

  // No range → the FORM, with a ONE-MONTH default. A wide range over ~220 names
  // is minutes of fetching on a cold cache, so the default must be something
  // that completes; the form says so out loud.
  if (!validDate(from) || !validDate(to)) {
    const today = todayIST();
    return res.send(renderForm(shiftDateStr(today, -30), today, universeKey));
  }
  if (from > to) {
    return res.status(400).send(renderErrorPage("'From' is after 'To'.", from, to));
  }

  // ── MEMORY CEILING — this refusal protects the LIVE TRADING PROCESS ────────
  // assembleData holds every symbol's candles in memory at once (one Map per
  // symbol, keyed by day), because the day loop needs random access across all
  // of them. That is fine for a month and fatal for a decade:
  //
  //     symbols × trading-days × ~25 bars/day × ~130 bytes
  //     220 names ×   1 month  ≈   14 MB      ← the default, comfortable
  //     220 names ×   1 year   ≈  170 MB
  //     220 names ×   3 years  ≈  510 MB      ← already half the budget
  //     220 names × 8.5 years  ≈ 1450 MB      ← impossible here
  //
  // ecosystem.config.js runs this process on a t3.micro with
  // --max-old-space-size=900 and max_memory_restart 940M. Blowing that does not
  // just fail the backtest: PM2 restarts the WHOLE BOT, killing any live or
  // paper session running at the time. So an over-large request is REFUSED up
  // front with the arithmetic shown, rather than being started and OOM-killed
  // half way through. EARLYBIRD_BT_MAX_SYMBOL_DAYS raises the ceiling for
  // anyone running on a bigger box.
  const _pf = _preflight(from, to, universeKey);
  if (_pf.error) return res.status(400).send(renderErrorPage(_pf.error, from, to));

  const jobId = typeof req.query.jobId === "string" ? req.query.jobId : "";

  if (!jobId) {
    const active = backtestJobs.getActiveJob();
    if (active) return res.send(backtestJobs.buildQueuePage(ENDPOINT, "EarlyBird Backtest"));

    const symbols = _pf.symbols;
    if (!symbols.length) return res.status(400).send(renderErrorPage(_pf.emptyError, from, to));

    const { id } = backtestJobs.createJob("early_bird");

    _runJob(id, { from, to, universeKey, symbols });

    return res.send(backtestJobs.buildProgressPage(id, ENDPOINT, "EarlyBird Backtest"));
  }

  const job = backtestJobs.getJob(jobId);
  if (!job) return res.redirect(ENDPOINT);
  if (job.status === "running") return res.send(backtestJobs.buildProgressPage(jobId, ENDPOINT, "EarlyBird Backtest"));
  if (job.status === "error")   return res.status(500).send(renderErrorPage(job.error, from, to));

  const r = job.result;
  return res.send(renderResults(r.from, r.to, r.universeKey, r.stats, r.result, r.meta));
});

module.exports = router;
// The unified /backtest page's hook (see services/backtestPage.js). The
// universe is the configured one (EARLYBIRD_UNIVERSE); the memory ceiling and
// the empty-universe refusal apply exactly as on this page.
module.exports.backtestPage = {
  // Another market runs the option leg only (MARKETS above); SAIL stays coming soon.
  markets: ["NIFTY", "BANKNIFTY", "SENSEX", "NIFTY_FUT"],
  resolution: null,
  run: async (id, p) => {
    if (_pairMarket(p.market)) {
      await _runJob(id, { from: p.from, to: p.to, universeKey: null, symbols: [], market: p.market });
      return;
    }
    const universeKey = earlyBird.getConfig().universe;
    const pf = _preflight(p.from, p.to, universeKey);
    if (pf.error) { backtestJobs.failJob(id, pf.error); return; }
    if (!pf.symbols.length) { backtestJobs.failJob(id, pf.emptyError); return; }
    await _runJob(id, { from: p.from, to: p.to, universeKey, symbols: pf.symbols });
  },
  view: (r, p) => {
    const trades = (r.result && r.result.trades) || [];
    const st = r.stats || {};
    const f = (r.result && r.result.funnel) || {};
    const m = r.meta || {};
    const MKT = _pairMarket(m.market);
    const view = engineResultView({
      result: { summary: {} }, rows: trades, mode: "EARLYBIRD", accent: ACCENT, strategyName: "EARLYBIRD",
      endpoint: ENDPOINT, activePage: "earlyBirdBacktest", from: r.from || p.from, to: r.to || p.to,
      extraTradeColumns: [{ key: "symbol", label: "Symbol" }, { key: "qty", label: "Qty" }, { key: "exitType", label: "Exit" }, { key: "charges", label: "Charges" }, { key: "held", label: "Held" }],
    });
    view.extraStats = [
      MKT
        ? { label: "Market", value: escHtml(MKT.label), sub: `${MKT.isFutures ? "futures" : "option"} leg only · qty ${m.optionQty || "—"}` }
        : { label: "Universe", value: escHtml(r.universeKey || ""), sub: `${m.symbolsWithData || 0}/${m.symbolsRequested || 0} symbols with data` },
      { label: "Charges paid", value: `₹${st.totalCharges || 0}` },
      { label: "Sessions", value: f.daysSeen || 0, sub: `${f.tradeableDays || 0} tradeable` },
      { label: "Confirmed → taken", value: `${f.confirmed || 0} → ${f.taken || 0}`, sub: `${f.untriggered || 0} never triggered` },
    ];
    view.notes = MKT
      ? `<b>MARKET: ${escHtml(MKT.label)}</b> — the ${MKT.isFutures ? "month future, traded at the index level (δ 1, no theta)" : "index option leg only, P&amp;L from the delta / theta premium model (BACKTEST_DELTA / BACKTEST_THETA_DAY)"}, ` +
        `off ${escHtml(MKT.spotSymbol)}'s own opening candle; no stock is scanned (the stock leg is NIFTY-50 cash equity). ` +
        `Lot ${escHtml(MKT.lotQty)}, ${escHtml(MKT.exchange)} charges on the Fyers schedule. Every rule comes from this market's EARLYBIRD pair settings.`
      : "<b>Cash equity</b> on F&amp;O stocks (intraday shares, not options) — real 5-min stock candles, real equity charges. " +
      "The universe and every rule come from the EARLYBIRD settings; the full per-day audit is on the EarlyBird backtest page.";
    view.summary.optionSim = false;
    return view;
  },
};

// ── Exposed for offline unit testing (no Fyers token, no HTTP). ──────────────
module.exports.runEarlyBirdBacktest = runEarlyBirdBacktest;
module.exports.computeStats = computeStats;
module.exports.groupIntradayByDay = groupIntradayByDay;
module.exports.buildPrevCloseIndex = buildPrevCloseIndex;
module.exports.assembleData = assembleData;
module.exports.shiftDateStr = shiftDateStr;
module.exports._equityCharges = _equityCharges;
module.exports._setHistoryFn = _setHistoryFn;
module.exports._resetHistoryFn = _resetHistoryFn;
module.exports._resetRateLimiter = _resetRateLimiter;
module.exports.CACHE_DIR = CACHE_DIR;
