// The viewer shell and the self-hosted vendor libraries, imported as text and shared by the
// production Worker (index.js) and the public demo Worker (demo.js).

import VIEWER_HTML from "../../graph_viewer.html" with { type: "text" };
import { vendorHash, versionVendorHtml } from "./lib/vendor-assets.js";

// Self-hosted libraries served from /vendor/* (same-origin for a strict CSP).
import LIB_HAMMER from "../../vendor/hammer.min.js" with { type: "text" };
import LIB_CHART from "../../vendor/chart.umd.min.js" with { type: "text" };
import LIB_ZOOM from "../../vendor/chartjs-plugin-zoom.min.js" with { type: "text" };
import LIB_ANNOTATION from "../../vendor/chartjs-plugin-annotation.min.js" with { type: "text" };
import LIB_PAPAPARSE from "../../vendor/papaparse.min.js" with { type: "text" };

const VENDOR_FILES = {
  "hammer.min.js": LIB_HAMMER,
  "chart.umd.min.js": LIB_CHART,
  "chartjs-plugin-zoom.min.js": LIB_ZOOM,
  "chartjs-plugin-annotation.min.js": LIB_ANNOTATION,
  "papaparse.min.js": LIB_PAPAPARSE,
};

// Content-hash each vendor file once at startup; the viewer shell's script tags and
// the vendor route share the same map so a request only stays `immutable` while the
// URL still matches the bytes being served.
const VENDOR_HASHES = Object.fromEntries(
  Object.entries(VENDOR_FILES).map(([name, code]) => [name, vendorHash(code)]),
);
const VERSIONED_VIEWER_HTML = versionVendorHtml(VIEWER_HTML, VENDOR_HASHES);

export const ASSETS = {
  viewerHtml: VERSIONED_VIEWER_HTML,
  vendorFiles: VENDOR_FILES,
  vendorHashes: VENDOR_HASHES,
};
