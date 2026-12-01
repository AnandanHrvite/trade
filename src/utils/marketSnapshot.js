/**
 * marketSnapshot.js — NIFTY 50 / NIFTY BANK / INDIA VIX quotes for the Dashboard
 * ticker and Market card (GET /api/market-snapshot).
 * ─────────────────────────────────────────────────────────────────────────────
 * Read-only. One Fyers getQuotes call for all three symbols through the shared
 * quote hub (services/marketData), cached 30 s in session and 60 s outside it,
 * with concurrent requests joined — so any number of open dashboards costs at
 * most one quote call per TTL. Never touches the tick socket.
 * Outside market hours Fyers still answers with the last close and the day's
 * change, which is what the card shows then.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const SYMBOLS = [
  { key: "NIFTY",     label: "NIFTY 50",   sym: "NSE:NIFTY50-INDEX" },
  { key: "BANKNIFTY", label: "BANK NIFTY", sym: "NSE:NIFTYBANK-INDEX" },
  { key: "VIX",       label: "INDIA VIX",  sym: "NSE:INDIAVIX-INDEX" },
];

const SESSION_TTL_MS = 30000;

let _cache = null;     // last good payload
let _at = 0;
let _inflight = null;

// Weekday 09:15–15:30 IST. Holidays are not checked — on a holiday this only
// means a 30 s cache instead of 60 s; the prices themselves are just the last close.
function sessionOpen(now = Date.now()) {
  const ist = new Date(now + 19800000);
  const dow = ist.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return m >= 555 && m < 930;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function vixBands() {
  try {
    const vf = require("../services/vixFilter");
    return { strongOnly: vf.getVixStrongOnly("ema_rsi_st"), maxEntry: vf.getVixMaxEntry("ema_rsi_st"), enabled: vf.anyVixEnabled() };
  } catch (_) {
    return { strongOnly: 16, maxEntry: 20, enabled: false };
  }
}

function shape(resp) {
  const rows = (resp && Array.isArray(resp.d)) ? resp.d : [];
  const bySym = new Map(rows.map((r) => [r && r.n, r]));
  return SYMBOLS.map((s) => {
    const r = bySym.get(s.sym);
    const v = r && r.v && typeof r.v.lp === "number" ? r.v : null;
    if (!v) return { key: s.key, label: s.label, ok: false };
    return {
      key: s.key, label: s.label, ok: true,
      ltp: num(v.lp), ch: num(v.ch), chp: num(v.chp),
      open: num(v.open_price), high: num(v.high_price), low: num(v.low_price),
      prevClose: num(v.prev_close_price),
      ts: num(v.tt) ? v.tt * 1000 : null,
    };
  });
}

async function getSnapshot() {
  const open = sessionOpen();
  // 30 s, not 5 s: the ticker is display-only, and at 5 s it alone spent ~12 of
  // the ~5/min sustainable Fyers data budget, starving the strategies' history
  // fetches every afternoon ("request limit reached").
  const ttl = open ? SESSION_TTL_MS : 60000;
  const now = Date.now();
  if (_cache && now - _at < ttl) return _cache;
  if (!process.env.ACCESS_TOKEN) {
    return _cache
      ? { ..._cache, stale: true, error: "Fyers not connected — showing last prices" }
      : { success: false, error: "Fyers not connected — log in to see live prices", quotes: [], open, vix: vixBands() };
  }
  if (_inflight) return _inflight;
  _inflight = (async () => {
    try {
      const resp = await require("../services/marketData").getQuotes(SYMBOLS.map((s) => s.sym), { maxAgeMs: ttl });
      if (!resp || resp.s !== "ok") throw new Error((resp && (resp.message || resp.s)) || "no reply");
      const quotes = shape(resp);
      if (!quotes.some((q) => q.ok)) throw new Error("no quotes returned");
      _cache = { success: true, open, quotes, vix: vixBands(), at: Date.now() };
      _at = Date.now();
      return _cache;
    } catch (err) {
      // Keep the last good prices on screen and say they are stale.
      if (_cache) return { ..._cache, stale: true, error: err.message };
      return { success: false, error: err.message, quotes: [], open, vix: vixBands() };
    } finally {
      _inflight = null;
    }
  })();
  return _inflight;
}

module.exports = { getSnapshot, sessionOpen, SYMBOLS };
