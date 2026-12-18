#!/usr/bin/env node
// =============================================================================
//  TraceDeck — self-hosted local server
// =============================================================================
//  Runs the complete TraceDeck app (editor + cloud projects + share links) on
//  a plain Node.js machine, with no Cloudflare account and no wrangler needed.
//  The same request handlers that run on the Cloudflare Worker (src/router.js)
//  are served here through a small Node HTTP adapter:
//
//    SNAP_KV    -> JSON file (keys with optional expiry)
//    SNAP_R2    -> files in <data-dir>/blobs
//    PROJECT_DB -> SQLite database via Node's built-in `node:sqlite`
//
//  Requires Node.js 24+ (node:sqlite is built in, no native modules).
//
//  Usage:
//    node server/local-server.mjs                 # http://127.0.0.1:8788
//    node server/local-server.mjs --port 9000
//    HOST=0.0.0.0 node server/local-server.mjs    # LAN / container
//
//  Environment:
//    PORT                      listen port (default 8788)
//    HOST                      listen address (default 127.0.0.1)
//    DATA_DIR                  persistent storage (default server/.local-data)
//    LOCAL_USER                the single owner identity (default local@tracedeck)
//    SHARE_BASE_URL            public origin used in share links (default request origin)
//    MAX_SNAPSHOT_BYTES        per-upload gzipped cap (default 64 MiB)
//    MAX_OWNER_STORAGE_BYTES   per-owner storage cap (default 1 GiB)
//    DEFAULT_EXPIRY_DAYS       share-link lifetime (default 30)
//    RATE_LIMIT_PER_MIN        per-IP request cap, 0 = off (default 0 locally)
//
//  This mode is single-tenant: every visitor shares the same library and no
//  login is required. Bind to loopback, or put a LAN deployment behind your
//  own VPN / reverse-proxy authentication. For multi-user team access use the
//  Cloudflare Worker + Access deployment (see server/DEPLOYMENT.md).
// =============================================================================

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";

import { handleV1 } from "./src/router.js";
import { vendorHash, versionVendorHtml } from "./src/lib/vendor-assets.js";

const serverDir = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(serverDir, "..");

const VENDOR_FILES = [
  "hammer.min.js",
  "chart.umd.min.js",
  "chartjs-plugin-zoom.min.js",
  "chartjs-plugin-annotation.min.js",
  "papaparse.min.js",
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--port") args.port = argv[++i];
    else if (a === "--host") args.host = argv[++i];
    else if (a === "--data-dir") args.dataDir = argv[++i];
  }
  return args;
}

const argv = parseArgs(process.argv.slice(2));
if (argv.help) {
  console.log(`TraceDeck local server

  node server/local-server.mjs [--port 8788] [--host 127.0.0.1] [--data-dir DIR]

Options can also be set with PORT, HOST, DATA_DIR, LOCAL_USER, SHARE_BASE_URL,
MAX_SNAPSHOT_BYTES, MAX_OWNER_STORAGE_BYTES, DEFAULT_EXPIRY_DAYS, RATE_LIMIT_PER_MIN.

Data is stored under server/.local-data by default. Node.js 24+ required.`);
  process.exit(0);
}

const PORT = Number(argv.port || process.env.PORT || 8788);
const HOST = String(argv.host || process.env.HOST || "127.0.0.1");
const DATA_DIR = resolve(argv.dataDir || process.env.DATA_DIR || join(serverDir, ".local-data"));
const LOCAL_USER = String(process.env.LOCAL_USER || "local@tracedeck").trim() || "local@tracedeck";

// ---------------------------------------------------------------------------
//  Assets — the same text-module inputs index.js imports on the Worker.
// ---------------------------------------------------------------------------
function loadAssets() {
  const viewerHtml = readFileSync(join(repoDir, "graph_viewer.html"), "utf8");
  const vendorFiles = {};
  const vendorHashes = {};
  for (const name of VENDOR_FILES) {
    const code = readFileSync(join(repoDir, "vendor", name), "utf8");
    vendorFiles[name] = code;
    vendorHashes[name] = vendorHash(code);
  }
  return {
    viewerHtml: versionVendorHtml(viewerHtml, vendorHashes),
    vendorFiles,
    vendorHashes,
  };
}

// ---------------------------------------------------------------------------
//  KV — JSON file with optional TTL (Cloudflare KV subset used by TraceDeck).
// ---------------------------------------------------------------------------
function createKv(dir) {
  const file = join(dir, "kv.json");
  let data = {};
  try {
    data = JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {
    data = {};
  }
  const live = (entry) => entry && (entry.exp === undefined || entry.exp > Date.now());
  const save = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  };
  return {
    async get(key, type) {
      const entry = data[key];
      if (!live(entry)) {
        if (entry) {
          delete data[key];
          try { save(); } catch { /* best effort */ }
        }
        return null;
      }
      if (type === "json") return JSON.parse(entry.value);
      return entry.value;
    },
    async put(key, value, options = {}) {
      const ttl = Number(options && options.expirationTtl);
      data[key] = {
        value: String(value),
        ...(Number.isFinite(ttl) && ttl > 0 ? { exp: Date.now() + ttl * 1000 } : {}),
      };
      save();
    },
    async delete(key) {
      if (key in data) {
        delete data[key];
        save();
      }
    },
  };
}

// ---------------------------------------------------------------------------
//  R2 — one file per key under <data-dir>/blobs.
// ---------------------------------------------------------------------------
function keyPath(key) {
  // Keys are hashes or logical paths; hashing gives a safe, flat, fixed-length name.
  const name = createHash("sha256").update(String(key)).digest("hex");
  return name.slice(0, 2) + "/" + name;
}

function createR2(dir) {
  const root = join(dir, "blobs");
  return {
    async get(key) {
      const file = join(root, keyPath(key));
      if (!existsSync(file)) return null;
      const buf = readFileSync(file);
      return {
        key,
        size: buf.length,
        etag: createHash("md5").update(buf).digest("hex"),
        async arrayBuffer() {
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
        async text() {
          return buf.toString("utf8");
        },
        body: new Response(buf).body,
      };
    },
    async put(key, value) {
      const file = join(root, keyPath(key));
      mkdirSync(dirname(file), { recursive: true });
      let buf;
      if (typeof value === "string") buf = Buffer.from(value);
      else if (value instanceof ArrayBuffer) buf = Buffer.from(value);
      else if (ArrayBuffer.isView(value)) buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      else if (value && typeof value.getReader === "function") {
        buf = Buffer.from(await new Response(value).arrayBuffer());
      } else if (value && typeof value.arrayBuffer === "function") {
        buf = Buffer.from(await value.arrayBuffer());
      } else {
        throw new TypeError("unsupported R2 value");
      }
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      writeFileSync(tmp, buf);
      renameSync(tmp, file);
    },
    async delete(key) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        try {
          unlinkSync(join(root, keyPath(k)));
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
//  D1 — SQLite through node:sqlite, with the D1 statement API used by the Worker.
// ---------------------------------------------------------------------------
function applyMigrations(db, migrationsDir) {
  db.exec(`CREATE TABLE IF NOT EXISTS _local_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const applied = new Set(
    db.prepare("SELECT name FROM _local_migrations").all().map((r) => r.name)
  );
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO _local_migrations (name) VALUES (?)").run(file);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw new Error(`migration ${file} failed: ${err && err.message ? err.message : err}`);
    }
  }
}

function normalizeParams(args) {
  return args.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v));
}

function createD1(dbPath, migrationsDir) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db, migrationsDir);

  function prepare(sql) {
    let params = [];
    const stmt = {
      bind(...args) {
        params = normalizeParams(args);
        return stmt;
      },
      async first(column) {
        const row = db.prepare(sql).get(...params);
        if (!row) return null;
        const plain = { ...row };
        return column !== undefined ? plain[column] : plain;
      },
      async all() {
        const rows = db.prepare(sql).all(...params).map((row) => ({ ...row }));
        return { results: rows, success: true, meta: { changes: 0, last_row_id: 0 } };
      },
      async run() {
        const r = db.prepare(sql).run(...params);
        return {
          success: true,
          meta: {
            changes: Number(r.changes || 0),
            last_row_id: Number(r.lastInsertRowid || 0),
            changed_db: Number(r.changes || 0) > 0,
          },
        };
      },
    };
    return stmt;
  }

  return {
    prepare,
    async batch(statements) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
    async exec(sql) {
      db.exec(sql);
    },
    _raw: db,
    close() {
      try { db.close(); } catch { /* ignore */ }
    },
  };
}

// ---------------------------------------------------------------------------
//  Env + HTTP bridge
// ---------------------------------------------------------------------------
mkdirSync(DATA_DIR, { recursive: true });
const kv = createKv(DATA_DIR);
const r2 = createR2(DATA_DIR);
const d1 = createD1(join(DATA_DIR, "tracedeck.sqlite"), join(serverDir, "migrations"));

const env = {
  SNAP_KV: kv,
  SNAP_R2: r2,
  PROJECT_DB: d1,
  // The local server identifies every request as the single local owner. The
  // request adapter injects `x-dev-user`, and the shim is allowed on any bound
  // host because there is only one tenant here (no accounts to bypass).
  DEV_AUTH_MODE: "shim",
  DEV_AUTH_SHIM_ALLOW_REMOTE: "1",
  LOCAL_USER,
  ACCESS_TEAM_DOMAIN: "",
  ACCESS_AUD: "",
  ACCESS_ALLOWED_EMAILS: "",
  SHARE_BASE_URL: process.env.SHARE_BASE_URL || "",
  MAX_SNAPSHOT_BYTES: process.env.MAX_SNAPSHOT_BYTES || String(64 * 1024 * 1024),
  MAX_OWNER_STORAGE_BYTES: process.env.MAX_OWNER_STORAGE_BYTES || String(1024 * 1024 * 1024),
  DEFAULT_EXPIRY_DAYS: process.env.DEFAULT_EXPIRY_DAYS || "30",
  // Off by default for the single-user local server: browser polling and tests would
  // otherwise trip the 20/min production throttle. Set RATE_LIMIT_PER_MIN=20 to enable.
  RATE_LIMIT_PER_MIN: process.env.RATE_LIMIT_PER_MIN || "0",
};

const assets = loadAssets();

function requestOrigin(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `${HOST}:${PORT}`;
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(protoHeader) ? protoHeader[0] : String(protoHeader || "").split(",")[0].trim())
    || (req.socket && req.socket.encrypted ? "https" : "http");
  return `${proto}://${host}`;
}

function toWebRequest(req) {
  const origin = requestOrigin(req);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    // Fetch forbids the Host header; the URL already carries it.
    if (name.toLowerCase() === "host") continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
    else headers.set(name, value);
  }
  if (!headers.has("x-dev-user")) headers.set("x-dev-user", LOCAL_USER);
  const method = (req.method || "GET").toUpperCase();
  const init = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req);
    init.duplex = "half";
  }
  return new Request(origin + req.url, init);
}

async function sendWebResponse(res, webRes) {
  const headers = {};
  webRes.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(webRes.status, webRes.statusText || undefined, headers);
  if (!webRes.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(webRes.body);
  await new Promise((resolvePromise) => {
    body.on("error", () => {
      res.destroy();
      resolvePromise();
    });
    res.on("close", resolvePromise);
    body.pipe(res).on("finish", resolvePromise);
  });
}

const server = createServer(async (req, res) => {
  try {
    const request = toWebRequest(req);
    const response = await handleV1(request, env, assets);
    await sendWebResponse(res, response);
  } catch (err) {
    console.error("[tracedeck] request failed:", err && err.stack ? err.stack : err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
    }
    res.end(JSON.stringify({ error: "internal error" }));
  }
});

server.listen(PORT, HOST, () => {
  const shownHost = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
  console.log(`TraceDeck local server`);
  console.log(`  URL:      http://${shownHost}:${PORT}/`);
  console.log(`  Data:     ${DATA_DIR}`);
  console.log(`  Owner:    ${LOCAL_USER}`);
  if (HOST !== "127.0.0.1" && HOST !== "localhost" && HOST !== "::1") {
    console.log(`  Note:     bound to ${HOST} — every visitor shares this library; put it behind your own auth/VPN.`);
  }
  console.log(`Press Ctrl+C to stop.`);
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  server.close(() => {
    d1.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
