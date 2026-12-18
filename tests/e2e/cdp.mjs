// Minimal Chrome DevTools Protocol driver (no npm deps): drives the system
// Chromium over a raw WebSocket for end-to-end verification of graph_viewer.html.
// Node >= 22 has a global WebSocket, so no ws package is needed.
//
// Usage as a library:
//   import { launch, sleep } from './cdp.mjs';
//   const b = await launch({ port: 9333 });
//   const p = await b.newPage('http://localhost:8799/');
//   await p.eval('localStorage.clear()');
//   console.log(await p.eval('document.title'));
//   await b.close();
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

/**
 * A short SHA-256 fingerprint. The private .TIL fixtures carry real equipment names and
 * serial numbers; tests that pin those values compare fingerprints, so the values themselves
 * never appear in the public source.
 */
export const fingerprint = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

/**
 * The repository's `data/` folder holds real lab captures that are not published. A script
 * that imports them calls this first, so a clone without them skips it (exit 0) instead of
 * failing on a missing file.
 */
export function skipWithoutPrivateData(scriptUrl) {
  const dataDir = fileURLToPath(new URL('../../data/', import.meta.url));
  if (existsSync(dataDir)) return;
  console.log(`SKIP ${basename(fileURLToPath(scriptUrl))}: needs the private .TIL captures in data/`);
  process.exit(0);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(url, { tries = 60, method = 'GET' } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { method });
      if (res.ok) return await res.json();
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`CDP endpoint never came up: ${method} ${url}`);
}

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      } else {
        const list = this.handlers.get(msg.method) || [];
        for (const h of list) h(msg.params);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error(`ws connect failed: ${wsUrl}`)), { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** Send to a flattened session (Target.attachToTarget with flatten: true). */
  sendSession(sessionId, method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, sessionId, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
}

export async function launch({
  port = 9333,
  headless = true,
  browserPath = process.env.CHROME_PATH || '/usr/bin/chromium',
  profileDir = null,
  extraArgs = [],
  disableGpu = true,
} = {}) {
  // A caller-supplied profile is used as-is and never deleted on close: it is meant to be a
  // copy of a real, signed-in profile (see live-deployed.e2e.mjs), which a throwaway
  // directory cannot stand in for. The default is still a fresh throwaway profile.
  const profile = profileDir || mkdtempSync(join(tmpdir(), 'cdp-profile-'));
  const args = [
    headless ? '--headless=new' : '--start-maximized',
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(disableGpu ? ['--disable-gpu'] : []),
    '--disable-dev-shm-usage',
    ...extraArgs,
    'about:blank',
  ];
  if (process.getuid && process.getuid() === 0) args.unshift('--no-sandbox');
  const proc = spawn(browserPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d.toString()));
  proc.on('exit', (code) => {
    if (code !== 0 && code !== null && !proc.killed) console.error(`[cdp] chromium exited ${code}\n${stderr.slice(-2000)}`);
  });

  const version = await httpJson(`http://127.0.0.1:${port}/json/version`);

  return {
    port,
    proc,
    version,
    async newPage(url = 'about:blank') {
      // Chrome >= 111 only creates a target through PUT /json/new.
      const target = await httpJson(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Log.enable');

      const page = {
        cdp,
        targetId: target.id,
        logs: [],
        dialogs: [],
        errors: [],
        dialogAction: 'dismiss', // 'accept' | 'dismiss'
        dialogPromptText: null,
        // Queued answers for a sequence of confirm()/prompt() dialogs. Each entry is
        // { accept: boolean, text?: string }; the queue wins over the defaults above.
        dialogQueue: [],

        queueDialogs(entries) {
          page.dialogQueue = (entries || []).slice();
        },

        async eval(expression, { awaitPromise = true } = {}) {
          const r = await cdp.send('Runtime.evaluate', {
            expression,
            awaitPromise,
            returnByValue: true,
            userGesture: true,
          });
          if (r.exceptionDetails) {
            const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
            throw new Error(`eval failed: ${msg}\n--- expression ---\n${expression.slice(0, 400)}`);
          }
          return r.result.value;
        },

        async goto(u, { waitMs = 800 } = {}) {
          await cdp.send('Page.navigate', { url: u });
          await sleep(waitMs);
          return page;
        },

        async waitFor(expression, { timeoutMs = 10000, pollMs = 100 } = {}) {
          const start = Date.now();
          for (;;) {
            let v;
            try {
              v = await page.eval(expression);
            } catch {
              v = undefined;
            }
            if (v) return v;
            if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${expression}`);
            await sleep(pollMs);
          }
        },

        async click(selector, { index = 0 } = {}) {
          const ok = await page.eval(`(() => {
            const els = document.querySelectorAll(${JSON.stringify(selector)});
            const el = els[${index}];
            if (!el) return false;
            el.click();
            return true;
          })()`);
          if (!ok) throw new Error(`click: no element for ${selector}[${index}]`);
          await sleep(120);
        },

        // Fills an input/textarea the way a user would, so framework listeners fire.
        async fill(selector, value) {
          const ok = await page.eval(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
            const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set;
            setter.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`);
          if (!ok) throw new Error(`fill: no element for ${selector}`);
          await sleep(80);
        },

        async screenshot(path) {
          const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
          // Scripts write review shots under analysis/, which is not tracked; a fresh clone
          // has no such folder.
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, Buffer.from(r.data, 'base64'));
          return path;
        },

        async close() {
          await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
        },
      };

      cdp.on('Runtime.consoleAPICalled', (p) => {
        page.logs.push(`${p.type}: ${(p.args || []).map((a) => a.value ?? a.description ?? '').join(' ')}`);
      });
      cdp.on('Runtime.exceptionThrown', (p) => {
        page.errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
      });
      cdp.on('Page.javascriptDialogOpening', async (p) => {
        page.dialogs.push({ type: p.type, message: p.message, defaultPrompt: p.defaultPrompt });
        const queued = page.dialogQueue.shift();
        const accept = queued ? !!queued.accept : page.dialogAction === 'accept';
        const params = { accept };
        if (p.type === 'prompt') {
          params.promptText = queued && queued.text !== undefined
            ? queued.text
            : (page.dialogPromptText ?? p.defaultPrompt ?? '');
        }
        await cdp.send('Page.handleJavaScriptDialog', params).catch(() => {});
      });

      return page;
    },

    async close() {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      if (profileDir) return; // the caller's profile, not ours to remove
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
}
