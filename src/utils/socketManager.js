/**
 * socketManager.js
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE permanent WebSocket. A spot INDEX is the primary subscription; option
 * contracts can be added and removed on the fly as strategies enter and exit
 * trades (see utils/optionFeed.js, which owns the leasing policy — this file
 * only owns the wire).
 *
 * ── MORE THAN ONE INDEX ─────────────────────────────────────────────────────
 * This used to be exactly one spot symbol. It could not stay that way once a
 * strategy traded NIFTY BANK: `start()` with a different symbol RE-POINTED the
 * shared subscription, so a BANKNIFTY session silently cut the live spot feed
 * out from under every running NIFTY strategy, and every strategy's fan-out
 * would then have received BANKNIFTY ticks into its NIFTY candle builder.
 *
 * So the spot subscription is now a SET (`_spotSymbols`), and delivery is
 * per-symbol: `start()` on an already-running socket ADDS an index instead of
 * replacing one, and every callback is bound to the index it asked for. A
 * callback never sees a tick from an index it did not subscribe to.
 *
 * With two indices live, "which instrument is this tick?" can no longer be
 * answered by "everything that is not an option". Attribution becomes a strict
 * positive match against `_spotSymbols`, and anything unmatched is DROPPED and
 * counted — never delivered to a guess. The failure mode is "this index gets no
 * live ticks and the health surface says so", never "the wrong index's price
 * was written into a candle". A second index is refused outright if the probe
 * has already shown that the wire renames symbols, because exact matching
 * cannot work in that case.
 *
 * ── Symbol attribution (why the probe exists) ────────────────────────────────
 * Every tick from the SDK lands in ONE `message` handler. Before options rode
 * this socket, every tick was by definition a spot tick, so the fan-out could
 * hand them all to the strategies. That is no longer true: an option tick fed
 * into a strategy's candle builder would corrupt the NIFTY candles outright.
 *
 * The SDK's tick field carrying the symbol is not contractually documented, so
 * we do not guess it. Instead we LEARN it: while only the spot is subscribed,
 * every tick is spot, so the first resolvable symbol string we see IS the spot
 * symbol's on-the-wire representation. Option subscriptions are refused until
 * that probe succeeds. Routing is then exact-match in both directions and
 * anything unattributable is dropped rather than guessed.
 *
 * Failure mode is therefore always "no option ticks, REST polling continues"
 * — never "option prices leak into spot candles".
 *
 * FIX: Fyers SDK enforces a hard singleton — calling `new fyersDataSocket()`
 * more than once throws "Only one instance of DataSocket is allowed."
 * The old workaround of using `new` on every reconnect broke in the current
 * SDK version. The correct approach:
 *   - Create the SDK instance ONCE per process lifetime (first connect)
 *   - On every reconnect: reuse the same instance, just call connect() again
 *   - Only null the instance reference when the process/session fully ends
 * ─────────────────────────────────────────────────────────────────────────────
 */

const { fyersDataSocket } = require('fyers-api-v3');
const { notifyAuthError } = require('./notify');
const { clearFyersToken } = require('../config/fyers');
const tickRecorder         = require('./tickRecorder');
const sharedSocketState    = require('./sharedSocketState');
// Lazy-loaded to avoid a require-cycle (marketContext → instrument → fyers) at
// this module's load time, which is very early in app boot.
let _marketContextMod = null;
function _marketContext() {
  return _marketContextMod || (_marketContextMod = require('../services/marketContext'));
}

// The index an addCallback() that names none is bound to. Every such call site
// is a NIFTY 50 strategy (or the NIFTY option-chain recorder). It used to mean
// "the primary, whatever opened the socket" — so a BANKNIFTY strategy that
// happened to start first handed every unbound NIFTY strategy BANKNIFTY prices.
// Same literal spotFeedSupervisor uses (no instrument.js require: load cycle).
const DEFAULT_SPOT_SYMBOL  = 'NSE:NIFTY50-INDEX';

const HEARTBEAT_MS         = 20_000;
const MAX_BACKOFF          = 15_000;
const BASE_BACKOFF         = 2_000;
// After this many consecutive auth-rejection errors (Fyers code -15), give up retrying.
// The token is invalid — reconnecting won't help. We stop the loop, fire a Telegram
// alert, and surface a "broken" health state so the dashboard banner can light up.
const AUTH_FAIL_LIMIT      = 3;
// Consecutive unattributable ticks (no spot delivery in between) before option
// multiplexing is abandoned. Ticks arrive several per second, so this is ~10s of
// a feed the strategies are getting nothing from — unambiguous, and far above
// any plausible one-off oddity.
const UNATTRIBUTED_BAIL    = 50;
// ── Connection flapping ──────────────────────────────────────────────────────
// A socket that connects and is dropped again seconds later is NOT healthy, but
// every individual cycle looks fine: `close` resets nothing, `connect` clears
// _lastDownAt, so the "down for >60s" broken-state never trips and the retry
// loop spins silently forever (observed: 330 cycles in one session, no alert).
// A connection that never survives this long is counted as a flap.
const FLAP_UPTIME_MS       = 10_000;
// Consecutive flaps before the feed is declared unhealthy: surfaced on
// /auth/socket-health (dashboard banner) and pushed once to Telegram.
// Retries deliberately CONTINUE — the session must never stop on its own.
const FLAP_ALERT_AFTER     = 5;
// Re-alert cadence while a flap storm is still going, so a feed that stays
// broken for hours keeps reminding rather than alerting once and going quiet.
const FLAP_REALERT_MS      = 15 * 60_000;
// How long a just-unsubscribed option symbol stays known-not-spot. Removing a
// symbol from _extraSymbols is instant, but the wire keeps delivering whatever
// it had already queued — and a tick matching neither the extras set nor the
// spot symbol would otherwise be treated as spot. Generous because the cost of
// holding a tombstone is one map entry and the cost of missing one is a
// corrupted candle series.
const TOMBSTONE_MS         = 60_000;
// A subscribed spot index with no REAL tick for this long during market hours
// is reported stale (health + one Telegram per outage). Measured per index from
// ticks actually delivered — reconnects and the watchdog do not reset it, so a
// wire that keeps reconnecting without ever delivering still trips it, and so
// does one index going silent while another keeps ticking.
const SPOT_STALE_MS        = 60_000;
// An option contract the server rejected by name is not re-subscribed for this
// long, so optionFeed's lease renewals cannot spin a subscribe/error loop. The
// contract stays on its REST fallback meanwhile.
const REJECT_MS            = 5 * 60_000;

/**
 * Resolve the instrument symbol carried by a raw SDK tick.
 * The field name is not contractually documented, so every plausible key is
 * tried. Returns a trimmed non-empty string, or null when the tick carries no
 * usable identifier (which the caller MUST treat as "cannot attribute").
 */
function tickSymbol(t) {
  if (!t || typeof t !== 'object') return null;
  const raw = t.symbol || t.sym || t.n || t.ex_sym || t.exSymbol || null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  return s.length ? s : null;
}

/**
 * Keep the SDK's send pipeline alive across closes.
 *
 * fyers-api-v3 (1.7.0) sends EVERYTHING — the 'cn' login frame, subscribes,
 * mode changes — through a queue drained by `instance.interval`, rate-limited
 * by a module-level counter that `instance.secondcountertimer` resets to 0
 * every second; once the counter passes 10 the drainer sends nothing. Its
 * close paths (close(), and the onClose handler every drop fires) clear BOTH
 * timers, and the reset timer is only ever created in the constructor. So after
 * the first close, a process could send ~11 more frames in total and then went
 * mute for good: every reconnect "Connected — subscribing" with the login frame
 * never leaving the queue, Fyers sending nothing and dropping it ~2 min later.
 * That was the 2026-10-08 all-day silent feed (first idle drop 07:41, no tick
 * after). Re-login did not help either: the onClose handler targets the static
 * `instance`, so the old socket's late close cleared the NEW instance's timers.
 *
 * The fix: own both timers. Reads of the two properties return undefined, so
 * the SDK's clearInterval() calls become no-ops; a new drainer assigned by
 * connect() retires the previous one, so exactly one runs (it is a no-op while
 * the socket is down). _resetSdk() clears the real handles via releaseSdkTimers.
 */
const SDK_TIMERS = Symbol('sdkTimers');
function guardSdkTimers(skt) {
  if (!skt || skt[SDK_TIMERS]) return skt;
  const timers = { counter: skt.secondcountertimer || null, drainer: skt.interval || null };
  Object.defineProperty(skt, SDK_TIMERS, { value: timers, enumerable: false });
  Object.defineProperty(skt, 'secondcountertimer', {
    configurable: true, enumerable: true,
    get: () => undefined,
    set: (v) => { if (v && v !== timers.counter) { if (timers.counter) clearInterval(timers.counter); timers.counter = v; } },
  });
  Object.defineProperty(skt, 'interval', {
    configurable: true, enumerable: true,
    get: () => undefined,
    set: (v) => { if (v && v !== timers.drainer) { if (timers.drainer) clearInterval(timers.drainer); timers.drainer = v; } },
  });
  return skt;
}
function releaseSdkTimers(skt) {
  const timers = skt && skt[SDK_TIMERS];
  if (!timers) return;
  if (timers.counter) clearInterval(timers.counter);
  if (timers.drainer) clearInterval(timers.drainer);
  timers.counter = null;
  timers.drainer = null;
}

class SocketManager {
  constructor() {
    this._symbol         = null;
    this._onSpotTick     = null;
    this._onLog          = null;
    this._skt            = null;   // SDK instance — created once, reused on reconnects
    this._stopped        = true;
    this._retryCount     = 0;
    this._retryTimer     = null;
    // Bumped on every _connect() and retired by stop(). Handlers capture the
    // value current when they were attached and ignore events carrying an older
    // one, so a listener that outlived its attempt cannot act on stale events.
    // (The teardown-close loop is handled separately, inside _connect() — the
    // generation cannot catch that one, because the echo lands on handlers that
    // were attached after the close was requested and so match the current value.)
    this._connGen        = 0;
    this._watchdog       = null;
    this._lastTickAt     = null;   // ANY tick — spot or option (health display)
    // Last tick actually delivered to the strategies. The watchdog reconnects on
    // spot silence, and before options shared this socket the two were the same
    // number. They are not any more: option ticks alone would keep _lastTickAt
    // fresh while the spot subscription was dead, hiding a total trading halt
    // behind a healthy-looking clock. The watchdog reads THIS one.
    this._lastSpotTickAt = null;
    this._connectedAt    = null;
    this._lastDownAt     = null;   // when the socket last went into a non-connected state
    this._authFailCount  = 0;      // consecutive auth-rejection errors (resets on tick)
    this._authFailed     = false;  // sticky — set when AUTH_FAIL_LIMIT reached
    this._lastErrorCode  = null;
    this._lastErrorMsg   = null;
    // ── Multi-callback fan-out for parallel modes (main + bb_rsi) ──────────
    // Map of callbackId → { onTick, onLog, symbol }
    // `symbol` is the spot INDEX the callback subscribed to; a callback is only
    // ever handed ticks for that index. Registrations that do not name one
    // default to NIFTY 50 (DEFAULT_SPOT_SYMBOL), which is every such call site.
    this._callbacks  = new Map();
    // ── Spot indices sharing this wire ────────────────────────────────────
    // `_symbol` remains the PRIMARY (whichever index started the socket) and is
    // what the connect handler logs. `_spotSymbols` is every index currently
    // subscribed, re-asserted on each reconnect.
    this._spotSymbols   = new Set();
    // symbol → epoch ms of the last tick DELIVERED for that index. The watchdog
    // deliberately still reads `_lastSpotTickAt` ("any index"), because what it
    // reconnects is the WIRE and a dead wire silences every index at once. This
    // map exists so the opposite case — one index silent while another ticks,
    // which the watchdog cannot see — is at least VISIBLE on the health surface
    // instead of looking perfectly healthy.
    this._lastTickBySpot = new Map();
    // symbol → the onSpotTick handler passed by whoever added that index.
    // The primary's handler stays in `_onSpotTick` so the original single-index
    // path is byte-for-byte unchanged.
    this._spotHandlers  = new Map();
    // ── Extra (non-spot) subscriptions — option contracts ──────────────────
    // Set of exact Fyers symbols currently subscribed alongside the spot index.
    // Re-asserted on every reconnect. optionFeed owns when entries appear/vanish.
    this._extraSymbols     = new Set();
    this._onExtraTick      = null;   // (symbol, tick) => void — set by optionFeed
    // On-the-wire representation of the spot symbol, LEARNED from live ticks
    // while only the spot was subscribed. null until the probe succeeds; extras
    // are refused while it is null. See the header note on symbol attribution.
    this._spotTickSymbol   = null;
    this._attributionLogged = false;
    this._unattributedCount = 0;
    this._unattributedLoggedAt = 0;
    // Consecutive unattributable ticks with no spot delivery in between. Reset
    // by every successful spot tick; crossing the limit disables option sharing
    // for the rest of the session (see _bailOutOfExtras).
    this._unattributedStreak = 0;
    this._extrasDisabled     = false;
    // Whether any option has shared this connection yet. The strict spot match
    // costs nothing once options are in play, but before the day's first trade
    // there is nothing to disambiguate — so it stays off and the tick path is
    // byte-for-byte what it was before this feature existed.
    this._extrasEverUsed     = false;
    // symbol → expiry ms. Symbols we have unsubscribed but whose queued ticks
    // may still arrive; they must never be mistaken for the spot instrument.
    this._tombstones         = new Map();
    // ── Flap tracking (see FLAP_* constants) ──────────────────────────────
    this._flapCount     = 0;      // consecutive sub-FLAP_UPTIME_MS connections
    this._flapping      = false;  // sticky while the storm lasts; cleared by a stable connect
    this._flapSince     = null;   // when the current storm started
    this._flapAlertedAt = 0;      // last Telegram push, for FLAP_REALERT_MS cadence
    // ── Token the SDK instance was built with ─────────────────────────────
    // The SDK keeps its token in a closure, so a re-login is only picked up by
    // building a new instance (see _resetSdk). `_authFailedToken` is the
    // ACCESS_TOKEN that hit AUTH_FAIL_LIMIT — a different one means re-login.
    this._sktToken        = null;
    this._authFailedToken = null;
    // ── Per-index silence (see SPOT_STALE_MS) ─────────────────────────────
    this._spotSubscribedAt = new Map();   // symbol -> when it joined the wire
    this._staleSpots       = new Map();   // symbol -> outage start (alerted once)
    this._rejectedExtras   = new Map();   // symbol -> expiry ms (server rejected it)
    // Connection generation a reconnect was already scheduled for. One drop
    // fires BOTH 'error' and 'close'; only the first may schedule.
    this._reconnectGen     = -1;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  start(spotSymbol, onSpotTick, onLog) {
    // If socket is already running for the same symbol, just update callbacks —
    // do NOT tear down the connection, as other modes may be piggybacking on it.
    if (!this._stopped && this._symbol === spotSymbol) {
      this._onSpotTick = onSpotTick;
      this._onLog      = onLog;
      this._spotSymbols.add(spotSymbol);
      if (!this._spotSubscribedAt.has(spotSymbol)) this._spotSubscribedAt.set(spotSymbol, Date.now());
      if (onLog) onLog(`📡 [SOCKET] Reusing existing connection for ${spotSymbol}`);
      return;
    }

    // A DIFFERENT index arriving at a LIVE socket. Never re-point: other
    // strategies are mid-session on the current index and re-pointing would cut
    // their feed. Add it alongside instead.
    if (!this._stopped && this._symbol) {
      if (this._spotSymbols.has(spotSymbol)) {
        this._spotHandlers.set(spotSymbol, onSpotTick || null);
        if (onLog) onLog(`📡 [SOCKET] Reusing existing connection for ${spotSymbol} (secondary index)`);
        return;
      }
      const added = this.addSpotSymbol(spotSymbol, onSpotTick, onLog);
      if (!added && onLog) {
        onLog(`🛑 [SOCKET] ${spotSymbol} could NOT join the shared feed — this strategy gets no live spot ticks (decisions that read closed candles from the history endpoint are unaffected).`);
      }
      return;
    }
    // Reaching here means a DIFFERENT spot instrument (the same-symbol case
    // returned above). Everything the attribution probe learned describes the
    // old one, so it must be re-learned — and the probe only runs with no extras
    // subscribed, so those go too. Skipping this would leave the strict spot
    // match rejecting every tick of the new instrument until the bail-out fired
    // 50 ticks later. Only reachable from a STOPPED socket now — a live one
    // takes the add-alongside branch above.
    if (this._symbol && this._symbol !== spotSymbol) {
      if (this._extraSymbols.size) {
        this._tombstone(Array.from(this._extraSymbols));
        this._sendUnsubscribe(Array.from(this._extraSymbols));
        this._extraSymbols.clear();
      }
      this._spotTickSymbol     = null;
      this._attributionLogged  = false;
      this._extrasEverUsed     = false;
      this._unattributedStreak = 0;
      this._lastSpotTickAt     = null;
      // _extrasDisabled is deliberately NOT cleared. A bail-out means this wire
      // was labelling ticks in a way we could not follow, which is a property of
      // the feed rather than of the instrument — so switching instruments is no
      // reason to trust it again. Only stop(), a genuinely new session, does.
    }
    this._symbol        = spotSymbol;
    this._spotSymbols   = new Set([spotSymbol]);
    this._spotSubscribedAt = new Map([[spotSymbol, Date.now()]]);
    this._staleSpots.clear();
    this._authFailedToken = null;
    this._spotHandlers.clear();
    this._onSpotTick    = onSpotTick;
    this._onLog         = onLog;
    this._stopped       = false;
    this._retryCount    = 0;
    this._authFailCount = 0;
    this._authFailed    = false;
    this._lastErrorCode = null;
    this._lastErrorMsg  = null;
    this._lastDownAt    = Date.now();
    // A new session must not inherit the previous one's flap storm, or the
    // banner would stay red until the counter happened to be cleared.
    this._flapCount     = 0;
    this._flapping      = false;
    this._flapSince     = null;
    this._flapAlertedAt = 0;
    this._connect();
    this._startWatchdog();
  }

  /**
   * Subscribe a SECOND (third, …) spot index alongside the primary one, so a
   * BANKNIFTY strategy and a NIFTY strategy can share this single connection.
   *
   * Refused — returning false rather than throwing — when the attribution probe
   * has already shown that the wire labels ticks with something other than the
   * symbol we subscribed with. Exact matching is the only thing separating two
   * indices, so without it a BANKNIFTY tick could be delivered as NIFTY. The
   * caller is expected to carry on without live ticks (every strategy here
   * decides on closed candles fetched from the history endpoint) rather than
   * trade on a price that might belong to the other index.
   *
   * @returns {boolean} true when the index is now subscribed
   */
  addSpotSymbol(symbol, onSpotTick, onLog) {
    if (!symbol) return false;
    if (this._spotSymbols.has(symbol)) {
      if (onSpotTick) this._spotHandlers.set(symbol, onSpotTick);
      return true;
    }
    if (this._stopped || !this._symbol) {
      this._log(`⚠️  [SOCKET] Cannot add spot index ${symbol} — socket is not running. Call start() first.`);
      return false;
    }
    if (this._spotTickSymbol !== null && this._spotTickSymbol !== this._symbol) {
      this._log(
        `🛑 [SOCKET] Refusing to add spot index ${symbol}: this feed labels ticks "${this._spotTickSymbol}" ` +
        `while we subscribed "${this._symbol}", so two indices cannot be told apart on the wire. ` +
        `${symbol} will get NO live ticks rather than risk being fed ${this._symbol} prices.`
      );
      return false;
    }
    this._spotSymbols.add(symbol);
    if (onSpotTick) this._spotHandlers.set(symbol, onSpotTick);
    if (!this._sendSubscribe([symbol])) {
      // A subscribe that failed on the wire must not stay in the set, or the
      // reconnect path would keep re-asserting a symbol the SDK rejected.
      this._spotSymbols.delete(symbol);
      this._spotHandlers.delete(symbol);
      return false;
    }
    this._spotSubscribedAt.set(symbol, Date.now());
    this._log(`📡 [SOCKET] Spot index ADDED: ${symbol} — now streaming ${this._spotSymbols.size} indices (${Array.from(this._spotSymbols).join(", ")}); ticks are routed per index.`);
    return true;
  }

  /**
   * Drop a secondary spot index when its strategy stops. The PRIMARY index is
   * never removed here — it is owned by start()/stop(), and pulling it would
   * leave the connection subscribed to nothing.
   */
  removeSpotSymbol(symbol) {
    if (!symbol || symbol === this._symbol || !this._spotSymbols.has(symbol)) return false;
    this._spotSymbols.delete(symbol);
    this._spotHandlers.delete(symbol);
    this._spotSubscribedAt.delete(symbol);
    this._staleSpots.delete(symbol);
    // Tombstoned for the same reason an option is: queued ticks for it keep
    // arriving briefly, and they must not be re-attributed to another index.
    this._tombstone([symbol]);
    this._sendUnsubscribe([symbol]);
    this._log(`📡 [SOCKET] Spot index REMOVED: ${symbol} — ${this._spotSymbols.size} index(es) still streaming.`);
    return true;
  }

  /** Every spot index currently subscribed (diagnostics / health surface). */
  spotSymbols() { return Array.from(this._spotSymbols); }

  /**
   * Register an additional tick callback (for parallel modes like bb_rsi).
   * Returns a callbackId to use for unregistering.
   * Socket must already be started by the primary mode.
   *
   * `symbol` names the spot INDEX this callback wants; it defaults to NIFTY 50,
   * which is what every call site that omits it means. A callback is NEVER
   * handed a tick from another index — that is the whole point of binding it.
   */
  addCallback(callbackId, onTick, onLog, symbol) {
    // Log only on a genuine first insert. Idempotent re-registration (e.g. the
    // option-chain recorder re-asserts its callback every poll to survive a
    // stop()-triggered _callbacks.clear()) must stay silent, or it floods /logs.
    const isNew = !this._callbacks.has(callbackId);
    // `symbol` may be omitted. Storing null and treating null as "everything"
    // at delivery would hand that callback BOTH indices' ticks once a second
    // one joined, so null is resolved to DEFAULT_SPOT_SYMBOL at delivery time.
    const sym = symbol || null;
    const want = sym || DEFAULT_SPOT_SYMBOL;
    this._callbacks.set(callbackId, { onTick, onLog, symbol: sym });
    if (isNew) {
      this._log(`📡 [SOCKET] Callback registered: ${callbackId} on ${want}${sym ? "" : " (default)"} (total: ${this._callbacks.size})`);
      // A binding to an index the running wire does not carry would deliver
      // nothing, silently — e.g. a NIFTY strategy piggybacking on a socket a
      // BANKNIFTY strategy opened. Subscribe it. No handler is passed, so an
      // existing per-index handler (EMA_RSI_ST's) is never overwritten. Before
      // start() there is nothing to add to; start() subscribes the primary.
      if (!this._stopped && this._symbol && !this._spotSymbols.has(want)) {
        this.addSpotSymbol(want, null, onLog);
      }
    }
  }

  /**
   * Remove a previously registered callback.
   */
  removeCallback(callbackId) {
    this._callbacks.delete(callbackId);
    this._log(`📡 [SOCKET] Callback removed: ${callbackId} (remaining: ${this._callbacks.size})`);
  }

  /**
   * Check if socket is currently running (for secondary modes to know if they
   * can piggyback without starting their own socket).
   */
  isRunning() {
    return !this._stopped;
  }

  /**
   * Something outside the NSE session that still needs this feed (the MCX
   * commodity engines run until 23:30). While `fn()` is true a drop after the
   * close is reconnected instead of being left down.
   */
  setKeepAliveDemand(fn) {
    this._keepAliveDemand = typeof fn === 'function' ? fn : null;
  }

  _hasKeepAliveDemand() {
    try { return !!(this._keepAliveDemand && this._keepAliveDemand()); } catch (_) { return false; }
  }

  /** Connect-then-drop cycles seen outside market hours (never reset). */
  afterHoursFlaps() {
    return this._afterHoursFlaps || 0;
  }

  // ── Extra (option) subscriptions ────────────────────────────────────────────

  /**
   * Install the handler that receives ticks for extra (non-spot) symbols.
   * Single handler by design — optionFeed is the only owner and does its own
   * per-symbol fan-out. Called with (symbol, rawTick).
   */
  setExtraTickHandler(fn) {
    this._onExtraTick = typeof fn === 'function' ? fn : null;
  }

  /**
   * True once ticks have been observed to carry a resolvable symbol, which is
   * the precondition for safely multiplexing options onto this connection.
   * Callers MUST check this before relying on extra subscriptions.
   */
  canSubscribeExtras() {
    return !this._stopped && !this._extrasDisabled && this._spotTickSymbol !== null;
  }

  /**
   * Subscribe an additional instrument (an option contract) on the existing
   * connection. Idempotent. Returns false when attribution is unproven or the
   * socket is down — the caller must then keep using its REST fallback.
   */
  subscribeExtra(symbol) {
    if (!symbol || typeof symbol !== 'string') return false;
    if (!this.canSubscribeExtras()) return false;
    if (symbol === this._spotTickSymbol || symbol === this._symbol) return false;
    if (this._extraSymbols.has(symbol)) return true;
    const rejUntil = this._rejectedExtras.get(symbol);
    if (rejUntil !== undefined) {
      if (Date.now() < rejUntil) return false;   // server rejected it by name — REST fallback
      this._rejectedExtras.delete(symbol);
    }
    // Re-entering a strike we just left: the tombstone has done its job and
    // must go, or every tick for the new subscription would be discarded.
    this._tombstones.delete(symbol);
    this._extraSymbols.add(symbol);
    this._extrasEverUsed = true;
    // A subscribe that fails on the wire must not leave the symbol marked as
    // subscribed — the reconnect path would keep re-asserting a bad symbol and
    // routing would silently drop ticks that never arrive.
    if (!this._sendSubscribe([symbol])) { this._extraSymbols.delete(symbol); return false; }
    this._log(`📡 [SOCKET] +option ${symbol} (extras: ${this._extraSymbols.size})`);
    return true;
  }

  /** Drop an extra subscription. Idempotent; safe when the socket is down. */
  unsubscribeExtra(symbol) {
    if (!symbol || !this._extraSymbols.has(symbol)) return;
    this._extraSymbols.delete(symbol);
    this._tombstone([symbol]);
    this._sendUnsubscribe([symbol]);
    this._log(`📡 [SOCKET] −option ${symbol} (extras: ${this._extraSymbols.size})`);
  }

  /** Currently subscribed extra symbols (diagnostics / health surface). */
  getExtraSymbols() {
    return Array.from(this._extraSymbols);
  }

  _sendSubscribe(symbols) {
    if (!this._skt || this._stopped) return false;
    try { this._skt.subscribe(symbols); return true; }
    catch (e) { this._log(`⚠️  [SOCKET] subscribe(${symbols.join(',')}) failed: ${e.message}`); return false; }
  }

  _sendUnsubscribe(symbols) {
    if (!this._skt || this._stopped) return false;
    try { this._skt.unsubscribe(symbols); return true; }
    catch (e) { this._log(`⚠️  [SOCKET] unsubscribe(${symbols.join(',')}) failed: ${e.message}`); return false; }
  }

  /** True once we've given up on a permanent auth failure (Fyers code -15). */
  isAuthFailed() {
    return this._authFailed;
  }

  /**
   * Health snapshot for the dashboard banner / /auth/socket-health endpoint.
   * `broken: true` means the user needs to act:
   *   - authFailed → re-login (token cleared)
   *   - down for >60s during market hours while a session is running
   */
  getHealth() {
    const running   = !this._stopped;
    const downForMs = this._lastDownAt ? Date.now() - this._lastDownAt : 0;
    const inMarket  = this._isMarketHours();
    const longDown  = running && inMarket && this._lastDownAt && downForMs > 60_000;
    let reason = null;
    if (this._authFailed)     reason = "auth-failed";
    else if (longDown)        reason = "down";
    // Flapping is its own broken-state: the socket keeps *connecting*, so the
    // "down for >60s" test above never fires, yet no tick ever reaches a
    // strategy. Without this the dashboard showed green through 330 drops.
    // Gated on `running`: a released feed has not gone unstable, and the banner's
    // "strategies are getting NO live ticks" is meaningless with none attached.
    // Gated on `inMarket` for the same reason `longDown` is: outside 09:15-15:30
    // there are no ticks to lose, so "getting NO live ticks" is just the clock.
    // A storm latched before the close would otherwise keep the banner red all
    // evening with its "over ~N min" counting up — nothing clears _flapping while
    // the feed stays attached, since both clear paths need a tick or a close.
    else if (running && inMarket && this._flapping) reason = "flapping";
    // One or more subscribed indices have delivered no real tick for
    // SPOT_STALE_MS — including the case of one index silent while another
    // ticks, and a wire that reconnects without ever delivering.
    else if (running && inMarket && this._staleSpots.size) reason = "stale";
    return {
      running,
      authFailed:    this._authFailed,
      broken:        !!reason,
      reason,
      lastErrorCode: this._lastErrorCode,
      lastErrorMsg:  this._lastErrorMsg,
      lastTickAt:    this._lastTickAt,
      lastSpotTickAt: this._lastSpotTickAt,
      downForMs:     this._lastDownAt ? downForMs : 0,
      inMarketHours: inMarket,
      optionSymbols:      this._extraSymbols.size,
      spotSymbols:        Array.from(this._spotSymbols),
      primarySpotSymbol:  this._symbol,
      // Per-index freshness. A subscribed index with a null/stale entry while
      // another is ticking means THAT index's subscription is dead, which the
      // wire-level watchdog cannot detect.
      lastTickBySpot:     Array.from(this._spotSymbols).reduce((acc, sym) => {
        acc[sym] = this._lastTickBySpot.get(sym) || null;
        return acc;
      }, {}),
      symbolAttribution:  this._spotTickSymbol,
      unattributedTicks:  this._unattributedCount,
      flapping:           this._flapping,
      flapCount:          this._flapCount,
      flapSince:          this._flapSince,
      staleSpots:         Array.from(this._staleSpots.keys()),
      staleSince:         this._staleSpots.size ? Math.min(...this._staleSpots.values()) : null,
    };
  }

  stop() {
    this._stopped    = true;
    this._onSpotTick = null;  // clear callback FIRST — prevents residual ticks reaching onTick()
    this._callbacks.clear();  // clear all secondary callbacks too
    // Drop option subscriptions before the connection goes away, so a restart
    // does not re-assert symbols nobody is holding a position in any more.
    if (this._extraSymbols.size) {
      // Tombstones deliberately OUTLIVE the session: the next session's
      // attribution probe runs with an empty extras set, so a straggling option
      // tick arriving during teardown could otherwise be learned as the spot
      // symbol — poisoning routing for the whole of the next session.
      this._tombstone(Array.from(this._extraSymbols));
      this._sendUnsubscribe(Array.from(this._extraSymbols));
    }
    this._extraSymbols.clear();
    this._onExtraTick = null;
    this._spotSymbols.clear();    // next session re-declares its indices
    this._spotHandlers.clear();
    this._lastTickBySpot.clear();
    this._spotSubscribedAt.clear();
    this._staleSpots.clear();     // silently — a released feed has not "recovered"
    this._spotTickSymbol = null;  // re-probe on the next session
    this._lastSpotTickAt = null;  // watchdog clock starts fresh with the session
    this._extrasDisabled = false; // a new session gets a fresh chance
    this._extrasEverUsed = false;
    this._unattributedStreak = 0;
    // Silently — a released feed has not "recovered". start() resets these for
    // the next session, but nothing did on the way out, so a storm that ended
    // with the close stayed latched in getHealth() and kept the dashboard banner
    // red all evening, its "over ~N min" counting up until the next open.
    this._clearFlap(true);
    this._clearRetry();
    this._clearWatchdog();
    this._detachListeners();
    this._closeConnection();
    // Retire the generation too. _detachListeners() swallows a throw, so a
    // handler can outlive teardown; without this it would still match _connGen
    // and could schedule a reconnect (or clear the token on a stale -15) for a
    // session that is over.
    this._connGen += 1;
    // The guarded timers survive close() by design; a stopped session has no
    // use for them, and the next start() builds a fresh instance anyway.
    try { releaseSdkTimers(this._skt); } catch (_) {}
    // Null the instance ONLY here so the next session can create a fresh one.
    this._skt = null;
    this._log('🔴 [SOCKET] Stopped');
  }

  // ── Internal ────────────────────────────────────────────────────────────────

  _log(msg) {
    if (this._onLog) this._onLog(msg);
    else console.log(msg);
  }

  /**
   * Tick-path error log, at most once per minute per `key`. A callback that
   * throws on every tick used to write a line per tick (several a second per
   * symbol), which rolled the 5,000-line /logs buffer within minutes and
   * evicted everything useful. The first error always logs; repeats in the
   * next 60 s are counted and reported on the next line.
   */
  _logTickError(key, msg) {
    if (!this._tickErrLog) this._tickErrLog = new Map();
    const now = Date.now();
    const st = this._tickErrLog.get(key);
    if (st && now - st.at < 60000) { st.suppressed++; return; }
    const extra = st && st.suppressed ? ` (+${st.suppressed} repeat(s) in the last minute)` : "";
    this._tickErrLog.set(key, { at: now, suppressed: 0 });
    if (this._tickErrLog.size > 500) this._tickErrLog.clear();
    this._log(msg + extra);
  }

  /**
   * Decide what a single tick is and deliver it. Split out of the `message`
   * handler so the attribution rules — the part that can corrupt candles if it
   * is wrong — are directly testable without a live socket.
   */
  _routeTick(t) {
    if (!t || !t.ltp) return;
    const sym = tickSymbol(t);

    // A contract we have just unsubscribed, still draining off the wire. This
    // check must come FIRST: it is no longer in _extraSymbols, so without it the
    // tick would fall through and be delivered as spot. Expected, so no warning.
    if (sym && this._isTombstoned(sym)) return;

    // Attribution probe: while no extras are subscribed AND only one index is
    // subscribed, every tick is that index's, so the first resolvable symbol we
    // see IS its on-the-wire representation. With two indices up there is
    // nothing to infer — the tick has to name itself, and the strict match
    // below does the work.
    if (this._spotTickSymbol === null && this._spotSymbols.size <= 1
        && this._extraSymbols.size === 0 && sym) {
      this._spotTickSymbol = sym;
      if (!this._attributionLogged) {
        this._attributionLogged = true;
        this._log(`📡 [SOCKET] Tick symbol attribution OK ("${sym}") — options may share this connection`);
      }
    }

    // Option tick → dedicated handler, never the strategy fan-out.
    if (sym && this._extraSymbols.has(sym)) {
      if (this._onExtraTick) {
        try { this._onExtraTick(sym, t); } catch (e) { this._logTickError(`opt:${sym}`, `🚨 [SOCKET] Option fan-out error (${sym}): ${e.message}`); }
      }
      return;
    }

    // ── Which index is this? ────────────────────────────────────────────────
    // With TWO OR MORE indices on the wire the answer must be positive and
    // exact: a tick that does not name one of them is dropped, never guessed.
    // Guessing here would write a BANKNIFTY price into a NIFTY candle series,
    // which is unrecoverable; a dropped tick is not.
    let spotSym;
    if (this._spotSymbols.size > 1) {
      if (sym && this._spotSymbols.has(sym)) {
        spotSym = sym;
        // The probe above only runs with ONE index subscribed, but the feed
        // supervisor (and a parallel Start All) subscribes two before the first
        // tick — so attribution was never learned and every option contract was
        // refused all day (REST polling only). An EXACT match on the subscribed
        // primary is stronger proof than the single-index inference.
        if (this._spotTickSymbol === null && sym === this._symbol && this._extraSymbols.size === 0) {
          this._spotTickSymbol = sym;
          if (!this._attributionLogged) {
            this._attributionLogged = true;
            this._log(`📡 [SOCKET] Tick symbol attribution OK ("${sym}", ${this._spotSymbols.size} indices) — options may share this connection`);
          }
        }
      } else {
        this._noteUnattributed(sym);
        return;
      }
    } else {
      // ── SINGLE index: byte-for-byte the original behaviour ────────────────
      // Once we know what the spot instrument looks like on the wire, delivery
      // is a POSITIVE match against it — not "anything that wasn't an option".
      // Gating on `_extraSymbols.size > 0` instead would leave a hole every time
      // a contract is dropped: its queued ticks arrive with the set already
      // empty and get delivered as spot, writing an option premium into the
      // candle series.
      //
      // Skipped before the first option ever shares the connection, and again
      // once we have given up on sharing it — in both states there is nothing to
      // disambiguate, so the check could only cost us genuine spot ticks.
      if (this._extrasEverUsed && !this._extrasDisabled
          && this._spotTickSymbol !== null && sym !== this._spotTickSymbol) {
        this._noteUnattributed(sym);
        return;
      }
      spotSym = this._symbol;
    }

    // A spot tick got through, so attribution is still working — and this is
    // the clock the watchdog reconnects on.
    this._unattributedStreak = 0;
    this._lastSpotTickAt = Date.now();
    this._lastTickBySpot.set(spotSym, this._lastSpotTickAt);
    if (this._staleSpots.size && this._staleSpots.has(spotSym)) this._onSpotRecovered(spotSym);

    // Record raw tick for after-hours replay (no-op when TICK_RECORDER_ENABLED=false).
    // Done before fan-out so even if a strategy throws, the tick is still captured.
    // The index is passed explicitly: with two of them recording into one day
    // file, replay has to be able to tell a NIFTY tick from a BANKNIFTY one.
    try { tickRecorder.recordSpotTick(t, spotSym); } catch (_) {}

    // Primary callback — only ever the PRIMARY index's.
    if (spotSym === this._symbol && this._onSpotTick) {
      try { this._onSpotTick(t); } catch (e) { this._logTickError("spot", `🚨 [SOCKET] onSpotTick error: ${e.message}`); }
    }
    // Whoever added this index as a secondary one.
    const handler = this._spotHandlers.get(spotSym);
    if (handler) {
      try { handler(t); } catch (e) { this._logTickError(`spot:${spotSym}`, `🚨 [SOCKET] onSpotTick error (${spotSym}): ${e.message}`); }
    }
    // Fan-out to secondary callbacks BOUND TO THIS INDEX (bb_rsi, etc.).
    // A callback registered for another index must never see this tick. A
    // callback that named no index means NIFTY 50 — never "the primary", which
    // is BANKNIFTY whenever a BANKNIFTY strategy happened to open the socket.
    for (const [id, cb] of this._callbacks) {
      const want = cb.symbol || DEFAULT_SPOT_SYMBOL;
      if (want && want !== spotSym) continue;
      try { if (cb.onTick) cb.onTick(t); } catch (e) { this._logTickError(`cb:${id}`, `🚨 [SOCKET] Fan-out error (${id}): ${e.message}`); }
    }
  }

  /**
   * Throttled notice for ticks that match neither the spot nor any subscribed
   * option. Expected to stay at zero; a rising count means the SDK labels
   * option ticks differently from the symbol we subscribed with, in which case
   * options simply keep using their REST fallback.
   */
  _noteUnattributed(sym) {
    this._unattributedCount++;
    this._unattributedStreak++;
    // Dropping ticks is the safe response to ONE odd tick. A long run of them
    // with no spot delivery in between means something else: the wire is
    // labelling the spot instrument differently from what we learned, so the
    // strategies have stopped receiving ticks entirely. That is a silent
    // trading halt, and the watchdog cannot see it because ticks ARE arriving
    // (_lastTickAt keeps updating). Give up on sharing the connection and go
    // back to the known-good arrangement: spot only, options over REST.
    if (this._unattributedStreak >= UNATTRIBUTED_BAIL) { this._bailOutOfExtras(); return; }
    const now = Date.now();
    if (now - this._unattributedLoggedAt < 60_000) return;
    this._unattributedLoggedAt = now;
    this._log(`⚠️  [SOCKET] ${this._unattributedCount} tick(s) dropped — unattributable symbol (last: ${sym || 'none'})`);
  }

  /**
   * Abandon option multiplexing for the rest of the session. Sticky on purpose:
   * re-probing would re-subscribe and fall straight back into the same state,
   * so this stays off until stop() starts a genuinely new session.
   */
  _bailOutOfExtras() {
    // With two or more indices up, an unattributable run means the wire is not
    // naming ticks the way we subscribed, so the SECOND index is what made
    // exact matching mandatory in the first place. Drop back to the primary
    // index alone: it can then be served by the original permissive path, and
    // one working feed beats two dead ones. The secondary's strategy keeps
    // deciding on closed candles from the history endpoint.
    // Option contracts go FIRST when any are subscribed: they are the newest
    // thing on the wire and the cheapest to lose (REST polling takes over),
    // whereas dropping an index costs its strategies their live spot feed. If the
    // run continues with no contracts left, the next bail-out drops the index.
    if (this._spotSymbols.size > 1 && this._extraSymbols.size === 0) {
      // Keep NIFTY 50 when it is on the wire, whichever index opened the socket:
      // twelve strategies read it against two on NIFTY BANK. Keeping "the
      // primary" dropped NIFTY for all of them whenever a BANKNIFTY strategy
      // happened to start first. The kept index becomes the primary, and its
      // per-index handler (EMA_RSI_ST's, if it joined as a secondary) moves into
      // the primary slot, because the single-index path below delivers as _symbol.
      if (this._symbol !== DEFAULT_SPOT_SYMBOL && this._spotSymbols.has(DEFAULT_SPOT_SYMBOL)) {
        // A label learned as the old primary's exact symbol proves the wire uses
        // exact symbols, so NIFTY's label is its own. Left stale, the strict
        // single-index path would reject every NIFTY tick and bail out again.
        if (this._spotTickSymbol === this._symbol) this._spotTickSymbol = DEFAULT_SPOT_SYMBOL;
        this._symbol     = DEFAULT_SPOT_SYMBOL;
        this._onSpotTick = this._spotHandlers.get(DEFAULT_SPOT_SYMBOL) || null;
        this._spotHandlers.delete(DEFAULT_SPOT_SYMBOL);
      }
      const secondaries = Array.from(this._spotSymbols).filter((x) => x !== this._symbol);
      for (const sym of secondaries) {
        this._spotSymbols.delete(sym);
        this._spotHandlers.delete(sym);
      }
      if (secondaries.length) {
        this._tombstone(secondaries);
        this._sendUnsubscribe(secondaries);
      }
      this._unattributedStreak = 0;
      this._log(
        `🛑 [SOCKET] ${UNATTRIBUTED_BAIL} consecutive unattributable ticks with ${secondaries.length + 1} indices subscribed — ` +
        `this feed cannot be split by symbol. Dropped ${secondaries.join(", ")}; ${this._symbol} keeps streaming. ` +
        `Strategies on the dropped index get NO live spot ticks and must rely on history-endpoint candles.`
      );
      return;
    }

    const dropped = Array.from(this._extraSymbols);
    this._extrasDisabled     = true;
    this._unattributedStreak = 0;
    this._extraSymbols.clear();
    // Tombstoned, not just unsubscribed: queued option ticks will keep arriving
    // for a moment, and with the strict spot check now disabled they would be
    // delivered as spot. `_spotTickSymbol` is deliberately KEPT — re-learning it
    // from whatever arrives next could latch onto one of those very ticks.
    if (dropped.length) { this._tombstone(dropped); this._sendUnsubscribe(dropped); }
    this._log(`🛑 [SOCKET] ${UNATTRIBUTED_BAIL} consecutive unattributable ticks — option streaming DISABLED for this session, unsubscribed ${dropped.length} contract(s). Strategies revert to REST option polling; spot feed restored.`);
  }

  /** Mark symbols as known-not-spot for TOMBSTONE_MS. */
  _tombstone(symbols) {
    const now = Date.now();
    // Bulk-prune while we are here. _isTombstoned only prunes what it is asked
    // about, so a symbol never seen again would sit in the map for the life of
    // the process. This runs a handful of times a day — free.
    for (const [sym, until] of this._tombstones) {
      if (now >= until) this._tombstones.delete(sym);
    }
    const until = now + TOMBSTONE_MS;
    for (const s of symbols) this._tombstones.set(s, until);
  }

  /** True while `sym` is a recently-dropped contract. Prunes as it goes. */
  _isTombstoned(sym) {
    const until = this._tombstones.get(sym);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this._tombstones.delete(sym);
    return false;
  }

  _detachListeners() {
    if (this._skt) {
      try { this._skt.removeAllListeners(); } catch (_) {}
    }
  }

  _closeConnection() {
    if (this._skt) {
      try { this._skt.close(); } catch (_) {}
      // NOTE: Do NOT set this._skt = null here.
      // The Fyers SDK is a hard singleton. We keep the reference so _connect()
      // can call skt.connect() on the existing instance instead of re-instantiating.
    }
    // Clear connectedAt so the 'close' handler's uptime check uses the most recent
    // successful connect window, not a stale one from earlier in the session. Without
    // this reset, the SDK firing 'close' before 'connect' on reconnect would read an
    // ancient _connectedAt (e.g. session start at 09:15), compute uptime > 10s on every
    // close, and wrongly reset retryCount to 0 — making backoff useless and burning
    // through reconnect attempts continuously.
    this._connectedAt = null;
  }

  _connect() {
    if (this._stopped) return;

    // A pending retry timer is now redundant: we are connecting right here. Left
    // armed, it fires mid-attempt and starts a second reconnect loop racing this
    // one — which is exactly how the watchdog calling _connect() during a pending
    // retry produced a permanent connect/drop cycle.
    this._clearRetry();

    // Every attempt gets its own generation, so a handler that outlives its
    // attempt (removeAllListeners() swallows a throw) cannot act on stale events.
    const gen = ++this._connGen;

    // Generation alone is NOT enough for `close`. _closeConnection() below makes
    // the SDK emit a close asynchronously, by which point the new handlers are
    // already attached and carry the CURRENT generation — so that teardown close
    // reads as "the new connection just died" and schedules a reconnect, which
    // tears down and closes again. That is the loop that ran 567 times on
    // 2026-08-28. So the first pre-connect close of each attempt is treated as
    // that echo and swallowed; anything after it is a real disconnect.
    let opened = false;
    let teardownEchoSeen = false;

    // Remove stale listeners before re-attaching (prevents duplicate handlers on reconnect)
    this._detachListeners();
    this._closeConnection();

    const connAccess = process.env.ACCESS_TOKEN;
    const token = `${process.env.APP_ID}:${connAccess}`;
    this._log(`📡 [SOCKET] Connecting... symbol: ${this._symbol}`);

    // NOTE: there is deliberately no "rebuild the SDK on a flap storm" step here
    // — rebuilding with the SAME token cannot fix a flap. The SDK keeps its token
    // in a closure, though, so a CHANGED token (re-login) can only be picked up
    // by a new instance: reusing the old one would keep presenting the dead
    // token forever (code -15). That is the one case we rebuild.
    if (this._skt && this._sktToken !== token) {
      this._log('🔑 [SOCKET] Access token changed — rebuilding SDK instance with the current token');
      this._resetSdk();
    }

    // Acquire SDK instance:
    // - First connect this session → create via `new`
    // - All reconnects → reuse the same instance (re-creating throws)
    if (!this._skt) {
      // The SDK singleton outlives stop() (which only drops OUR reference), so a
      // fresh session would otherwise get the PREVIOUS session's instance — and
      // its token — back from getInstance(). Retire it first.
      if (fyersDataSocket.instance) this._resetSdk();
      try {
        this._skt = guardSdkTimers(new fyersDataSocket(token, './logs', true));
        this._sktToken = token;
      } catch (err) {
        // SDK singleton already exists from a prior session in this process.
        this._log(`⚠️  [SOCKET] SDK singleton exists — using getInstance()`);
        try {
          this._skt = guardSdkTimers(fyersDataSocket.getInstance());
          this._sktToken = null;   // unknown — the next attempt rebuilds it
        } catch (e2) {
          this._log(`❌ [SOCKET] Cannot acquire SDK instance: ${e2.message}`);
          this._scheduleReconnect();
          return;
        }
      }
    }

    const skt = this._skt;

    // Every SDK call in here is third-party code reached from an EventEmitter
    // callback: a throw would be an uncaughtException, and app.js answers that by
    // exiting the process. Losing the subscription is recoverable — the watchdog
    // reconnects on spot silence. Killing the process mid-session is not.
    skt.on('connect', () => {
      try {
        if (gen !== this._connGen) return;  // superseded attempt
        if (this._stopped) { this._detachListeners(); this._closeConnection(); return; }
        opened = true;   // a close from here on is a real disconnect
        this._connectedAt = Date.now();
        this._lastTickAt  = Date.now();
        this._lastSpotTickAt = Date.now();
        this._lastDownAt  = null;
        // Re-assert EVERY subscribed index, not just the primary: a reconnect
        // resets the server-side subscription set, and a BANKNIFTY strategy
        // would otherwise silently lose its feed on the first drop.
        const spots = this._spotSymbols.size ? Array.from(this._spotSymbols) : [this._symbol];
        this._log(`✅ [SOCKET] Connected — subscribing ${spots.length} index(es): ${spots.join(", ")}`);
        skt.subscribe(spots);
        skt.mode(skt.FullMode);
        // Re-assert option subscriptions the previous connection carried — a
        // reconnect resets the server-side subscription set, and a strategy
        // holding a position would otherwise silently lose its price feed.
        if (this._extraSymbols.size) {
          const extras = Array.from(this._extraSymbols);
          if (this._sendSubscribe(extras)) {
            this._log(`📡 [SOCKET] Re-subscribed ${extras.length} option symbol(s) after reconnect`);
          }
        }
      } catch (e) {
        this._log(`🚨 [SOCKET] connect handler failed: ${e.message} — watchdog will retry`);
      }
    });

    skt.on('message', (msg) => {
      if (gen !== this._connGen) return;  // superseded attempt
      if (this._stopped) return;
      this._lastTickAt = Date.now();
      // Ticks flowing on a connection that has outlived the flap window is the
      // strongest possible "the feed is fine again" signal.
      if (this._flapping && this._connectedAt && Date.now() - this._connectedAt > FLAP_UPTIME_MS) {
        this._clearFlap();
      }
      // Real ticks arriving means auth is fine — clear any partial auth-fail count.
      if (this._authFailCount > 0) this._authFailCount = 0;
      const ticks = Array.isArray(msg) ? msg : [msg];
      // Capture the day's immutable Market Context Snapshot once (strategy-independent),
      // per message rather than per tick. Fire-and-forget with an async .catch so a
      // rejection can't escape to the global unhandledRejection handler; cheap
      // boolean guard, resolves at most once/day.
      try { _marketContext().maybeCapture().catch(() => {}); } catch (_) {}
      ticks.forEach(t => this._routeTick(t));
    });

    skt.on('error', (err) => {
      if (gen !== this._connGen) return;  // superseded attempt
      // A subscribe sent before the handshake completes (the supervisor adding
      // NIFTY BANK at 09:15, a parallel Start All) makes the SDK emit
      // {code:-99, type:"sub", "socket is disconnected"} — verified against
      // fyers-api-v3. The connection is not broken: the connect handler
      // re-subscribes every index. Reconnecting here tore down the socket that
      // was coming up, and left a stale error on the health banner.
      if (err && err.type === 'sub' && err.code === -99) {
        this._log(`📡 [SOCKET] Subscribe queued before connect — re-asserted on connect (${err.message || 'socket is disconnected'})`);
        return;
      }
      // A sub/unsub error that names one of our symbols (e.g. an expired or
      // invalid option contract) is about THAT symbol, not the connection.
      // Reconnecting would re-assert the same bad symbol and loop. Drop it.
      if (!(err && err.code === -15)) {
        const named = this._symbolsNamedIn(err);
        if (named.length) { this._dropRejectedSymbols(named, err); return; }
      }
      this._log(`❌ [SOCKET] Error: ${JSON.stringify(err)}`);
      // Track last error for /socket-health surface.
      try {
        this._lastErrorCode = err && err.code != null ? err.code : null;
        this._lastErrorMsg  = err && err.message ? String(err.message) : null;
      } catch (_) {}
      // Code -15 from Fyers WS is "Please provide valid token" — auth is dead, retrying
      // can't recover it. After AUTH_FAIL_LIMIT consecutive -15s, bail out: stop retries,
      // clear the bad token from disk + env so a stale token can't be picked up after a
      // restart, fire a Telegram alert, and surface broken-state on the health endpoint.
      if (err && err.code === -15) {
        // The token this attempt presented is not the current one — a re-login
        // landed mid-flight. Never clear the NEW token over the OLD one's
        // rejection; reconnect with the current token instead.
        if (process.env.ACCESS_TOKEN && process.env.ACCESS_TOKEN !== connAccess) {
          this._log('🔑 [SOCKET] -15 was for a superseded token — reconnecting with the current one (token NOT cleared)');
          setImmediate(() => { try { this.reauth(); } catch (e) { this._log(`🚨 [SOCKET] reauth failed: ${e.message}`); } });
          return;
        }
        this._authFailCount += 1;
        if (this._authFailCount >= AUTH_FAIL_LIMIT && !this._authFailed) {
          this._authFailed = true;
          this._authFailedToken = connAccess || null;
          this._clearRetry();
          this._log(`🛑 [SOCKET] Auth rejected ${this._authFailCount}× (code -15) — giving up. Token cleared. Re-login at /auth/login.`);
          try { clearFyersToken(); } catch (e) { this._log(`⚠️  [SOCKET] Token clear failed: ${e.message}`); }
          try { notifyAuthError({ broker: "Fyers", code: err.code, message: err.message || "Invalid token" }); } catch (_) {}
          return;
        }
      }
      if (!this._stopped) this._scheduleReconnect();
    });

    skt.on('close', () => {
      if (gen !== this._connGen) return;  // superseded attempt — not this connection dying
      // The close provoked by our own teardown, landing on handlers attached
      // after it was requested. Swallow it ONCE — it is an echo of the close we
      // asked for, not this attempt dying. Ignoring every pre-connect close
      // instead would strand a genuinely refused handshake with no reconnect
      // scheduled (the watchdog is market-hours only, so pre-market would sit
      // dead), which is why this is a one-shot and not a blanket `if (!opened)`.
      if (!opened && !teardownEchoSeen) { teardownEchoSeen = true; return; }
      this._log('🔴 [SOCKET] Disconnected unexpectedly');
      this._lastDownAt = Date.now();
      // Only reset retryCount if connection was stable for at least 10 seconds.
      // This prevents infinite 2s loops when the server immediately rejects.
      const uptime = this._connectedAt ? Date.now() - this._connectedAt : 0;
      if (uptime > FLAP_UPTIME_MS) {
        this._retryCount = 0;
        // A connection that lasted counts as recovery: end any flap storm.
        this._clearFlap();
      } else {
        // Connected, then dropped within seconds — a flap, not a recovery.
        this._noteFlap(uptime);
      }
      // NOTE: Do NOT set this._skt = null here — we need it for the reconnect.
      // Don't reconnect if auth has been declared dead — _scheduleReconnect would
      // no-op anyway, but skipping the call keeps the log clean.
      if (!this._stopped && !this._authFailed) this._scheduleReconnect();
    });

    // Treat a failed connect() exactly like the failed getInstance() above: back
    // off and retry, rather than letting it escape to whichever caller ran us
    // (start() from a route, the watchdog, or the retry timer).
    try {
      skt.connect();
    } catch (e) {
      this._log(`❌ [SOCKET] connect() threw: ${e.message}`);
      this._scheduleReconnect();
    }
  }

  /**
   * A connection came up and died inside FLAP_UPTIME_MS. Retries continue
   * regardless — this only decides when to make the failure VISIBLE, which the
   * old code never did: every cycle looked like a normal reconnect, so a feed
   * that never carried a single tick still reported healthy.
   */
  _noteFlap(uptimeMs) {
    // Outside market hours a connect-then-drop is Fyers closing an IDLE socket,
    // not a feed fault — the same behaviour _scheduleReconnect() already names
    // ("Fyers drops the idle socket seconds after accepting it"). That guard only
    // skips reconnecting when no strategy is attached, so an evening paper
    // session keeps the loop alive and every cycle counted as a flap: 5 of them
    // latch _flapping, and nothing outside market hours can ever clear it again.
    // Retries are untouched — this only decides what counts as a FAULT.
    if (!this._isMarketHours()) { this._afterHoursFlaps = (this._afterHoursFlaps || 0) + 1; return; }
    this._flapCount += 1;
    if (!this._flapSince) this._flapSince = Date.now();
    if (this._flapCount < FLAP_ALERT_AFTER) return;

    const first = !this._flapping;
    this._flapping = true;

    const due = first || (Date.now() - this._flapAlertedAt) > FLAP_REALERT_MS;
    if (!due) return;
    this._flapAlertedAt = Date.now();

    const mins = Math.round((Date.now() - this._flapSince) / 60000);
    const detail = this._lastErrorMsg ? ` Last error: ${this._lastErrorMsg}` : "";
    this._log(`🚨 [SOCKET] Feed unstable — ${this._flapCount} drops within ${(uptimeMs / 1000).toFixed(1)}s of connecting. Strategies are receiving NO ticks. Still retrying.${detail}`);
    // Telegram is best-effort: a notification failure must never take the
    // trading session down with it.
    try {
      require('./notify').sendIfMaster(
        `🚨 Fyers feed unstable\n\n` +
        `Socket connected and dropped ${this._flapCount}× in a row` +
        (mins ? ` over ~${mins} min` : '') + `.\n` +
        `Strategies are getting NO live ticks.\n` +
        (this._lastErrorMsg ? `Last error: ${this._lastErrorMsg}\n` : '') +
        `\nThe bot keeps retrying — no session was stopped.\n` +
        `If this persists, re-login at /auth/login.`
      );
    } catch (e) {
      this._log(`⚠️  [SOCKET] Flap alert notify failed: ${e.message}`);
    }
  }

  /**
   * A connection proved stable — end the storm and re-arm the alert. `silent`
   * suppresses the announcement for stop(), which clears the same state without
   * anything having actually recovered.
   */
  _clearFlap(silent) {
    if (this._flapping && !silent) {
      this._log('✅ [SOCKET] Feed recovered — ticks flowing again.');
      try {
        require('./notify').sendIfMaster('✅ Fyers feed recovered — live ticks are flowing again.');
      } catch (_) {}
    }
    this._flapCount     = 0;
    this._flapping      = false;
    this._flapSince     = null;
    this._flapAlertedAt = 0;
  }

  _scheduleReconnect() {
    if (this._stopped) return;
    if (this._authFailed) return;  // hard-stop on permanent auth failure
    // One drop fires 'error' AND 'close'; each used to schedule (and bump the
    // backoff). Only the first per connection attempt counts.
    if (this._reconnectGen === this._connGen) return;
    this._reconnectGen = this._connGen;
    // Market closed and no strategy attached: there is nothing to reconnect FOR,
    // and Fyers drops the idle socket seconds after accepting it — so the loop
    // manufactures flaps all evening instead of recovering anything. This is the
    // same gate spotFeedSupervisor uses to decide it may release the feed, so a
    // live square-off running past the close (or a manual after-hours session)
    // still retries exactly as before. The supervisor stops a feed left sitting
    // here within seconds; if it is disabled, the watchdog reconnects at 09:15.
    if (!this._isMarketHours() && !sharedSocketState.isAnyActive() && !this._hasKeepAliveDemand()) {
      this._clearRetry();
      this._log('💤 [SOCKET] Market closed and no strategy attached — not reconnecting.');
      return;
    }
    this._clearRetry();
    const delay = Math.min(BASE_BACKOFF * Math.pow(2, this._retryCount), MAX_BACKOFF);
    this._retryCount++;
    this._log(`🔁 [SOCKET] Retry in ${(delay / 1000).toFixed(1)}s (attempt ${this._retryCount})`);
    // A throw from _connect() here is an uncaughtException (timer callback, no
    // caller to catch it) and app.js exits the process on those. The watchdog
    // already reconnects on spot silence, so swallowing and logging keeps the
    // session alive; crashing over one failed retry does not.
    this._retryTimer = setTimeout(() => {
      try { if (!this._stopped) this._connect(); }
      catch (e) { this._log(`🚨 [SOCKET] Reconnect attempt threw: ${e.message} — watchdog will retry`); }
    }, delay);
  }

  _clearRetry() {
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
  }

  _startWatchdog() {
    this._clearWatchdog();
    this._watchdog = setInterval(() => {
      try {
        if (this._stopped) { this._clearWatchdog(); return; }
        if (this._authFailed) {
          // Dead auth: only a NEW token (re-login) can recover — pick it up.
          if (this.authTokenChanged()) this.reauth();
          return;
        }
        if (!this._isMarketHours()) {
          // Outages end with the session, silently (no ticks to lose after close).
          if (this._staleSpots.size) this._staleSpots.clear();
          // The session is over but the feed is still ATTACHED (an overnight
          // paper session). A storm latched before the close has nothing left to
          // describe, and neither clear path can fire once the ticks stop — so
          // without this it survives to 09:15 and greets the new session with
          // yesterday's "over ~N min". Silent: a feed that idled out at the close
          // did not "recover". stop() does the same for a RELEASED feed.
          if (this._flapping) this._clearFlap(true);
          return;
        }
        // Per-index silence is checked BEFORE the retry gate: a feed stuck in
        // its backoff loop is exactly the silent feed this has to report.
        this._checkSpotStaleness();
        // A reconnect is already scheduled — the backoff owns recovery from here.
        // Barging in with our own _connect() is what let two reconnect loops run
        // against one socket and kept the feed down for a whole session.
        if (this._retryTimer) return;
        // SPOT silence, not "any traffic" silence: option ticks alone must never
        // convince this that the feed the strategies actually run on is alive.
        const silence = this._lastSpotTickAt ? Date.now() - this._lastSpotTickAt : Infinity;
        if (silence > HEARTBEAT_MS) {
          this._log(`⚠️  [SOCKET] Watchdog: no spot tick for ${Math.round(silence / 1000)}s — reconnecting`);
          this._lastTickAt     = Date.now();
          this._lastSpotTickAt = Date.now();
          // No _clearRetry() needed: we only get here with no timer pending,
          // and _connect() clears one anyway.
          this._connect();
        }
      } catch (err) {
        this._log(`🚨 [SOCKET] Watchdog error: ${err.message}`);
      }
    }, 5_000);
  }

  _clearWatchdog() {
    if (this._watchdog) { clearInterval(this._watchdog); this._watchdog = null; }
  }

  /**
   * True when auth was declared dead and process.env.ACCESS_TOKEN now holds a
   * DIFFERENT token (the user re-logged in).
   */
  authTokenChanged() {
    const cur = process.env.ACCESS_TOKEN;
    return !!cur && cur !== this._authFailedToken;
  }

  /**
   * Recover from a Fyers auth failure (code -15) after a re-login: clear the
   * sticky auth state, retire the SDK instance (it holds the old token in a
   * closure), and reconnect with the current process.env.ACCESS_TOKEN. The
   * connect handler re-subscribes every spot index and option contract.
   * On a stopped socket it only clears the auth state — the next start()
   * connects with the current token. Returns true when a reconnect was started.
   */
  reauth() {
    this._authFailed      = false;
    this._authFailCount   = 0;
    this._authFailedToken = null;
    this._lastErrorCode   = null;
    this._lastErrorMsg    = null;
    if (this._stopped) {
      this._log('🔑 [SOCKET] Auth state cleared — next start() uses the current token');
      return false;
    }
    if (!process.env.ACCESS_TOKEN) {
      this._log('⚠️  [SOCKET] reauth() with no ACCESS_TOKEN set — waiting for login');
      return false;
    }
    this._log('🔑 [SOCKET] Re-authenticating — reconnecting with the current token');
    this._retryCount = 0;
    this._clearRetry();
    this._detachListeners();
    this._resetSdk();
    this._lastDownAt = Date.now();
    this._connect();
    return true;
  }

  /**
   * Retire the SDK instance so the next _connect() builds a new one with the
   * current token. The SDK is a singleton (`new` throws while
   * fyersDataSocket.instance is set), so the static slot is cleared too. The
   * old instance's events are ignored via _connGen.
   */
  _resetSdk() {
    const old = this._skt || fyersDataSocket.instance || null;
    this._skt = null;
    this._sktToken = null;
    this._connectedAt = null;
    if (old) {
      try { old.close(); } catch (_) {}
      // The SDK starts a 1s interval per instance; a discarded one would leak.
      // Guarded instances hide their timers (see guardSdkTimers) — release the
      // real handles; an unguarded one still exposes them on the properties.
      try { releaseSdkTimers(old); } catch (_) {}
      try { if (old.secondcountertimer) clearInterval(old.secondcountertimer); } catch (_) {}
      try { if (old.interval) clearInterval(old.interval); } catch (_) {}
      try { if (old.autreconnecttimer) clearInterval(old.autreconnecttimer); } catch (_) {}
    }
    try { fyersDataSocket.instance = null; } catch (_) {}
  }

  /** Our subscribed/recent symbols that an SDK error object names. */
  _symbolsNamedIn(err) {
    if (!err) return [];
    let text;
    try { text = typeof err === 'string' ? err : JSON.stringify(err); } catch (_) { return []; }
    if (!text) return [];
    const cand = new Set([...this._extraSymbols, ...this._spotSymbols, ...this._tombstones.keys()]);
    if (this._symbol) cand.add(this._symbol);
    return Array.from(cand).filter(sym => sym && text.includes(sym));
  }

  /**
   * Non-fatal per-symbol sub/unsub error: log it, drop an option contract
   * (blocked from re-subscribe for REJECT_MS; optionFeed stays on REST), and
   * do NOT reconnect. Spot indices are only logged — they are re-asserted on
   * the next reconnect, and the stale-spot alert reports one that stays silent.
   */
  _dropRejectedSymbols(named, err) {
    const msg = (err && err.message) ? String(err.message) : JSON.stringify(err);
    for (const sym of named) {
      if (this._extraSymbols.has(sym)) {
        this._extraSymbols.delete(sym);
        this._tombstone([sym]);
        this._rejectedExtras.set(sym, Date.now() + REJECT_MS);
        this._log(`⚠️  [SOCKET] Server rejected option ${sym} (${msg}) — dropped, REST fallback; not reconnecting`);
      } else {
        this._log(`⚠️  [SOCKET] Subscription error for ${sym} (${msg}) — non-fatal, not reconnecting`);
      }
    }
  }

  /** IST trading day? Holiday cache is sync-only; unknown → assume trading. */
  _isTradingDayNow() {
    try { return !require('./nseHolidays').isNonTradingDaySync(new Date()); }
    catch (_) { return true; }
  }

  /**
   * Watchdog hook (market hours only): flag every subscribed index whose last
   * REAL tick (or its subscribe time / today's 09:15 open, whichever is later)
   * is older than SPOT_STALE_MS. Telegram once per outage; _onSpotRecovered
   * sends the all-clear.
   */
  _checkSpotStaleness() {
    if (!this._spotSymbols.size || !this._isTradingDayNow()) return;
    const now = Date.now();
    const istSec = Math.floor(now / 1000) + 19800;
    const openMs = ((Math.floor(istSec / 86400) * 86400) + 555 * 60 - 19800) * 1000;
    for (const sym of this._spotSymbols) {
      if (this._staleSpots.has(sym)) continue;
      const last = Math.max(this._lastTickBySpot.get(sym) || 0, this._spotSubscribedAt.get(sym) || 0, openMs);
      const silent = now - last;
      if (silent <= SPOT_STALE_MS) continue;
      this._staleSpots.set(sym, last);
      const others = Array.from(this._spotSymbols).filter(s => s !== sym && !this._staleSpots.has(s));
      this._log(`🚨 [SOCKET] No ${sym} tick for ${Math.round(silent / 1000)}s during market hours — feed is SILENT for it${others.length ? ` (still ticking: ${others.join(', ')})` : ''}`);
      try {
        require('./notify').sendIfMaster(
          `🚨 Fyers feed silent: ${sym}\n\n` +
          `No live tick for ${Math.round(silent / 1000)}s during market hours.\n` +
          (others.length ? `Other indices still ticking: ${others.join(', ')}\n` : '') +
          `Strategies on ${sym} are getting NO live ticks. Check /auth/socket-health; re-login if it persists.`
        );
      } catch (e) {
        this._log(`⚠️  [SOCKET] Stale-feed notify failed: ${e.message}`);
      }
    }
  }

  _onSpotRecovered(sym) {
    const since = this._staleSpots.get(sym);
    this._staleSpots.delete(sym);
    const mins = since ? Math.round((Date.now() - since) / 60000) : 0;
    this._log(`✅ [SOCKET] ${sym} ticks flowing again${mins ? ` after ~${mins} min` : ''}`);
    try { require('./notify').sendIfMaster(`✅ Fyers feed recovered: ${sym} ticks are flowing again${mins ? ` (silent ~${mins} min)` : ''}.`); } catch (_) {}
  }

  _isMarketHours() {
    // Fast IST: UTC+5:30 = +19800 seconds (avoids expensive toLocaleString/ICU)
    const istSec = Math.floor(Date.now() / 1000) + 19800;
    const total  = Math.floor(istSec / 60) % 1440;
    // 09:15–15:30, matching spotFeedSupervisor's OPEN_MIN/CLOSE_MIN. The close
    // was 15:20, which left the last ten minutes of every session unwatchdogged:
    // a feed dying at 15:21 was neither reconnected nor reported, and those are
    // exactly the ticks the closing candle is built from.
    return total >= 555 && total < 930;
  }
}

module.exports = new SocketManager();
// Exported for unit tests — the attribution rules live and die by this resolver.
module.exports.tickSymbol = tickSymbol;
module.exports.guardSdkTimers = guardSdkTimers;