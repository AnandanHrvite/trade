require("dotenv").config();
const fs  = require("fs");
const path = require("path");

// ── HTTP deadline for every Fyers REST call ─────────────────────────────────
// The Fyers SDK builds its axios instance as axios.create({ httpsAgent }) with
// no `timeout`, and axios defaults to 0 = wait forever. A hung socket therefore
// wedges getQuotes / place_order indefinitely — which stalls the pre-entry
// spread guard (holding _entryPending, blocking ALL further entries) and the
// exit path's premium fetch. Setting the global default BEFORE the SDK is
// required makes its instance inherit the deadline; instances copy defaults at
// create() time, so this require order matters.
const FYERS_HTTP_TIMEOUT_MS = Math.max(
  1000,
  parseInt(process.env.FYERS_HTTP_TIMEOUT_MS || "6000", 10) || 6000
);
try {
  require("axios").defaults.timeout = FYERS_HTTP_TIMEOUT_MS;
} catch (_) { /* axios always ships with the SDK; never block startup on this */ }

const { fyersModel } = require("fyers-api-v3");

// Fyers SDK writes its own debug logs to ./logs/ — auto-create the directory
// so the SDK never throws "Failed to write to log file: ENOENT" on every tick.
const FYERS_LOG_DIR = path.resolve("./logs");
if (!fs.existsSync(FYERS_LOG_DIR)) {
  try { fs.mkdirSync(FYERS_LOG_DIR, { recursive: true }); } catch (_) {}
}

const fyers = new fyersModel({
  path: "./logs",
  enableLogging: false,   // Fyers SDK file-logging disabled — we have our own logging
});

// ── Request pacing (Fyers Standard plan: 5/sec, 50/min, 5,000/day) ─────────
// Going over the limit gets the whole app blocked by Fyers' Cloudflare (Error
// 1015) — REST and the websocket reconnect alike, which is how the 2026-10-16
// feed went silent for 2 minutes. Every data read waits its turn here so the
// bot never crosses the line. Orders are not delayed (or counted).
function _paceInt(raw, dflt, min, max) {
  const v = parseInt(raw || "", 10);
  return Number.isFinite(v) && v >= min && v <= max ? v : dflt;
}
const _pace = { stamps: [], chain: Promise.resolve(), day: null, count: 0, heldLogAt: 0, byCaller: {} };

// The day's count survives a restart (deploys land mid-session), so the daily
// pace below is measured against what Fyers has really seen today.
const _PACE_FILE = path.join(require("os").homedir(), "trading-data", ".fyers_req_count.json");
try {
  const saved = JSON.parse(fs.readFileSync(_PACE_FILE, "utf-8"));
  if (saved && saved.day === todayIST()) {
    _pace.day = saved.day; _pace.count = saved.count || 0;
    if (saved.byCaller && typeof saved.byCaller === "object") _pace.byCaller = saved.byCaller;
  }
} catch (_) { /* no file yet */ }
function _paceSave() {
  fs.writeFile(_PACE_FILE, JSON.stringify({ day: _pace.day, count: _pace.count, byCaller: _pace.byCaller }), () => {});
}
// Who spends the day's budget: "getHistory:itm20Scalp 310 · getQuotes:pa 120 …".
function _topCallers(n) {
  return Object.entries(_pace.byCaller).sort((a, b) => b[1] - a[1]).slice(0, n || 12)
    .map(([k, v]) => `${k} ${v}`).join(" · ");
}

// Daily pace: requests are spread from 09:00 IST to the close of the latest
// market a switched-ON strategy trades — 15:30 when only NSE/BSE strategies are
// on, 23:30 once any MCX strategy is on — so a busy afternoon cannot spend the
// evening's share, yet an NSE-only day can use its budget while NSE is open
// instead of saving half of it for an evening nothing trades in (on 2026-12-03
// that starved every strategy's candle refresh from 13:25 to the close). By any
// moment the day may have used a tenth of the budget up front plus its share of
// the time elapsed. An NSE-only day holds back _AFTER_CLOSE_RESERVE until 15:30
// for the after-close jobs (fill sync, reports).
const _DAY_OPEN_MIN = 540, _NSE_CLOSE_MIN = 930, _MCX_CLOSE_MIN = 1410;
const _AFTER_CLOSE_RESERVE = 200;
function _istMinNow() { return Math.floor((Date.now() / 1000 + 19800) / 60) % 1440; }
let _closeMemo = { at: 0, min: _MCX_CLOSE_MIN };
function _dayCloseMin() {
  const now = Date.now();
  if (now - _closeMemo.at < 60000) return _closeMemo.min;
  let min = _MCX_CLOSE_MIN;   // can't tell → the cautious full-day spread
  try {
    const pairs = require("./pairs"), markets = require("./markets");
    const mcxOn = pairs.all().some((p) => {
      try { return pairs.isEnabled(p) && markets.get(p.marketKey).exchange === "MCX"; } catch (_) { return false; }
    });
    min = mcxOn ? _MCX_CLOSE_MIN : _NSE_CLOSE_MIN;
  } catch (_) { /* keep the full-day spread */ }
  _closeMemo = { at: now, min };
  return min;
}
function _dailyWaitMs(perDay) {
  if (_pace.count >= perDay) return Infinity;
  const close = _dayCloseMin();
  const nowMin = _istMinNow();
  const reserve = close === _NSE_CLOSE_MIN ? Math.min(_AFTER_CLOSE_RESERVE, Math.floor(perDay / 10)) : 0;
  const budget = nowMin >= close ? perDay : perDay - reserve;
  if (_pace.count >= budget) return Math.max(1000, (close - nowMin) * 60000);   // the reserve opens at the close
  const burst = Math.floor(budget / 10);
  const span = close - _DAY_OPEN_MIN;
  const elapsed = Math.min(Math.max(nowMin - _DAY_OPEN_MIN, 0), span);
  if (_pace.count < burst + ((budget - burst) * elapsed) / span) return 0;
  const needMin = _DAY_OPEN_MIN + ((_pace.count + 1 - burst) / (budget - burst)) * span;
  return Math.max(1000, (needMin - nowMin) * 60000);
}
// A shared call (the quote hub's merged batch) is made from marketData, so the
// stack names marketData, not the strategies that asked. The hub names them here,
// just before the call; the next slot taken uses that name, then it is cleared.
let _nextCaller = null;
function _tagNextRequest(tag) { _nextCaller = tag || null; }
function _paceSlot(name, maxWaitMs, caller) {
  const queuedAt = Date.now();
  if (caller === undefined && _nextCaller) caller = _nextCaller;
  _nextCaller = null;
  // Taken now, while the caller's frames are still on the stack.
  if (caller === undefined) {
    try { caller = require("../services/logger").callerSrc(); } catch (_) { caller = null; }
  }
  const tag = `${name}:${caller || "untagged"}`;
  const turn = _pace.chain.then(async () => {
    for (;;) {
      const now = Date.now();
      const deadline = queuedAt + (maxWaitMs > 0 ? maxWaitMs : _paceInt(process.env.FYERS_QUEUE_MAX_WAIT_MS, 15000, 1000, 120000));
      while (_pace.stamps.length && now - _pace.stamps[0] >= 60000) _pace.stamps.shift();
      const perSec = _paceInt(process.env.FYERS_MAX_REQ_PER_SEC, 4, 1, 50);
      const perMin = _paceInt(process.env.FYERS_MAX_REQ_PER_MIN, 45, 1, 1000);
      // 4,200, not 4,800: the owner's Chrome extension uses the same Fyers
      // account (~750 option-chain calls a day), and the plan stops at 5,000.
      const perDay = _paceInt(process.env.FYERS_MAX_REQ_PER_DAY, 4200, 100, 1000000);
      const day = todayIST();
      if (_pace.day !== day) { _pace.day = day; _pace.count = 0; _pace.byCaller = {}; }
      const n = _pace.stamps.length;
      let waitMs = _dailyWaitMs(perDay);
      if (n >= perMin) waitMs = Math.max(waitMs, 60000 - (now - _pace.stamps[n - perMin]));
      else if (n >= perSec && now - _pace.stamps[n - perSec] < 1000) waitMs = Math.max(waitMs, 1000 - (now - _pace.stamps[n - perSec]));
      if (waitMs <= 0) {
        _pace.stamps.push(now);
        _pace.count++;
        _pace.byCaller[tag] = (_pace.byCaller[tag] || 0) + 1;
        if (_pace.count % 25 === 0) _paceSave();
        if (_pace.count === Math.floor(perDay * 0.85)) {
          console.warn(`⚠️ [Fyers] ${_pace.count} data requests used today — the Standard plan stops at 5,000`);
        }
        if (_pace.count % 500 === 0) console.log(`📊 [Fyers] ${_pace.count} requests today — top callers: ${_topCallers(12)}`);
        return;
      }
      if (waitMs >= 60000 && now - _pace.heldLogAt > 600000) {
        _pace.heldLogAt = now;
        console.warn(`⚠️ [Fyers] ${_pace.count}/${perDay} data requests used today — slowing requests down to keep some for the rest of the day`);
      }
      // A request that would wait this long would answer with an old price —
      // fail it now so the caller retries on its own next cycle.
      if (now + waitMs > deadline) {
        throw new Error(`${name} skipped — Fyers request limit reached, no free slot within ${Math.round((deadline - queuedAt) / 1000)}s`);
      }
      await new Promise((r) => setTimeout(r, waitMs + 5));
    }
  });
  _pace.chain = turn.catch(() => {});
  return turn;
}
// The raw options-chain request in instrument.js takes its slot via paceSlot below.
for (const name of ["getQuotes", "getHistory", "getMarketDepth", "getOptionChain"]) {
  const orig = fyers[name] && fyers[name].bind(fyers);
  if (!orig) continue;
  fyers[name] = async (...args) => { await _paceSlot(name); return orig(...args); };
}

fyers.setAppId(process.env.APP_ID);
fyers.setRedirectUrl(process.env.REDIRECT_URL);

// ── Token persistence ─────────────────────────────────────────────────────────
// Stored at ~/trading-data/ — outside project dir, survives git pull / redeploys.
const _HOME_FY = require("os").homedir();
const TOKEN_FILE = path.join(_HOME_FY, "trading-data", ".fyers_token");

function todayIST() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function saveToken(token) {
  try {
    const dir = path.dirname(TOKEN_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token, savedAt: Date.now(), savedDate: todayIST() }), "utf-8");
  } catch (err) {
    console.warn("⚠️  Could not save Fyers token to disk:", err.message);
  }
}

function loadToken() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return null;
    const { token, savedAt, savedDate } = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf-8"));

    // ── Guard 1: date-based check (primary) ──────────────────────────────────
    // Fyers tokens are issued per-day. If the saved date is not today (IST), the
    // token is stale regardless of its age in hours — delete and force fresh login.
    const today = todayIST();
    if (savedDate && savedDate !== today) {
      try { fs.unlinkSync(TOKEN_FILE); } catch (_) {}
      console.log("🕐 Fyers token from previous day — please login again.");
      return null;
    }

    // ── Guard 2: age fallback (secondary) — catches tokens saved before savedDate field ─
    const ageHours = (Date.now() - (savedAt || 0)) / (1000 * 60 * 60);
    if (ageHours > 20) {
      try { fs.unlinkSync(TOKEN_FILE); } catch (_) {}
      console.log("🕐 Fyers token expired (>20h old) — please login again.");
      return null;
    }

    return token;
  } catch (err) {
    console.warn(`⚠️ [Fyers] Token load failed: ${err.message}`);
    return null;
  }
}

/** Clear Fyers token from disk and env — called by EOD scheduler & logout */
function clearFyersToken() {
  try {
    if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
  } catch (_) {}
  delete process.env.ACCESS_TOKEN;
  console.log("🔴 [Fyers] Token cleared.");
}

const savedToken = loadToken();
if (savedToken) {
  fyers.setAccessToken(savedToken);
  process.env.ACCESS_TOKEN = savedToken;
  console.log("✅ [Fyers] Token restored from disk — no need to login again.");
}

const _originalSetToken = fyers.setAccessToken.bind(fyers);
fyers.setAccessToken = function(token) {
  _originalSetToken(token);
  process.env.ACCESS_TOKEN = token;
  saveToken(token);
};

fyers.clearToken = clearFyersToken; // expose on instance for convenience

module.exports = fyers;
module.exports.clearFyersToken = clearFyersToken;
// For a Fyers data request made outside the SDK: await paceSlot(name[, maxWaitMs])
// before sending. It throws when no slot frees up within the wait.
module.exports.paceSlot = _paceSlot;
// Name the caller(s) of the very next data request — see _tagNextRequest above.
module.exports.tagNextRequest = _tagNextRequest;
// Tests only.
module.exports._paceInternals = { dailyWaitMs: _dailyWaitMs, state: _pace, resetCloseMemo: () => { _closeMemo = { at: 0, min: _MCX_CLOSE_MIN }; } };
