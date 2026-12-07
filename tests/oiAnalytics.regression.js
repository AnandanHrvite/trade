#!/usr/bin/env node
/**
 * OI ANALYTICS — the Chrome-extension formulas (S/R, OI change + gap rule, bias,
 * PCR arrow, trending OI, scalp pick), the day file, and the guarantee that it
 * stays analysis-only (own settings, no strategy reads it, ≤ 1 call a minute).
 *
 *   node tests/oiAnalytics.regression.js
 *
 * Zero dependencies. HOME points at a temp dir before anything is required, so
 * the real ~/trading-data is never touched.
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "oia-test-"));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.OIA_INTERVAL_SEC = "60";

const SRC = path.join(__dirname, "../src");
const MOD = path.join(SRC, "services/oiAnalytics.js");
const load = () => { delete require.cache[require.resolve(MOD)]; return require(MOD); };
let OA = load();

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (err) { fail++; console.log(`  ✗ ${name}\n      ${err.message}`); }
}
const ist = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+05:30`);
const DAY = "2026-12-07";

// A fake options-chain-v3 answer: spot 24,512, strikes 24,000–25,000.
function chain({ spot = 24512, oiBump = 0, greeks = true } = {}) {
  const rows = [{ symbol: "NSE:NIFTY50-INDEX", option_type: "", strike_price: -1, ltp: spot }];
  for (let k = 24000; k <= 25000; k += 50) {
    for (const side of ["CE", "PE"]) {
      const base = side === "CE" ? (k >= 24700 ? 900000 : 300000) : (k <= 24300 ? 800000 : 250000);
      const dist = (k - spot) / 400;
      const delta = side === "CE" ? Math.max(0.02, Math.min(0.98, 0.5 - dist)) : -Math.max(0.02, Math.min(0.98, 0.5 + dist));
      rows.push({
        symbol: `NSE:NIFTY26D08${k}${side}`, option_type: side, strike_price: k,
        oi: base + (k === 24500 ? oiBump : 0), oich: side === "CE" ? 1000 : 3000,
        bid: 100, ask: 100.5, volume: 50000, ltp: 100.2,
        ...(greeks ? { greeks: { delta } } : {}),
      });
    }
  }
  return { s: "ok", data: { callOi: 5000000, putOi: 6000000, indiavixData: { ltp: 14.96 },
                            expiryData: [{ date: "08-12-2026", expiry: "1765152000" }], optionsChain: rows } };
}
const pt = (t, k, extra = {}) => ({ t, key: "NIFTY|x", c: 0, p: 0, co: 1, po: 1, k, ...extra });

console.log("\nparsing + support / resistance");
check("parse: spot, VIX, chain totals, expiry, delta from greeks", () => {
  const p = OA.parseChainV3(chain());
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.spot, 24512);
  assert.strictEqual(p.vix, 14.96);
  assert.strictEqual(p.callOiTotal, 5000000);
  assert.strictEqual(p.expiry, "2026-12-08");
  assert.ok(p.rows.find((r) => r.strike === 24500 && r.side === "PE").delta < 0);
  assert.strictEqual(OA.parseChainV3({ s: "error", message: "token" }).ok, false);
});
check("point: ATM = nearest strike, ATM±7 = 15 strikes, sums of oich and OI", () => {
  const point = OA.buildPoint(OA.parseChainV3(chain()), ist(DAY, "10:00"));
  assert.strictEqual(point.atm, 24500);
  assert.strictEqual(point.k.length, 15);
  assert.strictEqual(point.k[0][0], 24150);
  assert.strictEqual(point.k[14][0], 24850);
  assert.strictEqual(point.c, 15 * 1000);
  assert.strictEqual(point.p, 15 * 3000);
  assert.strictEqual(point.key, "NIFTY|2026-12-08");
});
check("S = highest Put OI strike, R = highest Call OI strike", () => {
  const sr = OA.supportResistance({ k: [[24400, 10, 90, 0, 0], [24500, 70, 40, 0, 0], [24600, 95, 5, 0, 0]] });
  assert.strictEqual(sr.support.strike, 24400);
  assert.strictEqual(sr.resistance.strike, 24600);
});

console.log("\nOI change, names, bias");
check("names: Put writing/unwinding, Call writing/unwinding", () => {
  assert.deepStrictEqual(OA.moveLabel("PE", 5), { label: "Put writing", tone: "bullish" });
  assert.deepStrictEqual(OA.moveLabel("PE", -5), { label: "Put unwinding", tone: "bearish" });
  assert.deepStrictEqual(OA.moveLabel("CE", 5), { label: "Call writing", tone: "bearish" });
  assert.deepStrictEqual(OA.moveLabel("CE", -5), { label: "Call unwinding", tone: "bullish" });
});
check("bias: net vs 15 % of total (exactly 15 % stays neutral)", () => {
  // net = 100 − 0 = 100, tot = 100 → bullish
  assert.strictEqual(OA.bias([{ dPut: 100, dCall: 0 }]).verdict, "bullish");
  assert.strictEqual(OA.bias([{ dPut: 0, dCall: 100 }]).verdict, "bearish");
  // net = 115 − 85 = 30, tot = 200 → 30 = 0.15 × 200 → neutral
  assert.strictEqual(OA.bias([{ dPut: 115, dCall: 85 }]).verdict, "neutral");
  assert.strictEqual(OA.bias([]).verdict, "neutral");
});
check("window Δ = OI now − OI at the window start; biggest |Δ| per side", () => {
  const pts = [];
  for (let m = 0; m <= 20; m++) {
    pts.push(pt(ist(DAY, "10:00") + m * 60000, [[24400, 1000, 2000 + m * 10, 0, 0], [24500, 5000 - m * 50, 3000, 0, 0]]));
  }
  const ch = OA.oiChange(pts, 15);
  assert.strictEqual(ch.to - ch.from, 15 * 60000);
  assert.strictEqual(ch.partial, false);
  const s24400 = ch.strikes.find((x) => x.strike === 24400);
  assert.strictEqual(s24400.dPut, 150);
  assert.strictEqual(ch.biggest.put.strike, 24400);
  assert.strictEqual(ch.biggest.put.label, "Put writing");
  assert.strictEqual(ch.biggest.call.strike, 24500);
  assert.strictEqual(ch.biggest.call.delta, -750);
  assert.strictEqual(ch.biggest.call.label, "Call unwinding");
  assert.strictEqual(ch.bias.verdict, "bullish");
});
check("after a gap the window starts from the first point after it, never the morning", () => {
  const pts = [
    pt(ist(DAY, "09:20"), [[24500, 1000, 1000, 0, 0]]),
    pt(ist(DAY, "09:21"), [[24500, 1100, 1000, 0, 0]]),
    // gap (sleep / restart) 09:21 → 11:00
    pt(ist(DAY, "11:00"), [[24500, 5000, 1000, 0, 0]]),
    pt(ist(DAY, "11:01"), [[24500, 5040, 1000, 0, 0]]),
    pt(ist(DAY, "11:02"), [[24500, 5100, 1000, 0, 0]]),
  ];
  const ch = OA.oiChange(pts, 60);
  assert.strictEqual(ch.from, ist(DAY, "11:00"));
  assert.strictEqual(ch.partial, true);
  assert.strictEqual(ch.strikes[0].dCall, 100);
});
check("full day uses oich (vs previous close)", () => {
  const ch = OA.oiChange([pt(ist(DAY, "10:00"), [[24500, 1, 1, -700, 900]])], "day");
  assert.strictEqual(ch.strikes[0].dCall, -700);
  assert.strictEqual(ch.strikes[0].dPut, 900);
});
check("a strike that was not in the band at the window start is left out", () => {
  const pts = [0, 1, 2, 3, 4].map((m) => pt(ist(DAY, "10:00") + m * 60000, [[24500, 10, 10, 0, 0]]));
  pts.push(pt(ist(DAY, "10:05"), [[24500, 20, 10, 0, 0], [24550, 99, 99, 0, 0]]));
  assert.deepStrictEqual(OA.oiChange(pts, 5).strikes.map((x) => x.strike), [24500]);
});
check("PCR arrow vs about 5 min ago; none across a gap", () => {
  const mk = (hhmm, pT) => pt(ist(DAY, hhmm), [], { pT, cT: 100 });
  const run = (from, to, pFrom, pTo) => {   // one point a minute, PCR from pFrom to pTo
    const out = [], t0 = ist(DAY, from), n = (ist(DAY, to) - t0) / 60000;
    for (let i = 0; i <= n; i++) out.push(pt(t0 + i * 60000, [], { pT: i === n ? pTo : pFrom, cT: 100 }));
    return out;
  };
  const up = OA.withArrow(run("10:00", "10:05", 90, 110), OA.pcrOf);
  assert.strictEqual(up.arrow, "up");
  assert.ok(Math.abs(up.value - 1.1) < 1e-9);
  assert.strictEqual(OA.withArrow([mk("10:00", 90), mk("10:03", 80)], OA.pcrOf).arrow, null);   // nothing 5 min back yet
  assert.strictEqual(OA.withArrow([mk("09:30", 90), mk("10:30", 80)], OA.pcrOf).arrow, null);   // gap
  assert.strictEqual(OA.withArrow(run("10:00", "10:06", 120, 80), OA.pcrOf).arrow, "down");
});

console.log("\ntrending OI");
check("Diff% → level and dots at every boundary", () => {
  assert.strictEqual(OA.trendLevel(29.9), "weak");
  assert.strictEqual(OA.trendLevel(30), "medium");
  assert.strictEqual(OA.trendLevel(39.9), "medium");
  assert.strictEqual(OA.trendLevel(40), "strong");
  assert.deepStrictEqual([14.9, 15, 39.9, 40, 59.9, 60, 79.9, 80].map(OA.trendDots), [0, 1, 1, 2, 2, 3, 3, 4]);
});
check("signal: Diff = p − c, Diff% = |Diff| ÷ max(|p|,|c|)", () => {
  const b = OA.trendOf(1000, 3000);            // Diff 2000, 66.7 %
  assert.strictEqual(b.diff, 2000);
  assert.ok(Math.abs(b.diffPct - 66.666) < 0.01);
  assert.strictEqual(b.signal, "Bullish");
  assert.strictEqual(b.dots, 3);
  assert.strictEqual(OA.trendOf(3000, 1000).signal, "Bearish");
  assert.strictEqual(OA.trendOf(1000, 1200).signal, "Sideways");   // 16.7 % → weak
  assert.strictEqual(OA.trendOf(0, 0).signal, "Sideways");
  assert.strictEqual(OA.trendOf(-1000, 1000).diffPct, 200);
});
check("rows: slots from 09:15, last point per slot, crossed on a sign change", () => {
  const P = (hhmm, c, p) => pt(ist(DAY, hhmm), [], { c, p, co: 100, po: 120 });
  const rows = OA.trendRows([P("09:10", 9, 9), P("09:16", 100, 300), P("09:19", 100, 500), P("09:21", 500, 100), P("09:26", 400, 100)], 5);
  assert.deepStrictEqual(rows.map((r) => r.time), ["09:15", "09:20", "09:25"]);
  assert.strictEqual(rows[0].p, 500);                 // last point in the 09:15 slot
  assert.deepStrictEqual(rows.map((r) => r.crossed), [false, true, false]);
  assert.strictEqual(rows[0].pcr, 1.2);
  assert.deepStrictEqual(OA.trendRows([P("09:16", 1, 2), P("10:14", 1, 2)], 60).map((r) => r.time), ["09:15"]);
});

console.log("\nscalp pick");
check("filters (delta band, 25 % volume, gap ≤ 2 %) and smallest round(gap ÷ d × 5)", () => {
  const r = (strike, delta, bid, ask, volume) => ({ strike, side: "CE", delta, bid, ask, volume });
  const rows = [
    r(24400, 0.70, 100, 100.5, 9000),   // delta too high
    r(24450, 0.60, 100, 100.6, 8000),   // gap .6 / .6 × 5 = 5
    r(24500, 0.50, 100, 100.4, 3000),   // gap .4 / .5 × 5 = 4 → winner
    r(24550, 0.45, 100, 100.4, 100),    // volume < 25 % of 10,000
    r(24600, 0.40, 10, 11, 10000),      // gap 9 % → out
    r(24650, 0.50, 0, 1, 9000),         // no bid
  ];
  const s = OA.scalpPickSide(rows, "CE", 24500);
  assert.strictEqual(s.pick.strike, 24500);
  assert.strictEqual(s.pick.score, 4);
  assert.deepStrictEqual(s.candidates.map((x) => x.strike), [24500, 24450]);
});
check("tie → higher volume; no delta → the 3 strikes nearest spot", () => {
  const r = (strike, volume, delta) => ({ strike, side: "PE", delta, bid: 100, ask: 100.5, volume });
  assert.strictEqual(OA.scalpPickSide([r(24500, 500, -0.5), r(24550, 900, -0.5)], "PE", 24510).pick.strike, 24550);
  const nd = OA.scalpPickSide([r(24400, 900), r(24450, 900), r(24500, 900), r(24550, 900), r(24600, 950)], "PE", 24500);
  assert.deepStrictEqual(nd.candidates.map((x) => x.strike).sort(), [24450, 24500, 24550]);
});

console.log("\nday file + read-only helper");
check("each fetch is saved; a restart resumes the day from the file", () => {
  const realNow = Date.now;
  try {
    const t0 = Date.parse(`${OA.istDay(realNow())}T10:00:00+05:30`);
    Date.now = () => t0 + 120000;
    OA.ingestChainResponse(chain(), t0);
    OA.ingestChainResponse(chain({ oiBump: 5000 }), t0 + 60000);
    OA.ingestChainResponse(chain({ oiBump: 9000 }), t0 + 120000);
    const file = path.join(TMP_HOME, "trading-data", "oi_analytics", `${OA.istDay(t0)}.jsonl`);
    assert.strictEqual(fs.readFileSync(file, "utf-8").trim().split("\n").length, 3);
    OA = load();                                         // "restart"
    const a = OA.getAnalysis();
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.points, 3);
    assert.strictEqual(a.support.strike, 24150);         // highest Put OI inside ATM±7 (ties → lower strike)
    assert.strictEqual(a.resistance.strike, 24700);
    assert.strictEqual(a.change[5].strikes.find((x) => x.strike === 24500).dCall, 9000);
    assert.strictEqual(a.scalp, null);                   // scalp needs a live chain, not a saved one
    const s = OA.summarizeDays()[OA.istDay(t0)];
    assert.strictEqual(s.last.signal, "Bullish");        // p 45,000 vs c 15,000
    assert.strictEqual(s.support, 24150);                // band (ATM±7) at the close
  } finally { Date.now = realNow; }
});
check("getAnalysis never throws and says why when there is no data", () => {
  const a = OA.getAnalysis({ day: "2001-01-01" });
  assert.strictEqual(a.ok, false);
  assert.ok(a.reason);
});

console.log("\nanalysis only");
check("no strategy, engine or broker reads oiAnalytics", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (fs.statSync(p).isDirectory()) { walk(p); continue; }
      if (!f.endsWith(".js")) continue;
      if (fs.readFileSync(p, "utf-8").includes("oiAnalytics")) offenders.push(path.relative(SRC, p));
    }
  };
  walk(SRC);
  const allowed = ["services/oiAnalytics.js", "utils/optionChainRecorder.js", "routes/oiAnalytics.js",
                   "routes/consolidationReport.js", "app.js"];
  assert.deepStrictEqual(offenders.filter((f) => !allowed.includes(f)), []);
});
check("own settings: not the OI Filter, not in any strategy snapshot", () => {
  const s = fs.readFileSync(path.join(SRC, "routes/settings.js"), "utf-8");
  const filter = s.slice(s.indexOf('section: "OPEN-INTEREST FILTER'), s.indexOf("section: \"OI ANALYTICS"));
  assert.ok(!/OIA_/.test(filter));
  assert.ok(s.includes('section: "OI ANALYTICS — analysis only (never blocks a trade)"'));
  const common = s.slice(s.indexOf("SNAPSHOT_COMMON_SECTION_TITLES = new Set(["));
  assert.ok(!common.slice(0, common.indexOf("]);")).includes("OI ANALYTICS"));
  assert.ok(s.includes('key: "UI_SHOW_OI_ANALYTICS"'));
});
check("one option-chain call a minute at most: ATM±7 with greeks, interval clamped ≥ 60 s", () => {
  const r = fs.readFileSync(path.join(SRC, "utils/optionChainRecorder.js"), "utf-8");
  assert.ok(r.includes("options-chain-v3?symbol=NSE:NIFTY50-INDEX&strikecount=7&timestamp=&greeks=1"));
  assert.ok(/s < 60\) s = 60/.test(r));
  assert.ok(r.includes('fyers.paceSlot("oiAnalytics"'));
});

process.on("exit", () => { try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch (_) {} });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
