#!/usr/bin/env node
/**
 * FRIENDS CHAT — the chat code opens the chat and nothing else
 *
 *   node tests/chat.regression.js
 *
 * Runs against a throwaway HOME, so no real chat, token or Drive file is touched.
 * Google Drive is faked at https.request; nothing leaves the machine.
 */

const fs   = require("fs");
const os   = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const assert = require("assert");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const { Writable } = require("stream");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "chat-test-"));
process.env.HOME = HOME;
Object.assign(process.env, {
  LOGIN_SECRET: "owner-pass", DEMO_LOGIN_SECRET: "demo-pass", CHAT_ENABLED: "true",
  CHAT_SECRET: "friend-code", CHAT_OWNER_NAME: "Boss",
});

const express = require("express");
const access  = require("../src/utils/chatAccess");
const store   = require("../src/utils/chatStore");
const chat    = require("../src/routes/chat");
const gdrive  = require("../src/utils/googleDrive");
const appSrc  = fs.readFileSync(path.join(__dirname, "../src/app.js"), "utf8");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.log(`  ❌ ${name}\n       ${e.stack}`); fail++; }
}
async function withEnv(env, fn) {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try { return await fn(); } finally { Object.assign(process.env, saved); }
}

// ── A small app with the same gate order as app.js ──────────────────────────
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const c = /(?:^|; )__trade_login=([^;]*)/.exec(req.headers.cookie || "");
  const f = c && access.verify(c[1]);
  if (f) req.chatFriend = { name: f.name, token: c[1] };
  next();
});
app.use("/chat", chat);

let port;
function call(method, url, { as, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (as) h.Cookie = `__trade_login=${as}`;
    if (body && !h["Content-Type"]) { body = JSON.stringify(body); h["Content-Type"] = "application/json"; }
    if (body) h["Content-Length"] = h["Content-Length"] || Buffer.byteLength(body);
    const r = http.request({ port, method, path: url, headers: h, agent: false }, (res) => {
      const parts = [];
      res.on("data", c => parts.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(parts);
        let json = null; try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    r.on("error", reject);
    r.end(body);
  });
}
const upload = (as, name, data) => call("POST", "/chat/upload", {
  as, body: Buffer.from(data), headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name) },
});

// ── Fake Google ─────────────────────────────────────────────────────────────
const drive = { files: {}, n: 0, down: false };
const realRequest = https.request;
https.request = (url, opts, cb) => {
  const u = new URL(url), chunks = [];
  const req = new Writable({ write(c, _e, done) { chunks.push(c); done(); } });
  req.setTimeout = () => req;
  req.on("finish", () => {
    const body = Buffer.concat(chunks);
    const reply = (status, json, headers = {}) => {
      const res = new EventEmitter(); res.statusCode = status; res.headers = headers; res.setEncoding = () => {};
      cb(res); res.emit("data", JSON.stringify(json)); res.emit("end");
    };
    if (drive.down) return reply(503, { error: "down" });
    const id = u.pathname.split("/files/")[1];
    if (u.pathname.startsWith("/session/")) {
      const f = drive.files[u.pathname.slice(9)];
      f.body = body.toString(); f.mime = opts.headers["Content-Type"]; f.puts = (f.puts || 0) + 1;
      return reply(200, { id: u.pathname.slice(9) });
    }
    if (id && !drive.files[id]) return reply(404, { error: "gone" });
    if (opts.method === "DELETE") { delete drive.files[id]; return reply(204, {}); }
    if (opts.method === "GET") return reply(200, { id, trashed: false });
    const meta = JSON.parse(body), key = id || `f${++drive.n}`;
    drive.files[key] = { ...drive.files[key], ...meta };
    if (u.pathname.startsWith("/upload/")) return reply(200, {}, { location: `https://x.test/session/${key}` });
    return reply(200, { id: key });
  });
  return req;
};

(async () => {
  const server = http.createServer(app).listen(0);
  await new Promise(r => server.once("listening", r));
  port = server.address().port;
  const signIn = (n, id = access.newId()) => { const c = access.claim(n, id); assert.ok(c.ok, c.error); return access.token(c.name, id); };
  const raviId = access.newId();
  const ravi = signIn("Ravi", raviId), mani = signIn("Mani");

  console.log("\nGROUP 1 — who may sign in");
  await check("off by default, and needs a login gate and its own code", async () => {
    assert.ok(access.friendsCanLogin());
    for (const env of [{ CHAT_ENABLED: "" }, { CHAT_SECRET: "" }, { LOGIN_SECRET: "" }, { CHAT_SECRET: "owner-pass" }, { CHAT_SECRET: "demo-pass" }]) {
      await withEnv(env, () => assert.ok(!access.friendsCanLogin(), JSON.stringify(env)));
    }
  });
  await check("a cookie carries the name and cannot be altered", () => {
    assert.deepStrictEqual(access.verify(signIn("ரவி K")), { name: "ரவி K" });
    const [a, , i, c] = ravi.split(".");
    assert.strictEqual(access.verify([a, Buffer.from("Mani").toString("base64url"), i, c].join(".")), null);
    for (const bad of ["", "chat..", undefined, crypto.createHash("sha256").update("owner-pass").digest("hex")]) assert.strictEqual(access.verify(bad), null);
  });
  await check("changing the code signs friends out", () => withEnv({ CHAT_SECRET: "other" }, () => assert.strictEqual(access.verify(ravi), null)));
  await check("a friend cannot pass as the owner, even with a hand-signed cookie", () => {
    for (const n of ["Boss", "boss ", "B.o.s.s", "BOSS\u200b"]) assert.ok(access.isOwnerName(n), n);
    assert.deepStrictEqual(access.verify(access.token("boss")), { name: "" });
  });
  await check("two friends cannot use one name", () => {
    const other = access.newId();
    for (const n of ["Ravi", "ravi", " RAVI. ", "R a v i"]) assert.ok(!access.claim(n, other).ok, n);
    assert.deepStrictEqual(access.claim("ravi", raviId), { ok: true, name: "Ravi" });   // same browser, after logout
    // A friend knows the code, so could sign any name by hand: still not theirs.
    assert.deepStrictEqual(access.verify(access.token("Ravi", other)), { name: "" });
    assert.deepStrictEqual(access.verify(access.token("Ravi")), { name: "" });
    assert.deepStrictEqual(access.verify(access.token("Nobody", other)), { name: "" });
    assert.ok(access.claim("ரவி", other).ok && access.claim("ரவு", access.newId()).ok, "different Tamil names were treated as one");
    assert.ok(!fs.readFileSync(path.join(store.DIR, "names.json"), "utf8").includes(raviId), "the browser id is stored in the clear");
  });
  await check("the owner can free a name; a friend cannot", async () => {
    const old = signIn("Kumar"), id = access.newId();
    assert.ok(!access.claim("Kumar", id).ok);
    assert.strictEqual((await call("GET", "/chat/friends", { as: ravi })).status, 403);
    assert.strictEqual((await call("POST", "/chat/friends/remove", { as: ravi, body: { name: "Kumar" } })).status, 403);
    assert.ok(!access.allows("GET", "/chat/friends") && !access.allows("POST", "/chat/friends/remove"));
    const left = (await call("POST", "/chat/friends/remove", { body: { name: "Kumar" } })).json.friends.map(f => f.name);
    assert.ok(!left.includes("Kumar") && left.includes("Ravi"));
    assert.deepStrictEqual(access.verify(old), { name: "" });
    assert.ok(access.claim("Kumar", id).ok);
    assert.deepStrictEqual(access.verify(old), { name: "" }, "the old phone got the name back");
  });
  await check("names are cleaned", () => {
    assert.strictEqual(access.cleanName("  Ravi \u202e  K\n"), "Ravi K");
    assert.strictEqual(access.cleanName(" !! "), "");
    assert.strictEqual(access.cleanName("x".repeat(99)).length, access.NAME_MAX);
  });

  console.log("\nGROUP 2 — a friend reaches the chat only");
  await check("every other path and method is refused", () => {
    for (const p of ["/", "/settings", "/settings/data", "/realtime", "/logs", "/chatx", "/CHAT", "/chat/", "/chat/../settings", "/chat/file/../../x", "/auth/status", "/backup/download", "/orb-paper/start", "/health"]) {
      assert.ok(!access.allows("GET", p), p); assert.ok(!access.allows("POST", p), p);
    }
    for (const m of ["DELETE", "PUT", "PATCH", "OPTIONS"]) assert.ok(!access.allows(m, "/chat"), m);
    assert.ok(access.allows("GET", "/chat") && access.allows("POST", "/chat/send") && !access.allows("POST", "/chat"));
  });
  await check("app.js applies that list in the login gate, before any router", () => {
    const gate = appSrc.indexOf("chatAccess.allows(req.method, req.path)");
    assert.ok(gate > 0 && gate < appSrc.indexOf('app.use("/auth"'));
    assert.ok(gate < appSrc.indexOf('return res.status(401).json({ success: false, error: "Not authenticated" })'));
  });
  await check("the chat code does not clear the lockout counter", () => {
    const at = appSrc.indexOf("chatAccess.chatSecret())");
    assert.ok(at > appSrc.indexOf("_safeEq(req.body.password, secret)"), "owner password must be checked first");
    assert.ok(!appSrc.slice(at, appSrc.indexOf("Failed attempt", at)).includes("delete _loginAttempts"));
  });
  await check("without a name only the name form is served", async () => {
    const t = access.token();
    const page = await call("GET", "/chat", { as: t });
    assert.ok(/Your name/.test(page.raw) && !/__CHAT/.test(page.raw));
    assert.strictEqual((await call("GET", "/chat/messages", { as: t })).status, 403);
    assert.strictEqual((await call("POST", "/chat/send", { as: t, body: { text: "x" } })).status, 403);
  });
  await check("the friend's page has no link into the app's Drive or settings data", async () => {
    const p = String((await call("GET", "/chat", { as: ravi })).raw);
    const boot = JSON.parse(/window\.__CHAT = (.*?);<\/script>/.exec(p)[1]);
    assert.deepStrictEqual(boot.me, { name: "Ravi", role: "friend" });
    assert.ok(!("drive" in boot));
  });
  await check("switching the chat off closes it", () => withEnv({ CHAT_ENABLED: "false" }, async () => {
    assert.strictEqual((await call("GET", "/chat/messages")).status, 404);
  }));

  console.log("\nGROUP 3 — messages and files");
  await check("messages arrive in order with the right sender, and live", async () => {
    const live = await new Promise((resolve, reject) => {
      const r = http.get({ port, path: "/chat/stream", headers: { Cookie: `__trade_login=${mani}` }, agent: false }, async (res) => {
        let buf = ""; res.on("data", c => { buf += c; if (/data: .*\n\n/.test(buf)) { r.destroy(); resolve(JSON.parse(/data: (.*)/.exec(buf)[1])); } });
        res.on("error", () => {});
        await call("POST", "/chat/send", { as: ravi, body: { text: " hi <b>\nthere ", from: "Boss", role: "owner" } });
      });
      r.on("error", reject);
    });
    assert.strictEqual(live.text, "hi <b>\nthere");
    assert.strictEqual(live.from, "Ravi"); assert.strictEqual(live.role, "friend");
    await call("POST", "/chat/send", { body: { text: "welcome" } });
    const all = (await call("GET", "/chat/messages", { as: mani })).json.messages;
    assert.deepStrictEqual(all.map(m => [m.from, m.role]), [["Ravi", "friend"], ["Boss", "owner"]]);
    assert.deepStrictEqual((await call("GET", `/chat/messages?after=${all[0].id}`, { as: mani })).json.messages.map(m => m.text), ["welcome"]);
  });
  await check("empty and oversized messages are refused", async () => {
    assert.strictEqual((await call("POST", "/chat/send", { as: ravi, body: { text: "  " } })).status, 400);
    assert.strictEqual((await call("POST", "/chat/send", { as: ravi, body: { text: "x".repeat(4001) } })).status, 413);
  });
  await check("audio plays in the page, with ranges (iPhone needs them)", async () => {
    const f = (await upload(ravi, "voice.m4a", "0123456789")).json.message.file;
    assert.strictEqual(f.kind, "audio");
    const r = await call("GET", `/chat/file/${f.id}`, { as: mani, headers: { Range: "bytes=2-4" } });
    assert.strictEqual(r.status, 206); assert.strictEqual(String(r.raw), "234");
    assert.strictEqual(r.headers["content-type"], "audio/mp4");
  });
  await check("friends can play audio but not save it; the owner can save and delete it", async () => {
    for (const n of ["song.MP3", "song.flac"]) {
      const m = (await call("POST", "/chat/upload", { body: Buffer.from("0123456789"), headers: { "Content-Type": "application/octet-stream", "X-File-Name": n } })).json.message;
      const url = `/chat/file/${m.file.id}`, dest = (d) => ({ as: mani, headers: { "Sec-Fetch-Dest": d } });
      assert.strictEqual(m.file.kind, "audio", n);
      assert.strictEqual((await call("GET", url, dest("audio"))).status, 200);
      assert.strictEqual((await call("GET", url, { as: mani })).status, 200, "a browser without the header cannot play");
      for (const d of ["document", "iframe", "empty"]) assert.strictEqual((await call("GET", url, dest(d))).status, 403, d);
      assert.strictEqual((await call("GET", `${url}?dl=1`, { as: mani })).status, 403);
      assert.ok(/^attachment/.test((await call("GET", `${url}?dl=1`)).headers["content-disposition"]));
      assert.strictEqual((await call("POST", "/chat/delete", { as: mani, body: { id: m.id } })).status, 403);
      assert.strictEqual((await call("POST", "/chat/delete", { body: { id: m.id } })).status, 200);
      assert.strictEqual((await call("GET", url, dest("audio"))).status, 404);
    }
    const f = (await upload(ravi, "notes.pdf", "x")).json.message.file;
    assert.strictEqual((await call("GET", `/chat/file/${f.id}?dl=1`, { as: mani })).status, 200, "documents still download");
  });
  await check("the owner sees who played an audio; friends do not", async () => {
    const m = (await call("POST", "/chat/upload", { body: Buffer.from("abc"), headers: { "Content-Type": "application/octet-stream", "X-File-Name": "talk.mp3" } })).json.message;
    const of = async (as) => (await call("GET", "/chat/messages", { as })).json.messages.find(x => x.id === m.id);
    const row = async (n) => (await of()).plays.find(p => p.name === n);
    assert.strictEqual((await row("Mani")).at, null);
    const live = await new Promise((resolve) => {
      const r = http.get({ port, path: "/chat/stream", agent: false }, async (res) => {
        let buf = ""; res.on("error", () => {});
        res.on("data", c => { buf += c; const x = /data: (.*)\n\n/.exec(buf); if (x) { r.destroy(); resolve(JSON.parse(x[1])); } });
        await call("GET", `/chat/file/${m.file.id}`, { as: mani });
      });
      r.on("error", () => {});
    });
    assert.strictEqual(live.type, "plays"); assert.ok(live.plays.find(p => p.name === "Mani").at);
    assert.strictEqual((await row("Mani")).done, false);
    await call("POST", "/chat/played", { as: mani, body: { file: m.file.id, done: true } });
    assert.strictEqual((await row("Mani")).done, true);
    assert.strictEqual((await row("Ravi")).at, null);
    assert.ok(!("plays" in (await of(ravi))));
    assert.strictEqual((await call("GET", `/chat/file/${m.file.id}`, { as: mani })).status, 200, "not play-once: can be heard again");
    assert.strictEqual((await call("POST", "/chat/played", { as: mani, body: { file: "../x", done: true } })).status, 404);
    assert.ok(access.allows("POST", "/chat/played") && appSrc.includes('"/chat/played"'));
  });
  await check("play-once audio goes away for a friend who finished it, and only for them", async () => {
    const send = (as) => call("POST", "/chat/upload", { as, body: Buffer.from("abc"), headers: { "Content-Type": "application/octet-stream", "X-File-Name": "once.mp3", "X-Play-Once": "1" } });
    const m = (await send()).json.message, url = `/chat/file/${m.file.id}`;
    const of = async (as) => (await call("GET", "/chat/messages", { as })).json.messages.find(x => x.id === m.id);
    assert.ok(m.file.once);
    assert.ok(!(await send(ravi)).json.message.file.once, "only the owner can choose play-once");
    assert.strictEqual((await call("GET", url, { as: mani })).status, 200);
    await call("POST", "/chat/played", { as: mani, body: { file: m.file.id, pos: 42.7 } });
    await call("POST", "/chat/played", { as: mani, body: { file: m.file.id, pos: 5 } });
    assert.strictEqual((await of(mani)).pos, 42, "stopping halfway must resume, not restart");
    assert.strictEqual((await call("GET", url, { as: mani })).status, 200);
    await call("POST", "/chat/played", { as: mani, body: { file: m.file.id, done: true } });
    assert.deepStrictEqual(await of(mani), { id: m.id, type: "heard" });
    assert.strictEqual((await call("GET", url, { as: mani })).status, 403);
    assert.strictEqual((await of(ravi)).file.name, "once.mp3");
    assert.strictEqual((await call("GET", url, { as: ravi })).status, 200);
    assert.strictEqual((await call("GET", url)).status, 200);
    await call("POST", "/chat/delete", { body: { id: m.id } });
    assert.ok(!fs.readFileSync(path.join(store.DIR, "plays.json"), "utf8").includes(m.file.id));
  });
  await check("html / svg uploads can only be downloaded, never opened as a page", async () => {
    for (const n of ["evil.html", "evil.svg", "பில்.pdf", "noext", "a.js"]) {
      const f = (await upload(ravi, n, "<script>1</script>")).json.message.file;
      assert.strictEqual(f.name, n);
      const r = await call("GET", `/chat/file/${f.id}?name=${encodeURIComponent(n)}`);
      assert.strictEqual(r.headers["content-type"], "application/octet-stream", n);
      assert.ok(/^attachment/.test(r.headers["content-disposition"]), n);
      assert.strictEqual(r.headers["x-content-type-options"], "nosniff");
      assert.ok(/sandbox/.test(r.headers["content-security-policy"]));
    }
  });
  await check("bad uploads are refused and leave nothing behind", async () => {
    assert.strictEqual((await upload(ravi, "a.txt", "")).status, 400);
    assert.strictEqual((await call("POST", "/chat/upload", { as: ravi, body: { a: 1 } })).status, 415);
    const big = await call("POST", "/chat/upload", { as: ravi, headers: { "Content-Type": "application/octet-stream", "Content-Length": 26 * 1024 * 1024 }, body: undefined }).catch(e => ({ status: 413, e }));
    assert.strictEqual(big.status, 413);
    await new Promise((resolve) => {     // sender disconnects halfway
      const r = http.request({ port, method: "POST", path: "/chat/upload", headers: { Cookie: `__trade_login=${ravi}`, "Content-Type": "application/octet-stream", "Content-Length": 1000 } });
      r.on("error", () => {}); r.write("half"); setTimeout(() => { r.destroy(); setTimeout(resolve, 150); }, 100);
    });
    assert.ok(!fs.readdirSync(path.join(store.DIR, "files")).some(n => n.endsWith(".part")));
  });
  await check("file ids cannot walk out of the folder", () => {
    for (const id of ["../drive.json", "..%2fdrive.json", "", "a".repeat(32) + "/x"]) assert.strictEqual(store.filePath(id), null);
  });
  await check("paging crosses days and survives a broken line", async () => {
    const DAY = 86400000, base = Date.now() - 3 * DAY;
    for (let d = 0; d < 2; d++) {
      const id = base + d * DAY, day = new Date(id + 19800000).toISOString().slice(0, 10);
      const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ id: id + i - 0, from: "Old", role: "friend", type: "text", text: `${d}-${i}` }));
      fs.writeFileSync(path.join(store.DIR, "days", `${day}.jsonl`), lines.join("\n") + '\n{"id":12');
    }
    const seen = []; let q = "", more = true;
    while (more) {
      const r = (await call("GET", `/chat/messages${q}`)).json;
      seen.unshift(...r.messages); more = r.more; q = `?before=${r.messages[0].id}`;
    }
    const ids = seen.map(m => m.id);
    assert.deepStrictEqual(ids, [...new Set(ids)].sort((a, b) => a - b));
    assert.strictEqual(seen.filter(m => m.from === "Old").length, 80);
    const fwd = await store.newer(0, 1000);
    assert.deepStrictEqual(fwd.messages.map(m => m.id), ids);
  });

  console.log("\nGROUP 4 — the Google Drive copy");
  const list = () => Object.values(drive.files);
  await check("nothing is sent while Drive is not connected", async () => {
    await store.syncNow(); assert.strictEqual(drive.n, 0);
  });
  fs.writeFileSync(path.join(HOME, "trading-data", ".google_drive.json"), JSON.stringify({
    clientId: "x", clientSecret: "y", refreshToken: "r", accessToken: "t", accessExpiresAt: Date.now() + 3600e3, folderId: "backups",
  }));
  await check("history and every file land in their own folder", async () => {
    await store.syncNow();
    assert.strictEqual(store.driveStatus().error, null);
    const folder = Object.keys(drive.files).find(k => drive.files[k].name === "Trading Bot Chat");
    assert.ok(folder && folder !== "backups", "chat files in the backup folder would be pruned with the archives");
    assert.ok(list().filter(f => f.body).every(f => f.parents[0] === folder));
    assert.strictEqual(list().filter(f => /^chat-.*\.txt$/.test(f.name)).length, 3);
    const today = list().find(f => /welcome/.test(f.body || ""));
    assert.ok(/Ravi: hi <b>\n {4}there/.test(today.body) && /Boss: welcome/.test(today.body) && /\[file\].*voice\.m4a/.test(today.body));
    assert.strictEqual(list().find(f => /voice\.m4a$/.test(f.name)).body, "0123456789");
  });
  await check("a second run uploads nothing; a new message updates the same day file", async () => {
    const puts = () => list().reduce((n, f) => n + (f.puts || 0), 0);
    const n = drive.n, p = puts();
    await store.syncNow();
    assert.strictEqual(puts(), p);
    await store.append({ from: "Ravi", role: "friend", type: "text", text: "later" });
    await store.syncNow();
    assert.strictEqual(drive.n, n, "a duplicate Drive file was created"); assert.strictEqual(puts(), p + 1);
  });
  await check("an outage is reported, changes nothing, and catches up", async () => {
    await store.append({ from: "Ravi", role: "friend", type: "text", text: "during outage" });
    const folder = JSON.parse(fs.readFileSync(path.join(HOME, "trading-data", ".google_drive.json"))).chatFolderId;
    drive.down = true; await store.syncNow();
    assert.ok(store.driveStatus().error);
    drive.down = false; await store.syncNow();
    assert.strictEqual(store.driveStatus().error, null);
    assert.ok(list().some(f => /during outage/.test(f.body || "")));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(HOME, "trading-data", ".google_drive.json"))).chatFolderId, folder);
  });
  await check("a deleted message and file go from the server, every screen and Drive", async () => {
    const m = (await upload(ravi, "photo.png", "PNGDATA")).json.message;
    const t = (await call("POST", "/chat/send", { as: ravi, body: { text: "secret-1" } })).json.message;
    await store.syncNow();
    assert.ok(list().some(f => /photo\.png$/.test(f.name)) && list().some(f => /secret-1/.test(f.body || "")));
    const del = (as, id) => call("POST", "/chat/delete", { as, body: { id } });
    assert.strictEqual((await del(mani, m.id)).status, 403, "a friend deleted someone else's file");
    assert.ok(store.filePath(m.file.id));
    const live = await new Promise((resolve) => {
      const r = http.get({ port, path: "/chat/stream", headers: { Cookie: `__trade_login=${mani}` }, agent: false }, async (res) => {
        let buf = ""; res.on("error", () => {});
        res.on("data", c => { buf += c; const x = /data: (.*)\n\n/.exec(buf); if (x) { r.destroy(); resolve(JSON.parse(x[1])); } });
        assert.strictEqual((await del(ravi, m.id)).status, 200);
      });
      r.on("error", () => {});
    });
    assert.deepStrictEqual(live, { type: "deleted", id: m.id });
    assert.strictEqual((await del(null, t.id)).status, 200, "the owner can delete any message");
    assert.strictEqual((await del(ravi, t.id)).status, 200, "already deleted is not an error");
    for (const bad of [0, -1, "x", 9e15]) assert.strictEqual((await del(null, bad)).status, 400);
    assert.strictEqual((await call("GET", `/chat/file/${m.file.id}`)).status, 404);
    // Same length as the deleted one: a size check alone would leave Drive stale.
    await call("POST", "/chat/send", { as: ravi, body: { text: "secret-2" } });
    drive.down = true; await store.syncNow(); drive.down = false;   // an outage must not lose the delete
    await store.syncNow();
    assert.strictEqual(store.driveStatus().error, null);
    assert.ok(!list().some(f => /photo\.png$/.test(f.name)), "the file is still on Drive");
    assert.ok(!list().some(f => /secret-1|photo\.png/.test(f.body || "")), "the text is still on Drive");
    assert.ok(list().some(f => /secret-2/.test(f.body || "")));
  });
  await check("files missing from this disk are never deleted from Drive", async () => {
    const m = (await upload(ravi, "keep.pdf", "KEEP")).json.message;
    await store.syncNow();
    fs.unlinkSync(store.filePath(m.file.id));   // as after restoring a backup
    await store.append({ from: "Ravi", role: "friend", type: "text", text: "after restore" });
    await store.syncNow();
    assert.ok(list().some(f => /keep\.pdf$/.test(f.name)));
  });
  await check("a deleted Drive folder is rebuilt in full", async () => {
    drive.files = {};
    await store.syncNow();
    assert.strictEqual(list().filter(f => /^chat-.*\.txt$/.test(f.name)).length, 3);
    assert.ok(list().some(f => /voice\.m4a$/.test(f.name)));
  });
  await check("the daily archive does not carry the shared files a second time", () => {
    assert.ok(fs.readFileSync(path.join(__dirname, "../src/utils/backupManager.js"), "utf8").includes('"trading-data/chat/files"'));
  });

  https.request = realRequest;
  server.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"} — ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();
