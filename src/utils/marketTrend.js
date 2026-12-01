/**
 * marketTrend.js — today's NIFTY 50 trend for the Real-Time Monitor
 * (GET /realtime/trend).
 * ─────────────────────────────────────────────────────────────────────────────
 * Read-only. Four classic trend checks on CLOSED 5-minute NIFTY spot candles,
 * the same set most retail trading bots combine:
 *
 *   SuperTrend(10, 3)   price above the line → up, below → down
 *   EMA 9 vs EMA 21     fast above slow → up
 *   +DI vs −DI (ADX 14) buyers stronger than sellers → up
 *   Price vs day open   above today's first candle's open → up
 *
 * Each check votes +1 / −1. ADX(14) is the strength gauge: under 20 the market
 * is ranging, so the verdict is SIDEWAYS whatever the votes say.
 *   votes ≥ +3 → BULLISH (STRONG when ADX ≥ 25)   votes ≤ −3 → BEARISH
 *   otherwise → MIXED
 * NIFTY index has no volume, so no VWAP here.
 *
 * Cached 60 s (5-min candles change no faster) with concurrent calls joined —
 * any number of open tabs costs one Fyers history call per minute. Outside
 * market hours it shows the last session. Never touches the tick socket.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const { EMA, ADX } = require("technicalindicators");
const { computeSuperTrend } = require("./supertrend");

const SYMBOL = "NSE:NIFTY50-INDEX";
const TF_MIN = 5;
const TTL_MS = 60000;
const ADX_RANGE = 20, ADX_STRONG = 25;

let _cache = null, _at = 0, _inflight = null;

const istDate = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const istTime = (sec) => new Date(sec * 1000).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const r2 = (n) => Math.round(n * 100) / 100;
const last = (a) => a[a.length - 1];

/** Pure: verdict from closed candles (oldest first). Exported for tests. */
function evaluate(closed) {
  if (!closed || closed.length < 40) return { success: false, error: `only ${closed ? closed.length : 0} closed ${TF_MIN}m candles — Fyers token expired?` };
  const c = last(closed);
  const close = closed.map((k) => k.close);
  const day = istDate(c.time);
  const dayOpen = closed.find((k) => istDate(k.time) === day).open;

  const st = last(computeSuperTrend(closed, 10, 3));
  const ema9 = last(EMA.calculate({ period: 9, values: close }));
  const ema21 = last(EMA.calculate({ period: 21, values: close }));
  const adx = last(ADX.calculate({ period: 14, high: closed.map((k) => k.high), low: closed.map((k) => k.low), close }));
  if (!st || st.trend == null || !adx) return { success: false, error: "indicators not ready" };

  const checks = [
    { name: "SuperTrend (10,3)", vote: st.trend === 1 ? 1 : -1, detail: `line ${r2(st.value)}` },
    { name: "EMA 9 vs 21",       vote: ema9 > ema21 ? 1 : -1,   detail: `${r2(ema9)} / ${r2(ema21)}` },
    { name: "+DI vs −DI",        vote: adx.pdi > adx.mdi ? 1 : -1, detail: `${r2(adx.pdi)} / ${r2(adx.mdi)}` },
    { name: "Price vs day open", vote: c.close > dayOpen ? 1 : -1, detail: `${r2(c.close)} / ${r2(dayOpen)}` },
  ];
  const score = checks.reduce((s, k) => s + k.vote, 0);
  let trend, strength;
  if (adx.adx < ADX_RANGE) { trend = "SIDEWAYS"; strength = "weak"; }
  else if (score >= 3)     { trend = "BULLISH";  strength = adx.adx >= ADX_STRONG ? "strong" : "moderate"; }
  else if (score <= -3)    { trend = "BEARISH";  strength = adx.adx >= ADX_STRONG ? "strong" : "moderate"; }
  else                     { trend = "MIXED";    strength = "unclear"; }

  return {
    success: true, trend, strength, score, adx: r2(adx.adx), checks,
    close: r2(c.close), day, asOf: istTime(c.time + TF_MIN * 60),
  };
}

/** Closed 5-min NIFTY candles for the last ~6 days (oldest first). */
async function fetchClosed() {
  const { fetchCandles } = require("../services/backtestEngine");
  const { fetchCandlesCached } = require("./candleCache");
  const from = istDate(Date.now() / 1000 - 6 * 86400);
  const to = istDate(Date.now() / 1000);
  const all = (await fetchCandlesCached(SYMBOL, String(TF_MIN), from, to, fetchCandles)) || [];
  const now = Date.now() / 1000;
  return all.filter((k) => k.time + TF_MIN * 60 <= now);
}

async function getTrend() {
  if (_cache && Date.now() - _at < TTL_MS) return _cache;
  if (!process.env.ACCESS_TOKEN) {
    return _cache ? { ..._cache, stale: true } : { success: false, error: "Fyers not connected — log in to see the trend" };
  }
  if (_inflight) return _inflight;
  _inflight = (async () => {
    try {
      const out = evaluate(await fetchClosed());
      if (!out.success) throw new Error(out.error);
      _cache = out; _at = Date.now();
      return out;
    } catch (err) {
      if (_cache) return { ..._cache, stale: true };
      return { success: false, error: err.message };
    } finally {
      _inflight = null;
    }
  })();
  return _inflight;
}

module.exports = { getTrend, evaluate, fetchClosed, istDate };
