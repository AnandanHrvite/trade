/**
 * chat.js — one shared chat room for the owner and friends
 * ─────────────────────────────────────────────────────────────────────────────
 * GET  /chat               → the page (or the "your name" form for a new friend)
 * GET  /chat/messages      → ?before=<id> older page | ?after=<id> gap fill
 * GET  /chat/stream        → SSE, one event per new message
 * POST /chat/send          → { text }
 * POST /chat/upload        → raw file bytes, name in X-File-Name (URI-encoded)
 *                        X-Play-Once: 1 (owner, audio) → each friend can hear it once
 * POST /chat/played        → { file, pos, done }: a friend's player reports back
 * POST /chat/delete        → { id }: the owner any message, a friend their own
 * GET  /chat/file/:id      → a shared file (audio is play-only for friends)
 * GET  /chat/friends       → owner only: names in use
 * POST /chat/friends/remove → owner only: { name } frees the name, signs it out
 * POST /chat/join          → lives in app.js: it re-issues the login cookie
 *
 * Who is asking: app.js's login gate sets req.chatFriend for a friend session
 * and refuses it every other route. No req.chatFriend = the owner.
 */

const express = require("express");
const fs      = require("fs");
const path    = require("path");
const router  = express.Router();
const access  = require("../utils/chatAccess");
const store   = require("../utils/chatStore");
const { resolveTheme } = require("../utils/theme");

const PAGE = fs.readFileSync(path.join(__dirname, "../public/chatPage.html"), "utf8");
const NAME = fs.readFileSync(path.join(__dirname, "../public/chatName.html"), "utf8");

const TEXT_MAX    = 4000;
const PAGE_SIZE   = 50;
const MAX_STREAMS = 60;

const me = (req) => (req.chatFriend
  ? { name: req.chatFriend.name, role: "friend" }
  : { name: access.ownerName(), role: "owner" });

const isAudio = (fileId) => /^audio\//.test(store.inlineType(fileId) || "");

/** Who played an audio file: every friend, with at = null for "not yet". Owner's eyes only. */
function playList(fileId) {
  const { by } = store.playsOf(fileId);
  const names = new Set([...access.friends().map(f => f.name), ...by.keys()]);
  return [...names].map(name => { const p = by.get(name); return { name, at: p ? p.at : null, done: !!(p && p.done) }; });
}

/** A message as this reader may see it. */
function viewFor(req, m) {
  if (m.type !== "file" || !m.file || !isAudio(m.file.id)) return m;
  if (!req.chatFriend) return { ...m, plays: playList(m.file.id) };
  if (!m.file.once) return m;
  const p = store.playsOf(m.file.id).by.get(req.chatFriend.name);
  // The id stays, so paging still works; nothing else about it does.
  return p && p.done ? { id: m.id, type: "heard" } : { ...m, pos: p ? p.pos : 0 };
}

const themed = (html) => html.replace("__THEME__", resolveTheme());

function namePage(error = "") {
  const safe = String(error).replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`);
  return themed(NAME).replace("__MAX__", access.NAME_MAX).replace("__ERROR__", () => safe);
}

router.use((req, res, next) => {
  if (!access.isOn()) {
    if (req.method === "GET" && req.path === "/") {
      const { errorPage } = require("../utils/sharedNav");
      return res.status(404).send(errorPage("Friends Chat is off", "Turn on Friends Chat in Settings.", "/settings", "Open Settings", "chat"));
    }
    return res.status(404).json({ success: false, error: "Chat is off." });
  }
  res.setHeader("Cache-Control", "no-store");
  // Code accepted but no name yet: nothing but the name form.
  if (req.chatFriend && !req.chatFriend.name) {
    if (req.method === "GET" && req.path === "/") return res.send(namePage());
    return res.status(403).json({ success: false, error: "Enter your name first." });
  }
  next();
});

router.get("/", (req, res) => {
  const boot = { me: me(req), maxBytes: store.FILE_MAX_BYTES, textMax: TEXT_MAX, audioExt: store.AUDIO_EXT };
  if (boot.me.role === "owner") {
    boot.drive = store.driveStatus();
    store.scheduleSync(5000);   // picks up a Drive account connected since the last message
  }
  const json = JSON.stringify(boot).replace(/</g, "\\u003c");
  res.send(themed(PAGE).replace("__BOOT__", () => json));
});

router.get("/messages", async (req, res, next) => {
  try {
    const reply = ({ messages, more }) => res.json({ success: true, messages: messages.map(m => viewFor(req, m)), more });
    const after = Number(req.query.after);
    if (req.query.after !== undefined && Number.isSafeInteger(after) && after >= 0) {
      return reply(await store.newer(after, 200));
    }
    const before = Number(req.query.before);
    const ok = req.query.before !== undefined && Number.isSafeInteger(before) && before > 0;
    reply(await store.older(ok ? before : Infinity, PAGE_SIZE));
  } catch (e) { next(e); }
});

// ── Live stream ─────────────────────────────────────────────────────────────
const _streams = new Set();   // { res, req }

function drop(s) { _streams.delete(s); try { s.res.end(); } catch (_) {} }

/** A friend's stream outlives the request that was checked, so check it again. */
function stillAllowed(s) {
  if (!access.isOn()) return false;
  return !s.req.chatFriend || !!(access.verify(s.req.chatFriend.token) || {}).name;
}

/** `chunk` is text, or a function giving each reader their own text ("" = nothing). */
function writeAll(chunk) {
  for (const s of [..._streams]) {
    // A stalled phone must not buffer without end; it reconnects and fills the gap.
    if (!stillAllowed(s) || s.res.writableLength > 256 * 1024) drop(s);
    else {
      const out = typeof chunk === "function" ? chunk(s.req) : chunk;
      if (out) s.res.write(out);
    }
  }
}

const event = (msg) => `data: ${JSON.stringify(msg)}\n\n`;
function broadcast(msg) { writeAll((req) => event(viewFor(req, msg))); }

/** Save a friend's play and show it on the owner's open screens. */
function notePlay(fileId, name, what) {
  if (!store.markPlayed(fileId, name, what)) return;
  const e = event({ type: "plays", file: fileId, plays: playList(fileId) });
  writeAll((req) => (req.chatFriend ? "" : e));
}

setInterval(() => writeAll(": ping\n\n"), 25_000).unref();

router.get("/stream", (req, res) => {
  if (_streams.size >= MAX_STREAMS) return res.status(503).json({ success: false, error: "Chat is full." });
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");   // no-transform keeps compression() from buffering
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  res.write(": hello\n\n");
  const s = { req, res };
  _streams.add(s);
  res.on("error", () => drop(s));
  req.on("close", () => _streams.delete(s));
});

// ── Writing ─────────────────────────────────────────────────────────────────
async function post(msg) {
  const row = await store.append(msg);
  broadcast(row);
  return row;
}

router.post("/send", async (req, res, next) => {
  try {
    const text = String((req.body && req.body.text) || "").replace(/\r\n?/g, "\n").trim();
    if (!text) return res.status(400).json({ success: false, error: "Type a message first." });
    if (text.length > TEXT_MAX) return res.status(413).json({ success: false, error: `Message is too long (${TEXT_MAX} letters is the limit).` });
    const who = me(req);
    res.json({ success: true, message: await post({ from: who.name, role: who.role, type: "text", text }) });
  } catch (e) { next(e); }
});

router.post("/upload", async (req, res, next) => {
  try {
    // Any other type may already have been consumed by the JSON / form parsers.
    if (!/^application\/octet-stream\b/i.test(req.headers["content-type"] || "")) {
      return res.status(415).json({ success: false, error: "Unsupported upload." });
    }
    let name = "";
    try { name = decodeURIComponent(req.headers["x-file-name"] || ""); } catch (_) {}
    const who = me(req);
    const up = await store.saveUpload(req, name);
    if (!up.ok) {
      res.setHeader("Connection", "close");   // the rest of the body is not going to be read
      return res.status(up.status).json({ success: false, error: up.error });
    }
    if (who.role === "owner" && up.file.kind === "audio" && req.headers["x-play-once"] === "1") {
      store.setPlayOnce(up.file.id);
      up.file.once = true;
    }
    const row = await post({ from: who.name, role: who.role, type: "file", file: up.file });
    res.json({ success: true, message: viewFor(req, row) });
  } catch (e) { next(e); }
});

router.post("/played", (req, res) => {
  const { file, pos, done } = req.body || {};
  const id = String(file || "");
  if (!store.filePath(id) || !isAudio(id)) return res.status(404).json({ success: false, error: "File not found." });
  const at = Number(pos);
  if (req.chatFriend) notePlay(id, req.chatFriend.name, { pos: at > 0 && at < 86400 ? Math.floor(at) : 0, done: done === true });
  res.json({ success: true });
});

router.post("/delete", async (req, res, next) => {
  try {
    const id = Number(req.body && req.body.id);
    if (!Number.isSafeInteger(id) || id <= 0 || id > 8e15) return res.status(400).json({ success: false, error: "Message not found." });
    const who = me(req);
    const result = await store.remove(id, (m) => m.type !== "system" && (who.role === "owner"
      || (m.role === "friend" && String(m.from).toLowerCase() === who.name.toLowerCase())));
    if (result === "refused") return res.status(403).json({ success: false, error: "You can delete only your own messages." });
    // "missing" = someone deleted it first; the screen should drop it all the same.
    if (result === "ok") broadcast({ type: "deleted", id });
    res.json({ success: true });
  } catch (e) { next(e); }
});

// Friends may play audio, not save it. A player asks as "audio"/"video"; these are
// a tab, a frame, or a save / script. Browsers that send no header are let through,
// so this stops ordinary saving, not someone recording or imitating the player.
const NOT_A_PLAYER = new Set(["document", "iframe", "frame", "embed", "object", "empty"]);

router.get("/file/:id", (req, res) => {
  const file = store.filePath(req.params.id);
  if (!file) return res.status(404).json({ success: false, error: "File not found." });
  const inline = store.inlineType(req.params.id);
  if (req.chatFriend && isAudio(req.params.id)) {
    if (req.query.dl || NOT_A_PLAYER.has(req.headers["sec-fetch-dest"])) {
      return res.status(403).json({ success: false, error: "This audio can only be played in the chat." });
    }
    const p = store.playsOf(req.params.id), mine = p.by.get(req.chatFriend.name);
    if (p.once && mine && mine.done) return res.status(403).json({ success: false, error: "You have already played this." });
    if (!mine && req.method === "GET") notePlay(req.params.id, req.chatFriend.name);   // the page loads audio only on Play
  }
  if (!inline || req.query.dl) res.attachment(String(req.query.name || req.params.id).slice(0, 200));
  // Set last — attachment() guesses a type from the name, and a friend's file
  // must never be served as a page or script of this app.
  res.setHeader("Content-Type", inline || "application/octet-stream");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.sendFile(path.basename(file), { root: path.dirname(file), cacheControl: false, headers: { "Cache-Control": "private, no-cache" } }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ success: false, error: "File not found." });
  });
});

// ── Names in use (owner only; the login gate refuses friends these paths too) ─
router.use("/friends", (req, res, next) => (req.chatFriend ? res.status(403).json({ success: false, error: "Not allowed." }) : next()));
router.get("/friends", (req, res) => res.json({ success: true, friends: access.friends() }));
router.post("/friends/remove", (req, res) => {
  access.release(String((req.body && req.body.name) || ""));
  for (const s of [..._streams]) if (!stillAllowed(s)) drop(s);   // out now, not at the next message
  res.json({ success: true, friends: access.friends() });
});

router.use((req, res) => res.status(404).json({ success: false, error: "Not found." }));

module.exports = router;
module.exports.namePage = namePage;
module.exports.announceJoin = (name) => post({ from: name, role: "friend", type: "system", text: `${name} joined the chat` });
