/**
 * backtestCache.js — Persistent disk cache for backtest candle data
 * ─────────────────────────────────────────────────────────────────────────────
 * Stores fetched candles at ~/trading-data/backtest_cache/<key>.json
 * so repeated backtest runs with the same parameters skip Fyers API entirely.
 *
 * Key design decisions (thinking like a trader):
 *   - Historical candles NEVER change → cache them indefinitely
 *   - Ranges that include TODAY are never cached (candles still forming)
 *   - Cache key = symbol + resolution + from + to  (exact match)
 *   - Atomic writes (tmp → rename) to prevent corruption
 *   - Optional skipCache flag for forced fresh fetch
 *   - NEVER auto-deleted: Fyers only serves ~1 year of intraday history, so a
 *     deleted older month can never be downloaded again. Every strategy's
 *     backtest shares these files (keyed by symbol + resolution + month).
 */

const fs   = require("fs");
const path = require("path");
const os   = require("os");

const CACHE_DIR = path.join(os.homedir(), "trading-data", "backtest_cache");
function ensureDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function todayIST() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/**
 * Build a safe filename from backtest parameters.
 * e.g. "NSE_NIFTY50-INDEX_15_2024-01-01_2024-01-31.json"
 */
function cacheFileName(symbol, resolution, from, to) {
  const safe = symbol.replace(/[:/]/g, "_");
  return `${safe}_${resolution}_${from}_${to}.json`;
}

function cacheFilePath(symbol, resolution, from, to) {
  return path.join(CACHE_DIR, cacheFileName(symbol, resolution, from, to));
}

/** Load cached candles. Returns null if cache miss. */
async function loadFromCache(symbol, resolution, from, to) {
  try {
    const p = cacheFilePath(symbol, resolution, from, to);
    if (!fs.existsSync(p)) return null;
    const raw = await fs.promises.readFile(p, "utf-8");
    const data = JSON.parse(raw);
    if (!Array.isArray(data) || data.length === 0) return null;
    // Mark as recently used so pruning keeps hot chunks (fire-and-forget).
    const now = new Date();
    fs.promises.utimes(p, now, now).catch(() => {});
    return data;
  } catch (_) {
    return null;
  }
}

/** Save candles to cache atomically (async — doesn't block event loop). */
async function saveToCache(symbol, resolution, from, to, candles) {
  try {
    ensureDir();
    const p   = cacheFilePath(symbol, resolution, from, to);
    const tmp = p + ".tmp";
    await fs.promises.writeFile(tmp, JSON.stringify(candles));
    await fs.promises.rename(tmp, p);
    return true;
  } catch (e) {
    console.warn("[backtestCache] Save failed:", e.message);
    return false;
  }
}

/**
 * fetchCandlesWithCache — wraps raw fetchCandles with disk caching
 *
 * @param {string}   symbol      - e.g. "NSE:NIFTY50-INDEX"
 * @param {string}   resolution  - e.g. "15", "3", "D"
 * @param {string}   from        - "YYYY-MM-DD"
 * @param {string}   to          - "YYYY-MM-DD"
 * @param {Function} rawFetcher  - original fetchCandles(symbol, res, from, to)
 * @param {boolean}  [skipCache] - force fresh fetch (default false)
 * @returns {Promise<Array>}
 */
async function fetchCandlesWithCache(symbol, resolution, from, to, rawFetcher, skipCache = false) {
  const today = todayIST();

  // NEVER cache ranges that include today — candles are still forming
  const rangeTouchesToday = to >= today;

  if (!skipCache && !rangeTouchesToday) {
    const cached = await loadFromCache(symbol, resolution, from, to);
    if (cached) {
      console.log(`[backtestCache] ✅ Cache hit: ${symbol} ${resolution} ${from}→${to} (${cached.length} candles)`);
      return cached;
    }
  }

  // Cache miss or skip — fetch from API
  const candles = await rawFetcher(symbol, resolution, from, to);

  // Only cache if we got data and range is fully historical
  if (candles.length > 0 && !rangeTouchesToday) {
    await saveToCache(symbol, resolution, from, to, candles);
    console.log(`[backtestCache] 💾 Cached: ${symbol} ${resolution} ${from}→${to} (${candles.length} candles)`);
  }

  return candles;
}

/** Get cache stats for diagnostics */
function getCacheStats() {
  try {
    ensureDir();
    const files = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith(".json"));
    let totalSize = 0;
    for (const f of files) {
      totalSize += fs.statSync(path.join(CACHE_DIR, f)).size;
    }
    return {
      files: files.length,
      sizeMB: (totalSize / (1024 * 1024)).toFixed(2),
      dir: CACHE_DIR,
    };
  } catch (_) {
    return { files: 0, sizeMB: "0", dir: CACHE_DIR };
  }
}

/** Clear all backtest cache files */
/**
 * True when a cache file holds history Fyers will no longer serve (its range
 * starts more than a year ago — the Standard plan's intraday limit). Such a
 * file can never be downloaded again, so nothing in the app deletes it.
 * Name format: <symbol>_<res>_<from>_<to>.json
 */
function isIrreplaceable(fileName) {
  const m = String(fileName).match(/_(\d{4}-\d{2}-\d{2})_\d{4}-\d{2}-\d{2}\.json$/);
  if (!m) return false;
  const cutoff = new Date(todayIST());
  cutoff.setFullYear(cutoff.getFullYear() - 1);
  return m[1] < cutoff.toISOString().slice(0, 10);
}

/** Clear the backtest cache — only files Fyers can still give back. Older
 *  history is kept (see isIrreplaceable). Returns the number deleted. */
function clearAllCache() {
  try {
    ensureDir();
    const files = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith(".json") && !isIrreplaceable(f));
    for (const f of files) fs.unlinkSync(path.join(CACHE_DIR, f));
    return files.length;
  } catch (_) {
    return 0;
  }
}


/**
 * Split a date range into full calendar months for granular caching.
 * Each month gets its own cache file → reusable across ANY backtest that
 * overlaps that month. First run caches each month; subsequent runs are instant.
 *
 * e.g. "2023-03-15" → "2025-12-31" produces:
 *   2023-03: 2023-03-01 → 2023-03-31
 *   2023-04: 2023-04-01 → 2023-04-30
 *   ...
 *   2025-12: 2025-12-01 → 2025-12-31
 */
function splitIntoMonths(from, to) {
  const segments = [];
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);

  let y = fy, m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    const lastDay = new Date(y, m, 0).getDate(); // day 0 of next month = last day of current
    const mFrom = `${y}-${String(m).padStart(2, '0')}-01`;
    const mTo   = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    segments.push({ from: mFrom, to: mTo });
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return segments;
}

/**
 * fetchCandlesSmartCache — monthly-granular caching for intraday data.
 *
 * For daily/weekly/monthly resolution, falls back to single-call cache
 * (one API call covers years). For intraday, splits into calendar months
 * so each month is cached independently and reusable across backtests.
 *
 * @param {string}   symbol
 * @param {string}   resolution
 * @param {string}   from         - "YYYY-MM-DD"
 * @param {string}   to           - "YYYY-MM-DD"
 * @param {Function} rawFetcher   - fetchCandles(symbol, res, from, to)
 * @param {boolean}  [skipCache]
 * @param {Function} [onProgress] - called with { phase, pct } during fetch
 * @param {Function} [oldMonthFetcher] - second source for months Fyers refuses;
 *                                 returns null for months that are not its own
 */
async function fetchCandlesSmartCache(symbol, resolution, from, to, rawFetcher, skipCache = false, onProgress, oldMonthFetcher) {
  // Daily/weekly/monthly: single-call cache (one API call covers years)
  if (["D", "W", "M"].includes(String(resolution))) {
    return fetchCandlesWithCache(symbol, resolution, from, to, rawFetcher, skipCache);
  }

  const today = todayIST();
  const months = splitIntoMonths(from, to);
  const allCandles = [];
  const seen = new Set(); // deduplicate as we go — avoids full-array pass at end
  let cachedCount = 0, fetchedCount = 0;
  let planTrimmedFrom = null; // set when Fyers' plan limit cut off the START of the range
  let planCutoff = null;      // oldest day Fyers will serve, once a month was refused
  let oldSourceDown = false;  // second source failed once — don't retry it every month

  for (let i = 0; i < months.length; i++) {
    const { from: mFrom, to: mTo } = months[i];
    const touchesToday = mTo >= today;

    let monthCandles = null;

    // Try cache for fully historical months
    if (!skipCache && !touchesToday) {
      monthCandles = await loadFromCache(symbol, resolution, mFrom, mTo);
      if (monthCandles) {
        cachedCount++;
        if (onProgress) onProgress({ phase: `Cached ${cachedCount} months, fetching ${fetchedCount}… (${i + 1}/${months.length})`, pct: Math.round(((i + 1) / months.length) * 4) });
      }
    }

    // Too old for Fyers → second source. Must come before the planCutoff skip.
    if (!monthCandles && oldMonthFetcher && !oldSourceDown) {
      try {
        const old = await oldMonthFetcher(symbol, resolution, mFrom, mTo);
        if (old && old.length) {
          monthCandles = old;
          fetchedCount++;
          if (onProgress) onProgress({ phase: `Fetching ${mFrom} → ${mTo}… (${i + 1}/${months.length} months)`, pct: Math.round(((i + 1) / months.length) * 4) });
          if (!touchesToday) saveToCache(symbol, resolution, mFrom, mTo, old).catch(() => {});
        }
      } catch (err) {
        oldSourceDown = true;
        console.warn(`[backtestCache] ${err.message} — falling back to Fyers`);
      }
    }

    // Fyers already told us (earlier month) it serves nothing before this date —
    // don't ask again for every older month; that burns the rate limit.
    if (!monthCandles && planCutoff && mTo < planCutoff) monthCandles = [];

    if (!monthCandles) {
      // Cache miss — fetch from API
      // Rate-limit: sleep 350ms between API calls to avoid Fyers "request limit reached"
      if (fetchedCount > 0) await new Promise(r => setTimeout(r, 350));
      if (onProgress) onProgress({ phase: `Fetching ${mFrom} → ${mTo}… (${i + 1}/${months.length} months)`, pct: Math.round(((i + 1) / months.length) * 4) });

      // Retry up to 2 times on rate-limit errors
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          monthCandles = await rawFetcher(symbol, resolution, mFrom, mTo);
          break;
        } catch (err) {
          if (attempt < 2 && (err.message || "").toLowerCase().includes("limit")) {
            console.warn(`[backtestCache] Rate limited on ${mFrom}, waiting 2s before retry…`);
            await new Promise(r => setTimeout(r, 2000));
          } else {
            throw err;
          }
        }
      }
      fetchedCount++;
      if (monthCandles && monthCandles.planTrimmedFrom) {
        planCutoff = monthCandles.planTrimmedFrom;
        if (!allCandles.length) planTrimmedFrom = planCutoff;
      }

      // Cache historical months (fire-and-forget write — don't block the loop)
      if (monthCandles && monthCandles.length > 0 && !touchesToday) {
        saveToCache(symbol, resolution, mFrom, mTo, monthCandles).catch(() => {});
      }
      monthCandles = monthCandles || [];
    }

    // Deduplicate per-month (cheaper than full-array pass at end)
    for (const c of monthCandles) {
      if (!seen.has(c.time)) { seen.add(c.time); allCandles.push(c); }
    }
    // Release the per-month array to GC as we move on
    monthCandles = null;
    // Periodically trigger GC to reclaim short-lived JSON.parse strings on tight RAM
    if (global.gc && (i % 6) === 5) global.gc();
  }

  console.log(`[backtestCache] Smart cache: ${cachedCount} months cached, ${fetchedCount} months fetched, ${allCandles.length} total candles`);

  // Months are fetched in order, so sort is only needed if there's overlap
  allCandles.sort((a, b) => a.time - b.time);
  if (planTrimmedFrom) {
    // Report where the data REALLY starts: cached or second-source months can
    // reach further back than Fyers' own limit.
    const first = allCandles.length
      ? new Date(allCandles[0].time * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })
      : planTrimmedFrom;
    allCandles.planTrimmedFrom = first < planTrimmedFrom ? first : planTrimmedFrom;
  }
  return allCandles;
}

module.exports = { fetchCandlesWithCache, fetchCandlesSmartCache, getCacheStats, clearAllCache, isIrreplaceable, splitIntoMonths, cacheFilePath, saveToCache, CACHE_DIR };
