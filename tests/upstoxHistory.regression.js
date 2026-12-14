/**
 * upstoxHistory.regression.js — old NIFTY months come from Upstox, newer ones from
 * Fyers, and a Fyers plan refusal must not hide the Upstox months. No network:
 * the second source is stubbed and HOME points at a throwaway dir.
 */
"use strict";
const assert = require("assert");
const fs   = require("fs");
const os   = require("os");
const path = require("path");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "upstox-hist-"));
os.homedir = () => home;
const cache  = require("../src/utils/backtestCache");
const upstox = require("../src/utils/upstoxHistory");
const N = upstox.NIFTY_SYMBOL;

const bar = (date) => ({ time: Math.floor(Date.parse(`${date}T09:15:00+05:30`) / 1000), open: 1, high: 2, low: 1, close: 2, volume: 0 });

(async () => {
  // Settings → Backtest Candle Source = upstox (the default): every index month from 2022.
  delete process.env.BACKTEST_CANDLE_SOURCE;
  assert.strictEqual(upstox.covers(N, "5", upstox.fyersOldestDay()), true);
  assert.strictEqual(upstox.covers("NSE:NIFTYBANK-INDEX", "5", "2026-11-01"), true);
  assert.strictEqual(upstox.covers("BSE:SENSEX-INDEX", "15", "2026-11-01"), true);
  assert.strictEqual(upstox.covers("NSE:SAIL-EQ", "5", "2026-11-01"), false, "stocks stay on Fyers");
  assert.strictEqual(upstox.covers(N, "5", "2021-12-01"), false);
  assert.strictEqual(upstox.covers(N, "D", "2023-01-01"), false);

  // = fyers: NIFTY only, 2022 up to Fyers' own limit.
  process.env.BACKTEST_CANDLE_SOURCE = "fyers";
  assert.strictEqual(upstox.covers(N, "5", "2022-01-01"), true);
  assert.strictEqual(upstox.covers(N, 5, "2021-12-01"), false);
  assert.strictEqual(upstox.covers(N, "5", upstox.fyersOldestDay()), false);
  assert.strictEqual(upstox.covers(N, "60", "2023-01-01"), false);
  assert.strictEqual(upstox.covers("NSE:NIFTYBANK-INDEX", "5", "2023-01-01"), false);

  // Session filter (pre-open 09:07, 15:30+ and Diwali evening bars go) + sort + IST→epoch.
  const row = (t) => [`2022-03-31T${t}:00+05:30`, 10, 12, 9, 11, 0, 0];
  const c = upstox.toCandles([row("18:30"), row("15:30"), row("15:25"), row("09:15"), row("09:07")]);
  assert.deepStrictEqual(c.map((x) => x.time), [1648698300, 1648720500]);
  assert.deepStrictEqual(c[0], { time: 1648698300, open: 10, high: 12, low: 9, close: 11, volume: 0 });

  // Fyers refuses the first month → later months must still reach the second source.
  const asked = [];
  const fyers = async (s, r, from) => { asked.push(from); const x = []; x.planTrimmedFrom = "2025-12-04"; return x; };
  const second = async (s, r, from) => (from >= "2022-01-01" ? [bar(from.slice(0, 8) + "03")] : null);
  const out = await cache.fetchCandlesSmartCache(N, "5", "2021-11-01", "2022-03-31", fyers, false, null, second);
  assert.strictEqual(out.length, 3);
  assert.deepStrictEqual(asked, ["2021-11-01"]);
  assert.strictEqual(out.planTrimmedFrom, "2022-01-03", "reports the real first day, not Fyers' limit");

  // Saved once, then served from disk.
  await new Promise((r) => setTimeout(r, 100));
  const boom = async () => { throw new Error("must not fetch"); };
  assert.strictEqual((await cache.fetchCandlesSmartCache(N, "5", "2022-01-01", "2022-03-31", boom, false, null, boom)).length, 3);

  // Second source down → falls back to Fyers, tries the second source only once.
  let tries = 0;
  const down = async () => { tries++; throw new Error("down"); };
  const fy2 = async (s, r, from) => [bar(from.slice(0, 8) + "04")];
  assert.strictEqual((await cache.fetchCandlesSmartCache(N, "3", "2022-01-01", "2022-03-31", fy2, false, null, down)).length, 3);
  assert.strictEqual(tries, 1);

  // A month saved with its early days missing is re-downloaded; a full one is kept.
  const f = cache.cacheFilePath(N, "15", "2022-05-01", "2022-05-31");
  await cache.saveToCache(N, "15", "2022-05-01", "2022-05-31", [bar("2022-05-18")]);
  assert.strictEqual(upstox.hasFullMonth(f), false);
  await cache.saveToCache(N, "15", "2022-05-01", "2022-05-31", [bar("2022-05-02")]);
  assert.strictEqual(upstox.hasFullMonth(f), true);
  assert.strictEqual(upstox.hasFullMonth(f + ".nope"), false);

  await new Promise((r) => setTimeout(r, 100));
  fs.rmSync(home, { recursive: true, force: true });
  console.log("✅ upstoxHistory regression passed");
})().catch((e) => { console.error(e); process.exit(1); });
