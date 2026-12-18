<p align="center">
  <a href="https://demo.tracedeck.erhancm.com"><img src="docs/assets/logo.svg" width="96" height="96" alt="TraceDeck logo"></a>
</p>

<h1 align="center">TraceDeck</h1>

<p align="center">
  <strong>Review EMC emission measurements in the browser.</strong><br>
  Open ETS-Lindgren TILE <code>.TIL</code> and R&amp;S EMC32 <code>.Result</code> files, check them against
  limit lines, track which tests have been run, and compare design revisions.
</p>

<p align="center">
  <a href="https://demo.tracedeck.erhancm.com"><b>Live demo</b></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/DEPLOYMENT.md">Self-hosting</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2024-339933" alt="Node.js 24 or later">
  <img src="https://img.shields.io/badge/server%20dependencies-0-brightgreen" alt="No server dependencies">
</p>

<p align="center">
  <a href="https://demo.tracedeck.erhancm.com"><img src="docs/assets/tour.gif" alt="Moving through radiated and conducted tests, then zooming into a 2.8 dB failure at 150 MHz"></a>
  <br>
  <sub>Every screenshot and animation uses the synthetic sample project in <a href="samples"><code>samples/</code></a>, not real measurements.</sub>
</p>

## Why TraceDeck

A compliance campaign produces a lot of captures: radiated sweeps in two antenna polarities,
conducted sweeps per conductor and detector, all repeated for each operating mode and again
after every fix. In most labs these end up as screenshots in a Word document, limits get
checked by eye, and the before/after comparison is redone by hand for every revision.

The measurement files already hold the traces, limit lines, graph setup, equipment IDs and
test dates. TraceDeck reads them directly, so the data stays usable after the test:

- **One place for the whole campaign.** EUT → operating mode → test → run → view, with pass/fail on every view.
- **Nothing leaves your machine.** Files are parsed in the browser. There's no account, no CDN and no analytics.
- **Self-hosted in one command.** One Node.js process with no npm dependencies, or a Docker container.

## Try it

### Live demo

**[demo.tracedeck.erhancm.com](https://demo.tracedeck.erhancm.com)** opens the sample project:
a fictional motor controller with two operating modes, radiated runs before and after a fix,
and conducted runs on Line and Neutral. You can import your own files there too. They are
parsed in your browser and kept only in its storage.

The demo is a static build, so Cloud Save and Share View, which need a server, are locked 🔒.
Everything else works as it does in a self-hosted copy.

### Quick start

You need Node.js 24 or later.

```bash
git clone https://github.com/erhancm/TraceDeck.git
cd TraceDeck
node server/local-server.mjs        # http://127.0.0.1:8788
```

Or with Docker: `docker compose up -d`. To load the sample project, use **More → Import .lvproj…**
and pick [`samples/demo-project.lvproj`](samples/demo-project.lvproj).

## Features

### Import TILE and EMC32 measurements

<img src="docs/assets/import.gif" alt="An EMC32 .Result file is queued, landed on the Neutral QP view, and drawn next to the original sweep">

| Source | Files | What is read |
|---|---|---|
| ETS-Lindgren TILE | `.TIL` (radiated and conducted) | traces, limit lines, graph setup, equipment, session date, and the image TILE saved of its own graph |
| Rohde & Schwarz EMC32 | `.Result` | frequency/level records of a scan |
| Anything else | `.csv`, `.txt`, `.dat` | two-column frequency/amplitude traces |

Each file is previewed before import. You stage where every trace lands (which view, test and
run), and a warning appears when a conducted file is headed for a radiated test. Auto-file
sorts a folder of conducted captures into tests by mode and conductor.

To try it in the demo, import [`samples/emc32-qp-after-x2-cap.Result`](samples/emc32-qp-after-x2-cap.Result)
(a synthetic re-measurement after an X2 capacitor change) into the Neutral QP view.

### Check against limits

<img src="docs/assets/workspace.png" alt="Radiated sweep failing CISPR 11 Class B by 2.8 dB at 150 MHz">

CISPR 11, CISPR 32 and DO-160 templates, or imported and custom limit lines. Margins are
computed per view, exceedances get markers automatically, and the worst margin shows on the
test itself (`Fail · 2.8 dB over`). Add your own markers and zoom windows; the chart stays
smooth on 50,000-point sweeps.

### See what is still missing

<img src="docs/assets/coverage.png" alt="Coverage matrix with 12 planned measurements, one failing and three not run">

A matrix of planned vs. measured tests per EUT and operating mode, each marked pass, fail,
pending or not run.

### Compare revisions

<img src="docs/assets/compare.gif" alt="Rev A and Rev B selected in the coverage matrix and overlaid on one chart">

Pick any measurements of the same category and overlay them, with a margin table, a delta mode
and envelope bands. In the sample, a ferrite on Rev B moves the 150 MHz harmonic from 2.8 dB
over the limit to 5.5 dB under.

### Reports, files and links

- Printable A4 reports and comparison packages
- A standalone interactive HTML file of a project that opens anywhere, offline
- `.lvproj` project files for backup and hand-over
- Read-only share links with optional password encryption, expiry and revocation (self-hosted)

## Data and privacy

Files are parsed in the browser, and local projects are kept in IndexedDB. Nothing is uploaded
unless you use Cloud Save or Share View, and then only to your own server. The app loads no
CDN scripts, fonts or analytics, and runs under a nonce-based CSP.

Share links use 256-bit random tokens; the server keeps only a hash. With a password set, the
snapshot is encrypted in the browser (AES-GCM, key from PBKDF2) before it is uploaded.

## Self-hosting

| Option | Storage | Command / guide |
|---|---|---|
| Local | SQLite + files | `node server/local-server.mjs` |
| Docker | same server, containerised | `docker compose up -d` |
| Static | none (no Cloud Save / Share View) | any static file server |
| Cloudflare | D1, R2, KV, Access | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#cloudflare-workers-multi-user) |

The local server has no login and serves one library to everyone who can reach it. Keep it on
`127.0.0.1` or put it behind a VPN or an authenticating reverse proxy. Configuration, systemd
units, reverse-proxy examples and backups are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Development

```bash
cd app && npm ci
npm run bundle    # typecheck and build
npm run wire      # inline the bundle into graph_viewer.html
```

`graph_viewer.html` is committed so the repo can be served as-is; rebuild it after changing
anything in `app/src`. The parsers, the performance work, the repository layout and the test
suites (Vitest, Jest and about 120 browser end-to-end scripts) are described in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

The sample project, the screenshots and the animations are generated from fixed-seed
synthetic data:

```bash
node scripts/demo/build-demo-assets.mjs     # samples/ and the screenshots
node scripts/demo/build-readme-media.mjs    # the animations (needs ffmpeg)
```

## FAQ

**How do I back up a local project?**
Export it as `.lvproj`. Browser storage is gone if site data is cleared or you switch
profiles.

**Cloud Save says 404 or "no such table".**
You're on a static server. Run the Node server instead. With `wrangler dev`, apply the D1
migration with the same `--persist-to` directory.

**A conducted limit line is missing.**
Conducted `.TIL` files often reference a separate limit file. CISPR 11, CISPR 32 and DO-160
are filled in automatically; for anything else, add a custom line.

**Which browsers?**
Current Chromium, Firefox and Safari. The end-to-end tests run on Chromium only.

## License

[MIT](LICENSE) © 2026 Erhan

Not affiliated with ETS-Lindgren or Rohde & Schwarz. TILE and EMC32 are their products and are
named only to identify the file formats.
