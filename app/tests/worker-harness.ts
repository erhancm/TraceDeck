// Shared harness for tests that exercise the real embedded worker source.
//
// The worker lives inside graph_viewer.html as a template string and is not exported as a
// module, so these tests extract it and run it against a minimal `self` shim. Keeping the
// extraction here stops each worker test from carrying its own copy of the marker parsing.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const HTML = readFileSync(resolve(__dirname, '../../graph_viewer.html'), 'utf8');
const INDENT = 8; // worker scope indentation inside the embedded worker string

export function extractWorkerSource(html: string = HTML): string {
  const marker = 'const workerCode = `';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('workerCode template not found');
  const end = html.indexOf('`;', start);
  if (end < 0) throw new Error('end of workerCode template not found');
  const src = html.slice(start + marker.length, end);
  if (src.includes('${')) throw new Error('workerCode uses ${} interpolation; extraction needs updating');
  return src;
}

// Pull a single function out of the embedded worker string by name. Used by tests that
// need the real implementation in isolation (parity against the TS twin, cache behaviour).
export function extractFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in graph_viewer.html`);
  const end = src.indexOf('\n' + ' '.repeat(INDENT) + '}', start);
  if (end < 0) throw new Error(`end of function ${name} not found in graph_viewer.html`);
  return src.slice(start, end + INDENT + 2);
}

export type WorkerHarness = {
  send: (type: string, payload?: any) => void;
  out: any[];
  last: (type: string) => any;
  stats: () => any;
};

export function makeWorker(transform?: (src: string) => string): WorkerHarness {
  let src = extractWorkerSource();
  if (transform) src = transform(src);
  const out: any[] = [];
  const self = { onmessage: null as null | ((e: any) => void), postMessage: (m: any) => out.push(m) };
  new Function('self', src)(self);
  if (!self.onmessage) throw new Error('worker did not register self.onmessage');
  const send = (type: string, payload: any = {}) => self.onmessage!({ data: { type, payload } });
  const last = (type: string) => out.filter((m) => m.type === type).slice(-1)[0];
  const stats = () => {
    send('STORE_STATS');
    return last('STORE_STATS_RESULT').payload;
  };
  return { send, out, last, stats };
}

export function addTrace(w: WorkerHarness, id: string, freqs: number[], amps: number[]) {
  w.send('ADD_TRACE', {
    id,
    freqs: new Float64Array(freqs).buffer,
    amps: new Float64Array(amps).buffer,
  });
}

export const VIEW = { xMin: 0, xMax: 100, targetPoints: 100, activeLimitKeys: [], customLimitsData: {} };

export function render(w: WorkerHarness, view: any = VIEW) {
  w.send('REQUEST_VIEWPORT_DATA', view);
  return w.last('RENDER_DATA').payload;
}
