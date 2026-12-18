// Read-only share loader for /v/:token — the inline script injected into the viewer HTML.
//
// It lives in its own module (rather than a template literal inside index.js) so the
// script can be executed by a Jest test in a DOM shim: the error path renders
// `e.message`, and JSON.parse / DecompressionStream errors quote the attacker-supplied
// snapshot text. That text must reach the page as *text*, never as markup.

// JSON.stringify suffices for a JS string literal, but not for one inside an HTML
// <script> block: a literal "</script>" would close the element early. Escape the three
// HTML-significant characters; the decoded value is unchanged.
function scriptStringLiteral(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

export function buildShareLoaderScript(token) {
  return `
<script>
(function () {
  // Read-only share loader (Phase 2). Fetches the gzipped snapshot, decompresses it
  // in-browser, and hands it to the viewer's LabViewer.loadSnapshot() hook.
  var token = ${scriptStringLiteral(token)};
  function fail(msg) {
    // DOM APIs + textContent, never innerHTML: the message can quote bytes from the
    // shared snapshot (e.g. "Unexpected token '<', "<img onerror=...>"" from JSON.parse),
    // and this page is same-origin with the app, so injected markup would be live.
    var wrap = document.createElement('div');
    wrap.style.padding = '48px';
    wrap.style.fontFamily = '-apple-system,Segoe UI,Roboto,sans-serif';
    wrap.style.color = '#334155';
    var h2 = document.createElement('h2');
    h2.style.margin = '0 0 8px';
    h2.textContent = 'Link unavailable';
    var p = document.createElement('p');
    p.textContent = String(msg == null ? 'Unknown error.' : msg);
    wrap.appendChild(h2);
    wrap.appendChild(p);
    document.body.textContent = '';
    document.body.appendChild(wrap);
  }
  try { if (window.LabViewer) window.LabViewer.enterViewOnlyMode(); } catch (e) {}
  fetch('/api/snapshots/' + encodeURIComponent(token))
    .then(function (r) {
      if (r.status === 404 || r.status === 410) throw new Error('This link is invalid or has expired.');
      if (!r.ok) throw new Error('Could not load the shared view.');
      var encrypted = r.headers.get('X-Snapshot-Encrypted') === '1';
      return r.arrayBuffer().then(function (buf) { return { buf: buf, encrypted: encrypted }; });
    })
    .then(function (res) {
      if (!window.LabViewer) throw new Error('Viewer failed to initialize.');
      window.LabViewer.enterViewOnlyMode();
      return window.LabViewer.decodeSnapshotBlob(res.buf, res.encrypted);
    })
    .then(function (snapshot) {
      // The shared blob is untrusted input: apply the same project shape checks as
      // .lvproj import before exposing it as window.__SNAPSHOT__ or loading it.
      var validated = window.LabViewer.validateViewSnapshot(snapshot);
      window.__SNAPSHOT__ = validated;
      window.LabViewer.loadSnapshot(validated);
    })
    .catch(function (e) { fail(e.message || 'Unknown error.'); });
})();
</script>`;
}

// The viewer HTML embeds a nested document (report template) that also contains a
// </body> tag, so inject before the LAST occurrence to land at the real page end.
export function injectShareLoader(html, token) {
  const loader = buildShareLoaderScript(token);
  const idx = html.lastIndexOf("</body>");
  if (idx !== -1) return html.slice(0, idx) + loader + "\n" + html.slice(idx);
  return html + loader;
}
