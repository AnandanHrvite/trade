/**
 * chatStore.js — friends-chat history on disk, copied to Google Drive
 * ─────────────────────────────────────────────────────────────────────────────
 *   ~/trading-data/chat/days/YYYY-MM-DD.jsonl   one message per line (IST day)
 *   ~/trading-data/chat/files/<hex>.<ext>       shared documents / audio
 *   ~/trading-data/chat/drive.json              what is already on Drive
 *   ~/trading-data/chat/plays.json              who played which audio, and "play once" marks
 *   ~/trading-data/chat/deleted.json            shared files still to be deleted on Drive
 *
 * Drive copy: uses the account connected in Settings → Backup & Restore. Each
 * day becomes a readable "chat-YYYY-MM-DD.txt" and every shared file is uploaded
 * next to it. The local copy is the working one; a Drive failure never affects
 * the chat and is retried.
 *
 * Nothing is cached in memory — the box's heap belongs to the trading engines.
 */

const fs     = require("fs");
const fsp    = fs.promises;
const path   = require("path");
const os     = require("os");
const crypto = require("crypto");
const gdrive = require("./googleDrive");

const DIR       = path.join(os.homedir(), "trading-data", "chat");
const DAYS_DIR  = path.join(DIR, "days");
const FILES_DIR = path.join(DIR, "files");
const STATE     = path.join(DIR, "drive.json");
const DELETED   = path.join(DIR, "deleted.json");
const PLAYS     = path.join(DIR, "plays.json");

const FILE_MAX_BYTES  = 25 * 1024 * 1024;
const TOTAL_MAX_BYTES = 1024 * 1024 * 1024;   // the box's small disk also holds the trade data
const SYNC_DELAY_MS   = 30_000;
const SYNC_RETRY_MS   = 10 * 60_000;

// Only these are ever shown inside the page. Everything else is download-only:
// a friend's .html/.svg opened on this origin would run with the owner's login.
const INLINE = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav",
  ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", weba: "audio/webm",
  flac: "audio/flac", m4b: "audio/mp4", aif: "audio/aiff", aiff: "audio/aiff", caf: "audio/x-caf", amr: "audio/amr", wma: "audio/x-ms-wma",
};

const FILE_RE = /^[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/;
const DAY_RE  = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

const istIso = (ms) => new Date(ms + 19800000).toISOString();
const istDay = (ms) => istIso(ms).slice(0, 10);
const extOf  = (name) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(name); return m ? m[1].toLowerCase() : ""; };
const inlineType = (file) => INLINE[extOf(file)] || null;

function ensureDirs() {
  fs.mkdirSync(DAYS_DIR,  { recursive: true });
  fs.mkdirSync(FILES_DIR, { recursive: true });
}

// ── Messages ────────────────────────────────────────────────────────────────
let _lastId = 0;
let _tail = Promise.resolve();   // appends run one at a time, so ids stay in file order

/** Append one message. Its id is its time in ms, bumped when two collide. */
function append(msg) {
  const run = _tail.then(async () => {
    ensureDirs();
    const id = Math.max(Date.now(), _lastId + 1);
    const row = { id, ...msg };
    await fsp.appendFile(path.join(DAYS_DIR, `${istDay(id)}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
    _lastId = id;
    scheduleSync(SYNC_DELAY_MS);
    return row;
  });
  _tail = run.catch(() => {});
  return run;
}

/**
 * Delete one message, and its shared file, here and (on the next sync) on Drive.
 * `mayDelete(msg)` decides. Resolves "ok" | "missing" | "refused".
 */
function remove(id, mayDelete) {
  const run = _tail.then(async () => {   // same queue as append: the day file is rewritten
    const file = path.join(DAYS_DIR, `${istDay(id)}.jsonl`);
    const day  = await readDay(istDay(id));
    const msg  = day.find(m => m.id === id);
    if (!msg) return "missing";
    if (!mayDelete(msg)) return "refused";
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, day.filter(m => m !== msg).map(m => JSON.stringify(m) + "\n").join(""), { mode: 0o600 });
    if (msg.type === "file" && msg.file && FILE_RE.test(msg.file.id)) {
      // Noted before anything is removed, so a restart cannot lose the Drive half.
      writeJson(DELETED, [...readDeleted(), msg.file.id]);
      await fsp.rename(tmp, file);
      await fsp.unlink(path.join(FILES_DIR, msg.file.id)).catch(() => {});
      const plays = readPlays();
      if (plays[msg.file.id]) { delete plays[msg.file.id]; writeJson(PLAYS, plays); }
    } else await fsp.rename(tmp, file);
    scheduleSync(SYNC_DELAY_MS);
    return "ok";
  });
  _tail = run.catch(() => {});
  return run;
}

async function listDays() {
  let names = [];
  try { names = await fsp.readdir(DAYS_DIR); } catch (_) {}
  return names.map(n => (DAY_RE.exec(n) || [])[1]).filter(Boolean).sort();
}

async function readDay(day) {
  let text = "";
  try { text = await fsp.readFile(path.join(DAYS_DIR, `${day}.jsonl`), "utf8"); } catch (_) { return []; }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { const m = JSON.parse(line); if (m && Number.isFinite(m.id)) out.push(m); } catch (_) {}   // line cut by a kill mid-write
  }
  return out;
}

/** The newest `limit` messages older than `before`, oldest first. */
async function older(before, limit) {
  let out = [];
  const lastDay = Number.isFinite(before) ? istDay(before) : "9999";
  for (const day of (await listDays()).reverse()) {
    if (day > lastDay) continue;
    out = (await readDay(day)).filter(m => m.id < before).concat(out);
    if (out.length > limit) break;
  }
  return { messages: out.slice(-limit), more: out.length > limit };
}

/** Up to `limit` messages newer than `after`, oldest first — fills a reconnect gap. */
async function newer(after, limit) {
  const out = [];
  const firstDay = istDay(after);
  for (const day of await listDays()) {
    if (day < firstDay) continue;
    out.push(...(await readDay(day)).filter(m => m.id > after));
    if (out.length > limit) break;
  }
  return { messages: out.slice(0, limit), more: out.length > limit };
}

// ── Files ───────────────────────────────────────────────────────────────────
let _reserved = 0;   // bytes of uploads still in flight

async function usedBytes() {
  let sum = 0;
  let names = [];
  try { names = await fsp.readdir(FILES_DIR); } catch (_) {}
  for (const n of names) {
    if (n.endsWith(".part")) continue;   // already counted in _reserved
    try { sum += (await fsp.stat(path.join(FILES_DIR, n))).size; } catch (_) {}
  }
  return sum;
}

/** Stream an upload to disk. Resolves { ok, file } or { ok:false, status, error }. */
async function saveUpload(req, rawName) {
  const size = Number(req.headers["content-length"]);
  if (!Number.isInteger(size) || size <= 0) return { ok: false, status: 400, error: "The file is empty." };
  if (size > FILE_MAX_BYTES) return { ok: false, status: 413, error: "The file is too big (25 MB is the limit)." };
  const name = String(rawName || "").normalize("NFC").replace(/[\p{C}\\/]/gu, "").trim().slice(-120) || "file";

  _reserved += size;
  try {
    if (await usedBytes() + _reserved > TOTAL_MAX_BYTES) {
      return { ok: false, status: 507, error: "Chat storage is full." };
    }
    ensureDirs();
    const ext  = extOf(name);
    const id   = crypto.randomBytes(16).toString("hex") + (ext ? `.${ext}` : "");
    const dest = path.join(FILES_DIR, id);
    const part = `${dest}.part`;
    try {
      // pipeline() also rejects when the sender disconnects halfway.
      await new Promise((resolve, reject) => {
        require("stream").pipeline(req, fs.createWriteStream(part, { mode: 0o600 }), (e) => (e ? reject(e) : resolve()));
      });
      if ((await fsp.stat(part)).size !== size) throw new Error("incomplete upload");
      await fsp.rename(part, dest);
    } catch (e) {
      await fsp.unlink(part).catch(() => {});
      console.warn(`[chat] upload failed: ${e.message}`);
      return { ok: false, status: 500, error: "Upload failed. Please try again." };
    }
    const mime = inlineType(id);
    return { ok: true, file: { id, name, size, kind: mime ? mime.split("/")[0] : "doc" } };
  } finally {
    _reserved -= size;
  }
}

/** Absolute path of a stored file, or null. */
function filePath(id) {
  if (!FILE_RE.test(String(id))) return null;
  const f = path.join(FILES_DIR, id);
  return fs.existsSync(f) ? f : null;
}

// ── Audio plays ─────────────────────────────────────────────────────────────
// { fileId: { once?: true, by: { name: { at, pos, done } } } }
// Every change is one synchronous read + write, so two players cannot lose each other's.
function readPlays() {
  try { return JSON.parse(fs.readFileSync(PLAYS, "utf8")) || {}; } catch (_) { return {}; }
}
function playsOf(fileId) {
  const p = readPlays()[fileId] || {};
  return { once: !!p.once, by: new Map(Object.entries(p.by || {})) };
}
function setPlayOnce(fileId) {
  const all = readPlays();
  all[fileId] = { once: true, by: {} };
  writeJson(PLAYS, all);
}
/** Note a play. `pos` (seconds) only moves forward and `done` never goes back. True when something visible changed. */
function markPlayed(fileId, name, { pos = 0, done = false } = {}) {
  const all = readPlays();
  const p   = all[fileId] || (all[fileId] = { by: {} });
  const by  = new Map(Object.entries(p.by || {}));
  const had = by.get(name);
  const now = { at: had ? had.at : Date.now(), pos: Math.max(had ? had.pos : 0, pos), done: done || !!(had && had.done) };
  if (had && had.pos === now.pos && had.done === now.done) return false;
  p.by = Object.fromEntries(by.set(name, now));
  writeJson(PLAYS, all);
  return !had || had.done !== now.done;
}

// ── Google Drive copy ───────────────────────────────────────────────────────
let _timer = null, _dueAt = 0, _syncing = false, _again = false;
const _status = { lastOkAt: null, error: null };

/** Run a sync in `ms`, unless one is already due sooner. */
function scheduleSync(ms) {
  const due = Date.now() + ms;
  if (_timer && _dueAt <= due) return;
  clearTimeout(_timer);
  _dueAt = due;
  _timer = setTimeout(() => { _timer = null; syncNow(); }, ms);
  if (_timer.unref) _timer.unref();
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, "utf8")) || {}; } catch (_) { return {}; }
}
function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const writeState = (s) => writeJson(STATE, s);
// An explicit list. "No longer on this disk" must never mean "delete on Drive":
// a restored backup has no shared files, and Drive is then the only copy.
function readDeleted() {
  try { const l = JSON.parse(fs.readFileSync(DELETED, "utf8")); return Array.isArray(l) ? l : []; } catch (_) { return []; }
}

/** One day as plain text a person can read in Drive. */
function dayText(day, rows) {
  const lines = rows.map(m => {
    const at = istIso(m.id).slice(11, 19);
    if (m.type === "system") return `[${at}] * ${m.text}`;
    if (m.type === "file")   return `[${at}] ${m.from}: [file] ${driveName(m)}`;
    return `[${at}] ${m.from}: ${String(m.text).replace(/\n/g, "\n    ")}`;
  });
  return `Chat - ${day} (IST)\n\n${lines.join("\n")}\n`;
}
// Dated, and with a bit of the id, so two "photo.jpg" stay apart in one folder.
function driveName(m) {
  const at = istIso(m.id);
  return `${at.slice(0, 10)}_${at.slice(11, 19).replace(/:/g, "-")}_${m.file.id.slice(0, 4)}_${m.file.name}`;
}

/** Upload whatever Drive does not have yet. Never throws. */
async function syncNow() {
  if (_syncing) { _again = true; return; }
  if (!gdrive.isConnected()) return;
  _syncing = true;
  const tmp = path.join(DIR, "drive-day.tmp");
  try {
    const days = await listDays();
    if (!days.length) return;
    const folderId = await gdrive.chatFolder();
    let st = readState();
    // Another account, or the folder was deleted: everything has to go up again.
    if (st.folderId !== folderId) st = { folderId };
    st.days = st.days || {}; st.files = st.files || {};

    for (const day of days) {
      // Size alone would miss a delete followed by a message of the same length.
      const stat = await fsp.stat(path.join(DAYS_DIR, `${day}.jsonl`));
      const stamp = `${stat.size}:${stat.mtimeMs}`;
      const had = st.days[day];
      if (had && had.stamp === stamp) continue;
      const rows = await readDay(day);
      for (const m of rows) {
        if (m.type !== "file" || !m.file || st.files[m.file.id]) continue;
        const local = filePath(m.file.id);
        if (!local) continue;
        st.files[m.file.id] = await gdrive.putChatFile({
          folderId, filePath: local, name: driveName(m), mime: inlineType(m.file.id) || "application/octet-stream",
        });
        writeState(st);
      }
      await fsp.writeFile(tmp, dayText(day, rows), { mode: 0o600 });
      const id = await gdrive.putChatFile({ folderId, filePath: tmp, name: `chat-${day}.txt`, mime: "text/plain", fileId: had && had.id });
      st.days[day] = { id, stamp };
      writeState(st);
    }
    // Last, so a file deleted while this run was uploading it is caught too.
    for (const fid of readDeleted()) {
      if (st.files[fid]) {
        await gdrive.deleteChatFile(st.files[fid]);
        delete st.files[fid];
        writeState(st);
      }
      writeJson(DELETED, readDeleted().filter(x => x !== fid));
    }
    _status.lastOkAt = Date.now();
    _status.error = null;
  } catch (e) {
    _status.error = e.message;
    console.warn(`[chat] Google Drive copy failed, will retry: ${e.message}`);
    scheduleSync(SYNC_RETRY_MS);
  } finally {
    await fsp.unlink(tmp).catch(() => {});
    _syncing = false;
    if (_again) { _again = false; scheduleSync(SYNC_DELAY_MS); }
  }
}

function driveStatus() {
  return { connected: gdrive.isConnected(), lastOkAt: _status.lastOkAt, error: _status.error };
}

module.exports = {
  append, remove, older, newer, saveUpload, filePath, inlineType,
  playsOf, setPlayOnce, markPlayed, AUDIO_EXT: Object.keys(INLINE).filter(e => INLINE[e].startsWith("audio/")),
  scheduleSync, syncNow, driveStatus, FILE_MAX_BYTES, DIR,
};
