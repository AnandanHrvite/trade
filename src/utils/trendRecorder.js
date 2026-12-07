/**
 * trendRecorder.js — keeps a per-day log of the NIFTY trend card
 * (utils/marketTrend) so the Consolidation page can show each day's trend.
 * ─────────────────────────────────────────────────────────────────────────────
 * Once a minute in market hours it asks marketTrend.getTrend() (cached 60 s, so
 * no extra Fyers calls beyond what an open Real-Time tab already costs) and
 * appends ONE line per new closed 5-min candle to
 *   ~/trading-data/trend/YYYY-MM-DD.jsonl
 * A change of verdict is also console.logged (→ /logs). Read-only observer:
 * never touches the tick socket, orders or any strategy.
 *
 * Backfill: once per day (after boot, retried every 10 min until Fyers is
 * logged in) it re-computes every closed candle of the latest session from
 * Fyers history and fills in the candles missing from the file — so a restart
 * or a deploy mid-day (or after the close) leaves no gap.
 *
 * summarizeDays() rolls each day file into { last, mix, flips, timeline } for
 * the Consolidation daily table.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs = require("fs");
const path = require("path");

const DIR = path.join(require("os").homedir(), "trading-data", "trend");
const POLL_MS = 60000;

const BACKFILL_RETRY_MS = 10 * 60000;

let _lastKey = null, _lastTrend = null, _timer = null;
let _bfDoneFor = null, _bfTriedAt = 0;

const fileFor = (day) => path.join(DIR, day + ".jsonl");

function _readDay(day) {
  try {
    return fs.readFileSync(fileFor(day), "utf-8").split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  } catch (_) { return []; }
}

// Weekday 09:15–15:35 IST — the 5-min candles only change then.
function _inSession(now = new Date()) {
  const ist = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const d = ist.getDay(), m = ist.getHours() * 60 + ist.getMinutes();
  return d >= 1 && d <= 5 && m >= 9 * 60 + 15 && m <= 15 * 60 + 35;
}

const _row = (t) => ({
  day: t.day, asOf: t.asOf, trend: t.trend, strength: t.strength, score: t.score,
  adx: t.adx, close: t.close,
  checks: (t.checks || []).map((c) => ({ name: c.name, vote: c.vote, detail: c.detail })),
});

/** Appends `t` (a successful getTrend() result) if its candle isn't logged yet. */
function record(t) {
  if (!t || !t.success || t.stale || !t.day || !t.asOf) return false;
  const key = t.day + " " + t.asOf;
  if (key === _lastKey) return false;
  if (_lastKey === null || _lastKey.slice(0, 10) !== t.day) {
    // First sight of this day (boot / new day): resume from the file.
    const rows = _readDay(t.day);
    const prev = rows[rows.length - 1];
    _lastTrend = prev ? prev.trend : null;
    if (prev && prev.asOf === t.asOf) { _lastKey = key; return false; }
  }
  const row = _row(t);
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(fileFor(t.day), JSON.stringify(row) + "\n");
  _lastKey = key;
  if (row.trend !== _lastTrend) {
    console.log(`[trend] NIFTY ${row.trend} (${row.strength}) at ${row.asOf} — ADX ${row.adx}, ${row.score > 0 ? "+" : ""}${row.score} of 4 votes, NIFTY ${row.close}`);
    _lastTrend = row.trend;
  }
  return true;
}

/** Fills the latest session's missing candles from Fyers history. true = ran. */
async function backfill() {
  if (!process.env.ACCESS_TOKEN) return false;
  const MT = require("./marketTrend");
  const closed = await MT.fetchClosed();
  if (closed.length < 40) return false;
  const day = MT.istDate(closed[closed.length - 1].time);
  const have = _readDay(day);
  const byAsOf = new Map(have.map((r) => [r.asOf, r]));
  let added = 0;
  for (let i = 0; i < closed.length; i++) {
    if (MT.istDate(closed[i].time) !== day) continue;
    const t = MT.evaluate(closed.slice(0, i + 1));
    if (!t.success || byAsOf.has(t.asOf)) continue;
    byAsOf.set(t.asOf, _row(t));
    added++;
  }
  if (added) {
    const rows = [...byAsOf.values()].sort((a, b) => a.asOf.localeCompare(b.asOf));
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(fileFor(day), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    _lastKey = null; // record() re-reads the file
    console.log(`[trend] backfilled ${added} candle(s) for ${day} from Fyers history`);
  }
  return true;
}

async function _tick() {
  if (_inSession()) {
    try { record(await require("./marketTrend").getTrend()); }
    catch (err) { console.warn(`[trend] record failed: ${err.message}`); }
  }
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  if (_bfDoneFor !== today && Date.now() - _bfTriedAt >= BACKFILL_RETRY_MS) {
    _bfTriedAt = Date.now();
    try { if (await backfill()) _bfDoneFor = today; }
    catch (err) { console.warn(`[trend] backfill failed: ${err.message}`); }
  }
}

function start() {
  if (_timer) return;
  _timer = setInterval(_tick, POLL_MS);
  _timer.unref();
}

/** Pure: one day's rows → summary. Exported for tests. */
function summarize(rows) {
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  const mix = {};
  const timeline = [];
  for (const r of rows) {
    mix[r.trend] = (mix[r.trend] || 0) + 1;
    const run = timeline[timeline.length - 1];
    // asOf = first candle's close time; to = last candle's close; n = candles in the run.
    if (!run || run.trend !== r.trend) timeline.push({ asOf: r.asOf, trend: r.trend, to: r.asOf, n: 1 });
    else { run.to = r.asOf; run.n++; }
  }
  for (const k of Object.keys(mix)) mix[k] = Math.round((mix[k] / rows.length) * 100);
  return {
    last: { trend: last.trend, strength: last.strength, adx: last.adx, score: last.score, close: last.close, asOf: last.asOf },
    mix, flips: timeline.length - 1, timeline, candles: rows.length,
    adxMax: Math.max(...rows.map((r) => r.adx || 0)),
  };
}

// Per-day summary cache keyed on the file's mtime+size: the Consolidation pages
// call summarizeDays() on every load, and re-parsing every day file (~30 KB per
// trading day, so ~7 MB after a year) each time grew with history. Only today's
// file changes, so only it is re-read.
const _sumCache = new Map(); // day -> { sig, summary }

/** { 'YYYY-MM-DD': summary } for every day logged. */
function summarizeDays() {
  const out = {};
  let names = [];
  try { names = fs.readdirSync(DIR); } catch (_) { return out; }
  const seen = new Set();
  for (const n of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
    if (!m) continue;
    const day = m[1];
    seen.add(day);
    let sig = null;
    try { const st = fs.statSync(fileFor(day)); sig = `${st.mtimeMs}:${st.size}`; } catch (_) {}
    const c = _sumCache.get(day);
    let s;
    if (c && sig && c.sig === sig) s = c.summary;
    else { s = summarize(_readDay(day)); if (sig) _sumCache.set(day, { sig, summary: s }); }
    if (s) out[day] = s;
  }
  for (const d of _sumCache.keys()) if (!seen.has(d)) _sumCache.delete(d); // pruned day files
  return out;
}

module.exports = { start, record, backfill, summarize, summarizeDays, DIR };
