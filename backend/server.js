// Shop Manager backend. No packages to install: only Node.js (version 18 or newer).
//
//   node server.js
//   then open http://localhost:3000
//
// Data is saved in the "data" folder next to this file (db.json + photos/).
// Back that folder up, or use "Download backup" in the manager.

"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data");
const PHOTO_DIR = path.join(DATA_DIR, "photos");
const DB_FILE = path.join(DATA_DIR, "db.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const SESSION_MS = 12 * 60 * 60 * 1000; // stay logged in for 12 hours
const MAX_BODY = 12 * 1024 * 1024;

fs.mkdirSync(PHOTO_DIR, { recursive: true });

/* ---------------- storage ---------------- */
const EMPTY_STATE = { items: [], sales: [], purchases: [], settings: { shopName: "", low: 3 } };
let db;

function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (e) {
    db = null;
  }
  if (!db || typeof db !== "object") db = {};
  if (!db.secret) db.secret = crypto.randomBytes(32).toString("hex");
  if (!db.state) db.state = JSON.parse(JSON.stringify(EMPTY_STATE));
  if (typeof db.rev !== "number") db.rev = 0;
  saveDb();
}

// Write to a temp file then rename, so a crash never leaves a half-written file.
function writeAtomic(file, text) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function saveDb() { writeAtomic(DB_FILE, JSON.stringify(db)); }

/* ---------------- passwords and sessions ---------------- */
function hashPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 64).toString("hex");
}
function setPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  db.password = { salt: salt, hash: hashPassword(password, salt) };
  db.secret = crypto.randomBytes(32).toString("hex"); // logs out every old session
  saveDb();
}
function checkPassword(password) {
  if (!db.password) return false;
  const a = Buffer.from(hashPassword(String(password), db.password.salt), "hex");
  const b = Buffer.from(db.password.hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function sign(text) {
  return crypto.createHmac("sha256", db.secret).update(text).digest("hex");
}
function makeToken() {
  const exp = String(Date.now() + SESSION_MS);
  return exp + "." + sign(exp);
}
function validToken(token) {
  if (!token) return false;
  const i = token.indexOf(".");
  if (i < 1) return false;
  const exp = token.slice(0, i), sig = token.slice(i + 1);
  const good = sign(exp);
  if (sig.length !== good.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  return Number(exp) > Date.now();
}
function getCookie(req, name) {
  const h = req.headers.cookie || "";
  const parts = h.split(";");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (p.slice(0, name.length + 1) === name + "=") return decodeURIComponent(p.slice(name.length + 1));
  }
  return "";
}
function isLoggedIn(req) { return validToken(getCookie(req, "shop_session")); }

function sessionCookie(req, token, maxAgeSec) {
  const secure = req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted ? "; Secure" : "";
  return "shop_session=" + encodeURIComponent(token) + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + maxAgeSec + secure;
}

// Slow down password guessing: 5 wrong tries from one address = 30 second wait.
const fails = new Map();
function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
}
function waitSeconds(ip) {
  const f = fails.get(ip);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
}
function noteFail(ip) {
  const f = fails.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count % 5 === 0) f.until = Date.now() + 30000;
  fails.set(ip, f);
}

/* ---------------- helpers ---------------- */
function send(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  }, headers || {}));
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on("data", function (c) {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("too_big")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", function () {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch (e) { reject(new Error("bad_json")); }
    });
    req.on("error", reject);
  });
}

function cleanState(s) {
  if (!s || typeof s !== "object") return null;
  if (!Array.isArray(s.items) || !Array.isArray(s.sales) || !Array.isArray(s.purchases)) return null;
  const st = s.settings && typeof s.settings === "object" ? s.settings : {};
  return {
    items: s.items,
    sales: s.sales,
    purchases: s.purchases,
    settings: {
      shopName: String(st.shopName || "").slice(0, 60),
      low: Math.max(1, Math.floor(Number(st.low)) || 3)
    }
  };
}

function photoFile(id) {
  if (!/^[a-z0-9]{1,40}$/i.test(id)) return null; // blocks ../ tricks
  return path.join(PHOTO_DIR, id + ".txt");
}

/* ---------------- API ---------------- */
async function api(req, res, url) {
  const route = req.method + " " + url.pathname;

  // Who am I? Tells the page whether to show "create password", "log in" or the app.
  if (route === "GET /api/me") {
    return send(res, 200, { setup: !db.password, loggedIn: !!db.password && isLoggedIn(req) });
  }

  if (route === "POST /api/setup") {
    if (db.password) return send(res, 403, { error: "already_set" });
    const b = await readBody(req);
    const pw = String(b.password || "");
    if (pw.length < 6) return send(res, 400, { error: "short" });
    setPassword(pw);
    return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, makeToken(), SESSION_MS / 1000) });
  }

  if (route === "POST /api/login") {
    const ip = clientIp(req);
    const w = waitSeconds(ip);
    if (w) return send(res, 429, { error: "wait", seconds: w });
    const b = await readBody(req);
    if (checkPassword(b.password)) {
      fails.delete(ip);
      return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, makeToken(), SESSION_MS / 1000) });
    }
    noteFail(ip);
    const w2 = waitSeconds(ip);
    return send(res, w2 ? 429 : 401, { error: w2 ? "wait" : "wrong", seconds: w2 });
  }

  if (route === "POST /api/logout") {
    return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  // Everything below needs a login.
  if (!isLoggedIn(req)) return send(res, 401, { error: "login" });

  if (route === "POST /api/password") {
    const b = await readBody(req);
    if (!checkPassword(b.current)) return send(res, 403, { error: "wrong" });
    const pw = String(b.password || "");
    if (pw.length < 6) return send(res, 400, { error: "short" });
    setPassword(pw);
    return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, makeToken(), SESSION_MS / 1000) });
  }

  if (route === "GET /api/state") {
    return send(res, 200, { rev: db.rev, state: db.state });
  }

  if (route === "PUT /api/state") {
    const b = await readBody(req);
    const st = cleanState(b.state);
    if (!st) return send(res, 400, { error: "bad_state" });
    // Two phones saving at once? The second one is told to reload first.
    if (b.baseRev !== db.rev) return send(res, 409, { error: "stale", rev: db.rev, state: db.state });
    db.state = st;
    db.rev += 1;
    saveDb();
    return send(res, 200, { rev: db.rev });
  }

  let m = url.pathname.match(/^\/api\/photos\/([^/]+)$/);
  if (m) {
    const file = photoFile(m[1]);
    if (!file) return send(res, 400, { error: "bad_id" });
    if (req.method === "GET") {
      if (!fs.existsSync(file)) return send(res, 404, { error: "none" });
      return send(res, 200, { dataUrl: fs.readFileSync(file, "utf8") });
    }
    if (req.method === "PUT") {
      const b = await readBody(req);
      if (typeof b.dataUrl !== "string" || b.dataUrl.indexOf("data:image/") !== 0) return send(res, 400, { error: "bad_photo" });
      writeAtomic(file, b.dataUrl);
      return send(res, 200, { ok: true });
    }
    if (req.method === "DELETE") {
      try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
      return send(res, 200, { ok: true });
    }
  }

  if (route === "GET /api/backup") {
    const photos = fs.readdirSync(PHOTO_DIR).filter(function (f) { return f.slice(-4) === ".txt"; }).map(function (f) {
      return { id: f.slice(0, -4), url: fs.readFileSync(path.join(PHOTO_DIR, f), "utf8") };
    });
    return send(res, 200, Object.assign({ version: 2, exported: new Date().toISOString() }, db.state, { photos: photos }));
  }

  if (route === "POST /api/restore") {
    const b = await readBody(req);
    const st = cleanState(b);
    if (!st) return send(res, 400, { error: "bad_backup" });
    fs.readdirSync(PHOTO_DIR).forEach(function (f) { try { fs.unlinkSync(path.join(PHOTO_DIR, f)); } catch (e) { /* ignore */ } });
    (Array.isArray(b.photos) ? b.photos : []).forEach(function (p) {
      const file = p && typeof p.id === "string" ? photoFile(p.id) : null;
      const url = p && (p.url || p.dataUrl);
      if (file && typeof url === "string" && url.indexOf("data:image/") === 0) writeAtomic(file, url);
    });
    db.state = st;
    db.rev += 1;
    saveDb();
    return send(res, 200, { rev: db.rev, state: db.state });
  }

  return send(res, 404, { error: "not_found" });
}

/* ---------------- static files ---------------- */
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon"
};
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/manager.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file.indexOf(PUBLIC_DIR + path.sep) !== 0) { res.writeHead(403); res.end("Forbidden"); return; }
  fs.readFile(file, function (err, buf) {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain" }); res.end("Not found"); return; }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(buf);
  });
}

/* ---------------- server ---------------- */
loadDb();
http.createServer(function (req, res) {
  let url;
  try { url = new URL(req.url, "http://localhost"); } catch (e) { res.writeHead(400); res.end(); return; }

  if (url.pathname.indexOf("/api/") === 0) {
    // Block other websites from calling the API with the owner's cookie.
    if (req.method !== "GET" && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      return send(res, 403, { error: "origin" });
    }
    api(req, res, url).catch(function (err) {
      const msg = err && err.message;
      if (msg === "too_big") return send(res, 413, { error: "too_big" });
      if (msg === "bad_json") return send(res, 400, { error: "bad_json" });
      console.error(err);
      send(res, 500, { error: "server" });
    });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
  serveStatic(req, res, url);
}).listen(PORT, function () {
  console.log("Shop Manager running at http://localhost:" + PORT);
  console.log("Data folder: " + DATA_DIR);
});
