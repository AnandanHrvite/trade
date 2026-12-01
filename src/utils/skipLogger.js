/**
 * Daily-rotating skip-reason logger (additive-only).
 *
 * Writes one JSON line per SKIP decision to a daily file per mode, so the
 * 6-week paper-trade collection window can be analysed offline to answer
 * "which filter is the biggest entry drag". Does NOT affect trade decisions.
 *
 * Layout:  ~/trading-data/skips/{mode}_paper_skips_{YYYY-MM-DD}.jsonl
 * Rotation: new file per IST date — market is IST so grouping matches sessions.
 *
 * Gate names are free-form strings supplied by the caller — this module never
 * validates or filters them.
 *
 * Historically only strategy / vix / spread / oi gates were logged and the
 * operational gates were omitted as noise. That left a real hole: a genuine
 * signal rejected by the entry window, a circuit breaker or a cooldown appeared
 * in NEITHER the trade log nor the skip log, so "why didn't it trade?" was
 * unanswerable. EMA9+VWAP now also logs those operational gates
 * (entry_window, daily_loss, portfolio_cap, consec_loss_pause, chop_guard,
 * max_daily_trades, sl_cooldown, opposite_cooldown, expiry_day_only,
 * entry_pending) — exactly one row per blocked signal, attributed to the gate
 * that fired first. Other strategies still log strategy/vix/spread/oi only.
 *
 * NOTE when analysing: a `strategy` row means NO signal formed (a non-event,
 * one per candle); every other gate means a real signal was blocked.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const _HOME = require("os").homedir();
const logTags = require("./logTags");

const DATA_DIR  = path.join(_HOME, "trading-data");
const SKIPS_DIR = path.join(DATA_DIR, "skips");

// Mode key → skip-file prefix (`skips/${modeKey}_paper_skips_YYYY-MM-DD.jsonl`),
// one row per registry entry, in the historic key order (strategyRegistry
// ORDERS.logs) — Object.keys() of this is the mode list the MCP skip reader walks.
const FILE_PREFIX_BY_MODE = Object.fromEntries(require("../config/strategyRegistry").inOrder("logs")
  .map(s => [s.modeKey, `${s.modeKey}_paper_skips_`]));

try { fs.mkdirSync(SKIPS_DIR, { recursive: true }); } catch (_) {}

// IST date string "YYYY-MM-DD" from unix ms (or now).
function istDateString(unixMs) {
  const t = typeof unixMs === "number" ? unixMs : Date.now();
  const ist = new Date(t + 19800000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth() + 1;
  const d = ist.getUTCDate();
  return `${y}-${m < 10 ? "0" : ""}${m}-${d < 10 ? "0" : ""}${d}`;
}

// A RUNNING (strategy, market) pair skips under its own mode key — see
// tradeLogger._pairMode (same lazy rule, same reason).
function _pairPrefix(mode) {
  try {
    const p = require("../config/pairs").byModeKey(mode);
    return p && p.runs && !p.home ? `${p.modeKey}_paper_skips_` : null;
  } catch (_) { return null; }
}
/** Every skip-logging mode: the registry's, then each running pair's. */
function modes() {
  let extra = [];
  try { extra = require("../config/pairs").runnable().map((p) => p.modeKey); } catch (_) {}
  return [...Object.keys(FILE_PREFIX_BY_MODE), ...extra];
}

function _prefix(mode) {
  const p = FILE_PREFIX_BY_MODE[mode] || _pairPrefix(mode);
  if (!p) throw new Error(`skipLogger: unknown mode "${mode}"`);
  return p;
}

// The date lands in a file path and arrives from URL params (/download/skips/:date),
// so anything but YYYY-MM-DD is refused — "../../x" used to read any *.jsonl.
const _DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function filePathFor(mode, dateStr) {
  const ds = dateStr || istDateString();
  if (!_DATE_RE.test(ds)) throw new Error(`skipLogger: bad date "${String(ds).slice(0, 40)}"`);
  return path.join(SKIPS_DIR, `${_prefix(mode)}${ds}.jsonl`);
}

/**
 * List available skip-log dates for a mode, newest first.
 * Returns [{ date: "YYYY-MM-DD", size, mtimeMs }, ...]
 */
function listDates(mode) {
  const pref = _prefix(mode);
  let names;
  try { names = fs.readdirSync(SKIPS_DIR); }
  catch (_) { return []; }
  const out = [];
  for (const n of names) {
    if (!n.startsWith(pref) || !n.endsWith(".jsonl")) continue;
    const date = n.slice(pref.length, -".jsonl".length);
    try {
      const st = fs.statSync(path.join(SKIPS_DIR, n));
      out.push({ date, size: st.size, mtimeMs: st.mtimeMs });
    } catch (_) {}
  }
  out.sort((a, b) => b.date.localeCompare(a.date));
  return out;
}

/**
 * The persisted skip row: every row names its market, strategy id and a
 * reason. A caller that passes no reason gets the gate name, so a row is never
 * reasonless. Built as a NEW object — the caller's entry is never touched.
 */
function _skipRecord(mode, ts, entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const rec = {
    ts: new Date(ts).toISOString(),
    istDate: istDateString(ts),
    mode,
    ...logTags.tagsFor(mode, e),
    ...e,
  };
  if (rec.reason == null || rec.reason === "") rec.reason = e.gate != null ? String(e.gate) : null;
  return rec;
}

/**
 * Append a skip entry for the given mode. Fire-and-forget async write.
 * Caller supplies: { gate, reason, spot?, rsi?, adx?, audit?, ...any extras }.
 */
function appendSkipLog(mode, entry) {
  try {
    const ts = Date.now();
    const line = JSON.stringify(_skipRecord(mode, ts, entry)) + "\n";
    fsp.appendFile(filePathFor(mode, istDateString(ts)), line).catch(err => {
      console.warn(`[skipLogger] append failed (mode=${mode}): ${err.message}`);
    });
  } catch (err) {
    console.warn(`[skipLogger] append failed (mode=${mode}): ${err.message}`);
  }
}

/**
 * Read all skip entries from the daily JSONL for a given mode and IST date.
 * Returns an array of parsed objects (skipping malformed lines).
 */
function readDailySkips(mode, dateStr) {
  let fp;
  try { fp = filePathFor(mode, dateStr); } catch (_) { return []; }
  let text;
  try { text = fs.readFileSync(fp, "utf-8"); }
  catch (_) { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch (_) { /* skip bad line */ }
  }
  return out;
}

module.exports = {
  modes,
  appendSkipLog,
  filePathFor,
  listDates,
  readDailySkips,
  istDateString,
  _skipRecord,
  SKIPS_DIR,
  FILE_PREFIX_BY_MODE,
};
