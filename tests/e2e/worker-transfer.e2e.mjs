// What it actually costs to hand a large trace to the worker (and get it back), for each
// encoding the app could plausibly use. Measurement harness only: it changes no app code.
//
// The app's trace worker is fed plain number arrays from the model on a cold view
// (TRACE_DATA_NEEDED → `new Float64Array(meta.freqs)`), and the worker exports full traces
// back with `.slice()` + transfer (EXPORT_TRACES). This harness mirrors the worker's decode
// (`new Float64Array(buffer)`) and compares four encodings in a real Chromium:
//
//   plain       structured-clone the plain JS arrays, no conversion
//   typed       convert to Float64Array, structured-clone the buffers (copies bytes)
//   transfer    convert to Float64Array, transfer the buffers (what the app does today)
//   blob        convert to Float64Array, wrap in Blob, worker `await blob.arrayBuffer()`
//   transfer-pre  transfer an already-typed payload (lower bound: no conversion)
//
// It reports per trace: main-thread conversion ms, synchronous postMessage ms, and the
// full round trip to the worker's ack. The same trade is measured in reverse (worker →
// main), where EXPORT_TRACES currently copies and transfers.
//
//   CHROME_PATH=/root/.agent-browser/browsers/chrome-159.0.8154.59/chrome \
//     node tests/e2e/worker-transfer.e2e.mjs
//   POINTS=200000 TRACES=4 REPS=3 node tests/e2e/worker-transfer.e2e.mjs
//
// Env: POINTS (200000) · TRACES (4) · REPS (3) · PORT · CDP_PORT · HEADFUL=1
// Output: readable table plus one WORKER_TRANSFER_JSON line with the same numbers.
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const POINTS = Number(process.env.POINTS || 200000);
const TRACES = Number(process.env.TRACES || 4);
const REPS = Number(process.env.REPS || 3);

async function freePort() {
  return await new Promise((ok, fail) => {
    const s = createTcpServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

const server = await new Promise((ok, fail) => {
  const s = createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>worker-transfer</title>'); });
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => ok(s));
});
const browser = await launch({
  port: Number(process.env.CDP_PORT || await freePort()),
  headless: !process.env.HEADFUL,
});
const page = await browser.newPage(`http://127.0.0.1:${server.address().port}/`);

const measurements = await page.eval(`(async () => {
  const POINTS = ${POINTS}, TRACES = ${TRACES}, REPS = ${REPS};
  const encodings = ['plain', 'typed', 'transfer', 'transfer-pre', 'blob'];
  const reverseEncodings = ['plain', 'typed', 'transfer', 'blob'];

  // Plain number arrays, like an imported trace's model entry (meta.freqs / meta.amps).
  function makePlain(t) {
    const freqs = new Array(POINTS), amps = new Array(POINTS);
    for (let i = 0; i < POINTS; i++) {
      freqs[i] = 30 + (i / (POINTS - 1)) * 970;
      amps[i] = 40 + ((i * 7 + t * 13) % 100) / 10;
    }
    return { freqs, amps };
  }
  const plain = Array.from({ length: TRACES }, (_, t) => makePlain(t));

  const WORKER_SRC = \`
    self.onmessage = async (e) => {
      const m = e.data;
      let f, a;
      if (m.enc === 'plain') { f = m.freqs; a = m.amps; }
      else if (m.enc === 'typed' || m.enc === 'transfer') {
        f = new Float64Array(m.freqs); a = new Float64Array(m.amps);
      } else if (m.enc === 'blob') {
        f = new Float64Array(await m.freqs.arrayBuffer());
        a = new Float64Array(await m.amps.arrayBuffer());
      }
      let sum = 0;
      for (let i = 0; i < f.length; i += 4096) sum += f[i] + a[i];
      self.postMessage({ id: m.id, len: f.length, sum: sum });
    };
  \`;
  const workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));

  function connect(worker) {
    const pending = new Map();
    worker.onmessage = (e) => { const p = pending.get(e.data.id); if (p) { pending.delete(e.data.id); p(e.data); } };
    return (msg, transfer) => new Promise((resolve) => {
      pending.set(msg.id, resolve);
      worker.postMessage(msg, transfer);
    });
  }

  const statsOf = (xs) => {
    if (!xs.length) return { mean: 0, p50: 0, max: 0 };
    const s = [...xs].sort((x, y) => x - y);
    return {
      mean: +(s.reduce((n, x) => n + x, 0) / s.length).toFixed(2),
      p50: +s[Math.floor(s.length / 2)].toFixed(2),
      max: +s[s.length - 1].toFixed(2),
    };
  };

  const out = { points: POINTS, traces: TRACES, reps: REPS, bytesPerTrace: POINTS * 16, forward: {}, reverse: {}, checksums: {} };

  // --- Main thread → worker -------------------------------------------------------------
  const fw = new Worker(workerUrl);
  const send = connect(fw);
  let seq = 0;
  for (const enc of encodings) {
    const acc = { convert: [], blob: [], post: [], ack: [], total: [] };
    for (let rep = 0; rep < REPS; rep++) {
      for (let t = 0; t < TRACES; t++) {
        const p = plain[t];
        let t0 = performance.now();
        let convertMs = 0, blobMs = 0;
        let msg, transfer;
        if (enc === 'plain') {
          msg = { id: ++seq, enc: 'plain', freqs: p.freqs, amps: p.amps };
        } else if (enc === 'typed') {
          const c0 = performance.now();
          const f = new Float64Array(p.freqs), a = new Float64Array(p.amps);
          convertMs = performance.now() - c0;
          msg = { id: ++seq, enc: 'typed', freqs: f, amps: a };
        } else if (enc === 'transfer') {
          const c0 = performance.now();
          const f = new Float64Array(p.freqs), a = new Float64Array(p.amps);
          convertMs = performance.now() - c0;
          msg = { id: ++seq, enc: 'transfer', freqs: f.buffer, amps: a.buffer };
          transfer = [f.buffer, a.buffer];
        } else if (enc === 'transfer-pre') {
          const f = new Float64Array(p.freqs), a = new Float64Array(p.amps);
          t0 = performance.now();
          msg = { id: ++seq, enc: 'transfer', freqs: f.buffer, amps: a.buffer };
          transfer = [f.buffer, a.buffer];
        } else if (enc === 'blob') {
          const c0 = performance.now();
          const f = new Float64Array(p.freqs), a = new Float64Array(p.amps);
          convertMs = performance.now() - c0;
          const b0 = performance.now();
          const bf = new Blob([f.buffer]), ba = new Blob([a.buffer]);
          blobMs = performance.now() - b0;
          msg = { id: ++seq, enc: 'blob', freqs: bf, amps: ba };
        }
        // transfer-pre excludes the conversion from the timed window (prepared before t0).
        const post0 = performance.now();
        const ackP = send(msg, transfer);
        const post1 = performance.now();
        const ack = await ackP;
        const end = performance.now();
        acc.convert.push(convertMs);
        acc.blob.push(blobMs);
        acc.post.push(post1 - post0);
        acc.ack.push(end - post1);
        acc.total.push(end - t0);
        const key = String(t);
        (out.checksums[key] || (out.checksums[key] = {}))[enc] = ack.sum;
      }
    }
    out.forward[enc] = {
      convert: statsOf(acc.convert), blob: statsOf(acc.blob), post: statsOf(acc.post),
      ack: statsOf(acc.ack), total: statsOf(acc.total),
    };
  }
  fw.terminate();

  // --- Worker → main thread -------------------------------------------------------------
  // The worker holds typed arrays and answers an export request with each encoding.
  const REVERSE_SRC = \`
    const POINTS = \${POINTS}, TRACES = \${TRACES};
    const held = Array.from({ length: TRACES }, (_, t) => {
      const f = new Float64Array(POINTS), a = new Float64Array(POINTS);
      for (let i = 0; i < POINTS; i++) {
        f[i] = 30 + (i / (POINTS - 1)) * 970;
        a[i] = 40 + ((i * 7 + t * 13) % 100) / 10;
      }
      return { f, a };
    });
    self.onmessage = (e) => {
      const { id, enc, index } = e.data;
      const { f, a } = held[index % TRACES];
      if (enc === 'plain') {
        self.postMessage({ id, enc, freqs: Array.from(f), amps: Array.from(a) });
      } else if (enc === 'typed') {
        self.postMessage({ id, enc, freqs: f, amps: a });
      } else if (enc === 'transfer') {
        const f2 = f.slice(), a2 = a.slice();
        self.postMessage({ id, enc, freqs: f2.buffer, amps: a2.buffer }, [f2.buffer, a2.buffer]);
      } else if (enc === 'blob') {
        self.postMessage({ id, enc, freqs: new Blob([f]), amps: new Blob([a]) });
      }
    };
  \`;
  const bw = new Worker(URL.createObjectURL(new Blob([REVERSE_SRC], { type: 'text/javascript' })));
  const pending = new Map();
  bw.onmessage = async (e) => {
    const m = e.data;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.enc === 'blob') {
      const f = new Float64Array(await m.freqs.arrayBuffer());
      const a = new Float64Array(await m.amps.arrayBuffer());
      p({ f, a });
    } else if (m.enc === 'plain' || m.enc === 'typed') {
      p({ f: m.freqs, a: m.amps });
    } else {
      p({ f: new Float64Array(m.freqs), a: new Float64Array(m.amps) });
    }
  };
  let rseq = 0;
  for (const enc of reverseEncodings) {
    const acc = { ack: [], total: [] };
    for (let rep = 0; rep < REPS; rep++) {
      for (let t = 0; t < TRACES; t++) {
        const t0 = performance.now();
        const got = await new Promise((resolve) => {
          const id = ++rseq;
          pending.set(id, resolve);
          bw.postMessage({ id, enc, index: t });
        });
        const end = performance.now();
        let sum = 0;
        for (let i = 0; i < got.f.length; i += 4096) sum += got.f[i] + got.a[i];
        (out.checksums[String(t)] || (out.checksums[String(t)] = {}))['rev-' + enc] = sum;
        acc.ack.push(end - t0);
        acc.total.push(end - t0);
      }
    }
    out.reverse[enc] = { ack: statsOf(acc.ack), total: statsOf(acc.total) };
  }
  bw.terminate();
  URL.revokeObjectURL(workerUrl);
  return out;
})()`);

await page.close();
await browser.close();
await new Promise((r) => server.close(r));
await sleep(50);

// Verify every encoding delivered identical data (same checksums per trace).
const checks = [];
for (const [trace, byEnc] of Object.entries(measurements.checksums)) {
  const vals = Object.values(byEnc).map((v) => Number(v).toFixed(3));
  checks.push({ trace, match: new Set(vals).size === 1, n: vals.length });
}
const mismatched = checks.filter((c) => !c.match);

const fw = measurements.forward;
const rv = measurements.reverse;
const MiB = (measurements.bytesPerTrace / 1048576).toFixed(1);
console.log(`payload: ${measurements.traces} traces × ${measurements.points} points = ${measurements.traces * measurements.bytesPerTrace / 1048576 | 0} MiB (${MiB} MiB per trace), ${measurements.reps} reps`);
console.log('forward (main -> worker), mean per trace in ms: encoding | convert | post | round-trip');
for (const [enc, s] of Object.entries(fw)) {
  console.log(`  ${enc.padEnd(13)} | ${String(s.convert.mean).padStart(8)} | ${String(s.post.mean).padStart(6)} | ${String(s.total.mean).padStart(8)}`);
}
console.log('reverse (worker -> main), mean per trace in ms: encoding | round-trip');
for (const [enc, s] of Object.entries(rv)) {
  console.log(`  ${enc.padEnd(13)} | ${String(s.total.mean).padStart(8)}`);
}
console.log(`checksums: ${checks.length - mismatched.length}/${checks.length} traces identical across encodings`);
if (mismatched.length) {
  console.error('MISMATCH', JSON.stringify(mismatched));
  process.exitCode = 1;
}
console.log('WORKER_TRANSFER_JSON ' + JSON.stringify({ ...measurements, checks: checks.length, mismatched: mismatched.length }));
