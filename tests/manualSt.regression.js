#!/usr/bin/env node
/**
 * MANUAL ST TRACKER INVARIANTS
 *
 *   node tests/manualSt.regression.js
 *
 * Pure decision helpers + wiring. Opens no socket and no broker connection.
 */

const assert = require("assert");
const fs     = require("fs");
const path   = require("path");

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.log(`  ❌ ${name}\n       ${e.message}`); fail++; }
}
const SRC = path.join(__dirname, "../src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf-8");

const { _test: T } = require("../src/utils/manualStTracker");

console.log("\nSuperTrend decision");
check("CE: green ST arms trailing", () => assert.strictEqual(T.stAction("CE", 1, false), "arm"));
check("CE: red close after arming exits", () => assert.strictEqual(T.stAction("CE", -1, true), "exit"));
check("CE entered against ST (red) waits, never exits", () => assert.strictEqual(T.stAction("CE", -1, false), "wait"));
check("PE: red ST arms trailing", () => assert.strictEqual(T.stAction("PE", -1, false), "arm"));
check("PE: green close after arming exits", () => assert.strictEqual(T.stAction("PE", 1, true), "exit"));
check("PE entered against ST (green) waits", () => assert.strictEqual(T.stAction("PE", 1, false), "wait"));

console.log("\nSafety stop prices");
check("buy ₹120, 30 pts, 5 buffer → trigger 90 / limit 85", () => {
  assert.deepStrictEqual(T.safetyPrices(120, 125, 30, 5), { trigger: 90, limit: 85 });
});
check("already down: stop measured from LTP so Kite accepts it (trigger < LTP)", () => {
  const px = T.safetyPrices(120, 95, 30, 5);
  assert.ok(px.trigger < 95, `trigger ${px.trigger} must be below LTP`);
  assert.strictEqual(px.trigger, 65);
});
check("prices snap down to the 0.05 tick", () => {
  const px = T.safetyPrices(100.37, 0, 30, 5);
  assert.strictEqual(px.trigger, 70.35);
  assert.strictEqual(px.limit, 65.35);
});
check("premium too low → no stop", () => assert.strictEqual(T.safetyPrices(20, 20, 30, 5), null));
check("limit never below one tick", () => assert.strictEqual(T.safetyPrices(32, 32, 30, 5).limit, 0.05));

console.log("\nPosition filter");
check("NIFTY weekly + monthly options match", () => {
  assert.ok(T.isNiftyOption({ exchange: "NFO", tradingsymbol: "NIFTY25D0226000CE" }));
  assert.ok(T.isNiftyOption({ exchange: "NFO", tradingsymbol: "NIFTY25DEC26000PE" }));
});
check("BANKNIFTY / FINNIFTY / NIFTYNXT50 / futures / NSE are ignored", () => {
  for (const s of ["BANKNIFTY25DEC52000CE", "FINNIFTY25DEC24000CE", "NIFTYNXT5025DEC70000CE", "NIFTY25DECFUT"]) {
    assert.ok(!T.isNiftyOption({ exchange: "NFO", tradingsymbol: s }), s);
  }
  assert.ok(!T.isNiftyOption({ exchange: "NSE", tradingsymbol: "NIFTY25DEC26000CE" }));
});
check("only OUR open SELL stop is re-adopted", () => {
  const orders = [
    { order_id: "1", tradingsymbol: "X", transaction_type: "SELL", status: "CANCELLED", tag: "MANUAL_ST", order_type: "SL" },
    { order_id: "2", tradingsymbol: "X", transaction_type: "SELL", status: "TRIGGER PENDING", tag: "OTHER", order_type: "SL" },
    { order_id: "3", tradingsymbol: "X", transaction_type: "SELL", status: "TRIGGER PENDING", tag: "MANUAL_ST", order_type: "SL" },
  ];
  assert.strictEqual(T.findOurOpenStop(orders, "X").order_id, "3");
  assert.strictEqual(T.findOurOpenStop(orders.slice(0, 2), "X"), undefined);
});

console.log("\nSafety ordering (source)");
const eng = read("utils/manualStTracker.js");
check("exit cancels the safety stop BEFORE the market sell (no double sell)", () => {
  const body = eng.slice(eng.indexOf("async function doExit"), eng.indexOf("function applySt"));
  assert.ok(body.indexOf("cancelSafety(") > -1 && body.indexOf("cancelSafety(") < body.indexOf("placeMarketOrder("));
});
check("positions are read with the THROWING reader (an API error is not a flat book)", () => {
  assert.ok(/getPositionsStrict\(\)/.test(eng) && !/\.getPositions\(\)/.test(eng));
});
check("exit and stop carry the position's own product", () => {
  assert.ok(/product:\s*pos\.product/.test(eng));
});

console.log("\nWiring");
check("MANUAL menu gated by MANUAL_ST_ENABLED, rendered before the NIFTY parents", () => {
  const nav = read("utils/sharedNav.js");
  assert.ok(/MANUAL_ST_ENABLED/.test(nav));
  assert.ok(nav.indexOf("header: 'MANUAL'") > -1 && nav.indexOf("header: 'MANUAL'") < nav.indexOf("{ parentsAnchor: true }"));
});
check("Settings exposes every MANUAL_ST_* key with defaults matching the code", () => {
  const st = read("routes/settings.js");
  const want = { MANUAL_ST_ENABLED: "false", MANUAL_ST_REAL_ORDERS: "false", MANUAL_ST_PERIOD: "10", MANUAL_ST_MULTIPLIER: "3",
    MANUAL_ST_TIMEFRAME: "3", MANUAL_ST_SAFETY_SL_PTS: "30", MANUAL_ST_SAFETY_LIMIT_BUFFER: "5" };
  for (const [k, d] of Object.entries(want)) {
    const re = new RegExp(`key: "${k}"[^}]*default: "${d.replace(".", "\\.")}"`);
    assert.ok(re.test(st), `${k} default ${d} missing in Settings`);
    assert.ok(new RegExp(`${k} \\|\\| "${d}"`).test(eng), `${k} code default ≠ ${d}`);
  }
});
check("route mounted and its read-only paths opened", () => {
  const app = read("app.js");
  assert.ok(/app\.use\("\/manual-st",/.test(app));
  assert.ok(/"\/manual-st",/.test(app) && /"\/manual-st\/data",/.test(app) && /"\/manual-st\/chart-data",/.test(app));
  assert.ok(/manualStTracker"\)\.start\(\)/.test(app));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
