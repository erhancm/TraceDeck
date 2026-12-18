// Phase 1 entry stub.
//
// The live application is still the monolithic graph_viewer.html at the repo root.
// This modular source tree is being extracted underneath it, bottom-up, per the
// agreed architecture:
//
//   types/  ->  core/  ->  parsers/  ->  state/  ->  services/ + chart/
//           ->  ui/    ->  report/ + export/  ->  boot/  ->  main.ts
//
// Layers land with tests before the layer above imports them. Nothing here is
// wired into the running app yet; core/ and parsers/ are the tested foundation.
import { parseTILBinary } from './parsers/til';

// Prove the extracted parser is importable end-to-end from the entry (tree-shaken
// out of any real build until actually used by UI code).
export { parseTILBinary };
