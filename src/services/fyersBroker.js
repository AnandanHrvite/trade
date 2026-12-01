/**
 * fyersBroker.js — Fyers Order Placement (BB_RSI Mode)
 * ─────────────────────────────────────────────────────────────────────────────
 * Uses the same Fyers SDK instance (fyersModel) that's already authenticated
 * for data feeds. Exposes order placement, position queries, and order management.
 *
 * Mirrors the zerodhaBroker.js interface so the bb_rsi route can swap brokers easily.
 *
 * LIVE-trade safety layer
 * ───────────────────────
 *   • Circuit breaker per broker — after 5 consecutive failures, calls fail
 *     fast for 30s so a broker outage can't trigger a retry storm.
 *   • Cautious retry on writes — pre-flight network errors only (request never
 *     reached the broker). Broker-side rejections are NOT retried to avoid
 *     duplicate fills.
 *   • Idempotent retry on reads — getOrders / getPositions retry up to 3×.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fyers = require("../config/fyers");
const {
  guardedCall, withRetry, withCautiousRetry, breakerStatus, safetyConfig,
  isUncertainWriteError,
} = require("../utils/brokerSafety");
const { fyersErrText } = require("../utils/fyersErr");

// ─────────────────────────────────────────────────────────────────────────────
// Auth helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Fyers is authenticated if ACCESS_TOKEN is set (shared with data feed) */
function isAuthenticated() {
  return !!process.env.ACCESS_TOKEN;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal SDK callers — throw on network errors, return raw response otherwise.
// These are wrapped with guardedCall + withCautiousRetry by the public methods.
// ─────────────────────────────────────────────────────────────────────────────

async function _placeOrder(orderParams) {
  return await fyers.place_order(orderParams);
}
async function _modifyOrder(params) {
  return await fyers.modify_order(params);
}
async function _cancelOrder(orderId) {
  return await fyers.cancel_order({ id: orderId });
}
async function _exitPosition(symbol) {
  return await fyers.exit_position({ id: symbol });
}
async function _getOrders() {
  return await fyers.get_orders();
}
async function _getPositions() {
  return await fyers.get_positions();
}
async function _getTradebook() {
  return await fyers.get_tradebook();
}

// ─────────────────────────────────────────────────────────────────────────────
// Order placement
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Place a market order via Fyers
 * @param {string} fyersSymbol - e.g. "NSE:NIFTY2631024550CE"
 * @param {number} side - 1=BUY, -1=SELL
 * @param {number} qty - quantity
 * @param {string} orderTag - optional tag for tracking
 * @param {object} opts - { isFutures: bool, isExit: bool }
 *   isExit — a closing order: goes out even while the circuit breaker is OPEN.
 * @returns {{ success, orderId, raw, uncertain? }}
 *   uncertain:true — transport error (timeout / ECONNRESET / 5xx) after the
 *   request may have reached Fyers: the order MAY be live. Callers must treat it
 *   as UNKNOWN, never as a clean rejection.
 */
async function placeMarketOrder(fyersSymbol, side, qty, orderTag = "BB_RSI", { isFutures = false, isExit = false } = {}) {
  if (!isAuthenticated()) {
    throw new Error("Fyers not authenticated. Complete Fyers login first.");
  }
  // Reject malformed qty before it reaches the exchange (NaN/0/negative/non-integer).
  if (!Number.isInteger(qty) || qty <= 0) {
    console.error(`[FyersBroker] placeMarketOrder REJECTED — invalid qty=${qty} for ${fyersSymbol}`);
    return { success: false, orderId: null, raw: { error: `Invalid qty: ${qty}` } };
  }

  // Fyers order params
  // productType: INTRADAY (auto square-off at EOD) for options bb_rsi
  //              MARGIN for futures
  const orderParams = {
    symbol:        fyersSymbol,
    qty:           qty,
    type:          2,              // 2 = Market order
    side:          side === 1 ? 1 : -1,  // 1=BUY, -1=SELL
    productType:   isFutures ? "MARGIN" : "INTRADAY",
    limitPrice:    0,
    stopPrice:     0,
    validity:      "DAY",
    disclosedQty:  0,
    offlineOrder:  false,
    orderTag:      (orderTag || "BB_RSI").substring(0, 20),
  };

  const sideLabel = side === 1 ? "BUY" : "SELL";
  console.log(`[FyersBroker] placeMarketOrder: ${sideLabel} ${qty} × ${fyersSymbol} (${orderTag})`);
  try {
    const response = await guardedCall("fyers", () =>
      withCautiousRetry(() => _placeOrder(orderParams), {
        attempts: 2, baseMs: 200, label: "fyers.place_order",
      }),
    { bypassOpen: !!isExit });

    if (response && response.s === "ok" && response.id) {
      console.log(`[FyersBroker] Order SUCCESS — ${sideLabel} ${qty} × ${fyersSymbol} (${orderTag}) | OrderID: ${response.id}`);
      return { success: true, orderId: response.id, raw: response };
    }
    console.warn(`[FyersBroker] Order FAILED — ${sideLabel} ${qty} × ${fyersSymbol} (${orderTag}) | response: ${JSON.stringify(response).slice(0, 200)}`);
    return {
      success: false,
      orderId: null,
      raw: response || { error: "Unknown response from Fyers" },
    };
  } catch (err) {
    const uncertain = isUncertainWriteError(err);
    console.error(`[FyersBroker] Order EXCEPTION — ${sideLabel} ${qty} × ${fyersSymbol} (${orderTag}): ${fyersErrText(err)}${uncertain ? " (OUTCOME UNKNOWN — order may be live)" : ""}`);
    return {
      success: false,
      orderId: null,
      uncertain,
      raw: { error: fyersErrText(err) },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Hard SL — SL-M orders for exchange-level protection
// ─────────────────────────────────────────────────────────────────────────────

async function placeSLMOrder(fyersSymbol, side, qty, triggerPrice, { isFutures = false } = {}) {
  if (!isAuthenticated()) throw new Error("Fyers not authenticated.");
  // Reject malformed qty / trigger before it reaches the exchange.
  if (!Number.isInteger(qty) || qty <= 0) {
    console.error(`[FyersBroker] placeSLMOrder REJECTED — invalid qty=${qty} for ${fyersSymbol}`);
    return { success: false, orderId: null, raw: { error: `Invalid qty: ${qty}` } };
  }
  if (!(triggerPrice > 0)) {
    console.error(`[FyersBroker] placeSLMOrder REJECTED — invalid triggerPrice=${triggerPrice} for ${fyersSymbol}`);
    return { success: false, orderId: null, raw: { error: `Invalid triggerPrice: ${triggerPrice}` } };
  }
  const sideLabel = side === 1 ? "BUY" : "SELL";
  console.log(`[FyersBroker] placeSLMOrder: ${sideLabel} ${qty} × ${fyersSymbol} @ trigger ₹${triggerPrice}`);
  const orderParams = {
    symbol:        fyersSymbol,
    qty:           qty,
    type:          4,              // 4 = SL-M (Stop Loss Market) in Fyers API
    side:          side === 1 ? 1 : -1,
    productType:   isFutures ? "MARGIN" : "INTRADAY",
    limitPrice:    0,
    stopPrice:     triggerPrice,   // trigger price for SL-M
    validity:      "DAY",
    disclosedQty:  0,
    offlineOrder:  false,
    orderTag:      "HARD_SL",
  };
  try {
    const response = await guardedCall("fyers", () =>
      withCautiousRetry(() => _placeOrder(orderParams), {
        attempts: 2, baseMs: 200, label: "fyers.place_slm",
      }),
    );
    if (response && response.s === "ok" && response.id) {
      console.log(`[FyersBroker] SL-M placed — ${sideLabel} ${qty} × ${fyersSymbol} | OrderID: ${response.id} | trigger=₹${triggerPrice}`);
      return { success: true, orderId: response.id, raw: response };
    }
    console.warn(`[FyersBroker] SL-M FAILED — ${sideLabel} ${qty} × ${fyersSymbol} | ${JSON.stringify(response).slice(0, 200)}`);
    return { success: false, orderId: null, raw: response || { error: "Unknown" } };
  } catch (err) {
    console.error(`[FyersBroker] SL-M EXCEPTION — ${fyersSymbol}: ${fyersErrText(err)}`);
    return { success: false, orderId: null, uncertain: isUncertainWriteError(err), raw: { error: fyersErrText(err) } };
  }
}

async function modifySLMOrder(orderId, newTriggerPrice) {
  if (!isAuthenticated()) throw new Error("Fyers not authenticated.");
  console.log(`[FyersBroker] modifySLMOrder: ${orderId} → trigger ₹${newTriggerPrice}`);
  try {
    const response = await guardedCall("fyers", () =>
      withCautiousRetry(() => _modifyOrder({
        id:        orderId,
        type:      4,         // SL-M (Stop Loss Market)
        stopPrice: newTriggerPrice,
      }), { attempts: safetyConfig().retryWriteAttempts, baseMs: safetyConfig().retryBaseMs, label: "fyers.modify_slm" }),
    );
    const ok = response && response.s === "ok";
    if (ok) console.log(`[FyersBroker] SL-M modified — ${orderId} → ₹${newTriggerPrice}`);
    else console.warn(`[FyersBroker] SL-M modify FAILED — ${orderId} | ${JSON.stringify(response).slice(0, 200)}`);
    return { success: ok, raw: response };
  } catch (err) {
    console.error(`[FyersBroker] SL-M modify EXCEPTION — ${orderId}: ${fyersErrText(err)}`);
    return { success: false, raw: { error: fyersErrText(err) } };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Queries (idempotent — safe to retry on transient errors)
// ─────────────────────────────────────────────────────────────────────────────

async function getOrders() {
  if (!isAuthenticated()) return [];
  try {
    const response = await guardedCall("fyers", () =>
      withRetry(_getOrders, { attempts: safetyConfig().retryReadAttempts, baseMs: safetyConfig().retryBaseMs, label: "fyers.get_orders" }),
    );
    if (response && response.s === "ok" && response.orderBook) {
      return response.orderBook;
    }
    // A not-ok reply used to vanish into [] — fill confirmation then said only
    // "UNCONFIRMED" with no clue whether the token expired or we were throttled.
    console.warn(`Fyers getOrders not ok: ${JSON.stringify(response).slice(0, 200)}`);
    return [];
  } catch (err) {
    console.error("Fyers getOrders error:", fyersErrText(err));
    return [];
  }
}

async function getPositions() {
  if (!isAuthenticated()) return { netPositions: [] };
  try {
    const response = await guardedCall("fyers", () =>
      withRetry(_getPositions, { attempts: safetyConfig().retryReadAttempts, baseMs: safetyConfig().retryBaseMs, label: "fyers.get_positions" }),
    );
    if (response && response.s === "ok" && response.netPositions) {
      return { netPositions: response.netPositions };
    }
    console.warn(`Fyers getPositions not ok: ${JSON.stringify(response).slice(0, 200)}`);
    return { netPositions: [] };
  } catch (err) {
    console.error("Fyers getPositions error:", fyersErrText(err));
    return { netPositions: [] };
  }
}

// Today's executed fills. Unlike getOrders/getPositions this THROWS on a failed
// call — an empty list here means "no trades today", and the manual-trades sync
// must not mistake an expired token for that. Skips the circuit breaker: this
// report-only call, retried for hours, must never hold up a real order.
async function getTrades() {
  if (!isAuthenticated()) return [];
  const response = await withRetry(_getTradebook, { attempts: safetyConfig().retryReadAttempts, baseMs: safetyConfig().retryBaseMs, label: "fyers.get_tradebook" });
  if (response && response.s === "ok") return response.tradeBook || [];
  throw new Error((response && response.message) || "Fyers tradebook unavailable");
}

// opts.isExit — cancelling a protective SL ahead of a square-off: bypasses an
// OPEN breaker like the exit itself.
async function cancelOrder(orderId, { isExit = false } = {}) {
  if (!isAuthenticated()) throw new Error("Fyers not authenticated");
  console.log(`[FyersBroker] cancelOrder: ${orderId}`);
  try {
    const response = await guardedCall("fyers", () =>
      withCautiousRetry(() => _cancelOrder(orderId), {
        attempts: 2, baseMs: 200, label: "fyers.cancel_order",
      }),
    { bypassOpen: !!isExit });
    const ok = response && response.s === "ok";
    if (ok) console.log(`[FyersBroker] Order cancelled — ${orderId}`);
    else console.warn(`[FyersBroker] Cancel FAILED — ${orderId} | ${JSON.stringify(response).slice(0, 200)}`);
    return { success: ok, raw: response };
  } catch (err) {
    console.error(`[FyersBroker] Cancel EXCEPTION — ${orderId}: ${fyersErrText(err)}`);
    return { success: false, uncertain: isUncertainWriteError(err), raw: { error: fyersErrText(err) } };
  }
}

async function exitPosition(symbol) {
  if (!isAuthenticated()) throw new Error("Fyers not authenticated");
  console.log(`[FyersBroker] exitPosition: ${symbol}`);
  try {
    const response = await guardedCall("fyers", () =>
      withCautiousRetry(() => _exitPosition(symbol), {
        attempts: 2, baseMs: 200, label: "fyers.exit_position",
      }),
    { bypassOpen: true });   // a square-off must never be trapped by the breaker
    const ok = response && response.s === "ok";
    if (ok) console.log(`[FyersBroker] Position exited — ${symbol}`);
    else console.warn(`[FyersBroker] Exit FAILED — ${symbol} | ${JSON.stringify(response).slice(0, 200)}`);
    return { success: ok, raw: response };
  } catch (err) {
    console.error(`[FyersBroker] Exit EXCEPTION — ${symbol}: ${fyersErrText(err)}`);
    return { success: false, uncertain: isUncertainWriteError(err), raw: { error: fyersErrText(err) } };
  }
}

// ─────────────────────────────────────────────────────────────────────────────

module.exports = {
  isAuthenticated,
  placeMarketOrder,
  placeSLMOrder,
  modifySLMOrder,
  getOrders,
  getPositions,
  getTrades,
  cancelOrder,
  exitPosition,
  breakerStatus,
};
