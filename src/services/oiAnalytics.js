/**
 * oiAnalytics.js — NIFTY option-chain OI analytics (ANALYSIS ONLY)
 * ─────────────────────────────────────────────────────────────────────────────
 * Same formulas as the owner's OI Chrome extension:
 *   support / resistance, OI change over a window, PCR + VIX arrows,
 *   trending OI (Call vs Put change per 3/5/15/30/60-min slot) and a scalp pick.
 *
 * Data: optionChainRecorder makes ONE Fyers /data/options-chain-v3 call a minute
 * (OIA_ENABLED, OIA_INTERVAL_SEC) and hands the raw JSON to ingestChainResponse().
 * Each call becomes one saved POINT, appended to
 *   ~/trading-data/oi_analytics/YYYY-MM-DD.jsonl
 * so the day survives a restart and the Consolidation Report can show past days.
 *
 * Nothing here places an order, gates an entry or touches a strategy. It is not
 * the OI filter (oiFilter.js / OI_FILTER_ENABLED) and shares no settings with it.
 * A future OI strategy reads results through getAnalysis() — a read-only helper
 * that never fetches and never throws.
 *
 * Point (one per fetch, one JSON line):
 *   t, key ("NIFTY|<expiry>"), exp, s (spot), vix, cT / pT (chain-wide Call / Put
 *   OI), atm, c / p (Σ oich of Calls / Puts, ATM±7), co / po (Σ Call / Put OI,
 *   ATM±7), k: [[strike, callOi, putOi, callOich, putOich], …] for ATM±7.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs = require("fs");
const path = require("path");

const DIR = path.join(require("os").homedir(), "trading-data", "oi_analytics");
const INDEX = "NIFTY";
const BAND = 7;                              // ATM ±7 → 15 strikes
const WINDOWS = [5, 15, 30, 60];             // minutes; "day" = oich (vs previous close)
const TREND_INTERVALS = [3, 5, 15, 30, 60];  // minutes, counted from 09:15 IST
const SESSION_OPEN_MIN = 555;                // 09:15 IST
const ARROW_LOOKBACK_MIN = 5;

// ── small helpers ────────────────────────────────────────────────────────────
const _num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const _istMin = (t) => Math.floor((t / 1000 + 19800) / 60) % 1440;
const istDay = (t) => new Date(t + 19800000).toISOString().slice(0, 10);
const _hhmm = (min) => String(Math.floor(min / 60)).padStart(2, "0") + ":" + String(min % 60).padStart(2, "0");
const istHhMm = (t) => _hhmm(_istMin(t));

/**
 * A gap longer than this between two saved points breaks the series (sleep /
 * long restart): 5 min, or 3 fetches when the interval is longer. A quick
 * deploy or one or two calls skipped by the Fyers queue do not count.
 */
function gapMsFor(intervalSec) {
  const s = Number(intervalSec) > 0 ? Number(intervalSec) : 60;
  return Math.max(300000, s * 3000);
}
function _gapMs() { return gapMsFor(parseInt(process.env.OIA_INTERVAL_SEC || "60", 10)); }

// ── parsing ──────────────────────────────────────────────────────────────────
/** "DD-MM-YYYY" → "YYYY-MM-DD" (null if it isn't that shape). */
function _expiryIso(s) {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(s || "").trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

/**
 * Raw options-chain-v3 JSON → { ok, spot, vix, callOiTotal, putOiTotal, expiry, rows }.
 * rows: { strike, side: "CE"|"PE", oi, oich, bid, ask, volume, delta, ltp, symbol }.
 * delta is read from greeks.delta (or a flat delta field); null when absent.
 */
function parseChainV3(json) {
  const d = json && json.data;
  if (!json || json.s !== "ok" || !d) return { ok: false, error: (json && (json.message || json.s)) || "no data" };
  const chain = Array.isArray(d.optionsChain) ? d.optionsChain : (Array.isArray(d.options_chain) ? d.options_chain : []);
  let spot = null;
  const rows = [];
  for (const r of chain) {
    if (!r) continue;
    const side = r.option_type;
    if (side === "CE" || side === "PE") {
      const strike = _num(r.strike_price);
      if (!(strike > 0)) continue;
      const g = r.greeks || {};
      rows.push({
        strike, side,
        oi: _num(r.oi) || 0,
        oich: _num(r.oich) || 0,
        bid: _num(r.bid) || 0,
        ask: _num(r.ask) || 0,
        volume: _num(r.volume) || 0,
        delta: _num(g.delta != null ? g.delta : r.delta),
        ltp: _num(r.ltp),
        symbol: r.symbol || null,
      });
    } else if (spot == null && /-INDEX$/.test(String(r.symbol || "")) && !/VIX/i.test(String(r.symbol || ""))) {
      spot = _num(r.ltp);
    }
  }
  const exp = Array.isArray(d.expiryData) && d.expiryData[0] ? _expiryIso(d.expiryData[0].date) : null;
  return {
    ok: rows.length > 0 && spot > 0,
    error: rows.length ? (spot > 0 ? null : "no spot in chain") : "no option rows",
    spot,
    vix: _num(d.indiavixData && d.indiavixData.ltp),
    callOiTotal: _num(d.callOi),
    putOiTotal: _num(d.putOi),
    expiry: exp,
    rows,
  };
}

// ── formulas ─────────────────────────────────────────────────────────────────
/** Strike nearest spot (a tie goes to the lower strike). */
function atmStrike(strikes, spot) {
  let best = null;
  for (const k of strikes) {
    if (best == null || Math.abs(k - spot) < Math.abs(best - spot)) best = k;
  }
  return best;
}

/** The ATM±n strikes actually present in the chain. */
function bandStrikes(strikes, atm, n = BAND) {
  const list = [...new Set(strikes)].sort((a, b) => a - b);
  const i = list.indexOf(atm);
  if (i < 0) return [];
  return list.slice(Math.max(0, i - n), i + n + 1);
}

/** Parsed chain → one saved point (see header). null if the chain is unusable. */
function buildPoint(parsed, t = Date.now()) {
  if (!parsed || !parsed.ok) return null;
  const strikes = parsed.rows.map((r) => r.strike);
  const atm = atmStrike(strikes, parsed.spot);
  const band = bandStrikes(strikes, atm);
  const by = new Map(band.map((k) => [k, [k, 0, 0, 0, 0]]));
  for (const r of parsed.rows) {
    const row = by.get(r.strike);
    if (!row) continue;
    if (r.side === "CE") { row[1] = r.oi; row[3] = r.oich; } else { row[2] = r.oi; row[4] = r.oich; }
  }
  const k = [...by.values()];
  let c = 0, p = 0, co = 0, po = 0;
  for (const row of k) { co += row[1]; po += row[2]; c += row[3]; p += row[4]; }
  const exp = parsed.expiry || "nearest";
  return {
    t, key: `${INDEX}|${exp}`, exp, s: parsed.spot, vix: parsed.vix,
    cT: parsed.callOiTotal, pT: parsed.putOiTotal, atm, c, p, co, po, k,
  };
}

/** S = strike with the highest Put OI, R = strike with the highest Call OI. */
function supportResistance(point) {
  let s = null, r = null;
  for (const [strike, cOi, pOi] of (point && point.k) || []) {
    if (pOi > 0 && (!s || pOi > s.oi)) s = { strike, oi: pOi };
    if (cOi > 0 && (!r || cOi > r.oi)) r = { strike, oi: cOi };
  }
  return { support: s, resistance: r };
}

/** Put OI ÷ Call OI — chain-wide totals when Fyers sends them, else ATM±7. */
function pcrOf(point) {
  if (!point) return null;
  if (point.pT > 0 && point.cT > 0) return point.pT / point.cT;
  return point.co > 0 ? point.po / point.co : null;
}

/** Index of the first point of the unbroken run that ends at points[idx]. */
function segmentStart(points, idx, gapMs = _gapMs()) {
  let i = idx;
  while (i > 0 && points[i].t - points[i - 1].t <= gapMs) i--;
  return i;
}

/** Put Δ / Call Δ → name + direction. */
function moveLabel(side, delta) {
  if (!delta) return null;
  if (side === "PE") return delta > 0 ? { label: "Put writing", tone: "bullish" } : { label: "Put unwinding", tone: "bearish" };
  return delta > 0 ? { label: "Call writing", tone: "bearish" } : { label: "Call unwinding", tone: "bullish" };
}

/** Put strike with the largest |ΔPut| and Call strike with the largest |ΔCall|. */
function biggestMove(strikes) {
  let put = null, call = null;
  for (const x of strikes) {
    if (x.dPut && (!put || Math.abs(x.dPut) > Math.abs(put.delta))) put = { strike: x.strike, delta: x.dPut };
    if (x.dCall && (!call || Math.abs(x.dCall) > Math.abs(call.delta))) call = { strike: x.strike, delta: x.dCall };
  }
  if (put) Object.assign(put, moveLabel("PE", put.delta));
  if (call) Object.assign(call, moveLabel("CE", call.delta));
  return { put, call };
}

/** net = ΣΔPut − ΣΔCall; tot = Σ(|ΔPut|+|ΔCall|); ±15 % of tot decides. */
function bias(strikes) {
  let net = 0, tot = 0;
  for (const x of strikes) { net += x.dPut - x.dCall; tot += Math.abs(x.dPut) + Math.abs(x.dCall); }
  let verdict = "neutral";
  if (tot > 0 && net > 0.15 * tot) verdict = "bullish";
  else if (tot > 0 && net < -0.15 * tot) verdict = "bearish";
  return { net, tot, verdict };
}

/**
 * OI change over `window` minutes (5/15/30/60) or "day" (oich, vs previous close).
 * ΔOI per strike = OI now − OI at the window's start, taken from saved points.
 * The start never reaches back across a gap: after a sleep/restart the window
 * starts again from the first point after the gap (`partial` says so).
 */
function oiChange(points, window, gapMs = _gapMs()) {
  if (!points || !points.length) return null;
  const last = points[points.length - 1];
  let strikes, from = null, partial = false;
  if (window === "day") {
    strikes = last.k.map(([strike, , , cCh, pCh]) => ({ strike, dCall: cCh, dPut: pCh }));
  } else {
    const w = Number(window);
    const seg = segmentStart(points, points.length - 1, gapMs);
    const cutoff = last.t - w * 60000;
    let b = seg;
    while (b < points.length - 1 && points[b].t < cutoff) b++;
    // Take the latest point at or before the cutoff when there is one in this run.
    if (b > seg && points[b].t > cutoff) b--;
    const base = points[b];
    if (base === last) return { window, from: last.t, to: last.t, partial: true, strikes: [], biggest: { put: null, call: null }, bias: bias([]) };
    from = base.t;
    partial = last.t - base.t < w * 60000 - 30000;
    const baseBy = new Map(base.k.map((r) => [r[0], r]));
    strikes = [];
    for (const r of last.k) {
      const o = baseBy.get(r[0]);
      if (!o) continue;     // strike was not in the band at the window start
      strikes.push({ strike: r[0], dCall: r[1] - o[1], dPut: r[2] - o[2] });
    }
  }
  return { window, from, to: last.t, partial, strikes, biggest: biggestMove(strikes), bias: bias(strikes) };
}

/** Value now and its arrow vs about 5 minutes ago (same unbroken run only). */
function withArrow(points, valueOf, gapMs = _gapMs()) {
  if (!points || !points.length) return { value: null, prev: null, arrow: null };
  const last = points[points.length - 1];
  const value = valueOf(last);
  const seg = segmentStart(points, points.length - 1, gapMs);
  const cutoff = last.t - ARROW_LOOKBACK_MIN * 60000 + 30000;
  let ref = null;
  for (let i = points.length - 2; i >= seg; i--) if (points[i].t <= cutoff) { ref = points[i]; break; }
  const prev = ref ? valueOf(ref) : null;
  let arrow = null;
  if (value != null && prev != null) arrow = value > prev ? "up" : value < prev ? "down" : "flat";
  return { value, prev, arrow };
}

// Trending OI thresholds
function trendLevel(diffPct) { return diffPct < 30 ? "weak" : diffPct < 40 ? "medium" : "strong"; }
function trendDots(diffPct) { return diffPct < 15 ? 0 : diffPct < 40 ? 1 : diffPct < 60 ? 2 : diffPct < 80 ? 3 : 4; }
function trendSignal(diff, level) { return level === "weak" || diff === 0 ? "Sideways" : diff > 0 ? "Bullish" : "Bearish"; }

/** Diff = p − c; Diff% = |Diff| ÷ max(|p|,|c|) × 100 → { diff, diffPct, level, dots, signal }. */
function trendOf(c, p) {
  const diff = p - c;
  const den = Math.max(Math.abs(p), Math.abs(c));
  const diffPct = den > 0 ? (Math.abs(diff) / den) * 100 : 0;
  const level = trendLevel(diffPct);
  return { diff, diffPct, level, dots: trendDots(diffPct), signal: trendSignal(diff, level) };
}

/**
 * Trending-OI rows for one interval: slots counted from 09:15 IST, the last
 * point in each slot, oldest first. crossed = Diff changed sign (+ ↔ −) from
 * the previous row.
 */
function trendRows(points, intervalMin = 5) {
  const iv = Number(intervalMin) || 5;
  const bySlot = new Map();
  for (const pt of points || []) {
    const m = _istMin(pt.t) - SESSION_OPEN_MIN;
    if (m < 0) continue;
    bySlot.set(Math.floor(m / iv), pt);    // later points overwrite → last in slot
  }
  const rows = [];
  for (const slot of [...bySlot.keys()].sort((a, b) => a - b)) {
    const pt = bySlot.get(slot);
    const tr = trendOf(pt.c, pt.p);
    const prev = rows[rows.length - 1];
    rows.push({
      slot,
      time: _hhmm(SESSION_OPEN_MIN + slot * iv),
      at: istHhMm(pt.t),
      t: pt.t,
      c: pt.c, p: pt.p,
      ...tr,
      pcr: pt.co > 0 ? pt.po / pt.co : null,
      spot: pt.s,
      crossed: !!(prev && Math.sign(prev.diff) * Math.sign(tr.diff) < 0),
    });
  }
  return rows;
}

/**
 * Scalp pick for one side: liquid options (bid>0, ask≥bid, volume>0), then
 * 0.35 ≤ |delta| ≤ 0.65 (no delta → the 3 strikes nearest spot), volume ≥ 25 %
 * of the busiest strike, gap% ≤ 2. Winner = smallest round(gap ÷ |delta| × 5),
 * tie → higher volume. With no delta at all, |delta| is taken as 0.5.
 */
function scalpPickSide(rows, side, spot) {
  const liquid = (rows || []).filter((r) => r.side === side && r.bid > 0 && r.ask >= r.bid && r.volume > 0);
  if (!liquid.length) return { pick: null, candidates: [] };
  const busiest = Math.max(...liquid.map((r) => r.volume));
  const hasDelta = liquid.some((r) => r.delta != null);
  let pool = hasDelta
    ? liquid.filter((r) => r.delta != null && Math.abs(r.delta) >= 0.35 && Math.abs(r.delta) <= 0.65)
    : [...liquid].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 3);
  pool = pool.filter((r) => r.volume >= 0.25 * busiest);
  const candidates = pool.map((r) => {
    const gap = Math.round((r.ask - r.bid) * 100) / 100;
    const gapPct = (gap / r.ask) * 100;
    const d = r.delta != null ? Math.abs(r.delta) : 0.5;
    return { strike: r.strike, side, symbol: r.symbol, bid: r.bid, ask: r.ask, ltp: r.ltp, volume: r.volume,
             delta: r.delta, gap, gapPct, score: Math.round((gap / d) * 5) };
  }).filter((x) => x.gapPct <= 2)
    .sort((a, b) => a.score - b.score || b.volume - a.volume);
  return { pick: candidates[0] || null, candidates };
}
function scalpPick(rows, spot) {
  return { CE: scalpPickSide(rows, "CE", spot), PE: scalpPickSide(rows, "PE", spot) };
}

// ── storage ──────────────────────────────────────────────────────────────────
const fileFor = (day) => path.join(DIR, day + ".jsonl");

function readDay(day) {
  try {
    return fs.readFileSync(fileFor(day), "utf-8").split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
      .filter((p) => p && p.t && Array.isArray(p.k))
      .sort((a, b) => a.t - b.t);
  } catch (_) { return []; }
}

/** Points of one day for one index+expiry key (the busiest key when none given). */
function _pickKey(points, key) {
  if (key) return points.filter((p) => p.key === key);
  const n = new Map();
  for (const p of points) n.set(p.key, (n.get(p.key) || 0) + 1);
  let best = null;
  for (const [k, c] of n) if (!best || c > n.get(best)) best = k;
  return best ? points.filter((p) => p.key === best) : [];
}

// Today in memory: points for every key, plus the last chain's option rows (for
// the scalp pick — not saved, they change every minute).
let _day = null;
let _points = [];
let _latest = null;   // { t, key, spot, rows }
let _lastSignal = null;

function _ensureDay(day) {
  if (_day === day) return;
  _day = day;
  _points = readDay(day);
  _latest = null;
  _lastSignal = null;
}

/**
 * Feed one options-chain-v3 response (called by optionChainRecorder once a
 * minute). Saves a point and returns it; null when the response is unusable.
 */
function ingestChainResponse(json, t = Date.now()) {
  const parsed = parseChainV3(json);
  const point = buildPoint(parsed, t);
  if (!point) return null;
  const day = istDay(t);
  _ensureDay(day);
  _points.push(point);
  _latest = { t, key: point.key, spot: parsed.spot, rows: parsed.rows };
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(fileFor(day), JSON.stringify(point) + "\n");
  } catch (err) {
    console.warn(`[oiAnalytics] could not save point: ${err.message}`);
  }
  const rows = trendRows(_points.filter((p) => p.key === point.key), 5);
  const last = rows[rows.length - 1];
  if (last && last.signal !== _lastSignal) {
    console.log(`[oiAnalytics] NIFTY OI trend ${last.signal} (${last.level}, Diff ${last.diffPct.toFixed(0)}%) at ${last.at} — Call Δ ${last.c}, Put Δ ${last.p}, PCR ${last.pcr != null ? last.pcr.toFixed(2) : "—"}`);
    _lastSignal = last.signal;
  }
  return point;
}

/**
 * READ-ONLY results for a page or a future OI strategy. Never fetches, never
 * throws, never changes state; every call returns new objects.
 *   opts.day      'YYYY-MM-DD' (default today, IST)
 *   opts.key      index+expiry key (default the day's busiest)
 *   opts.interval trend interval in minutes (default 5)
 */
function getAnalysis(opts = {}) {
  try {
    const today = istDay(Date.now());
    const day = opts.day || today;
    let all;
    if (day === today) { _ensureDay(today); all = _points; } else all = readDay(day);
    const pts = _pickKey(all, opts.key);
    if (!pts.length) return { ok: false, day, reason: "no OI points saved for this day yet" };
    const last = pts[pts.length - 1];
    const gapMs = _gapMs();
    const interval = TREND_INTERVALS.includes(Number(opts.interval)) ? Number(opts.interval) : 5;
    const change = {};
    for (const w of WINDOWS) change[w] = oiChange(pts, w, gapMs);
    change.day = oiChange(pts, "day", gapMs);
    const live = day === today && _latest && _latest.key === last.key && _latest.t === last.t;
    return {
      ok: true,
      day, key: last.key, expiry: last.exp, asOf: last.t, asOfIst: istHhMm(last.t),
      points: pts.length,
      spot: last.s, atm: last.atm,
      ...supportResistance(last),
      pcr: withArrow(pts, pcrOf, gapMs),
      vix: withArrow(pts, (p) => p.vix, gapMs),
      change,
      interval,
      trend: trendRows(pts, interval),
      series: pts.map((p) => ({ t: p.t, at: istHhMm(p.t), c: p.c, p: p.p, s: p.s })),
      scalp: live ? scalpPick(_latest.rows, _latest.spot) : null,
      gapMs,
    };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/** Pure: one day's points → the Consolidation Report summary (5-min rows). */
function summarize(points) {
  const pts = _pickKey(points || []);
  if (!pts.length) return null;
  const rows = trendRows(pts, 5);
  if (!rows.length) return null;
  const mix = {};
  const timeline = [];
  for (const r of rows) {
    mix[r.signal] = (mix[r.signal] || 0) + 1;
    const run = timeline[timeline.length - 1];
    if (!run || run.signal !== r.signal) timeline.push({ signal: r.signal, from: r.time, to: r.at, n: 1 });
    else { run.to = r.at; run.n++; }
  }
  for (const k of Object.keys(mix)) mix[k] = Math.round((mix[k] / rows.length) * 100);
  const lastPt = pts[pts.length - 1];
  const last = rows[rows.length - 1];
  const sr = supportResistance(lastPt);
  return {
    key: lastPt.key, expiry: lastPt.exp,
    last: { signal: last.signal, level: last.level, dots: last.dots, diffPct: Math.round(last.diffPct), c: last.c, p: last.p, at: last.at },
    mix,
    crosses: rows.filter((r) => r.crossed).length,
    timeline,
    rows: rows.length,
    points: pts.length,
    support: sr.support ? sr.support.strike : null,
    resistance: sr.resistance ? sr.resistance.strike : null,
    pcr: pcrOf(lastPt) != null ? Math.round(pcrOf(lastPt) * 100) / 100 : null,
    vix: lastPt.vix,
  };
}

// Same mtime+size cache as trendRecorder: only today's file changes.
const _sumCache = new Map();
/** { 'YYYY-MM-DD': summary } for every day saved. */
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
    else { s = summarize(readDay(day)); if (sig) _sumCache.set(day, { sig, summary: s }); }
    if (s) out[day] = s;
  }
  for (const d of _sumCache.keys()) if (!seen.has(d)) _sumCache.delete(d);
  return out;
}

/** Days with a saved file, newest first. */
function listDays() {
  try {
    return fs.readdirSync(DIR).map((n) => (/^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n) || [])[1]).filter(Boolean).sort().reverse();
  } catch (_) { return []; }
}

module.exports = {
  // runtime
  ingestChainResponse, getAnalysis, summarizeDays, listDays, readDay,
  // pure formulas (tests + reuse)
  parseChainV3, buildPoint, atmStrike, bandStrikes, supportResistance, pcrOf,
  segmentStart, moveLabel, biggestMove, bias, oiChange, withArrow,
  trendLevel, trendDots, trendSignal, trendOf, trendRows, scalpPickSide, scalpPick, summarize,
  gapMsFor, istDay, istHhMm,
  DIR, BAND, WINDOWS, TREND_INTERVALS,
};
