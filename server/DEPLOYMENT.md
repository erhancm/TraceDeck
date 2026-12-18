# Cloudflare Deployment Runbook

This repo includes the deployment scaffolding for the Cloudflare Worker:

- local deploy validation via `cd server && npm run deploy:dry-run`
- CI for the JS tests, the app typecheck and tests, and Worker dry-run validation
- a production Wrangler template at `server/wrangler.production.template.toml`
- a GitHub Actions deploy workflow that renders a production config and deploys it

The remaining steps require your Cloudflare account and GitHub repository settings.

## 1. Cloudflare prerequisites

Create the KV namespace for snapshot metadata:

```bash
cd server
npx wrangler kv namespace create SNAP_KV
```

Create the R2 bucket for gzipped snapshot blobs. You can reuse the local-dev bucket name or
pick a production-specific one:

```bash
cd server
npx wrangler r2 bucket create lab-data-snapshots
```

Create the D1 database for folder organization and project metadata (Phase A/B), then apply
migrations to it:

```bash
cd server
npx wrangler d1 create lab-data-viewer-db
# Copy the returned database_id — this is CF_PROJECT_DB_ID below.
npx wrangler d1 migrations apply lab-data-viewer-db --remote
```

`wrangler deploy` does not run D1 migrations automatically — rerun the `migrations apply
--remote` command any time new files are added under `server/migrations/`.

Choose the final viewer hostname, for example `viewer.example.com`.

## 2. Cloudflare Access setup

Create a Zero Trust self-hosted application that protects the editor paths only:

- protect `/`
- protect `POST /api/snapshots`
- protect `DELETE /api/snapshots/*`
- protect `GET /api/me`

Do not protect the public share-view endpoints:

- do not protect `/v/*`
- do not protect `GET /api/snapshots/*`

Record these values from the Access app:

- team domain, for example `your-team.cloudflareaccess.com`
- application AUD tag

If you want Worker-side defense in depth, prepare the comma-separated email allowlist you want
in `ACCESS_ALLOWED_EMAILS`. Leave it empty to allow any user admitted by the Access policy.

## 3. GitHub repository configuration

Set these GitHub Actions secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

Set these GitHub Actions repository variables:

- `CF_ACCESS_TEAM_DOMAIN`
- `CF_ACCESS_AUD`
- `CF_ACCESS_ALLOWED_EMAILS` (optional)
- `CF_SHARE_BASE_URL` (optional, recommended when Access path scoping cannot keep `/v/*` public)
- `CF_SNAP_KV_ID`
- `CF_SNAP_R2_BUCKET`
- `CF_PROJECT_DB_ID`
- `CF_MAX_SNAPSHOT_BYTES` (optional, defaults to `67108864` = 64 MiB)
- `CF_MAX_OWNER_STORAGE_BYTES` (optional, defaults to `1073741824` = 1 GiB)
- `CF_DEFAULT_EXPIRY_DAYS` (optional, defaults to `30`)
- `CF_RATE_LIMIT_PER_MIN` (optional, defaults to `20`)

`CF_SNAP_KV_ID` is the namespace id returned by the `wrangler kv namespace create` command.
`CF_SNAP_R2_BUCKET` is the bucket name you created.
`CF_PROJECT_DB_ID` is the database id returned by the `wrangler d1 create` command.
`CF_SHARE_BASE_URL` should be the full origin (for example `https://share.example.com`) used
for recipient share links.

`CF_MAX_SNAPSHOT_BYTES` is measured on the gzipped upload, and it cannot be raised without
limit: Cloudflare rejects a request body over 100 MB at the edge (Free/Pro plans) before the
Worker runs, and an isolate has 128 MB of memory for the body it buffers. Stay clear of both —
`server/src/lib/limits.js` explains the numbers. If
`CF_MAX_SNAPSHOT_BYTES` is set as a repository variable, the default in the deploy workflow
does not apply until that variable is changed too.

## 3b. Recommended hostname split (when Access path handling is broad)

If Access path matching normalizes `/` to an empty path and ends up protecting everything,
use two hostnames:

- editor host (Access protected), for example `https://emc-results.example.com`
- share host (public), for example `https://share.example.com`

Attach both hostnames to the same Worker route/domain. Keep Access only on the editor host and
set `CF_SHARE_BASE_URL` to the share host origin.

## 4. Deploy

After the secrets and variables exist, run the `Deploy Worker` workflow manually or merge to
`main`. The workflow will:

1. run the JS tests
2. run `wrangler deploy --dry-run`
3. render `server/wrangler.production.toml` from the template
4. deploy the Worker with the production bindings and Access settings

## 5. Post-deploy verification

Validate the production app with this checklist:

1. open the editor root and confirm Cloudflare Access prompts for login
2. call `/api/me` after login and confirm it returns your email
3. load a dataset and generate a share link
4. open the returned `/v/<token>` link in a private window and confirm it loads without login
5. verify read-only mode hides import and edit controls
6. revoke a recent link and confirm the blob fetch returns `404`

## 6. Notes

- `server/wrangler.toml` stays local-dev focused on purpose.
- `server/wrangler.production.toml` is generated during deployment and ignored by git.
- Runtime configuration values in this project are not sensitive; they are safe as repository
  variables. Only the Cloudflare API token and account id belong in GitHub secrets.
