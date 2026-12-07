/**
 * optionChainRecorder.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Day-wide, STRATEGY-INDEPENDENT recorder for the option chain, futures OI and
 * VIX — so a Replay in SNAPSHOT mode is reproducible for ANY strategy (present
 * or future), not just the strike a live strategy happened to trade that day.
 *
 * Why this exists
 * ───────────────
 * The per-strategy recorder (tickRecorder via each engine's fetchOptionLtp /
 * spread-guard / VIX / OI polls) only captures:
 *   - the single option symbol a RUNNING strategy was polling (its position /
 *     entry candidate), and
 *   - VIX/OI only while that strategy had a VIX/OI filter enabled.
 *
 * So if a Replay decision diverges even one candle → it wants a DIFFERENT strike
 * → no recorded LTP for it → it fell back to a spot proxy → replay P&L drifted
 * from live even with identical snapshot settings. A brand-new strategy had NO
 * option data at all for old days.
 *
 * This module fixes that at the source: every few seconds during market hours it
 * proactively polls the ATM±N CE/PE chain + INDIA VIX + current-month NIFTY
 * futures OI and writes them to the SAME per-day streams the replay already
 * reads (options.jsonl / vix.jsonl / oi.jsonl via tickRecorder). No replay-reader
 * change is needed — this is purely additive density + coverage.
 *
 * It also captures PER-STRIKE option OI off those same quotes (chain_oi.jsonl +
 * the in-memory oiChain series). That data has never existed in this repo — the
 * only OI anywhere else is the single futures scalar — and Fyers offers no
 * historical-OI API, so recording forward from today is the ONLY way a strike-OI
 * strategy can ever be researched. Zero extra API cost: the quotes are already
 * being fetched, the OI field was simply being discarded.
 *
 * Design invariants
 * ─────────────────
 *   - PURE OBSERVER. Never places an order, never mutates strategy state. It only
 *     calls fyers.getQuotes (read) and tickRecorder.record* (append).
 *   - Never opens a second socket. It rides the existing socketManager fan-out
 *     (addCallback) purely to learn the latest spot for the ATM calc.
 *   - Self-throttling: one in-flight poll at a time (_busy), configurable cadence,
 *     Fyers per-call symbol cap respected, failure logging throttled so a dead
 *     token can't flood /logs.
 *   - Reuses tickRecorder's writers, so the master TICK_RECORDER_ENABLED switch
 *     and retention/prune all apply unchanged.
 *
 * Env
 * ───
 *   OPTION_CHAIN_RECORDER_ENABLED     default "false" — own on/off (read live)
 *   OPTION_CHAIN_RECORD_INTERVAL_SEC  default 5   (clamped 2–60)
 *   OPTION_CHAIN_RECORD_STRIKES       default 5   (clamped 1–15) → ATM±N per side
 *   OPTION_CHAIN_RECORD_OI            default "true"  — also capture PER-STRIKE OI
 *                                     from the same quotes (chain_oi.jsonl + the
 *                                     in-memory oiChain series). Costs no extra
 *                                     API call; set false to drop the OI layer
 *                                     without losing the LTP/bid-ask chain.
 * Also gated by the master TICK_RECORDER_ENABLED (writers no-op when off).
 *
 *   OIA_ENABLED       default "true" — OI Analytics: ONE options-chain-v3 call a
 *                     minute, 09:15–15:30 IST → services/oiAnalytics. Own switch;
 *                     not the OI entry filter, never read by a strategy.
 *   OIA_INTERVAL_SEC  default 60 (clamped 60–300)
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fyers         = require("../config/fyers");
const instrument    = require("../config/instrument");
const tickRecorder  = require("./tickRecorder");
const socketManager = require("./socketManager");
const oiChain       = require("../services/oiChain");

const CALLBACK_ID   = "option-chain-recorder";
const VIX_SYMBOL    = "NSE:INDIAVIX-INDEX";
const STRIKE_STEP   = 50;
// Fyers getQuotes accepts up to 50 symbols per call — batch to stay under it.
const MAX_SYMBOLS_PER_CALL = 50;

let _timer      = null;
let _running    = false;   // scheduler loop is live (started once at boot)
let _busy       = false;   // a poll is in flight — skip overlaps
let _lastSpot   = null;    // latest spot LTP from the socket fan-out
let _expiry     = { day: null, code: null };  // per-IST-day cached expiry code
let _failStreak = 0;

// ── Config (read LIVE from env so the Settings toggle applies without restart) ─
function _ownEnabled() {
  // Off unless asked for: no strategy reads this data (it feeds Replay and the
  // OI monitor only) and at one call every 5s it alone spends ~4,500 of the
  // Fyers Standard plan's 5,000 requests a day.
  return (process.env.OPTION_CHAIN_RECORDER_ENABLED || "false").toLowerCase() === "true";
}
function _masterEnabled() {
  // Reflects tickRecorder's actual (load-frozen) ENABLED — its writers no-op when
  // off, so polling would be wasted work. getStats().enabled exposes that flag.
  try { return tickRecorder.getStats().enabled !== false; } catch (_) { return true; }
}
function _enabled() { return _ownEnabled() && _masterEnabled(); }
/**
 * Per-strike OI capture. Separate from _ownEnabled() so the OI layer can be shut
 * off without losing the LTP/bid-ask chain that replay already depends on.
 */
function _oiEnabled() {
  return (process.env.OPTION_CHAIN_RECORD_OI || "true").toLowerCase() !== "false";
}

function _intervalMs() {
  let s = parseInt(process.env.OPTION_CHAIN_RECORD_INTERVAL_SEC || "5", 10);
  if (!Number.isFinite(s) || s < 2) s = 2;
  if (s > 60) s = 60;
  return s * 1000;
}
function _strikeSpan() {
  let n = parseInt(process.env.OPTION_CHAIN_RECORD_STRIKES || "5", 10);
  if (!Number.isFinite(n) || n < 1) n = 1;
  if (n > 15) n = 15;
  return n;
}

// ── Market hours: 09:15–15:20 IST, matches socketManager._isMarketHours ───────
function _isMarketHours() {
  const istSec = Math.floor(Date.now() / 1000) + 19800;   // UTC+5:30
  const total  = Math.floor(istSec / 60) % 1440;
  return total >= 555 && total < 920;
}

function _istDay() {
  try { return tickRecorder._internals.istDateString(Date.now()); } catch (_) { return null; }
}

/**
 * Resolve the active expiry code ONCE per IST day and cache it. We pin the SAME
 * expiry the replay pins (Market Context Snapshot's weekly/monthly code), so the
 * strikes we record line up exactly with what replay resolves. getMarketContext
 * is async + logs once/day — cheap at this cadence.
 */
async function _resolveExpiryCode() {
  const day = _istDay();
  if (day && _expiry.day === day && _expiry.code) return _expiry.code;
  let code = null;
  try {
    const ctx  = await instrument.getMarketContext();
    const type = (process.env.OPTION_EXPIRY_TYPE || "weekly").trim().toLowerCase();
    code = type === "monthly" ? ctx.monthlyExpiryCode : ctx.weeklyExpiryCode;
  } catch (_) { /* fall through */ }
  // Fallback: the same rolling helpers getMarketContext uses (they roll once the
  // (possibly preponed) expiry session has closed) — monthly when pinned monthly.
  if (!code) {
    try {
      const type = (process.env.OPTION_EXPIRY_TYPE || "weekly").trim().toLowerCase();
      code = type === "monthly"
        ? instrument.expiryCodeFor(instrument.getNearestMonthlyExpiryDate())
        : instrument.getNearestThursdayExpiry();
    } catch (_) {}
  }
  if (code && day) _expiry = { day, code };
  return code;
}

// Cheap spot observer — no allocation, no fs. Just the latest LTP for ATM calc.
function _onSpotTick(t) {
  if (t && typeof t.ltp === "number" && t.ltp > 0) _lastSpot = t.ltp;
}

async function _poll() {
  if (!_enabled() || !_isMarketHours()) return;
  // A replay run monkey-patches the shared fyers.getQuotes singleton to serve
  // recorded data at the replay clock. If we polled during that window we'd write
  // replay-clock prices into TODAY's real recording. Pause until it finishes.
  // (Lazy require avoids a load-time dep cycle; result is module-cached.)
  try { if (require("../services/tickReplay").isReplayInProgress()) return; } catch (_) {}
  // Re-assert the spot subscription every cycle. socketManager.stop() — fired on
  // EVERY strategy session stop — clears ALL secondary callbacks, so without this
  // the recorder silently loses its spot feed (and freezes _lastSpot) after the
  // first stop of the day. addCallback is an idempotent Map.set keyed by id.
  try { socketManager.addCallback(CALLBACK_ID, _onSpotTick, null); } catch (_) {}
  if (_lastSpot == null || _busy) return;
  _busy = true;
  try {
    const expiryCode = await _resolveExpiryCode();
    if (!expiryCode) return;

    const atm = instrument.calcATMStrike(_lastSpot);   // pure ATM (no side offset)
    const n   = _strikeSpan();
    const symbols = [];
    // symbol → {strike, side}. We know both here because we just built the symbol
    // from them; carrying them forward is the only reliable way to get the strike
    // back out. A WEEKLY expiry code is all digits ("25807") and runs straight
    // into the strike, so re-parsing the symbol later cannot tell them apart.
    const optMeta = new Map();
    for (let k = -n; k <= n; k++) {
      const strike = atm + k * STRIKE_STEP;
      if (strike <= 0) continue;
      const ce = `NSE:NIFTY${expiryCode}${strike}CE`;
      const pe = `NSE:NIFTY${expiryCode}${strike}PE`;
      symbols.push(ce, pe);
      optMeta.set(ce, { strike, side: "CE" });
      optMeta.set(pe, { strike, side: "PE" });
    }
    symbols.push(VIX_SYMBOL);
    let futSym = null;
    try { futSym = `NSE:NIFTY${instrument.getFuturesExpiry()}FUT`; symbols.push(futSym); } catch (_) {}

    for (let i = 0; i < symbols.length; i += MAX_SYMBOLS_PER_CALL) {
      // Re-check before each batch: a replay could install its getQuotes stub
      // during the await above (or between batches). Bail rather than record
      // replay-clock data into today's file.
      try { if (require("../services/tickReplay").isReplayInProgress()) break; } catch (_) {}
      const batch = symbols.slice(i, i + MAX_SYMBOLS_PER_CALL);
      const resp  = await fyers.getQuotes(batch);
      if (!resp || resp.s !== "ok" || !Array.isArray(resp.d)) continue;
      for (const row of resp.d) {
        const sym = row.n || row.symbol;
        const v   = row.v || row;
        if (!sym || !v) continue;
        if (sym === VIX_SYMBOL) {
          const lp = Number(v.lp || v.ltp || 0);
          if (lp > 0) tickRecorder.recordVix(lp);
        } else if (futSym && sym === futSym) {
          const oi = Number(v.oi ?? v.open_interest ?? v.openInterest ?? 0);
          if (oi > 0) tickRecorder.recordOi(sym, oi);
        } else {
          const lp  = Number(v.lp || v.ltp || v.last_price || 0);
          const bid = Number(v.bid || v.bid_price || 0);
          const ask = Number(v.ask || v.ask_price || 0);
          if (lp > 0) tickRecorder.recordOptionQuote(sym, lp, bid, ask, "chain");
          // PER-STRIKE OI. The quote is already in hand, so this costs one field
          // read — no extra API call, no extra latency. Goes to chain_oi.jsonl
          // (never oi.jsonl — see recordChainOi) and to the in-memory oiChain
          // series that /oi-monitor and any future OI strategy read from.
          if (_oiEnabled()) {
            const oi   = Number(v.oi ?? v.open_interest ?? v.openInterest ?? 0);
            const meta = optMeta.get(sym);
            if (oi > 0 && meta) {
              tickRecorder.recordChainOi(sym, oi);
              try { oiChain.ingest(meta.strike, meta.side, oi); } catch (_) {}
            }
          }
        }
      }
    }
    _failStreak = 0;
  } catch (err) {
    _failStreak += 1;
    // Throttle: log the first failure, then at most once/minute-ish (assuming ~5s
    // cadence, every 12th ≈ 60s) so an expired token can't flood /logs.
    if (_failStreak === 1 || _failStreak % 12 === 0) {
      console.warn(`[optionChainRecorder] poll failed (${_failStreak}×): ${err.message}`);
    }
  } finally {
    _busy = false;
  }
}

// Self-scheduling loop (setTimeout, not setInterval) so a slow poll can never
// overlap the next, and the cadence re-reads env each cycle.
function _schedule() {
  if (!_running) return;
  _timer = setTimeout(async () => {
    try { await _poll(); } catch (_) {}
    _schedule();
  }, _intervalMs());
  if (_timer && typeof _timer.unref === "function") _timer.unref();
}

/**
 * Start the recorder loop. Idempotent. The loop always runs cheaply; all real
 * work is gated in _poll() by _enabled()+market-hours, so the Settings toggle
 * applies live without a restart.
 */
function start() {
  if (_running) return;
  _running = true;
  try { socketManager.addCallback(CALLBACK_ID, _onSpotTick, null); } catch (_) {}
  if (_enabled()) {
    console.log(`[optionChainRecorder] armed — ATM±${_strikeSpan()} chain + VIX + fut OI every ${_intervalMs() / 1000}s (market hours only)`);
  } else {
    console.log("[optionChainRecorder] loop armed but disabled (OPTION_CHAIN_RECORDER_ENABLED=false or tick recorder off) — will no-op until re-enabled");
  }
  _schedule();
  console.log(`[oiAnalytics] ${_oiaEnabled() ? `armed — 1 option-chain call every ${_oiaIntervalMs() / 1000}s, 09:15–15:30 IST` : "off (OIA_ENABLED=false)"} — analysis only, no strategy reads it`);
  _oiaSchedule();
}

// ── OI Analytics: ONE options-chain-v3 call a minute ─────────────────────────
// Separate from the getQuotes loop above and from the OI entry filter: its own
// switch (OIA_ENABLED), its own cadence, and nothing it fetches reaches a
// strategy. getQuotes has no "OI change vs yesterday's close"; this endpoint
// carries it (oich) along with bid/ask/volume/delta, chain totals and VIX, so one
// call a minute is all the analytics need. Results → services/oiAnalytics.
const OIA_URL = "https://api-t1.fyers.in/data/options-chain-v3?symbol=NSE:NIFTY50-INDEX&strikecount=7&timestamp=&greeks=1";
let _oiaTimer = null, _oiaBusy = false;
const _oia = { lastFetchAt: null, lastError: null, failStreak: 0 };

function _oiaEnabled() { return (process.env.OIA_ENABLED || "true").toLowerCase() === "true"; }
function _oiaIntervalMs() {
  let s = parseInt(process.env.OIA_INTERVAL_SEC || "60", 10);
  if (!Number.isFinite(s) || s < 60) s = 60;   // never more than one call a minute
  if (s > 300) s = 300;
  return s * 1000;
}
// 09:15–15:30 IST on an NSE trading day.
function _isOiaHours(now = Date.now()) {
  const min = Math.floor((now / 1000 + 19800) / 60) % 1440;
  if (min < 555 || min >= 930) return false;
  try {
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    if (require("./nseHolidays").isNonTradingDaySync(new Date(`${day}T12:00:00`))) return false;
  } catch (_) { /* can't tell → treat as open */ }
  return true;
}

function _fetchChainV3() {
  const https = require("https");
  return new Promise((resolve, reject) => {
    const req = https.get(OIA_URL, {
      headers: { Authorization: `${process.env.APP_ID}:${process.env.ACCESS_TOKEN}`, "Content-Type": "application/json" },
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve(JSON.parse(body.trim().replace(/^﻿/, ""))); }
        catch (e) { reject(new Error(`bad JSON (HTTP ${res.statusCode}): ${body.slice(0, 120)}`)); }
      });
    });
    req.on("error", reject);
    req.setTimeout(6000, () => { req.destroy(); reject(new Error("timeout")); });
  });
}

async function _oiaPoll() {
  if (!_oiaEnabled() || !_isOiaHours() || _oiaBusy) return;
  if (!process.env.ACCESS_TOKEN || !process.env.APP_ID) return;
  try { if (require("../services/tickReplay").isReplayInProgress()) return; } catch (_) {}
  _oiaBusy = true;
  try {
    // Takes its turn in the shared Fyers request queue; gives up after 5 s rather
    // than hold a slot a strategy may need.
    if (typeof fyers.paceSlot === "function") await fyers.paceSlot("oiAnalytics", 5000);
    const json = await _fetchChainV3();
    const t = Date.now();
    const point = require("../services/oiAnalytics").ingestChainResponse(json, t);
    if (!point) throw new Error(`unusable chain: ${(json && (json.message || json.s)) || "empty"}`);
    // Feed the per-strike ladder for /oi-monitor too — but only when the
    // getQuotes recorder is off, so two expiries never mix in one ladder.
    if (!_ownEnabled() && _oiEnabled()) {
      for (const [strike, cOi, pOi] of point.k) {
        try { if (cOi > 0) oiChain.ingest(strike, "CE", cOi, t); if (pOi > 0) oiChain.ingest(strike, "PE", pOi, t); } catch (_) {}
      }
    }
    _oia.lastFetchAt = t;
    _oia.lastError = null;
    _oia.failStreak = 0;
  } catch (err) {
    _oia.failStreak += 1;
    _oia.lastError = err.message;
    if (_oia.failStreak === 1 || _oia.failStreak % 10 === 0) {
      console.warn(`[oiAnalytics] chain fetch failed (${_oia.failStreak}×): ${err.message}`);
    }
  } finally {
    _oiaBusy = false;
  }
}

function _oiaSchedule() {
  if (!_running) return;
  _oiaTimer = setTimeout(async () => {
    try { await _oiaPoll(); } catch (_) {}
    _oiaSchedule();
  }, _oiaIntervalMs());
  if (_oiaTimer && typeof _oiaTimer.unref === "function") _oiaTimer.unref();
}

function stop() {
  _running = false;
  if (_timer) { clearTimeout(_timer); _timer = null; }
  if (_oiaTimer) { clearTimeout(_oiaTimer); _oiaTimer = null; }
  try { socketManager.removeCallback(CALLBACK_ID); } catch (_) {}
}

function getStats() {
  return {
    running:     _running,
    enabled:     _enabled(),
    ownEnabled:  _ownEnabled(),
    oiEnabled:   _oiEnabled(),
    marketHours: _isMarketHours(),
    lastSpot:    _lastSpot,
    expiryCode:  _expiry.code,
    intervalSec: _intervalMs() / 1000,
    strikeSpan:  _strikeSpan(),
    failStreak:  _failStreak,
    oia: {
      enabled:     _oiaEnabled(),
      intervalSec: _oiaIntervalMs() / 1000,
      hours:       _isOiaHours(),
      lastFetchAt: _oia.lastFetchAt,
      lastError:   _oia.lastError,
      failStreak:  _oia.failStreak,
    },
  };
}

module.exports = { start, stop, getStats };
