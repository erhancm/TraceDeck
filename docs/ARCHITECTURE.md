# TraceDeck architecture

How TraceDeck is built: the file parsers, how it stays fast with large sweeps, which code is
shared, and where things live. For running and deploying it, see the [README](../README.md)
and [DEPLOYMENT.md](DEPLOYMENT.md).

## The .TIL format

There is no public spec for `.TIL`, so the parser ([`app/src/parsers/til.ts`](../app/src/parsers/til.ts))
is based on reverse engineering. It reads the object table, trace and limit point arrays,
axis setup, graph windows and the series each one shows, and the timestamps that date a
session.

Some graph windows point at limit lines through handles that aren't in the file's name table.
Those are matched up by caption. To check the result, a script compares the limit line
TraceDeck draws against the graph image stored in the same file, column by column; they agree
to within about a pixel.

## Performance

Conducted sweeps can be 50,000 points each and a project may have dozens.

- Trace data lives in a Web Worker. For each viewport it sends back a min/max envelope as one
  transferable `Float32Array`.
- The worker caches sampled ranges and drops stale requests. That change alone took a
  three-view cloud save from 140 s to under 0.1 s.
- Panning and zooming draw through WebGL instead of Chart.js.
- Detail is reduced only after frames have actually been measured as slow.

These numbers come from a headless Chromium harness that records frame times for real wheel
and drag input, worker latency, `chart.update()` time, and CPU profiles. Another test drags
the chart and checks that the traces stay aligned with the grid on every frame, including
with WebGL off and with the worker stalled on purpose.

## Shared code

The comparison view and the printed report both take ordering, colours and limits from
[`app/src/compare/model.ts`](../app/src/compare/model.ts). The Node server and the Cloudflare
Worker run the same request handlers ([`server/src/router.js`](../server/src/router.js)) with
different storage backends.

## Layout

```text
┌──────────────────────────────── Browser ────────────────────────────────┐
│  graph_viewer.html — single-file app; TypeScript sources in app/src     │
│  ├─ Chart.js UI + WebGL trace layer for gestures                        │
│  ├─ Web Worker: trace store, envelopes, sampling cache                  │
│  └─ IndexedDB / localStorage: local projects and view state             │
└──────────────┬───────────────────────────────────────┬──────────────────┘
               │ .lvproj / HTML export / print          │ optional fetch
               ▼                                        ▼
         offline files                     API handlers (server/src)
                                           ├─ Node server: SQLite + files
                                           └─ Cloudflare Worker: D1 + R2 + KV + Access
```

```text
app/src/          TypeScript: parsers, state, chart, compare, report, UI
app/tests/        Vitest
graph_viewer.html built app, committed
server/           API handlers, Node server, Worker entry, migrations
vendor/           Chart.js, Hammer, PapaParse and plugins
tests/            Jest, browser e2e
samples/          demo project and CSV sweeps
scripts/demo/     generates samples/ and the screenshots
```


## Building

```bash
cd app && npm ci
npm run bundle    # typecheck and build
npm run wire      # inline the bundle into graph_viewer.html
```

`graph_viewer.html` is committed so the repo can be served as-is. Rebuild it after changing
anything in `app/src`.

Regenerate the demo project and screenshots:

```bash
node scripts/demo/build-demo-assets.mjs
```

Run the Worker locally (no Cloudflare account needed):

```bash
cd server && npm ci
npx wrangler d1 migrations apply lab-data-viewer-db --local --persist-to .wrangler-state
npx wrangler dev --port 8788 --local --persist-to .wrangler-state
```

## Tests

| Suite | Covers | Command |
|---|---|---|
| Vitest (~60 files) | parsers, model, limits, compare, report layout | `cd app && npm ci && npm test` |
| Jest (~1,000 tests) | client JS, API, storage, security checks | `npm ci && npm run test:js` |
| e2e (~120 scripts) | the real app in Chromium | `node tests/e2e/<name>.e2e.mjs` |

The e2e scripts use a small CDP driver ([`tests/e2e/cdp.mjs`](../tests/e2e/cdp.mjs)) on Node's
built-in `WebSocket`, with no Puppeteer or Playwright. Set `CHROME_PATH` if Chromium isn't at
`/usr/bin/chromium`.

A few parser tests use real lab captures that can't be published. They skip when the files
are missing. CI runs Jest, Vitest and the typecheck.

