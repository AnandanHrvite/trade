/**
 * chatAccess.js — the friends' chat login
 * ─────────────────────────────────────────────────────────────────────────────
 * A third password on the login page (CHAT_SECRET). It opens the chat page and
 * NOTHING else: `allows()` is a fixed allowlist applied inside app.js's login
 * gate, before any router can see the request.
 *
 * One name, one friend: the first browser to use a name keeps it. Each browser
 * gets a random id (cookie CHAT_ID_COOKIE, kept through logout so a friend can
 * come back), and names.json holds name → hash of that id. The owner can free a
 * name from the chat page, e.g. when a friend changes phone.
 *
 * A friend's cookie is chat.<name>.<browser id>.<signature>. The signature
 * key is derived from CHAT_SECRET only — never from LOGIN_SECRET, because a
 * friend holds the signed cookie and could otherwise test owner passwords
 * against it offline. Changing CHAT_SECRET signs every friend out.
 *
 * Settings: CHAT_ENABLED, CHAT_SECRET, CHAT_OWNER_NAME.
 */

const crypto = require("crypto");
const fs     = require("fs");
const os     = require("os");
const path   = require("path");

const NAMES_FILE     = path.join(os.homedir(), "trading-data", "chat", "names.json");
const NAMES_MAX      = 200;
const CHAT_ID_COOKIE = "__chat_id";
const ID_RE          = /^[0-9a-f]{32}$/;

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

const _key = (n) => cleanName(n).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");   // \p{M}: Tamil vowel signs tell names apart
/** Would this name pass for the owner's? */
function isOwnerName(n) { return _key(n) === _key(ownerName()); }

// ── Who owns which name ─────────────────────────────────────────────────────
let _names = null;   // Map: _key(name) → { name, id: sha256(browser id), at }
const _hash = (id) => crypto.createHash("sha256").update("chat-id:" + id).digest("hex");

function names() {
  if (!_names) {
    _names = new Map();
    try {
      for (const r of JSON.parse(fs.readFileSync(NAMES_FILE, "utf8"))) if (r && r.name && r.id) _names.set(_key(r.name), r);
    } catch (e) { if (e.code !== "ENOENT") console.warn(`[chat] names list unreadable, starting again: ${e.message}`); }
  }
  return _names;
}
function saveNames(map) {
  fs.mkdirSync(path.dirname(NAMES_FILE), { recursive: true });
  const tmp = `${NAMES_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
  fs.renameSync(tmp, NAMES_FILE);
  _names = map;   // only once it is safely on disk
}

const newId = () => crypto.randomBytes(16).toString("hex");
const isId  = (id) => ID_RE.test(String(id || ""));

/** Take a name for one browser. → { ok, name } (first spelling kept) or { ok:false, error }. */
function claim(rawName, id) {
  const name = cleanName(rawName);
  if (!name) return { ok: false, error: "Please enter your name." };
  const had = names().get(_key(name));
  if (isOwnerName(name) || (had && had.id !== _hash(id))) {
    return { ok: false, error: "That name is already used. Please use another. If it is yours, ask the owner to free it." };
  }
  if (had) return { ok: true, name: had.name };
  if (names().size >= NAMES_MAX) return { ok: false, error: "The chat is full. Ask the owner to remove someone." };
  saveNames(new Map(names()).set(_key(name), { name, id: _hash(id), at: Date.now() }));
  return { ok: true, name };
}

/** Free a name. Whoever was using it is asked for a name again. */
function release(name) {
  const map = new Map(names());
  if (!map.delete(_key(name))) return false;
  saveNames(map);
  return true;
}

const friends = () => [...names().values()].map(({ name, at }) => ({ name, at }));

function _sign(payload) {
  const key = crypto.createHash("sha256").update("chat:" + chatSecret()).digest();
  return crypto.createHmac("sha256", key).update(payload).digest("hex");
}

/** Cookie value. An empty name means "code accepted, name not given yet". */
function token(name = "", id = "") {
  const payload = `${Buffer.from(name, "utf8").toString("base64url")}.${id}`;
  return `chat.${payload}.${_sign(payload)}`;
}

/** Cookie value → { name } for a valid friend session, else null. */
function verify(value) {
  if (!friendsCanLogin()) return null;
  const m = /^chat\.(([A-Za-z0-9_-]*)\.([0-9a-f]{32})?)\.([0-9a-f]{64})$/.exec(String(value || ""));
  if (!m) return null;
  if (!crypto.timingSafeEqual(Buffer.from(m[4], "hex"), Buffer.from(_sign(m[1]), "hex"))) return null;
  const name = Buffer.from(m[2], "base64url").toString("utf8");
  // A friend knows the code, so could sign a cookie by hand: re-check the name
  // here, not only on the form. Also covers the owner taking or freeing it later.
  const had = name && m[3] && names().get(_key(name));
  if (!had || had.name !== name || had.id !== _hash(m[3]) || isOwnerName(name)) return { name: "" };
  return { name };
}

/** May a friend session make this request? Exact paths — everything else is refused. */
function allows(method, path) {
  const m = String(method).toUpperCase();
  if (m === "GET" || m === "HEAD") {
    return ["/chat", "/chat/messages", "/chat/stream"].includes(path)
        || /^\/chat\/file\/[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/.test(path);
  }
  return m === "POST" && ["/chat/join", "/chat/send", "/chat/upload", "/chat/delete", "/chat/played"].includes(path);
}

module.exports = { isOn, friendsCanLogin, chatSecret, ownerName, cleanName, isOwnerName, claim, release, friends, newId, isId, CHAT_ID_COOKIE, token, verify, allows, NAME_MAX };
