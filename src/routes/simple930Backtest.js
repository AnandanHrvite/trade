/**
 * SIMPLE_9:30 BACKTEST — /simple930-backtest
 * ─────────────────────────────────────────────────────────────────────────────
 * Date-range backtest on REAL 1-minute NIFTY OPTION candles. There is no delta
 * model and no theta model here: this strategy is defined entirely on option
 * premium, so simulating the premium would be simulating the strategy. Every
 * number below is a price Fyers actually printed for the contract the rule
 * would have picked.
 *
 * The selection and the ₹180 trigger come from the SAME engine the paper route
 * uses (src/strategies/simple930.js) — no rule is re-implemented here. The only
 * exit is paper's: the global profit lock (tradeGuards.checkProfitLock), applied
 * here to the option premium on bar data, because paper is canonical.
 *
 * ── WHAT CAN AND CANNOT BE BACKTESTED ───────────────────────────────────────
 * A NIFTY weekly option is DELISTED the moment it expires, and Fyers then
 * refuses the symbol. So this page can only reach back as far as the currently
 * listed contracts — in practice the current expiry week, and whatever later
 * weeklies are already listed. Older dates are not "flat", they are UNFETCHABLE,
 * and the results page says so per day rather than quietly reporting no trades.
 * That is also why the default range is this week, not the repo-standard 90 days.
 *
 * ── HOW A DAY IS SIMULATED ──────────────────────────────────────────────────
 *  1. NIFTY index 1-min candles → the OPEN of the 09:25 bar is the spot the
 *     live route would have sampled on its first poll at/after 09:25:00.
 *  2. ATM strike → the ladder → one 1-min option series per rung.
 *  3. The OPEN of each rung's 09:25 bar is its selection premium; the engine's
 *     own selectWatchlist picks one strike per side.
 *  4. Entry: walk minute by minute across the entry window, both legs together.
 *     A bar whose HIGH is above the trigger fills at max(open, trigger) — the
 *     trigger level on an intrabar cross, the open when the bar started above.
 *  5. Exit — the global profit lock is the ONLY one. Per bar, in this exact
 *     order (conservative throughout), against the peak premium seen so far:
 *        a. session end (TRADE_STOP_TIME) reached → fill at the bar OPEN — the
 *           paper session's auto-stop teardown
 *        b. bar OPEN already at/below the lock floor → fill at the OPEN
 *        c. bar LOW at/below the lock floor          → fill at the FLOOR
 *        d. fold the bar's HIGH into the peak, then test the bar CLOSE against
 *           the (possibly raised) floor → fill at the CLOSE
 *     The adverse test always runs before the favourable one. On the entry bar
 *     the open printed BEFORE the fill, so the fill stands in for it. A trade the
 *     lock never closes is closed on the day's last printed bar.
 *  6. BACKTEST_SLIPPAGE_PTS is charged EACH way (paid up on entry, given up
 *     on exit). Without it a backtest of option BUYING always flatters.
 *     Statutory charges come from the repo's own charges.js on the ZERODHA
 *     schedule, because that is where these orders would go.
 *
 * MARKETS. This page is NIFTY; the unified /backtest page runs the SAME day
 * simulation on BANKNIFTY and SENSEX through `backtestPage` (exported below):
 * that market's index candles, ATM on its own strike grid, its own option
 * symbols on its own expiry (SENSEX weekly, BANKNIFTY monthly — holiday-
 * preponed), its lot and its exchange's charges on the Fyers schedule come
 * from services/backtestMarket.js; the market's pair settings (config/pairs.js:
 * own key, else NIFTY's, else the default) are mapped onto the SIMPLE930_* keys
 * the engine reads, for that run only (utils/scopedEnv.js). With market NIFTY
 * nothing changes. NIFTY futures stay "coming soon": every level here is an
 * option premium, which a future does not have (paper refuses it too).
 *
 * NOT VALIDATED. This strategy has never traded live or on paper.
 */

const express = require("express");
const router  = express.Router();

const strategy         = require("../strategies/simple930");
// fetchCandles, NOT fetchCandlesCachedBT. The cached variant is month-granular:
// it rewrites the requested range into WHOLE calendar months before calling
// Fyers. That is harmless for a perpetual index but wrong for a weekly option —
// the widened range runs past the contract's own expiry and Fyers refuses it.
const { fetchCandles } = require("../services/backtestEngine");
const { fyersErrText } = require("../utils/fyersErr");
const { faviconLink }  = require("../utils/sharedNav");
const { getCharges }   = require("../utils/charges");
const { renderBacktestResults, computeBacktestStats, backtestTradesHandler } = require("../utils/backtestUI");
const { saveResult }   = require("../utils/resultStore");
const backtestJobs     = require("../utils/backtestJobManager");
const instrumentConfig = require("../config/instrument");
const tradeGuards      = require("../utils/tradeGuards");
const { isNonTradingDay, getPreviousTradingDay, formatDateToYYYYMMDD } = require("../utils/nseHolidays");
const backtestCosts = require("../config/backtestCosts");
const backtestMarket = require("../services/backtestMarket");
const { preponedExpirySync } = require("../utils/nseHolidays");

const ACCENT      = "#f59e0b";
const ENDPOINT    = "/simple930-backtest";
const RESULT_KEY  = "SIMPLE930_BACKTEST";
const SPOT_SYMBOL = "NSE:NIFTY50-INDEX";
const RES         = "1";                 // 1-minute bars — the finest Fyers serves
const WEEKLY_EXPIRY_DOW = 2;             // Tuesday (NSE moved NIFTY weeklies off Thursday)

// ── time helpers ─────────────────────────────────────────────────────────────
// IST arithmetic comes from the engine, not from a second copy here: the engine
// header is explicit that routes must not re-derive it, and two implementations
// that agree today are two that can drift tomorrow.
const _istMins   = strategy._utcSecToIstMins;
const _istDayStr = strategy._istDateStr;

function _ddmmyyyy(unixSec) {
  const d = new Date((unixSec + 19800) * 1000);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
}
function _hhmmss(unixSec) {
  const d = new Date((unixSec + 19800) * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
}
function _ts(unixSec) { return `${_ddmmyyyy(unixSec)}, ${_hhmmss(unixSec)}`; }
function _todayStr() { return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); }
function escHtml(x) {
  return String(x == null ? "" : x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Paper's session auto-stop (global TRADE_STOP_TIME) as IST minutes-of-day. */
function _sessionEndMin() {
  return strategy._parseHHMM(process.env.TRADE_STOP_TIME, 15 * 60 + 30);
}

/** Backtest slippage, charged on BOTH sides. */
function _slippagePts() { return backtestCosts.slippagePts(); }

/**
 * The weekly-expiry DATE on or after an IST calendar day, holiday-preponed.
 *
 * Mirrors instrument.getNearestWeeklyExpiryDate()'s rule (next Tuesday, today
 * counting while its session is open) but for an ARBITRARY past date, which the
 * live helper cannot express. A preponed expiry is asked of the shared holiday
 * list, so the code this builds is the one that actually traded that week.
 */
async function weeklyExpiryOnOrAfter(dayStr) {
  const utc = new Date(`${dayStr}T00:00:00Z`);
  if (isNaN(utc.getTime())) return null;
  const days = (WEEKLY_EXPIRY_DOW - utc.getUTCDay() + 7) % 7;
  const e = new Date(utc.getTime() + days * 86400000);
  // expiryCodeFor reads LOCAL date parts, and the server runs on Asia/Calcutta,
  // so rebuild the date in local terms before handing it over.
  let local = new Date(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate(), 12, 0, 0, 0);
  try {
    if (await isNonTradingDay(local)) local = await getPreviousTradingDay(local);
  } catch (_) { /* holiday list unavailable → use the scheduled date */ }
  return { date: local, code: instrumentConfig.expiryCodeFor(local), dateStr: formatDateToYYYYMMDD(local) };
}

/**
 * Another market's nearest expiry on or after an IST calendar day, as its paper
 * engine resolves it at the 09:25 selection: SENSEX's weekly, BANKNIFTY's
 * monthly (instrument.weeklyExpiryAt), holiday-preponed. NIFTY keeps
 * weeklyExpiryOnOrAfter above.
 */
function marketExpiryOnOrAfter(dayStr, underlying) {
  const [y, m, d] = String(dayStr).split("-").map(Number);
  if (!y || !m || !d) return null;
  const U = instrumentConfig.underlyingOf(underlying);
  const eff = preponedExpirySync(instrumentConfig.weeklyExpiryAt(new Date(y, m - 1, d, 9, 25, 0, 0), U));
  return { date: eff, code: instrumentConfig.expiryCodeFor(eff, U), dateStr: formatDateToYYYYMMDD(eff) };
}

/** Group an ascending candle array by IST day. */
function byDay(candles) {
  const m = new Map();
  for (const c of candles || []) {
    if (!c || typeof c.time !== "number") continue;
    const d = _istDayStr(c.time);
    let arr = m.get(d);
    if (!arr) { arr = []; m.set(d, arr); }
    arr.push(c);
  }
  for (const arr of m.values()) arr.sort((a, b) => a.time - b.time);
  return m;
}

/** The bar covering a given IST minute-of-day, or null. */
function barAtMinute(bars, mins) {
  if (!Array.isArray(bars)) return null;
  for (const b of bars) if (_istMins(b.time) === mins) return b;
  return null;
}

// ── The per-day simulation (pure — no I/O, unit-testable) ────────────────────
/**
 * Run one session.
 *
 * @param {object} day
 *   { dateStr, spotBars, ladder:[{strike,side,steps,moneyness,symbol,bars}] }
 * @param {object} cfg  strategy.getConfig()
 * @param {number} qty  lot quantity
 * @param {object} [mkt] a backtestMarket.context(): the market's underlying
 *        (ATM grid), label and exchange. Omitted = NIFTY, exactly as before.
 * @returns {{ trade:object|null, audit:object }}
 */
function simulateDay(day, cfg, qty, mkt) {
  const home = !mkt || mkt.key === "NIFTY";
  // NIFTY run: SIMPLE930's own Common Rules (when its toggle is on); another market: the common set.
  const tradeGuards = require("../utils/tradeGuards").forStrategy(home ? "SIMPLE930" : null);
  const slip  = _slippagePts();
  const audit = {
    date: day.dateStr,
    spot: null, atm: null, expiryCode: day.expiryCode || null,
    quoted: 0, ladderSize: (day.ladder || []).length,
    ce: null, pe: null,
    outcome: "no_data", note: "",
  };

  const selBar = barAtMinute(day.spotBars, cfg.selectionMin);
  // The open of that bar IS the spot the ATM strike is rounded off. A bar
  // carrying no usable open would round to a NaN strike and name contracts that
  // do not exist, so it is refused the same way the live route refuses to select
  // without an index price.
  if (!selBar || !strategy._px(selBar.open)) {
    const idx = home ? "NIFTY" : mkt.shortLabel;
    audit.note = selBar
      ? `the ${strategy._fmtMins(cfg.selectionMin)} ${idx} index bar carries no usable open — the ATM strike cannot be derived`
      : `no ${idx} index bar at ${strategy._fmtMins(cfg.selectionMin)}`;
    return { trade: null, audit };
  }
  const spot = selBar.open;
  audit.spot = strategy._r2(spot);
  const atm = home ? instrumentConfig.calcATMStrike(spot) : instrumentConfig.calcATMStrike(spot, null, mkt.underlying);
  audit.atm = atm;

  const rungs = (day.ladder || []).map(r => {
    const b = barAtMinute(r.bars, cfg.selectionMin);
    return { ...r, ltp: b ? b.open : null };
  });
  audit.quoted = rungs.filter(r => strategy._px(r.ltp)).length;
  if (!audit.quoted) {
    audit.outcome = "no_data";
    audit.note = "no option premiums for this session — the contract is delisted or the token returned nothing";
    return { trade: null, audit };
  }

  const picked = strategy.selectWatchlist(rungs, atm, cfg);
  const legs = {};
  for (const side of ["CE", "PE"]) {
    const p = side === "CE" ? picked.ce : picked.pe;
    if (!p) continue;
    const src = rungs.find(r => r.symbol === p.symbol);
    legs[side] = { ...p, bars: (src && src.bars) || [] };
    audit[side.toLowerCase()] = { strike: p.strike, ltp: p.ltp, dist: p.dist, moneyness: p.moneyness, symbol: p.symbol };
  }
  if (!legs.CE && !legs.PE) {
    audit.outcome = "no_watchlist";
    audit.note = (picked.notes.rejected[0] || {}).why || "neither side produced a usable strike";
    return { trade: null, audit };
  }

  // Global wait-after-any-exit cooldown (EXIT_REENTRY_COOLDOWN_CANDLES) — a no-op
  // here BY CONSTRUCTION: this page books at most ONE trade a session, so no entry
  // can ever follow an exit (paper's one-trade-a-day rule closes the day too).
  // Read only so the rule's reach stays universal; if a second trade is ever
  // modelled, refuse entry bars with time < exitTs + this, on these 1-min bars.
  // MAX_TRADES_PER_DAY is a no-op for the same reason: paper counts it through
  // reentryCooldownUntil(…, MODE), but its hard TRADES_PER_DAY = 1 closes the day
  // first, so any cap ≥ 1 can never block an entry this page would take.
  const _reentryCooldownSecs = tradeGuards.reentryCooldownMs(RES) / 1000;
  void _reentryCooldownSecs;

  // ── Entry: walk the window minute by minute, both legs together ──
  // Paper cannot enter before the watchlist exists (runSelection at
  // SELECTION_TIME; evaluateEntry needs state.selection), so an ENTRY_START set
  // earlier than the selection starts at the selection minute.
  const entryFromMin = Math.max(cfg.entryStartMin, cfg.selectionMin);
  let fill = null;
  for (let m = entryFromMin; m <= cfg.entryEndMin && !fill; m++) {
    const cands = [];
    for (const side of ["CE", "PE"]) {
      const leg = legs[side];
      if (!leg) continue;
      const b = barAtMinute(leg.bars, m);
      // Both ends are needed: the HIGH decides whether the level broke, the OPEN
      // prices the fill. A bar with no usable open would fill at NaN, and a NaN
      // fill poisons every P&L and profit-lock comparison after it.
      if (!b || !strategy._px(b.high) || !strategy._px(b.open)) continue;
      if (!(b.high > cfg.triggerPremium)) continue;
      // The trigger level on an intrabar cross; the open when the bar started
      // above it. Never better than either.
      const px = Math.max(b.open, cfg.triggerPremium);
      cands.push({ side, leg, bar: b, px });
    }
    if (!cands.length) continue;
    // Both legs above in the same minute → the one further through the level,
    // matching the live route's tie-break.
    cands.sort((a, b) => b.px - a.px);
    fill = cands[0];
  }

  if (!fill) {
    audit.outcome = "no_trigger";
    const peaks = [];
    for (const side of ["CE", "PE"]) {
      const leg = legs[side];
      if (!leg) continue;
      let hi = null;
      for (let m = entryFromMin; m <= cfg.entryEndMin; m++) {
        const b = barAtMinute(leg.bars, m);
        if (b && strategy._px(b.high) && (hi == null || b.high > hi)) hi = b.high;
      }
      peaks.push(`${side} ${leg.strike} peaked ₹${hi != null ? strategy._r2(hi) : "—"}`);
    }
    audit.note = `neither leg traded above ₹${cfg.triggerPremium} by ${strategy._fmtMins(cfg.entryEndMin)} (${peaks.join(" · ")})`;
    return { trade: null, audit };
  }

  const side      = fill.side;
  const leg       = fill.leg;
  const entryBar  = fill.bar;
  const entryPx   = strategy._r2(fill.px + slip);          // slippage paid UP on a buy
  // Paper's lock / premium stop is measured from the fill LTP itself
  // (pos.optionEntryLtp), so the exit DECISIONS here key off the raw fill too;
  // the slippage is a cost and lands only in the P&L below.
  const lockRef   = strategy._r2(fill.px);

  let peak     = lockRef;
  let trough   = lockRef;

  // The global profit lock — paper's ONLY exit — read live from tradeGuards.
  const lockOpts = {
    enabled:  tradeGuards.PROFIT_LOCK_ENABLED,
    armPct:   tradeGuards.PROFIT_LOCK_ARM_PCT,
    floorPct: tradeGuards.PROFIT_LOCK_FLOOR_PCT,
    trailPct: tradeGuards.PROFIT_LOCK_TRAIL_PCT,
    tiers:    tradeGuards.PROFIT_LOCK_TRAIL_TIERS,
  };
  const lockAt = (px) => (strategy._px(px) ? tradeGuards.checkProfitLock(lockRef, px, peak, lockOpts) : null);
  const lockFloor = () => tradeGuards.exitLevelLtp(lockRef, peak, lockOpts);
  const sessionEndMin = _sessionEndMin();

  const bars = leg.bars.filter(b => b.time >= entryBar.time).sort((a, b) => a.time - b.time);
  let exitPx = null, exitReason = null, exitKind = null, exitTime = null;

  for (const b of bars) {
    const m = _istMins(b.time);
    // The price an open-filled exit books. On the ENTRY bar the open printed
    // BEFORE the fill — it is not a price this trade could ever have exited at —
    // so the fill itself stands in for it. `_px` is then what keeps a null open
    // out of every comparison.
    const isEntryBar = b.time === entryBar.time;
    const openPx  = isEntryBar ? fill.px : b.open;
    const hasOpen = strategy._px(openPx);

    // a. the session's auto-stop teardown
    if (hasOpen && m >= sessionEndMin) {
      exitPx = openPx; exitKind = "SESSION_END";
      exitReason = `Session end (${strategy._fmtMins(sessionEndMin)} IST auto-stop) — premium ₹${strategy._r2(openPx)}`;
      exitTime = b.time; break;
    }
    // b. opened at/below the lock floor (gapped through it)
    const lockOpen = !isEntryBar && hasOpen ? lockAt(openPx) : null;
    if (lockOpen) {
      exitPx = openPx; exitKind = "PROFIT_LOCK";
      exitReason = `${lockOpen} — bar opened through the floor`;
      exitTime = b.time; break;
    }
    // c. the adverse extreme, BEFORE the favourable one
    if (strategy._px(b.low) && b.low < trough) trough = strategy._r2(b.low);
    const lockLow = lockAt(b.low);
    if (lockLow) {
      exitPx = Math.min(lockFloor(), hasOpen ? openPx : Infinity); exitKind = "PROFIT_LOCK";
      exitReason = lockLow;
      exitTime = b.time; break;
    }
    // d. the favourable extreme, then the close against the raised floor
    if (strategy._px(b.high) && b.high > peak) peak = strategy._r2(b.high);
    const lockClose = lockAt(b.close);
    if (lockClose) {
      exitPx = b.close; exitKind = "PROFIT_LOCK";
      exitReason = lockClose;
      exitTime = b.time; break;
    }
  }

  if (exitPx == null) {
    // The day's bars ran out before the lock fired — close on the last printed
    // premium, mirroring paper's session teardown.
    const last = bars.length ? bars[bars.length - 1] : entryBar;
    // A last bar with no usable close prices the exit at the fill rather than at
    // NaN or ₹0 — one unreadable candle must not book a total loss, nor poison
    // every aggregate on the results page.
    const lastPx = strategy._px(last.close) ? last.close : entryPx;
    exitPx = lastPx; exitKind = "SESSION_END";
    exitReason = `Session ended at ${_hhmmss(last.time)} before the profit lock fired — closed on the last printed premium ₹${strategy._r2(lastPx)}`;
    exitTime = last.time;
  }

  // The open-priced exit branches break BEFORE folding their bar into
  // peak/trough, so the recorded extremes would stop one bar short of the exit —
  // paper folds the exiting tick in. No decision reads these, but MAE/MFE and
  // bestOptionLtp/worstOptionLtp in the exports are read by the analytics
  // screens, so record what actually happened.
  if (strategy._px(exitPx)) {
    if (exitPx > peak)   peak = strategy._r2(exitPx);
    if (exitPx < trough) trough = strategy._r2(exitPx);
  }

  const exitFilled = strategy._r2(Math.max(0, exitPx - slip));   // slippage given up on a sell
  // Another market: its exchange's charges (BSE for SENSEX) on the Fyers schedule its pair trades on.
  const charges = home
    ? getCharges({ broker: "zerodha", isFutures: false, entryPremium: entryPx, exitPremium: exitFilled, qty })
    : getCharges({ broker: "fyers", isFutures: false, exchange: mkt.exchange, entryPremium: entryPx, exitPremium: exitFilled, qty });
  const pnl = parseFloat(((exitFilled - entryPx) * qty - charges).toFixed(2));

  audit.outcome = "trade";
  audit.note = `${side} ${leg.strike} · ${exitKind}`;

  const trade = {
    // backtestUI's own shape
    entry:      _ts(entryBar.time),
    exit:       _ts(exitTime),
    entryTs:    entryBar.time,
    exitTs:     exitTime,
    side,
    ePrice:     entryPx,
    xPrice:     exitFilled,
    sl:         null,
    pnl,
    entryReason: `${side} ${leg.strike} (${leg.moneyness}, picked at ₹${leg.ltp}) traded above ₹${cfg.triggerPremium}`,
    reason:     exitReason,
    // SIMPLE_9:30 columns
    strike:     leg.strike,
    symbol:     leg.symbol,
    moneyness:  leg.moneyness,
    selLtp:     leg.ltp,
    peak, trough,
    exitKind,
    qty,
    charges,
    held:       `${Math.round((exitTime - entryBar.time) / 60)}m`,
    date:       day.dateStr,
    // canonical option fields, so exports read like every other strategy's
    optionEntryLtp: entryPx,
    optionExitLtp:  exitFilled,
    optionStrike:   leg.strike,
    optionType:     side,
    broker:         home ? "zerodha" : "fyers",
  };
  return { trade, audit };
}

// ── Job body ─────────────────────────────────────────────────────────────────
/** Position size — the one common Lot Multiplier (Settings → Common Rules). */
function simpleLotQty(prefix) {
  return instrumentConfig.getLotQty(undefined, undefined, prefix);
}

/** IST calendar days in [from, to], clamped to today, weekends dropped. */
function tradingDaysIn(from, to, todayStr) {
  const out = [];
  const start = new Date(`${from}T00:00:00Z`);
  let   end   = new Date(`${to}T00:00:00Z`);
  const today = new Date(`${todayStr}T00:00:00Z`);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return out;
  if (end > today) end = today;
  for (let d = new Date(start); d <= end; d = new Date(d.getTime() + 86400000)) {
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** The window the CURRENT weekly contract can actually serve. */
async function currentContractWindow(todayStr) {
  const exp = await weeklyExpiryOnOrAfter(todayStr);
  if (!exp) return { from: todayStr, to: todayStr, code: null };
  // A weekly contract is listed for far longer than its own week, but the range
  // that is BOTH listed and already traded is "this week so far".
  const utcToday = new Date(`${todayStr}T00:00:00Z`);
  const back = (utcToday.getUTCDay() + 6) % 7;   // back to Monday
  const mon = new Date(utcToday.getTime() - back * 86400000);
  return { from: mon.toISOString().slice(0, 10), to: todayStr, code: exp.code };
}

async function runJob(id, from, to, mkt) {
  const cfg = strategy.getConfig();
  const M = mkt || backtestMarket.context("NIFTY");
  const home = M.key === "NIFTY";
  // The index the ATM comes from: NIFTY 50 as always, else the market's own.
  const SPOT = home ? SPOT_SYMBOL : M.spotSymbol;
  const IDX  = home ? "NIFTY" : M.shortLabel;
  const qty = home ? simpleLotQty("SIMPLE930") : M.lotQty;
  const U = home ? null : instrumentConfig.underlyingOf(M.underlying);
  const todayStr = _todayStr();
  const days = tradingDaysIn(from, to, todayStr);
  if (!days.length) {
    const win = await currentContractWindow(todayStr);
    backtestJobs.failJob(id, from > todayStr
      ? `${from} → ${to} is in the future — there is no option history for a session that has not happened yet. Try ${ENDPOINT}?from=${win.from}&to=${win.to}.`
      : `No weekday sessions in ${from} → ${to}.`);
    return;
  }

  // ── Phase 1: the index series, and each day's ATM + expiry ──
  backtestJobs.updateProgress(id, { phase: `Fetching ${IDX} index ${RES}-min candles (${days.length} session(s))…`, pct: 5 });
  let spotAll = [];
  try {
    spotAll = await fetchCandles(SPOT, RES, days[0], days[days.length - 1], { waitForSlot: true });
  } catch (err) {
    backtestJobs.failJob(id, `${IDX} index history failed: ${fyersErrText(err)}`);
    return;
  }
  const spotByDay = byDay(spotAll);
  if (!spotByDay.size) {
    backtestJobs.failJob(id, `Fyers returned no ${IDX} index candles for ${from} → ${to}. Most often the Fyers session needs re-login — an expired token returns no data (not an auth error).`);
    return;
  }

  const plans = [];              // per-day { dateStr, spotBars, atm, expiry, rungs }
  const needed = new Map();      // symbol → { strike, side, steps, moneyness }
  // Another market's <PAIR>_EXPIRY_DAY_ONLY (paper: rt.expiryDayOnly() at /start,
  // checked against THAT market's expiry calendar). NIFTY has no expiry-day rule.
  const _pairRt = home ? null : require("../utils/pairRuntime").forStrategy("simple930", M.key);
  const EXPIRY_ONLY = !!(_pairRt && _pairRt.expiryDayOnly());
  for (const dateStr of days) {
    if (EXPIRY_ONLY && !_pairRt.isExpiryDay(Date.parse(`${dateStr}T09:15:00+05:30`))) {
      plans.push({ dateStr, spotBars: null, skip: `not a ${M.label} expiry day — expiry-day-only` });
      continue;
    }
    const spotBars = spotByDay.get(dateStr);
    if (!spotBars || !spotBars.length) { plans.push({ dateStr, spotBars: null, skip: "no index candles (market holiday, or outside the served window)" }); continue; }
    const selBar = barAtMinute(spotBars, cfg.selectionMin);
    // No usable open ⇒ no spot ⇒ no ATM. Naming rungs off a NaN strike would ask
    // Fyers for contracts that do not exist and burn the whole run on refusals.
    if (!selBar || !strategy._px(selBar.open)) { plans.push({ dateStr, spotBars, skip: `no usable index bar at ${strategy._fmtMins(cfg.selectionMin)}` }); continue; }
    const exp = home ? await weeklyExpiryOnOrAfter(dateStr) : marketExpiryOnOrAfter(dateStr, M.underlying);
    if (!exp) { plans.push({ dateStr, spotBars, skip: "could not resolve the weekly expiry" }); continue; }
    // Another market: its own strike grid and option-symbol stem; NIFTY's calls as always.
    const atm = home ? instrumentConfig.calcATMStrike(selBar.open) : instrumentConfig.calcATMStrike(selBar.open, null, M.underlying);
    const rungs = home
      ? strategy.buildCandidateStrikes(atm, cfg).map(c => ({
          ...c, symbol: strategy.optionSymbol(exp.code, c.strike, c.side),
        }))
      : strategy.buildCandidateStrikes(atm, cfg, U.strikeStep).map(c => ({
          ...c, symbol: strategy.optionSymbol(exp.code, c.strike, c.side, `${U.exchange}:${U.optPrefix}`),
        }));
    for (const r of rungs) if (!needed.has(r.symbol)) needed.set(r.symbol, r);
    plans.push({ dateStr, spotBars, atm, expiryCode: exp.code, expiryDate: exp.dateStr, rungs });
  }

  const symbols = Array.from(needed.keys());
  if (!symbols.length) {
    backtestJobs.failJob(id, `No option contracts could be named for ${from} → ${to} — every session was missing its ${strategy._fmtMins(cfg.selectionMin)} index bar.`);
    return;
  }

  // ── Phase 2: one 1-min series per contract, across the whole range ──
  const seriesBySymbol = new Map();
  const refused = [];
  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    backtestJobs.updateProgress(id, {
      phase: `Fetching option premiums — ${sym} (${i + 1}/${symbols.length})…`,
      pct: 10 + Math.round((i / symbols.length) * 75),
    });
    try {
      const rows = await fetchCandles(sym, RES, days[0], days[days.length - 1], { waitForSlot: true });
      if (Array.isArray(rows) && rows.length) seriesBySymbol.set(sym, byDay(rows));
      else refused.push({ symbol: sym, error: "no candles returned (contract not listed for this range, or an expired token)" });
    } catch (err) {
      const msg = fyersErrText(err);
      refused.push({ symbol: sym, error: /Invalid symbol/i.test(msg) ? "contract expired — Fyers no longer lists it" : msg.slice(0, 160) });
    }
  }

  if (!seriesBySymbol.size) {
    const win = await currentContractWindow(todayStr);
    const allDelisted = refused.length > 0 && refused.every(r => /expired|not listed/i.test(r.error));
    backtestJobs.failJob(id,
      allDelisted
        ? `Not one option contract in ${from} → ${to} is still listed — a${home ? " NIFTY weekly" : `n ${IDX}`} option is DELISTED the moment it expires, so its premium history can never be fetched again. This strategy can only be backtested over contracts that still exist. Try ${ENDPOINT}?from=${win.from}&to=${win.to}.`
        : `Fyers served no option candles for ${from} → ${to}. First reason given: ${(refused[0] || {}).error || "unknown"}. "Could not authenticate the user" means the Fyers session needs re-login.`);
    return;
  }

  // ── Phase 3: simulate each day ──
  backtestJobs.updateProgress(id, { phase: `Simulating ${plans.length} session(s)…`, pct: 90 });
  const trades = [];
  const dayLog = [];
  for (const p of plans) {
    // Yield once per session so live ticks/orders sharing this process are not
    // starved while a long backtest runs.
    await new Promise(resolve => setImmediate(resolve));
    if (p.skip) { dayLog.push({ date: p.dateStr, outcome: "skipped", note: p.skip }); continue; }
    const ladder = p.rungs.map(r => {
      const perDay = seriesBySymbol.get(r.symbol);
      return { ...r, bars: (perDay && perDay.get(p.dateStr)) || [] };
    });
    const { trade, audit } = home
      ? simulateDay({ dateStr: p.dateStr, spotBars: p.spotBars, ladder, expiryCode: p.expiryCode }, cfg, qty)
      : simulateDay({ dateStr: p.dateStr, spotBars: p.spotBars, ladder, expiryCode: p.expiryCode }, cfg, qty, M);
    dayLog.push(audit);
    if (trade) trades.push(trade);
  }
  trades.sort((a, b) => a.entryTs - b.entryTs);

  const stats = computeBacktestStats(trades);
  stats.optionSim = false;   // real option candles — NOT a delta/theta model

  // The legacy last-run slot (/all-backtest) is NIFTY's; other markets are
  // kept by the /backtest page's own saved runs.
  if (home) {
    try { saveResult(RESULT_KEY, { summary: stats, params: { from, to, resolution: RES } }); }
    catch (e) { console.warn("[simple930-backtest] saveResult failed:", e.message); }
  }

  backtestJobs.completeJob(id, {
    trades, stats, from, to,
    meta: Object.assign(
      { days: plans.length, dayLog, refused, contracts: seriesBySymbol.size, symbolsAsked: symbols.length, qty },
      home ? {} : { market: M.key }),
  });
  console.log(`✅ SIMPLE_9:30 Backtest job ${id} complete — ${trades.length} trade(s) over ${plans.length} session(s), ${seriesBySymbol.size}/${symbols.length} contracts served`);
}

// ── Results page ─────────────────────────────────────────────────────────────
/**
 * The results-page options for one finished run: this page and the unified
 * /backtest page render the same view. `meta.market` is the run's market key
 * (absent on a NIFTY run).
 */
function _resultsView(from, to, trades, stats, meta) {
  const inf = (x) => x === Infinity ? "∞" : x;
  const cfg = strategy.getConfig();
  const M   = backtestMarket.context(meta.market || "NIFTY");
  const home = M.key === "NIFTY";
  const dayLog  = meta.dayLog || [];
  const counts  = dayLog.reduce((a, d) => { a[d.outcome] = (a[d.outcome] || 0) + 1; return a; }, {});
  const refused = meta.refused || [];

  const noTradeRows = dayLog.filter(d => d.outcome !== "trade");
  const shown = noTradeRows.slice(0, 12);
  const dayNote = noTradeRows.length
    ? `<br><br><b>Sessions with no trade (${noTradeRows.length}):</b> ` +
      shown.map(d => `<code>${escHtml(d.date)}</code> ${escHtml(d.note || d.outcome)}`).join(" · ") +
      (noTradeRows.length > shown.length ? ` … and ${noTradeRows.length - shown.length} more — the full per-session audit is at <code>${ENDPOINT}/day-log?jobId=…</code>` : "")
    : "";

  const coverage = refused.length
    ? `<b style="color:#f59e0b;">⚠ Partial coverage — ${refused.length} of ${meta.symbolsAsked} contract(s) could not be fetched:</b> ` +
      refused.slice(0, 8).map(r => `<code>${escHtml(r.symbol)}</code> (${escHtml(r.error)})`).join(", ") +
      (refused.length > 8 ? `, and ${refused.length - 8} more` : "") +
      `. Those rungs are simply ABSENT from the 09:25 ladder on the days that needed them — not priced at zero. `
    : `All ${meta.contracts} contract(s) asked for were served. `;

  return {
    mode: "SIMPLE930",
    accent: ACCENT,
    strategyName: strategy.NAME,
    endpoint: ENDPOINT,
    from, to,
    summary: stats,
    trades,
    activePage: "simple930Backtest",
    strategyId: "simple930",
    extraTradeColumns: [
      { key: "strike",     label: "Strike" },
      { key: "moneyness",  label: "ITM/ATM" },
      { key: "selLtp",     label: "₹ @ 09:25" },
      { key: "peak",       label: "Peak ₹" },
      { key: "exitKind",   label: "Exit" },
      { key: "held",       label: "Held" },
    ],
    extraStats: [
      { label: "Profit Factor",       value: inf(stats.profitFactor) },
      { label: "Expectancy /trade",   value: `₹${stats.expectancy}` },
      { label: "Max Drawdown",        value: `₹${stats.maxDrawdown}` },
      { label: "Sessions scanned",    value: meta.days },
      { label: "Sessions traded",     value: counts.trade || 0 },
      { label: "No leg cleared ₹" + cfg.triggerPremium, value: counts.no_trigger || 0 },
      { label: "No watchlist formed", value: counts.no_watchlist || 0 },
      { label: "No option data",      value: (counts.no_data || 0) + (counts.skipped || 0) },
      { label: "Profit-lock exits",   value: trades.filter(t => t.exitKind === "PROFIT_LOCK").length },
      { label: "Ran to session end",  value: trades.filter(t => t.exitKind === "SESSION_END").length },
      { label: "Trade frequency",     value: meta.days ? `${(((counts.trade || 0) / meta.days) * 100).toFixed(1)}% of sessions` : "—" },
    ],
    notes: `${home ? "" : `<b>MARKET: ${escHtml(M.label)}</b> — ${escHtml(M.spotSymbol)} candles for the ATM, its own option contracts on its own expiry, lot ${escHtml(meta.qty)}, ${escHtml(M.exchange)} charges on the Fyers schedule. `}${coverage}<b>Premiums are REAL:</b> every price here is a 1-minute candle Fyers printed for the option contract the rule would have held — there is no delta model and no theta model, because on this strategy that would be simulating the strategy itself. ` +
      `<b>Selection:</b> at ${strategy._fmtMins(cfg.selectionMin)} the ladder is ${cfg.scanItmStrikes} ITM${cfg.scanOtmStrikes ? ` + ${cfg.scanOtmStrikes} OTM` : ""} strikes per side and the strike nearest ₹${cfg.triggerPremium} is kept on each side. ` +
      `<b>Entry:</b> the first watchlist leg whose 1-min bar trades above ₹${cfg.triggerPremium} between ${strategy._fmtMins(cfg.entryStartMin)} and ${strategy._fmtMins(cfg.entryEndMin)}, filled at max(bar open, ₹${cfg.triggerPremium}). ` +
      `<b>Exit:</b> the global profit lock is the only one (tested on the option premium against its peak); a trade it never closes is closed at the session end (${strategy._fmtMins(_sessionEndMin())} IST or the day's last bar). ` +
      `<b>Intra-bar ordering is conservative:</b> the lock floor is tested on the bar low BEFORE the peak is lifted from the bar high, and a bar that opened through the floor fills at the open. ` +
      (cfg.sustainPolls > 1
        ? `<b style="color:#f59e0b;">⚠ SIMPLE930_SUSTAIN_POLLS is set to ${cfg.sustainPolls}, and this page cannot model it</b> — "N consecutive quotes above the trigger" has no meaning on a 1-minute bar, so the backtest fills on the first bar that crosses and will report MORE entries than paper would take. `
        : "") +
      `<b>One trade a session</b>, the same as paper. ` +
      `<b>The lock fill is the backtest's one systematic flattery:</b> a bar low through the floor books exactly the floor level, while paper books the tick that breached it. The slippage haircut offsets part of that, not all of it. ` +
      `Slippage of ${_slippagePts()}pt is charged EACH way and ${home ? "Zerodha" : "Fyers"} statutory charges are applied on ${meta.qty} qty. ` +
      `<b>${home ? "A NIFTY weekly option" : `A ${escHtml(M.shortLabel)} option`} is delisted at expiry</b>, so sessions older than the listed contracts cannot be fetched at all — they show as "no option data", not as flat days. ` +
      `<b>This strategy has NEVER traded live or on paper. Nothing here is validated.</b>${dayNote}`,
  };
}

function _renderResults(res, from, to, trades, stats, meta) {
  const html = renderBacktestResults(_resultsView(from, to, trades, stats, meta));
  res.send(html);
}

// ── Routes ───────────────────────────────────────────────────────────────────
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

/** The full per-session audit — every day, traded or not, with the reason. */
router.get("/day-log", (req, res) => {
  const job = backtestJobs.getJob(req.query.jobId);
  if (!job || !job.result) return res.status(404).json({ error: "no finished job with that id" });
  const meta = job.result.meta || {};
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.send(JSON.stringify({
    strategy: strategy.NAME,
    from: job.result.from, to: job.result.to,
    config: strategy.getConfig(),
    sessions: meta.dayLog || [],
    unfetchableContracts: meta.refused || [],
    trades: job.result.trades || [],
  }, null, 2));
});

/**
 * One run, start to finish, on job `id` — fetch, simulate, save, then
 * completeJob / failJob. This page and the unified /backtest page both call it.
 */
async function _runJob(id, p) {
  const { from, to } = p;
  const M = backtestMarket.context(p.market || "NIFTY");
  try {
    console.log(`🔍 SIMPLE_9:30 Backtest job ${id}: ${from} → ${to}${M.key === "NIFTY" ? "" : ` on ${M.key}`}`);
    await runJob(id, from, to, M);
  } catch (err) {
    console.error("[simple930-backtest] job error:", err);
    backtestJobs.failJob(id, err.message);
  }
}

router.get("/", async (req, res) => {
  let { from, to } = req.query;
  if (!from || !to) {
    // NOT the repo-standard 90 days: a NIFTY weekly option is delisted at expiry,
    // so a 90-day default would open on contracts that no longer exist. Default
    // to this week — the range Fyers is most likely to serve.
    const win = await currentContractWindow(_todayStr());
    return res.redirect(`${ENDPOINT}?from=${win.from}&to=${win.to}`);
  }

  const jobId = req.query.jobId;
  if (!jobId) {
    const activeJob = backtestJobs.getActiveJob();
    if (activeJob) return res.send(backtestJobs.buildQueuePage(ENDPOINT, "SIMPLE_9:30 Backtest"));
    const { id } = backtestJobs.createJob("simple930");
    _runJob(id, { from, to });
    return res.send(backtestJobs.buildProgressPage(id, ENDPOINT, "SIMPLE_9:30 Backtest"));
  }

  const job = backtestJobs.getJob(jobId);
  if (!job) return res.redirect(ENDPOINT);
  if (job.status === "running") return res.send(backtestJobs.buildProgressPage(jobId, ENDPOINT, "SIMPLE_9:30 Backtest"));
  if (job.status === "error")   return res.status(500).send(renderErrorPage(job.error, from, to));
  const { trades, stats, meta } = job.result;
  return _renderResults(res, from, to, trades, stats, meta || { days: 0, dayLog: [], refused: [] });
});

function _errLightAttr() {
  return require("../utils/theme").resolveTheme() === "light" ? ' data-theme="light"' : "";
}

function renderErrorPage(msg, from, to) {
  return `<!DOCTYPE html><html${_errLightAttr()}><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>${faviconLink()}<title>SIMPLE_9:30 Backtest Error</title>
<style>body{font-family:'IBM Plex Mono',monospace;background:#060810;color:#a0b8d8;padding:40px;text-align:center;}
h2{color:#ef4444;margin-bottom:12px;}p{margin-bottom:18px;line-height:1.7;max-width:720px;margin-left:auto;margin-right:auto;}
a{color:${ACCENT};text-decoration:none;border:0.5px solid #0e1428;padding:8px 14px;border-radius:6px;}
:root[data-theme="light"] body{background:#f4f6f9;color:#334155;}
:root[data-theme="light"] h2{color:#b91c1c;}
:root[data-theme="light"] a{border-color:#e0e4ea;background:#ffffff;color:#b45309;}
@media(max-width:768px){body{padding:24px 14px;}a{min-height:44px;display:inline-flex;align-items:center;justify-content:center;}}</style>
</head><body><h2>SIMPLE_9:30 Backtest Failed</h2><p>${escHtml(msg)}</p><p><b>${escHtml(from || "")}</b> → <b>${escHtml(to || "")}</b></p><a href="${ENDPOINT}">← Back</a></body></html>`;
}

module.exports = router;
// The unified /backtest page's hook (see services/backtestPage.js).
module.exports.backtestPage = {
  markets: ["NIFTY", "BANKNIFTY", "SENSEX"],
  resolution: null,
  run: (id, p) => _runJob(id, { from: p.from, to: p.to, market: p.market }),
  view: (r, p) => _resultsView(r.from || p.from, r.to || p.to, r.trades, r.stats, r.meta || { days: 0, dayLog: [], refused: [] }),
};
// Exposed for offline unit-testing of the day simulation (no Fyers needed).
module.exports.simulateDay = simulateDay;
module.exports.tradingDaysIn = tradingDaysIn;
module.exports.weeklyExpiryOnOrAfter = weeklyExpiryOnOrAfter;
module.exports.marketExpiryOnOrAfter = marketExpiryOnOrAfter;
module.exports.barAtMinute = barAtMinute;
module.exports.byDay = byDay;
