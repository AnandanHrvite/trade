/**
 * premarket.js — NIFTY pre-market analysis for the Real-Time Monitor
 * (GET /realtime/premarket) and its daily log for the Consolidation Report.
 * ─────────────────────────────────────────────────────────────────────────────
 * Read-only. From the last session's daily NIFTY candle:
 *   previous high / low / close, classic pivots (P, R1, R2, S1, S2) and the CPR
 *   (BC = (H+L)/2, TC = 2P − BC). CPR width under 0.25 % of P = narrow (a
 *   trending day is more likely), over 0.5 % = wide (a sideways day is more likely).
 * Plus the opening gap: the pre-open price (9:00–9:08, from the live quote) or,
 * from 9:16, today's real open — vs the previous close — and where it sits
 * against the CPR (above TC → Bullish, below BC → Bearish, inside → Sideways).
 * India VIX from the live quote.
 *
 * Recorder: once a minute on weekdays from 9:00 it saves today's analysis to
 *   ~/trading-data/premarket/YYYY-MM-DD.json
 * (overwritten until the real 9:15 open is in, then left alone) and
 * console.logs the summary when it changes (→ /logs). summarizeDays() feeds the
 * Consolidation daily table. Never touches the tick socket, orders or strategies.
 *
 * Gated by PREMARKET_ANALYSIS_ENABLED (Settings → Menu Visibility, default on).
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs = require("fs");
const path = require("path");

const SYMBOL = "NSE:NIFTY50-INDEX";
const { VIX_SYMBOL } = require("../services/vixFilter");
const DIR = path.join(require("os").homedir(), "trading-data", "premarket");
const OPEN_MIN = 9 * 60 + 15, PREOPEN_MIN = 9 * 60, CLOSE_MIN = 15 * 60 + 30;
const CPR_NARROW_PCT = 0.25, CPR_WIDE_PCT = 0.5, GAP_FLAT_PCT = 0.2;
const CACHE_MS = 60000, POLL_MS = 60000;

const r2 = (n) => Math.round(n * 100) / 100;
const istDate = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

function enabled() {
  return String(process.env.PREMARKET_ANALYSIS_ENABLED || "true").toLowerCase() === "true";
}

function istNow(now = new Date()) {
  const ist = new Date(now.getTime() + 19800000);
  return { day: ist.toISOString().slice(0, 10), mins: ist.getUTCHours() * 60 + ist.getUTCMinutes(), dow: ist.getUTCDay() };
}

/** Weekday before 9:15 IST — the only time the Real-Time card is shown. */
function isPreMarket(now = new Date()) {
  const t = istNow(now);
  return t.dow >= 1 && t.dow <= 5 && t.mins < OPEN_MIN;
}

/** Pure: pivots + CPR from the previous session's high / low / close. */
function levels({ high, low, close }) {
  const p = (high + low + close) / 3;
  const bc0 = (high + low) / 2, tc0 = 2 * p - bc0;
  const tc = Math.max(tc0, bc0), bc = Math.min(tc0, bc0);
  const cprPct = ((tc - bc) / p) * 100;
  return {
    pivot: r2(p), tc: r2(tc), bc: r2(bc),
    r1: r2(2 * p - low), r2: r2(p + (high - low)),
    s1: r2(2 * p - high), s2: r2(p - (high - low)),
    cprPct: r2(cprPct),
    cprType: cprPct < CPR_NARROW_PCT ? "narrow" : cprPct > CPR_WIDE_PCT ? "wide" : "normal",
  };
}

/** Pure: the opening gap and bias for `price` (null → not known yet). */
function gapOf(price, prevClose, lv) {
  if (!(price > 0)) return { gapPts: null, gapPct: null, gapType: null, side: null, bias: null };
  const gapPts = price - prevClose, gapPct = (gapPts / prevClose) * 100;
  const side = price > lv.tc ? "above" : price < lv.bc ? "below" : "inside";
  return {
    gapPts: r2(gapPts), gapPct: r2(gapPct),
    gapType: gapPct >= GAP_FLAT_PCT ? "GAP_UP" : gapPct <= -GAP_FLAT_PCT ? "GAP_DOWN" : "FLAT",
    side, bias: side === "above" ? "Bullish" : side === "below" ? "Bearish" : "Sideways",
  };
}

const quoteRow = (q, sym) => (q && q.s === "ok" && Array.isArray(q.d) ? (q.d.find((r) => r && r.n === sym) || {}).v : null) || null;

let _cache = null, _at = 0, _inflight = null;

/** Today's analysis (cached 60 s, concurrent calls joined). */
async function compute({ now = new Date() } = {}) {
  if (_cache && Date.now() - _at < CACHE_MS) return _cache;
  if (!process.env.ACCESS_TOKEN) return { success: false, error: "Fyers not connected — log in to see the pre-market levels" };
  if (_inflight) return _inflight;
  _inflight = (async () => {
    try {
      const t = istNow(now);
      const { fetchCandlesCachedBT } = require("../services/backtestEngine");
      const from = istDate(now.getTime() / 1000 - 15 * 86400);
      const daily = (await fetchCandlesCachedBT(SYMBOL, "D", from, t.day, false)) || [];
      const prevBars = daily.filter((k) => istDate(k.time) < t.day);
      const prev = prevBars[prevBars.length - 1];
      if (!prev) throw new Error("no daily NIFTY candles — Fyers token expired?");
      const todayBar = daily.find((k) => istDate(k.time) === t.day);

      let nifty = null, vix = null;
      try {
        const q = await require("../services/marketData").getQuotes([SYMBOL, VIX_SYMBOL]);
        nifty = quoteRow(q, SYMBOL); vix = quoteRow(q, VIX_SYMBOL);
      } catch (err) { console.warn(`[PreMarket] quote failed: ${err.message}`); }

      const lv = levels(prev);
      // From 9:16 the real open (in the 9:15 minute the quote may still carry
      // the last session's open, and an "open" save is final); before that the
      // pre-open price. A quote still equal to the previous close means
      // pre-open has not printed yet.
      let price = null, priceSource = null;
      if (t.mins > OPEN_MIN) {
        const o = (nifty && nifty.open_price > 0) ? nifty.open_price : (todayBar && todayBar.open);
        if (o > 0) { price = o; priceSource = "open"; }
      } else if (t.mins >= PREOPEN_MIN && nifty && nifty.lp > 0 && r2(nifty.lp) !== r2(prev.close)) {
        price = nifty.lp; priceSource = "pre-open";
      }

      const out = {
        success: true, day: t.day, prevDay: istDate(prev.time),
        prev: { open: r2(prev.open), high: r2(prev.high), low: r2(prev.low), close: r2(prev.close) },
        ...lv,
        price: price != null ? r2(price) : null, priceSource,
        ...gapOf(price, prev.close, lv),
        vix: vix && vix.lp > 0 ? r2(vix.lp) : null,
        vixChgPct: vix && typeof vix.chp === "number" ? r2(vix.chp) : null,
        asOf: new Date(now.getTime()).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
      };
      _cache = out; _at = Date.now();
      return out;
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      _inflight = null;
    }
  })();
  return _inflight;
}

// ── Daily log ────────────────────────────────────────────────────────────────

const fileFor = (day) => path.join(DIR, day + ".json");
function readDay(day) {
  try { return JSON.parse(fs.readFileSync(fileFor(day), "utf8")); } catch (_) { return null; }
}

/** One line for /logs. */
function summaryLine(a) {
  const g = a.gapPts == null ? "gap not known yet"
    : `${a.gapType === "GAP_UP" ? "Gap-up" : a.gapType === "GAP_DOWN" ? "Gap-down" : "Flat open"} ${a.gapPts >= 0 ? "+" : ""}${a.gapPts} (${a.gapPct >= 0 ? "+" : ""}${a.gapPct}%) · ${a.priceSource} ${a.price} ${a.side} CPR → ${a.bias}`;
  return `${a.day} · ${g} · prev H/L/C ${a.prev.high}/${a.prev.low}/${a.prev.close} · CPR ${a.cprType} ${a.cprPct}% (${a.bc}–${a.tc}) · VIX ${a.vix == null ? "—" : a.vix}`;
}

let _timer = null, _lastLine = null;

async function _tick() {
  if (!enabled()) return;
  const t = istNow();
  if (t.dow < 1 || t.dow > 5 || t.mins < PREOPEN_MIN || t.mins > CLOSE_MIN) return;
  const saved = readDay(t.day);
  if (saved && saved.priceSource === "open") return;   // final for the day
  const a = await compute();
  if (!a.success || a.day !== t.day) return;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = fileFor(t.day) + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(a));
    fs.renameSync(tmp, fileFor(t.day));
  } catch (err) {
    console.warn(`[PreMarket] could not save: ${err.message}`);
    return;
  }
  const line = summaryLine(a);
  if (line !== _lastLine) { _lastLine = line; console.log(`🌅 [PreMarket] ${line}`); }
}

function start() {
  if (_timer) return;
  _timer = setInterval(() => { _tick().catch((e) => console.warn(`[PreMarket] ${e.message}`)); }, POLL_MS);
  if (_timer.unref) _timer.unref();
  console.log("   Pre-market log   : on (~/trading-data/premarket, weekdays 9:00 → open)");
}

/** { 'YYYY-MM-DD': saved analysis } for the Consolidation table. */
function summarizeDays() {
  const out = {};
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)); } catch (_) { return out; }
  for (const f of files) {
    const a = readDay(f.slice(0, 10));
    if (a && a.success) out[a.day] = a;
  }
  return out;
}

module.exports = { enabled, isPreMarket, levels, gapOf, compute, start, summarizeDays, summaryLine, DIR };
