// Entry point of the public demo Worker. See demo-router.js; deployed with wrangler.demo.toml.
import { ASSETS } from "./bundled-assets.js";
import { handleDemo, markDemoHtml } from "./demo-router.js";
import DEMO_PROJECT from "../../samples/demo-project.lvproj";

const DEMO_ASSETS = {
  demoHtml: markDemoHtml(ASSETS.viewerHtml),
  vendorFiles: ASSETS.vendorFiles,
  vendorHashes: ASSETS.vendorHashes,
  demoProject: DEMO_PROJECT,
};

export default {
  fetch(request) {
    return handleDemo(request, DEMO_ASSETS);
  },
};
