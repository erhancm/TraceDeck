// Splices the built IIFE bundle (dist-bundle/ldv.global.js) into ../graph_viewer.html
// between the LDV markers. Idempotent: re-running replaces the previous inlined block.
//
//   Markers (must already exist in graph_viewer.html):
//     <!-- LDV:BUNDLE:START -->
//     <script>/* generated */</script>
//     <!-- LDV:BUNDLE:END -->
//
// Run via `npm run wire` after `npm run bundle`.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const bundlePath = resolve(__dirname, '../dist-bundle/ldv.global.js');
const htmlPath = resolve(__dirname, '../../graph_viewer.html');

const START = '<!-- LDV:BUNDLE:START -->';
const END = '<!-- LDV:BUNDLE:END -->';

const bundle = readFileSync(bundlePath, 'utf8').trimEnd();
const html = readFileSync(htmlPath, 'utf8');

const startIdx = html.indexOf(START);
const endIdx = html.indexOf(END);
if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
  console.error(`Markers not found in ${htmlPath}. Add:\n${START}\n<script></script>\n${END}`);
  process.exit(1);
}

// Guard against a </script> inside the bundle prematurely closing our script tag.
const safeBundle = bundle.replace(/<\/script>/gi, '<\\/script>');
const replacement = `${START}\n<script>\n${safeBundle}\n</script>\n${END}`;

const next = html.slice(0, startIdx) + replacement + html.slice(endIdx + END.length);
writeFileSync(htmlPath, next);
console.log(`Inlined ${bundle.length} bytes of LDV bundle into graph_viewer.html`);
