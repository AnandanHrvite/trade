/**
 * throttledLog.js — error logging for per-tick paths.
 *
 * A handler that throws on every tick writes a line per tick (several a second
 * per symbol), which rolls the 5,000-line /logs buffer (services/logger.js)
 * within minutes and evicts everything useful. throttledError() logs the first
 * error for a key at once, then at most one line per minute for that key,
 * reporting how many repeats were held back.
 */

const WINDOW_MS = 60000;
const MAX_KEYS = 500;
const _seen = new Map(); // key -> { at, suppressed }

function throttledError(key, msg) {
  const now = Date.now();
  const st = _seen.get(key);
  if (st && now - st.at < WINDOW_MS) { st.suppressed++; return; }
  const extra = st && st.suppressed ? ` (+${st.suppressed} repeat(s) in the last minute)` : "";
  _seen.set(key, { at: now, suppressed: 0 });
  if (_seen.size > MAX_KEYS) _seen.clear();
  console.error(msg + extra);
}

module.exports = { throttledError };
