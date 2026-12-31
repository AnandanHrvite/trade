/**
 * backupManager.js — Daily downloadable data snapshots
 * ─────────────────────────────────────────────────────────────────────────────
 * Goal: if the EC2 instance is ever lost, the user must not lose trading data.
 * This builds a self-contained .tar.gz of everything stateful and lets the user
 * download it from the Settings page. A global banner nags until the day's copy
 * has actually been downloaded.
 *
 * What's inside a snapshot (full, self-contained — one file fully restores):
 *   ~/trading-data/        (trades, positions, settings audit, day JSONLs)  → archive path "trading-data/…"
 *   <repo>/data/ticks/     (recorded tick feed for /replay)                 → archive path "data/ticks/…"
 *
 * Excluded (regenerated or disposable):
 *   trading-data/candle_cache    — disk cache (re-downloadable)
 *   (backtest_cache IS included: Fyers serves only ~1 year of intraday history,
 *    so older backtest months cannot be downloaded again once lost.)
 *   trading-data/.fyers_token    trading-data/.zerodha_token — daily OAuth tokens
 *   trading-data/.google_drive.json                          — Drive credentials
 *   trading-data/_backups        — the snapshot store itself (no self-nesting)
 *   trading-data/server_logs     — console-log archive (self-pruning, diagnostics only)
 *
 * Secrets (.env + certs/) are NOT in a snapshot and never will be — snapshots go
 * to Google Drive, and broker keys / the TLS private key must not be pushed
 * off-site. createSecretsBundle() serves them as a separate on-demand download
 * the user stores privately. Both halves are needed to rebuild a server.
 *
 * Restore (documented on the Settings card + README):
 *   tar xzf backup-YYYY-MM-DD.tar.gz -C ~      # trading-data/ → $HOME; data/ticks/ → repo's data/
 *   (move data/ticks into the repo if you unpacked elsewhere) then restart PM2.
 *
 * Env:
 * Only the latest snapshot is kept: generating a new one deletes all earlier
 * dated snapshots. (Hidden pre-restore safety snapshots are pruned by age.)
 *
 * Env:
 *   BACKUP_ENABLED       (default true)   master gate — scheduler + banner + routes
 *   BACKUP_HOUR_IST      (default 16)     hour (IST) the daily snapshot is cut, after market close
 *   BACKUP_RETAIN_DAYS   (default 14)     prune hidden pre-restore safety snapshots older than this
 *   BACKUP_TG_ENABLED    (default false)  Telegram heartbeat when a snapshot is ready
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs    = require("fs");
const path  = require("path");
const os    = require("os");
const { spawn } = require("child_process");

const HOME       = os.homedir();
const DATA_DIR   = path.join(HOME, "trading-data");          // archive entry: trading-data/…
const REPO_ROOT  = path.resolve(__dirname, "..", "..");      // src/utils → repo root
const TICKS_REL  = path.join("data", "ticks");               // archive entry: data/ticks/…
const TICKS_DIR  = path.join(REPO_ROOT, TICKS_REL);
const BACKUP_DIR = path.join(DATA_DIR, "_backups");
const STATE_FILE = path.join(BACKUP_DIR, ".backup-state.json");

const TAR_EXCLUDES = [
  "trading-data/candle_cache",
  "trading-data/_backups",
  "trading-data/.fyers_token",
  "trading-data/.zerodha_token",
  "trading-data/.google_drive.json",   // Drive client secret + refresh token — never ship it inside a backup
  "trading-data/brokers.json",         // broker API secrets — same rule; re-add brokers on the Brokers page after a restore
  "trading-data/login_attempts.json",  // login forensics (IPs, old typed passwords) — not trading state
  "trading-data/chat/files",           // shared chat files — chatStore already puts each one on Drive
  "trading-data/server_logs",          // console-log archive: diagnostics, self-pruning, would bloat the Drive push
];

function isEnabled() {
  return String(process.env.BACKUP_ENABLED || "true").toLowerCase() !== "false";
}
function tgEnabled() {
  return String(process.env.BACKUP_TG_ENABLED || "false").toLowerCase() === "true";
}
function retainDays() {
  const n = parseInt(process.env.BACKUP_RETAIN_DAYS || "14", 10);
  return Number.isFinite(n) && n > 0 ? n : 14;
}
function backupHourIST() {
  const n = parseInt(process.env.BACKUP_HOUR_IST || "16", 10);
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : 16;
}

/** YYYY-MM-DD in IST for the given (or current) date. */
function istDateStr(d = new Date()) {
  const ist = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const pad = (x) => String(x).padStart(2, "0");
  return `${ist.getFullYear()}-${pad(ist.getMonth() + 1)}-${pad(ist.getDate())}`;
}

function fileFor(dateStr) {
  return path.join(BACKUP_DIR, `backup-${dateStr}.tar.gz`);
}

function ensureDir() {
  try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch (_) {}
}

// ── State (download tracking) ────────────────────────────────────────────────
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {}; }
  catch (_) { return {}; }
}
function writeState(state) {
  ensureDir();
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch (_) {}
}
function markDownloaded(dateStr) {
  const state = readState();
  state[dateStr] = { ...(state[dateStr] || {}), downloaded: true, downloadedAt: new Date().toISOString() };
  writeState(state);
}
/**
 * Record that a snapshot reached Google Drive. An off-site copy is as safe as a
 * local one, so this stands the download nag down for that date — the banner and
 * the Settings row stop asking once the daily push (or a manual one) succeeded.
 */
function markDriveUploaded(dateStr, trigger) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return;
  const state = readState();
  state[dateStr] = {
    ...(state[dateStr] || {}),
    driveUploadedAt: new Date().toISOString(),
    driveTrigger: trigger || "manual",
  };
  writeState(state);
}
/** "…/backup-2026-08-07.tar.gz" → "2026-08-07" (null for the pre-restore files). */
function dateFromFile(file) {
  const m = String(file || "").match(/backup-(\d{4}-\d{2}-\d{2})\.tar\.gz$/);
  return m ? m[1] : null;
}

// ── Create a snapshot ─────────────────────────────────────────────────────────
/**
 * Build backup-<date>.tar.gz. Writes to a .tmp then renames so a download can
 * never read a half-written archive. Resolves { ok, file, sizeBytes, error }.
 */
function createSnapshot(dateStr = istDateStr(), opts = {}) {
  const recordState = opts.recordState !== false;
  return new Promise((resolve) => {
    if (!fs.existsSync(DATA_DIR)) {
      return resolve({ ok: false, error: `${DATA_DIR} does not exist` });
    }
    ensureDir();
    const out = fileFor(dateStr);
    const tmp = out + ".tmp";

    // GNU/BSD tar both honour repeated -C (applies to subsequent paths) and
    // --exclude (must precede the path it filters). data/ticks added only if present.
    const args = ["-czf", tmp];
    for (const ex of TAR_EXCLUDES) args.push(`--exclude=${ex}`);
    args.push("-C", HOME, "trading-data");
    if (fs.existsSync(TICKS_DIR)) args.push("-C", REPO_ROOT, TICKS_REL);

    const tar = spawn("tar", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    tar.stderr.on("data", (c) => { stderr += c.toString(); });
    tar.on("error", (err) => {
      try { fs.existsSync(tmp) && fs.unlinkSync(tmp); } catch (_) {}
      resolve({ ok: false, error: err.message });
    });
    tar.on("close", (code) => {
      // tar exit 1 = "some files differ / vanished mid-read" — non-fatal warning.
      if (code !== 0 && code !== 1) {
        try { fs.existsSync(tmp) && fs.unlinkSync(tmp); } catch (_) {}
        return resolve({ ok: false, error: `tar exited ${code}: ${stderr.trim().slice(0, 200)}` });
      }
      try {
        fs.renameSync(tmp, out);
        const sizeBytes = fs.statSync(out).size;
        if (recordState) {
          const state = readState();
          // A fresh snapshot is "not yet downloaded" — re-arms the nag banner.
          state[dateStr] = { createdAt: new Date().toISOString(), sizeBytes, downloaded: false };
          writeState(state);
          // Keep only the latest: a new snapshot replaces all earlier dated ones.
          deleteOtherDailySnapshots(dateStr);
        }
        resolve({ ok: true, file: out, sizeBytes });
      } catch (err) {
        resolve({ ok: false, error: err.message });
      }
    });
  });
}

// ── Secrets bundle (.env + certs) ─────────────────────────────────────────────
// Deliberately NOT part of createSnapshot: daily snapshots go to Google Drive,
// and broker keys / the TLS private key must never be pushed off-site by us.
// Built in memory and streamed straight to the caller — never written to disk,
// so there is no window in which a snapshot or the Drive uploader could pick it
// up. The payload is a few KB, so buffering costs nothing and lets a mid-tar
// failure return a clean JSON error instead of a truncated download.
const SECRET_ENTRIES  = [".env", "certs"];   // repo-root-relative
const SECRETS_MAX_BYTES = 8 * 1024 * 1024;   // sanity cap — a stray huge file must not eat the heap

/**
 * Build the .env + certs archive in memory.
 * Resolves { ok, buffer, entries } or { ok:false, error }.
 */
function createSecretsBundle() {
  return new Promise((resolve) => {
    const entries = SECRET_ENTRIES.filter(e => fs.existsSync(path.join(REPO_ROOT, e)));
    if (!entries.length) {
      return resolve({ ok: false, error: "Neither .env nor certs/ exists on this server" });
    }

    const tar = spawn("tar", ["-czf", "-", "-C", REPO_ROOT, ...entries], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks = [];
    let total = 0, stderr = "", aborted = false;

    tar.stdout.on("data", (c) => {
      total += c.length;
      if (total > SECRETS_MAX_BYTES) {
        if (aborted) return;
        aborted = true;
        chunks.length = 0;                       // drop what we have — it is unusable anyway
        try { tar.kill("SIGKILL"); } catch (_) {}
        return resolve({ ok: false, error: `Bundle exceeds ${SECRETS_MAX_BYTES / 1048576} MB — refusing` });
      }
      chunks.push(c);
    });
    tar.stderr.on("data", (c) => { stderr += c.toString(); });
    tar.on("error", (err) => {
      if (aborted) return;
      aborted = true;
      resolve({ ok: false, error: err.message });
    });
    tar.on("close", (code) => {
      if (aborted) return;
      aborted = true;
      // tar exit 1 = "file changed as we read it" — non-fatal, same as createSnapshot.
      if (code !== 0 && code !== 1) {
        return resolve({ ok: false, error: `tar exited ${code}: ${stderr.trim().slice(0, 200)}` });
      }
      const buffer = Buffer.concat(chunks);
      // A backup that is silently empty is worse than one that fails loudly — the
      // user would file it away believing their keys are safe. Require a real gzip.
      if (buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
        return resolve({ ok: false, error: `tar produced ${buffer.length} bytes, not a gzip archive` });
      }
      resolve({ ok: true, buffer, entries });
    });
  });
}

// ── Restore (from an uploaded archive) ────────────────────────────────────────
const RESTORE_PREFIXES = ["trading-data/", "data/ticks/"];

/** List entry names + a verbose dump for type checks. Resolves { names, verbose }. */
function inspectArchive(file) {
  return new Promise((resolve) => {
    const names = spawn("tar", ["tzf", file], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    names.stdout.on("data", (c) => { out += c.toString(); });
    names.on("error", () => resolve({ ok: false }));
    names.on("close", (code) => {
      if (code !== 0) return resolve({ ok: false });
      // Verbose pass for symlink/hardlink detection (best-effort).
      const v = spawn("tar", ["tzvf", file], { stdio: ["ignore", "pipe", "ignore"] });
      let vout = "";
      v.stdout.on("data", (c) => { vout += c.toString(); });
      v.on("error", () => resolve({ ok: true, names: out.split("\n").filter(Boolean), verbose: "" }));
      v.on("close", () => resolve({ ok: true, names: out.split("\n").filter(Boolean), verbose: vout }));
    });
  });
}

/** True if an archive entry name is safe to restore (no traversal, allowed dir). */
function isSafeEntry(name) {
  if (!name || name.startsWith("/")) return false;          // no absolute paths
  if (name.split("/").some((seg) => seg === "..")) return false; // no traversal
  if (name === "trading-data/" || name === "data/ticks/") return true;
  return RESTORE_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Restore from an already-uploaded .tar.gz at `file`.
 *  1. Validate every entry is inside trading-data/ or data/ticks/ (no traversal/symlinks).
 *  2. Snapshot current data first (pre-restore safety net) so a bad restore is reversible.
 *  3. Selectively extract each known dir to its target (-C). Members outside the
 *     two allowed names are never extracted, even if present in the archive.
 * Resolves { ok, restored:[...], preRestore, error }.
 */
async function restoreFromFile(file) {
  if (!fs.existsSync(file)) return { ok: false, error: "uploaded file not found" };

  const info = await inspectArchive(file);
  if (!info.ok) return { ok: false, error: "not a valid .tar.gz archive" };
  if (!info.names.length) return { ok: false, error: "archive is empty" };

  const bad = info.names.find((n) => !isSafeEntry(n));
  if (bad) return { ok: false, error: `unsafe archive entry: ${bad}` };
  // Reject symlink (l) / hardlink (h) entries — our backups never contain them.
  if (info.verbose && /^[lh]/m.test(info.verbose)) {
    return { ok: false, error: "archive contains link entries (refused)" };
  }

  const hasTrading = info.names.some((n) => n.startsWith("trading-data/"));
  const hasTicks   = info.names.some((n) => n.startsWith("data/ticks/"));
  if (!hasTrading && !hasTicks) return { ok: false, error: "archive has no trading-data or data/ticks" };

  // Pre-restore safety snapshot of whatever is on disk right now.
  let preRestore = null;
  try {
    const stamp = istDateStr().replace(/-/g, "") + "-" + Date.now();
    const r = await createSnapshot(`prerestore-${stamp}`, { recordState: false });
    if (r.ok) preRestore = path.basename(r.file);
  } catch (_) {}

  const extract = (cwd, member) => new Promise((resolve) => {
    const p = spawn("tar", ["xzf", file, "-C", cwd, member], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => { err += c.toString(); });
    p.on("error", (e) => resolve({ ok: false, error: e.message }));
    p.on("close", (code) => resolve(code === 0 || code === 1 ? { ok: true } : { ok: false, error: err.trim().slice(0, 200) }));
  });

  const restored = [];
  if (hasTrading) {
    const r = await extract(HOME, "trading-data");
    if (!r.ok) return { ok: false, error: `trading-data restore failed: ${r.error}`, preRestore };
    restored.push("trading-data");
  }
  if (hasTicks) {
    const r = await extract(REPO_ROOT, "data/ticks");
    if (!r.ok) return { ok: false, error: `ticks restore failed: ${r.error}`, preRestore };
    restored.push("data/ticks");
  }
  return { ok: true, restored, preRestore };
}

// ── Listing / status ────────────────────────────────────────────────────────
function listBackups() {
  const state = readState();
  let names = [];
  try {
    names = fs.readdirSync(BACKUP_DIR).filter(n => /^backup-\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(n));
  } catch (_) { return []; }
  return names.map((n) => {
    const date = n.slice("backup-".length, -".tar.gz".length);
    let sizeBytes = 0, mtimeMs = 0;
    try { const st = fs.statSync(path.join(BACKUP_DIR, n)); sizeBytes = st.size; mtimeMs = st.mtimeMs; } catch (_) {}
    const s = state[date] || {};
    return {
      date, file: n, sizeBytes, mtimeMs,
      downloaded: !!s.downloaded, downloadedAt: s.downloadedAt || null,
      driveUploaded: !!s.driveUploadedAt, driveUploadedAt: s.driveUploadedAt || null,
      driveTrigger: s.driveTrigger || null,
    };
  }).sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** Delete a single dated snapshot + its state entry. */
function deleteBackup(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return { ok: false, error: "invalid date" };
  const f = fileFor(dateStr);
  if (!fs.existsSync(f)) return { ok: false, error: "snapshot not found" };
  try { fs.unlinkSync(f); } catch (e) { return { ok: false, error: e.message }; }
  const state = readState();
  if (state[dateStr]) { delete state[dateStr]; writeState(state); }
  return { ok: true };
}

function getBackupFile(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return null;
  const f = fileFor(dateStr);
  return fs.existsSync(f) ? f : null;
}

/** Compact status for the download-nag banner. */
function todayStatus() {
  const date = istDateStr();
  const exists = !!getBackupFile(date);
  const s = readState()[date] || {};
  // driveUploaded counts as "safe" too — the banner only nags while today's
  // snapshot has neither been downloaded nor pushed off-site.
  return { enabled: isEnabled(), date, exists, downloaded: !!s.downloaded, driveUploaded: !!s.driveUploadedAt };
}

// ── Prune ─────────────────────────────────────────────────────────────────────
/** Keep only the latest dated snapshot — delete every other backup-YYYY-MM-DD. */
function deleteOtherDailySnapshots(keepDate) {
  let deleted = 0, state = null;
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch (_) { return 0; }
  for (const n of names) {
    const m = n.match(/^backup-(\d{4}-\d{2}-\d{2})\.tar\.gz$/);
    if (!m || m[1] === keepDate) continue;
    try { fs.unlinkSync(path.join(BACKUP_DIR, n)); deleted++; } catch (_) {}
    state = state || readState();
    if (state[m[1]]) delete state[m[1]];
  }
  if (state) writeState(state);
  return deleted;
}

/** Prune the hidden pre-restore safety snapshots by age (dated snapshots are
 *  kept-latest-only via deleteOtherDailySnapshots, so they need no age prune). */
function pruneOld() {
  const cutoff = Date.now() - retainDays() * 24 * 3600 * 1000;
  let deleted = 0;
  try {
    for (const n of fs.readdirSync(BACKUP_DIR)) {
      if (!/^backup-prerestore-.*\.tar\.gz$/.test(n)) continue;
      const f = path.join(BACKUP_DIR, n);
      try { if (fs.statSync(f).mtimeMs < cutoff) { fs.unlinkSync(f); deleted++; } } catch (_) {}
    }
  } catch (_) {}
  return deleted;
}

// ── Scheduler ─────────────────────────────────────────────────────────────────
let _timer = null;

function msUntilNextRun() {
  const hour = backupHourIST();
  const now = new Date();
  const ist = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const target = new Date(ist);
  target.setHours(hour, 0, 0, 0);
  let delta = target.getTime() - ist.getTime();
  if (delta <= 0) delta += 24 * 3600 * 1000; // tomorrow
  return delta;
}

/**
 * Push a snapshot off-box to Google Drive — only if the user has connected an
 * account from Settings. Failures are recorded (and surfaced in the Settings
 * card) but never break the daily run: the local snapshot already exists.
 * Returns a short suffix for the Telegram heartbeat.
 */
async function pushToDrive(file, trigger) {
  try {
    const gdrive = require("./googleDrive");
    if (!gdrive.isConnected()) return "";
    const up = await gdrive.uploadFile(file, { trigger });
    if (up.ok) {
      const d = dateFromFile(file);
      if (d) markDriveUploaded(d, trigger);   // off-site copy exists → stop nagging
      return "\nGoogle Drive: ✅ uploaded";
    }
    return `\nGoogle Drive: ⚠️ upload failed — ${up.error}`;
  } catch (err) {
    // Nothing here may escape: runDaily awaits this from a setTimeout callback,
    // and a rejection there would skip scheduleNext() and kill the daily timer
    // for the rest of the process.
    console.warn(`[backup] Google Drive push errored: ${err.message}`);
    return `\nGoogle Drive: ⚠️ upload failed — ${err.message}`;
  }
}

/** Age (ms) of the newest dated snapshot on disk, or Infinity when there is none. */
function lastSnapshotAgeMs() {
  const newest = listBackups().reduce((mx, b) => Math.max(mx, b.mtimeMs || 0), 0);
  return newest > 0 ? Date.now() - newest : Infinity;
}

const DAY_MS = 24 * 3600 * 1000;
const NON_TRADING_MAX_AGE_MS = 7 * DAY_MS;   // weekly floor so settings/manual edits still get backed up
// Boot catch-up freshness: >24h so a 07:00 catch-up isn't repeated at the next 07:00 restart.
const BOOT_FRESH_MS = 30 * 3600 * 1000;

async function runDaily() {
  if (!isEnabled()) return;
  const date = istDateStr();
  // Nothing trades on a weekend / NSE holiday, so a full tar+gzip just burns CPU
  // credits. Skip unless the last snapshot is a week old (catches settings edits).
  // Wall-clock IST Date so the weekday/holiday check is right on a UTC box.
  try {
    const istNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const age = lastSnapshotAgeMs();
    if (age < NON_TRADING_MAX_AGE_MS && await require("./nseHolidays").isNonTradingDay(istNow)) {
      console.log(`[backup] daily snapshot skipped — ${date} is a non-trading day (last snapshot ${(age / 3600000).toFixed(1)}h old)`);
      return;
    }
  } catch (err) {
    console.warn(`[backup] non-trading-day check failed, backing up anyway: ${(err && err.message) || err}`);
  }
  const r = await createSnapshot(date);
  if (r.ok) {
    const mb = (r.sizeBytes / (1024 * 1024)).toFixed(2);
    console.log(`[backup] daily snapshot ready: backup-${date}.tar.gz (${mb} MB)`);
    const pruned = pruneOld();
    if (pruned > 0) console.log(`[backup] pruned ${pruned} snapshot(s) older than ${retainDays()}d`);
    const drive = await pushToDrive(r.file, "daily");
    if (tgEnabled()) {
      try {
        require("./notify").sendTelegram(`📦 Data backup ready for ${date} (${mb} MB). Download it from Settings → Backup & Restore.${drive}`);
      } catch (_) {}
    }
  } else {
    console.warn(`[backup] daily snapshot FAILED: ${r.error}`);
    if (tgEnabled()) {
      try { require("./notify").sendTelegram(`⚠️ Data backup FAILED for ${date}: ${r.error}`); } catch (_) {}
    }
  }
}

function scheduleNext() {
  if (_timer) clearTimeout(_timer);
  const wait = msUntilNextRun();
  _timer = setTimeout(async () => {
    // runDaily awaits the Drive upload, and googleDrive rejects on any network
    // fault. Unguarded, one dropped connection skipped scheduleNext() and no
    // further backup ran until the next restart — the data-loss window this
    // whole module exists to close. `finally`, not just `catch`, because a
    // rejection carrying no Error would make the catch body itself throw on
    // `.message` and skip the reschedule all over again.
    try { await runDaily(); }
    catch (err) { console.error(`[backup] daily run failed: ${(err && err.message) || err}`); }
    finally { scheduleNext(); }
  }, wait);
  if (_timer.unref) _timer.unref();
}

/** Start the scheduler and ensure today has a snapshot to grab right away. */
// No snapshot for today yet — cut one now so there's always a file to download.
// Runs at most once a day (a later restart finds the file and skips), so pushing
// it to Drive too can't turn restarts into repeat uploads. It's what covers a day
// the app was down at BACKUP_HOUR_IST.
function bootSnapshot(date) {
  createSnapshot(date).then(async (r) => {
    if (r.ok) {
      console.log(`[backup] boot snapshot ready: backup-${date}.tar.gz (${(r.sizeBytes / 1048576).toFixed(2)} MB)`);
      await pushToDrive(r.file, "boot");
    } else {
      console.warn(`[backup] boot snapshot failed: ${r.error}`);
    }
  // Fire-and-forget: pushToDrive rejects on any network fault, and with no
  // catch that surfaced as a boot-time "🚨 UNHANDLED REJECTION" telegram.
  }).catch((err) => console.warn(`[backup] boot snapshot failed: ${(err && err.message) || err}`));
}

function start() {
  if (!isEnabled()) {
    console.log("[backup] disabled (BACKUP_ENABLED=false)");
    return;
  }
  ensureDir();
  const date = istDateStr();
  if (!getBackupFile(date)) {
    // Defer the boot snapshot during market hours (09:00–15:30 IST). The archive
    // tars ~30 days of tick recordings (~150–300 MB) and gzips them — on a t3.micro
    // that pins a vCPU and burns burst credits exactly while the live feed is warming
    // back up after a restart. The scheduled daily run (and POST /backup/create)
    // still guarantee a file; we just don't cut one mid-session at boot.
    const nowIst = new Date().toLocaleString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const [h, m] = nowIst.split(":").map(Number);
    const istMin = (h % 24) * 60 + (m || 0);
    // The daily 07:00 restart used to cut a full snapshot here and then the
    // scheduled run cut the same thing again at BACKUP_HOUR_IST. Catch up at boot
    // only when the newest snapshot is over 30h old AND today's scheduled run
    // won't cover it — i.e. we're past the hour, or today is a non-trading day
    // (runDaily may skip those, so a missed Friday would otherwise wait till Monday).
    const ageMs = lastSnapshotAgeMs();
    if (ageMs < BOOT_FRESH_MS) {
      console.log(`[backup] boot snapshot skipped — last snapshot ${(ageMs / 3600000).toFixed(1)}h old`);
    } else if (istMin >= 540 && istMin <= 930) {
      console.log("[backup] boot snapshot deferred (market hours) — scheduled run will create it");
    } else if (istMin < backupHourIST() * 60) {
      const istNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      require("./nseHolidays").isNonTradingDay(istNow)
        .catch(() => true)   // unknown → treat as non-trading so we still catch up
        .then((nonTrading) => {
          if (nonTrading) bootSnapshot(date);
          else console.log(`[backup] boot snapshot skipped — before ${backupHourIST()}:00 IST, scheduled run will cover today`);
        });
    } else {
      bootSnapshot(date);
    }
  }
  scheduleNext();
  const hh = String(backupHourIST()).padStart(2, "0");
  console.log(`[backup] scheduler armed — daily snapshot at ${hh}:00 IST, retain ${retainDays()}d`);
}

module.exports = {
  start,
  createSnapshot,
  createSecretsBundle,
  restoreFromFile,
  deleteBackup,
  listBackups,
  getBackupFile,
  markDownloaded,
  markDriveUploaded,
  todayStatus,
  pruneOld,
  istDateStr,
  isEnabled,
  BACKUP_DIR,
};
