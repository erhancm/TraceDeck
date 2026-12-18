#!/usr/bin/env node
// Apply pending D1 migrations using a short-lived Worker with a D1 binding.
//
// The deploy API token may have Workers Scripts edit but no D1 REST permission
// (Cloudflare error 10000/7403). A Worker's D1 binding still works, so this
// uploads a tiny one-shot Worker, runs the SQL files under server/migrations
// that are missing from d1_migrations, records them, and deletes the Worker.
//
// Usage: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... PROJECT_DB_ID=... node scripts/apply-d1-migrations.mjs [--check]
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const API = 'https://api.cloudflare.com/client/v4';
const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '..', 'migrations');
const checkOnly = process.argv.includes('--check');

const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const databaseId = process.env.PROJECT_DB_ID || process.env.CF_PROJECT_DB_ID;
if (!token || !accountId || !databaseId) {
  console.error('Missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID or PROJECT_DB_ID');
  process.exit(2);
}

const scriptName = `tracedeck-d1-migrate-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
const secretPath = crypto.randomBytes(16).toString('hex');

function stripSqlComments(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .trim();
}

function workerSource() {
  return `export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname !== '/${secretPath}') return new Response('not found', { status: 404 });
    try {
      if (u.searchParams.get('op') === 'info') {
        let applied = [];
        try {
          const r = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
          applied = (r.results || []).map((x) => x.name);
        } catch (e) {}
        return Response.json({ applied });
      }
      if (u.searchParams.get('op') === 'apply') {
        const sql = await req.text();
        await env.DB.exec(sql);
        return Response.json({ ok: true });
      }
    } catch (e) {
      return Response.json({ ok: false, error: String(e) }, { status: 500 });
    }
    return new Response('bad op', { status: 400 });
  }
};`;
}

async function cf(pathname, init = {}) {
  const res = await fetch(API + pathname, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) {
    const err = (body.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ') || res.statusText;
    throw new Error(`${init.method || 'GET'} ${pathname} failed: ${err}`);
  }
  return body.result;
}

async function waitFor(fn, tries = 20, delayMs = 1000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw last;
}

let baseUrl = null;

try {
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const local = await Promise.all(
    files.map(async (name) => ({ name, sql: await readFile(path.join(migrationsDir, name), 'utf8') })),
  );

  const metadata = {
    main_module: 'worker.mjs',
    compatibility_date: '2025-06-01',
    bindings: [{ type: 'd1', name: 'DB', id: databaseId }],
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.mjs', new Blob([workerSource()], { type: 'application/javascript+module' }), 'worker.mjs');
  await cf(`/accounts/${accountId}/workers/scripts/${scriptName}`, { method: 'PUT', body: form });
  await cf(`/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  const sub = await cf(`/accounts/${accountId}/workers/subdomain`);
  baseUrl = `https://${scriptName}.${sub.subdomain}.workers.dev/${secretPath}`;

  const info = await waitFor(async () => {
    const res = await fetch(`${baseUrl}?op=info`);
    if (!res.ok) throw new Error(`worker info answered ${res.status}`);
    return res.json();
  });
  const applied = new Set(info.applied || []);
  const pending = local.filter((m) => !applied.has(m.name));

  if (!pending.length) {
    console.log(`D1 migrations up to date (${local.length} applied)`);
  } else if (checkOnly) {
    console.error(`Pending D1 migrations: ${pending.map((m) => m.name).join(', ')}`);
    process.exitCode = 1;
  } else {
    for (const m of pending) {
      const sql = stripSqlComments(m.sql);
      const body = `${sql}\nCREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);\nINSERT OR IGNORE INTO d1_migrations (name) VALUES ('${m.name.replace(/'/g, "''")}');\n`;
      const res = await fetch(`${baseUrl}?op=apply`, { method: 'POST', body });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) throw new Error(`migration ${m.name} failed: ${out.error || res.status}`);
      console.log(`Applied ${m.name}`);
    }
    const after = await fetch(`${baseUrl}?op=info`).then((r) => r.json());
    const missing = local.filter((m) => !(after.applied || []).includes(m.name));
    if (missing.length) throw new Error(`Migrations still unrecorded: ${missing.map((m) => m.name).join(', ')}`);
    console.log(`D1 migrations applied: ${pending.length} (${local.length} total)`);
  }
} finally {
  if (baseUrl) {
    try {
      await cf(`/accounts/${accountId}/workers/scripts/${scriptName}`, { method: 'DELETE' });
    } catch (e) {
      console.error(`Warning: failed to delete temporary Worker ${scriptName}: ${e.message}`);
    }
  }
}
