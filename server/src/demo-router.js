// Routing for the public demo Worker (demo.tracedeck.erhancm.com).
//
// The demo is the same viewer with no storage behind it: no D1, R2, KV or Access. It serves
// the editor shell marked with <meta name="tracedeck-demo"> (the viewer then opens the
// synthetic sample project and locks Cloud Save and Share View), the vendor libraries and
// the sample project. Every API path answers 404, so nothing a visitor does reaches a server.

import { serveEditor } from "./html-routes.js";
import { serveVendorAsset } from "./lib/vendor-assets.js";
import { json, methodNotAllowed, securityHeaders } from "./lib/http.js";

export const DEMO_META = '<meta name="tracedeck-demo" content="1">';

/** Insert the demo marker into the document's own <head> (the first one in the file). */
export function markDemoHtml(html) {
  const i = html.indexOf("<head>");
  if (i < 0) throw new Error("viewer shell has no <head>");
  return html.slice(0, i + 6) + "\n" + DEMO_META + html.slice(i + 6);
}

const READ = ["GET", "HEAD"];

export function handleDemo(request, assets) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const { pathname } = url;

  if (pathname === "/" || pathname === "/graph_viewer.html") {
    return serveEditor(assets.demoHtml, method);
  }
  if (!READ.includes(method)) return methodNotAllowed(READ);

  if (pathname.startsWith("/vendor/")) {
    return serveVendorAsset(assets.vendorFiles, assets.vendorHashes, pathname.slice("/vendor/".length), {
      version: url.searchParams.get("v"),
      ifNoneMatch: request.headers.get("If-None-Match"),
      method,
    });
  }
  if (pathname === "/samples/demo-project.lvproj") {
    return new Response(method === "HEAD" ? null : assets.demoProject, {
      status: 200,
      headers: securityHeaders({
        "Content-Type": "application/gzip",
        "Cache-Control": "public, max-age=300",
      }),
    });
  }
  if (pathname === "/robots.txt") {
    return new Response("User-agent: *\nAllow: /\n", {
      headers: securityHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" }),
    });
  }
  return json({ error: "Not available in the TraceDeck demo." }, 404);
}
