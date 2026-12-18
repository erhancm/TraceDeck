# TraceDeck Deployment Guide

TraceDeck can run in four shapes. The browser application is the same in every case; only the optional backend differs.

| Mode | Server-backed projects | Share links | Multi-user auth | Requires |
|---|---|---|---|---|
| Static files | ✗ | ✗ | ✗ | any static web server |
| Self-hosted Node server | ✓ | ✓ | ✗ (single tenant) | Node.js 24+ |
| Docker | ✓ | ✓ | ✗ (single tenant) | Docker / Compose |
| Cloudflare Worker | ✓ | ✓ | ✓ (Cloudflare Access) | Cloudflare account |

**Single-tenant** means every visitor is the same owner (`LOCAL_USER`) and sees the same library. Do not expose a self-hosted server directly to the internet without your own authentication layer (VPN, Authelia, oauth2-proxy, HTTP basic auth at the reverse proxy, etc.). Use the Cloudflare Worker when you need per-user, authenticated team access.

---

## Self-hosted Node server

`server/local-server.mjs` is the complete backend for self-hosting. It serves the viewer, `/vendor/*` and the JSON API, and stores data on disk:

```text
<DATA_DIR>/
  tracedeck.sqlite   folders and project metadata (SQLite, schema migrations auto-applied)
  blobs/             generated project and share-link blobs
  kv.json            share-link metadata and rate-limit counters
```

### Requirements

- Node.js **24 or newer** (uses the built-in `node:sqlite` module — no native builds, no npm install required)
- A writable data directory
- Optional: a TLS reverse proxy for public/LAN access

### Run manually

```bash
cd TraceDeck
node server/local-server.mjs
# → http://127.0.0.1:8788/
```

Useful options:

```bash
node server/local-server.mjs --port 9000 --host 127.0.0.1 --data-dir /var/lib/tracedeck
# or via environment:
PORT=9000 HOST=127.0.0.1 DATA_DIR=/var/lib/tracedeck node server/local-server.mjs
```

### Configuration

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8788` | HTTP port |
| `HOST` | `127.0.0.1` | Set `0.0.0.0` only behind your own auth proxy/container |
| `DATA_DIR` | `server/.local-data` | SQLite + blobs + KV |
| `LOCAL_USER` | `local@tracedeck` | Owner email for all server-backed projects |
| `SHARE_BASE_URL` | request origin | Public origin used in returned share links, e.g. `https://tracedeck.example.com` |
| `MAX_SNAPSHOT_BYTES` | `67108864` | Max gzipped upload per request (64 MiB) |
| `MAX_OWNER_STORAGE_BYTES` | `1073741824` | Max total storage across projects (1 GiB) |
| `DEFAULT_EXPIRY_DAYS` | `30` | Default share-link lifetime (clamped to 1–365 days per link) |
| `RATE_LIMIT_PER_MIN` | `0` | Per-IP API throttle; `0` disables. Set `20` when exposed behind a proxy |

The app exposes storage caps at `GET /api/v2/limits`. Uploads larger than the cap are rejected with `413` before being buffered; project blobs are gzip-compressed by the browser before upload.

The server reads `X-Forwarded-Proto` and `X-Forwarded-Host` to build request origins. Make sure your reverse proxy forwards them (Caddy and most standard Nginx configurations do).

### systemd service

Create a user and directories:

```bash
sudo useradd --system --home /var/lib/tracedeck --shell /usr/sbin/nologin tracedeck
sudo mkdir -p /var/lib/tracedeck /opt/tracedeck
sudo chown -R tracedeck:tracedeck /var/lib/tracedeck
# place the checkout in /opt/tracedeck (or copy graph_viewer.html, vendor/ and server/)
```

`/etc/systemd/system/tracedeck.service`:

```ini
[Unit]
Description=TraceDeck EMC viewer
After=network.target

[Service]
Type=simple
User=tracedeck
WorkingDirectory=/opt/tracedeck
ExecStart=/usr/bin/node server/local-server.mjs
Environment=HOST=127.0.0.1
Environment=PORT=8788
Environment=DATA_DIR=/var/lib/tracedeck
Environment=LOCAL_USER=lab@example.com
Environment=SHARE_BASE_URL=https://tracedeck.example.com
Environment=RATE_LIMIT_PER_MIN=20
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tracedeck
sudo systemctl status tracedeck
```

Check `node --version` first; adjust the `ExecStart` path if Node is installed elsewhere (for example via nvm).

### Reverse proxy with TLS

**Caddy** (automatic HTTPS):

```caddyfile
tracedeck.example.com {
    reverse_proxy 127.0.0.1:8788
}
```

**Nginx** (with Certbot/TLS certs configured separately):

```nginx
server {
    listen 443 ssl http2;
    server_name tracedeck.example.com;

    ssl_certificate     /etc/letsencrypt/live/tracedeck.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/tracedeck.example.com/privkey.pem;

    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

`client_max_body_size` must be at least the effective `MAX_SNAPSHOT_BYTES` (your proxy should not default to a smaller 1 MB cap). If you add authentication at the proxy (basic auth, Authelia, oauth2-proxy), remember that share links at `/v/*` are intended for recipients without a login — configure the proxy to leave `/v/*` and `GET /api/snapshots/*` public if you want them to work outside your team.

### Backups

With the service stopped, copy the whole `DATA_DIR` (for example `/var/lib/tracedeck`). It contains the SQLite database, project blobs and share-link KV state. If you copy while running, copy `tracedeck.sqlite` with SQLite's backup tooling (`sqlite3 tracedeck.sqlite ".backup ..."`) or snapshot the filesystem. The blobs are content-addressed by hashed keys; an inconsistent blob without its DB row is harmless, but keep them together in normal backups.

### Upgrades

```bash
cd /opt/tracedeck
git pull
sudo systemctl restart tracedeck
```

Database migrations under `server/migrations/` are applied automatically on startup; already-applied migrations are tracked in `_local_migrations`.

### Docker / Compose

```bash
docker compose up -d --build
```

- UI/API: <http://localhost:8788>
- Persistent data: `./tracedeck-data` mounted at `/data`
- Change `LOCAL_USER`, `SHARE_BASE_URL`, caps and other variables in `docker-compose.yml`
- Upgrade: `git pull && docker compose up -d --build`
- Backup: the same `tracedeck-data` directory

The container uses `node:24-bookworm-slim` and runs as the unprivileged `node` user. A health check calls `GET /api/v2/limits` every 30 seconds.

### Verify a deployment

```bash
curl http://127.0.0.1:8788/api/me              # {"authenticated":true,"email":"..."}
curl http://127.0.0.1:8788/api/v2/limits       # {"maxSnapshotBytes":...,"maxOwnerStorageBytes":...}
curl -I http://127.0.0.1:8788/                  # 200 text/html
```

Then open the UI in a browser, import a sample file from `data/examples/`, save it locally and (from a second window) generate a share link to check the read-only `/v/<token>` flow.

---

## Static hosting

If you only need the offline-capable viewer (local projects, analysis, print, `.lvproj` and interactive HTML exports), serve the repository root as static files. **Cloud Save** and **Share View** will be unavailable because there is no API; all other features work.

Requirements:

- `/` serves `graph_viewer.html`
- `/vendor/*` is served from the repository's `vendor/` directory at the same origin
- The app is at the root of its origin (no URL subpath): library URLs are origin-root (`/vendor/...`), so a GitHub Pages project site under `/repo/` needs a custom domain or a user/org site
- JavaScript MIME type is correct (most servers do this by default)
- The app must be opened over `http://` or `https://`, not `file://` (Chrome blocks the blob Web Worker on `file://`)

**Quick check:**

```bash
python3 -m http.server 8788
# open http://localhost:8788/
```

**Nginx example:**

```nginx
server {
    listen 443 ssl http2;
    server_name tracedeck.example.com;
    root /srv/tracedeck;
    index graph_viewer.html;

    location / {
        try_files $uri $uri/ /graph_viewer.html;
    }
}
```

Deploy by uploading `graph_viewer.html` and `vendor/` (plus `index.html` if your host requires one, containing a copy of or redirect to `graph_viewer.html`). This works on Nginx/Apache/Caddy and static hosting products such as S3+CloudFront, root-level GitHub Pages (custom domain or user/org site), Netlify or Cloudflare Pages. A subpath deployment (for example a GitHub Pages project site under `/repo/`) will not load the `/vendor/...` scripts.

**Limitations:** no server-backed projects or share links. If you later add a Node or Worker backend, point the same static front end at it or use the backend's own asset routes.

---

## Cloudflare Workers (multi-user)

Use the Cloudflare Worker entry point when you want:

- Cloudflare Access authentication in front of the editor
- per-user ownership and isolated project/folder lists
- managed TLS and a serverless deployment

It needs a Cloudflare account, a Worker, a KV namespace (`SNAP_KV`), an R2 bucket (`SNAP_R2`), a D1 database (`PROJECT_DB`) and Access settings. The deployment workflow and exact secrets/variables/migrations are documented in **[../server/DEPLOYMENT.md](../server/DEPLOYMENT.md)**.

Quick local Worker-runtime preview without a Cloudflare account:

```bash
cd server
npm ci
# first run only: create the D1 schema in the same local state the dev server uses
npx wrangler d1 migrations apply lab-data-viewer-db --local --persist-to .wrangler-state
npx wrangler dev --port 8788 --local --persist-to .wrangler-state
```

The D1 schema does not exist in a fresh local Wrangler state; apply it once before starting the dev server. Pass the same `--persist-to .wrangler-state` to both commands — Wrangler's default dev state is a different directory, so the schema would be missing and project/folder requests would fail with `no such table`.

---

## Choosing a mode

- **Just want to try TraceDeck on one machine?** Static server or `node server/local-server.mjs` — the Node server is recommended if you want share links or the folder-based project browser.
- **Lab workstation / self-hosted on an internal machine?** Node server (systemd or Docker), bound to loopback or the LAN with your own firewall/auth in front.
- **Want share links from an internal server without active user management?** Node server + `SHARE_BASE_URL` and a reverse proxy that leaves `/v/*` public.
- **Team rollout with real accounts and public share links?** Cloudflare Worker + Access + a separate public share hostname (see `server/DEPLOYMENT.md`).
- **Published read-only demo or offline reference?** Static hosting is enough.
