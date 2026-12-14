/**
 * upstoxHistory.js — index intraday candles from Upstox (free, no login)
 * ─────────────────────────────────────────────────────────────────────────────
 * Upstox's public historical-candle endpoint serves index candles back to
 * January 2022 without a token. Used for BACKTESTS only; everything live/paper
 * still comes from Fyers. Settings → Backtest Candle Source picks how much:
 *   upstox (default) — every NIFTY / BANK NIFTY / SENSEX month, so backtests
 *                      spend none of the Fyers daily request budget.
 *   fyers            — only the old NIFTY months Fyers' Standard plan refuses
 *                      (it serves ~1 year of intraday).
 * If Upstox fails or has nothing for a month, the backtest falls back to Fyers.
 *
 * Months land in the same backtest_cache files every backtest already reads, so
 * each one is downloaded once and then kept.
 */

const fs    = require("fs");
const https = require("https");
const backtestCache = require("./backtestCache");

const NIFTY_SYMBOL = "NSE:NIFTY50-INDEX";
const UPSTOX_KEYS  = {                              // Fyers symbol → Upstox instrument key
  [NIFTY_SYMBOL]:        "NSE_INDEX|Nifty 50",
  "NSE:NIFTYBANK-INDEX": "NSE_INDEX|Nifty Bank",
  "BSE:SENSEX-INDEX":    "BSE_INDEX|SENSEX",
};
const BASE_URL     = "https://api.upstox.com/v3/historical-candle";
const OLDEST_MONTH = "2022-01-01";                  // Upstox has no intraday before this
const RESOLUTIONS  = ["1", "2", "3", "5", "10", "15"]; // 1 month per request for 1–15 min
const PREFILL_RESOLUTIONS = ["3", "5", "15"];        // what the strategies run on
const TIMEOUT_MS   = 20000;

/** Oldest day Fyers still serves (today − 1 year + 1 day, IST). */
function fyersOldestDay() {
  const d = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }));
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function todayIST() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** Settings → Backtest Candle Source. Read on every call so a save applies at once. */
function upstoxFirst() {
  return String(process.env.BACKTEST_CANDLE_SOURCE || "upstox").trim().toLowerCase() !== "fyers";
}

/** True when this month should come from Upstox. */
function covers(symbol, resolution, from) {
  if (!RESOLUTIONS.includes(String(resolution)) || from < OLDEST_MONTH) return false;
  if (upstoxFirst()) return !!UPSTOX_KEYS[symbol];
  return symbol === NIFTY_SYMBOL && from < fyersOldestDay();   // only what Fyers refuses
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Accept: "application/json" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("error", reject);
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (_) { reject(new Error("bad JSON")); }
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/** Upstox rows → the repo's candle shape: regular session only, oldest first, one per time. */
function toCandles(rows) {
  const seen = new Set();
  return (rows || [])
    .filter((r) => { const hhmm = String(r[0]).slice(11, 16); return hhmm >= "09:15" && hhmm < "15:30"; })
    .map(([ts, open, high, low, close, volume]) =>
      ({ time: Math.floor(Date.parse(ts) / 1000), open, high, low, close, volume: volume || 0 }))
    .filter((c) => !seen.has(c.time) && seen.add(c.time))
    .sort((a, b) => a.time - b.time);
}

/** One Upstox candle request, 3 tries. Returns the raw rows; throws on failure. */
async function getRows(url, label) {
  let json;
  for (let attempt = 1; ; attempt++) {
    try { json = await getJson(url); break; } catch (err) {
      if (attempt >= 3) throw new Error(`Upstox history ${label}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  if (json.status !== "success") throw new Error(`Upstox history ${label}: status ${json.status}`);
  return (json.data && json.data.candles) || [];
}

/**
 * One calendar month of candles. Returns null when this month is not Upstox's to
 * serve (wrong symbol, too old, or not chosen in Settings). Throws on a
 * network/API failure. The history endpoint stops at the last full session, so a
 * month that includes today also asks the intraday endpoint for today's bars.
 */
async function fetchMonth(symbol, resolution, from, to) {
  if (!covers(symbol, resolution, from)) return null;
  const key = encodeURIComponent(UPSTOX_KEYS[symbol]);
  const rows = await getRows(`${BASE_URL}/${key}/minutes/${resolution}/${to}/${from}`, `${resolution}m ${from}→${to}`);
  const today = todayIST();
  if (from <= today && to >= today) {
    rows.push(...await getRows(`${BASE_URL}/intraday/${key}/minutes/${resolution}`, `${resolution}m today`));
  }
  return toCandles(rows);
}

/**
 * Does the cache already hold this month from its start? A month that straddled
 * Fyers' cutoff was saved with its early days missing, so peek at the first
 * candle (no need to parse the file) — a real month always trades by the 6th.
 */
function hasFullMonth(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(200);
    const n = fs.readSync(fd, buf, 0, 200, 0);
    const m = buf.toString("utf8", 0, n).match(/"time":(\d+)/);
    return !!m && new Date((Number(m[1]) + 19800) * 1000).getUTCDate() <= 6;
  } catch (_) {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* already closed */ }
  }
}

/** Download every missing old NIFTY month into backtest_cache. Never throws. */
async function prefill() {
  let saved = 0, kept = 0;
  try {
    for (const res of PREFILL_RESOLUTIONS) {
      for (const { from, to } of backtestCache.splitIntoMonths(OLDEST_MONTH, fyersOldestDay())) {
        if (!covers(NIFTY_SYMBOL, res, from)) continue;
        if (hasFullMonth(backtestCache.cacheFilePath(NIFTY_SYMBOL, res, from, to))) { kept++; continue; }
        const candles = await fetchMonth(NIFTY_SYMBOL, res, from, to);
        if (candles && candles.length && await backtestCache.saveToCache(NIFTY_SYMBOL, res, from, to, candles)) saved++;
        await new Promise((r) => setTimeout(r, 1200)); // stay well under 2000 requests / 30 min
      }
    }
    console.log(`[upstoxHistory] NIFTY history ready — ${saved} month file(s) downloaded, ${kept} already cached`);
  } catch (err) {
    console.warn(`[upstoxHistory] prefill stopped after ${saved} file(s): ${err.message} — retries on next start`);
  }
  return { saved, kept };
}

/** Run the prefill once, a minute after boot, so it never slows start-up. */
function start() {
  setTimeout(() => { prefill(); }, 60000).unref();
}

module.exports = { fetchMonth, prefill, start, covers, toCandles, hasFullMonth, fyersOldestDay, NIFTY_SYMBOL, UPSTOX_KEYS };
