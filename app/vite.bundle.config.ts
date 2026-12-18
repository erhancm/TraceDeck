import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Builds the extracted modules into ONE self-contained IIFE that assigns window.LDV.
// This is the artifact spliced into the legacy graph_viewer.html during the strangler
// migration (see scripts/inline-bundle.mjs). Separate from vite.config.ts (the future
// standalone single-file app build).
export default defineConfig({
  build: {
    lib: {
      entry: resolve(__dirname, 'src/global.ts'),
      name: 'LDV',
      formats: ['iife'],
      fileName: () => 'ldv.global.js',
    },
    outDir: 'dist-bundle',
    emptyOutDir: true,
    // No hashing / single file so the splice script has a stable path.
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
