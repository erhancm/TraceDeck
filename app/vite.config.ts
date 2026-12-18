import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Single-file output preserves the deploy model of the legacy graph_viewer.html:
// the Cloudflare Worker injects a loader into one self-contained HTML document and
// serves it. Everything (JS, CSS) is inlined — no runtime CDN/asset host — so the
// page still works offline / from file://.
export default defineConfig({
  root: 'src',
  plugins: [viteSingleFile()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
  test: {
    globals: true,
    // Parser tests use Uint8Array/DataView/TextDecoder — available in the default
    // node environment, so no jsdom needed for the pure layers.
    environment: 'node',
    include: ['../tests/**/*.test.ts'],
  },
});
