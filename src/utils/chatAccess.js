/**
 * chatAccess.js — the friends' chat login
 * ─────────────────────────────────────────────────────────────────────────────
 * A third password on the login page (CHAT_SECRET). It opens the chat page and
 * NOTHING else: `allows()` is a fixed allowlist applied inside app.js's login
 * gate, before any router can see the request.
 *
 * A friend's cookie is self-contained: chat.<name>.<signature>. The signature
 * key is derived from CHAT_SECRET only — never from LOGIN_SECRET, because a
 * friend holds the signed cookie and could otherwise test owner passwords
 * against it offline. Changing CHAT_SECRET signs every friend out.
 *
 * Settings: CHAT_ENABLED, CHAT_SECRET, CHAT_OWNER_NAME.
 */

const crypto = require("crypto");

const NAME_MAX = 30;

function chatSecret() { return String(process.env.CHAT_SECRET || ""); }
function ownerName()  { return cleanName(process.env.CHAT_OWNER_NAME) || "Admin"; }

/** Is the chat page switched on (the owner's side needs nothing more)? */
function isOn() { return String(process.env.CHAT_ENABLED || "false").toLowerCase() === "true"; }

/** Friends can sign in only behind a login gate, with a code no other login uses. */
function friendsCanLogin() {
  const s = chatSecret();
  return isOn() && s.length > 0 && !!process.env.LOGIN_SECRET
      && s !== process.env.LOGIN_SECRET
      && s !== String(process.env.DEMO_LOGIN_SECRET || "");
}

/** Trimmed display name, or "" when it is not usable. */
function cleanName(raw) {
  const n = String(raw || "").normalize("NFKC")
    .replace(/[\p{C}]/gu, "")          // control, bidi-override and zero-width characters
    .replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(n)) return "";
  return [...n].slice(0, NAME_MAX).join("").trim();
}

const _key = (n) => cleanName(n).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Would this name pass for the owner's? */
function isOwnerName(n) { return _key(n) === _key(ownerName()); }

function _sign(payload) {
  const key = crypto.createHash("sha256").update("chat:" + chatSecret()).digest();
  return crypto.createHmac("sha256", key).update(payload).digest("hex");
}

/** Cookie value. An empty name means "code accepted, name not given yet". */
function token(name = "") {
  const payload = Buffer.from(name, "utf8").toString("base64url");
  return `chat.${payload}.${_sign(payload)}`;
}

/** Cookie value → { name } for a valid friend session, else null. */
function verify(value) {
  if (!friendsCanLogin()) return null;
  const m = /^chat\.([A-Za-z0-9_-]*)\.([0-9a-f]{64})$/.exec(String(value || ""));
  if (!m) return null;
  if (!crypto.timingSafeEqual(Buffer.from(m[2], "hex"), Buffer.from(_sign(m[1]), "hex"))) return null;
  const name = Buffer.from(m[1], "base64url").toString("utf8");
  // A friend knows the code, so could sign a cookie by hand: re-check the name
  // here, not only on the form. Also covers the owner taking the name later.
  if (name && (cleanName(name) !== name || isOwnerName(name))) return { name: "" };
  return { name };
}

/** May a friend session make this request? Exact paths — everything else is refused. */
function allows(method, path) {
  const m = String(method).toUpperCase();
  if (m === "GET" || m === "HEAD") {
    return ["/chat", "/chat/messages", "/chat/stream"].includes(path)
        || /^\/chat\/file\/[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/.test(path);
  }
  return m === "POST" && ["/chat/join", "/chat/send", "/chat/upload", "/chat/delete"].includes(path);
}

module.exports = { isOn, friendsCanLogin, chatSecret, ownerName, cleanName, isOwnerName, token, verify, allows, NAME_MAX };
