// The printable report's A4 shell: one window, one stylesheet, one page writer, one chart
// factory. Both the ordinary graph report and the comparison report hand it a document
// spec (spec.ts), so page furniture and print lifecycle cannot drift between them.

import { escHtml } from '../core/format';
import type { ReportChartSpec, ReportDocumentSpec, ReportPageSpec } from './spec';

// Ported from the monolith's report template; the selectors and measurements are the ones
// existing printed reports were laid out with. Comparison-only classes are appended at the
// end and do not change the graph pages.
export const REPORT_CSS = `
* { box-sizing: border-box; }
body { background: #cbd5e1; margin: 0; padding: 20px 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; }
.no-print-bar { position: fixed; top: 0; left: 0; right: 0; height: 48px; background: #ffffff; border-bottom: 1px solid #e2e8f0; display: flex; gap: 10px; align-items: center; justify-content: center; z-index: 10000; box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08); }
.control-btn { padding: 7px 16px; border-radius: 6px; border: none; font-weight: 600; font-size: 0.82rem; cursor: pointer; }
.control-btn:disabled { cursor: wait; opacity: 0.65; }
.control-btn.primary { background: #2563eb; color: #fff; }
.control-btn.secondary { background: #f1f5f9; color: #334155; }
.a4-document-container { margin-top: 52px; display: flex; flex-direction: column; align-items: center; gap: 25px; }
.a4-page { background: #ffffff; width: 210mm; height: 297mm; padding: 15mm 20mm; box-shadow: 0 4px 12px rgba(15, 23, 42, 0.15); box-sizing: border-box; position: relative; display: flex; flex-direction: column; overflow: hidden; }
.charts-flex { flex: 1 1 auto; display: flex; flex-direction: column; gap: 8px; min-height: 0; }
.chart-block { position: relative; width: 100%; min-height: 0; }
.chart-block.overview { max-height: 190mm; }
.chart-block.overview:not(.has-zoom-grid) { flex: 0 1 auto; aspect-ratio: 5 / 3; }
.chart-block.overview.has-zoom-grid { flex: 2 1 0; max-height: 110mm; }
.zoom-grid { flex: 3 1 0; display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; min-height: 0; }
.zoom-grid.single { grid-template-columns: 1fr; }
.zoom-cell { display: flex; flex-direction: column; min-height: 0; }
.zoom-cell .zoom-caption { font-size: 0.62rem; color: #475569; margin: 0 0 2px 0; }
.zoom-cell .chart-block { flex: 1 1 auto; }
.header-block { border-bottom: 3px solid #2563eb; padding-bottom: 8px; margin-bottom: 16px; display: flex; justify-content: space-between; align-items: flex-end; flex-shrink: 0; }
.header-block h1, .header-block h2 { margin: 0; }
.graph-section { margin-bottom: 20px; }
.graph-section:last-child { margin-bottom: 0; }
.meta-panel { margin-bottom: 14px; flex-shrink: 0; max-height: 70mm; overflow: hidden; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 14px; }
.meta-grid { display: grid; grid-template-columns: repeat(3, 1fr); column-gap: 18px; row-gap: 8px; }
.meta-item { min-width: 0; }
.meta-label { font-size: 0.6rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; margin-bottom: 1px; }
.meta-value { font-size: 0.82rem; color: #0f172a; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta-long { margin-top: 8px; padding-top: 8px; border-top: 1px solid #e2e8f0; }
.meta-long .meta-value-clamp { font-size: 0.78rem; font-weight: 400; white-space: pre-wrap; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.chart-title { font-size: 0.9rem; font-weight: 700; margin: 0 0 6px 0; color: #0f172a; border-left: 3px solid #2563eb; padding-left: 8px; }
.chart-title.stick { flex-shrink: 0; }
.chart-frame { position: relative; width: 100%; height: 95mm; margin-bottom: 12px; }
.data-tables { font-size: 0.75rem; }
.data-tables.fill { flex: 1 1 auto; min-height: 0; overflow: hidden; }
table { width: 100%; border-collapse: collapse; font-size: 0.75rem; margin-top: 8px; }
th, td { padding: 6px 10px; border-bottom: 1px solid #e2e8f0; text-align: left; }
th { background: #eff6ff; color: #1e40af; font-weight: 700; font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.03em; }
tbody tr:nth-child(even) { background: #f8fafc; }
.remove-btn, .action-col { display: none !important; }
.page-num { font-size: 0.68rem; color: #fff; background: #2563eb; padding: 2px 10px; border-radius: 10px; font-weight: 600; }
.graph-badge { display: inline-block; background: #2563eb; color: #fff; font-size: 0.6rem; padding: 2px 8px; border-radius: 10px; margin-left: 8px; vertical-align: middle; }
.report-footer { flex-shrink: 0; display: flex; justify-content: space-between; font-size: 0.62rem; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 6px; margin-top: 10px; }
.report-error { margin: 12px auto 0; max-width: 186mm; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; padding: 8px 12px; border-radius: 6px; font-size: 0.78rem; }
.compare-summary { font-size: 0.78rem; color: #334155; margin-bottom: 8px; }
.compare-summary strong { color: #0f172a; }
.compare-caption { font-size: 0.64rem; color: #475569; margin: 4px 0 0; }
.figure-title { font-size: 0.9rem; font-weight: 700; margin: 8px 0 4px; color: #0f172a; border-left: 3px solid #2563eb; padding-left: 8px; }
.figure-title.spaced { margin-top: 10px; }
.figure-caption { font-size: 0.62rem; color: #64748b; margin: 2px 0 6px; }
.table-note { font-size: 0.62rem; color: #64748b; margin: -2px 0 4px; }
.compare-swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: middle; }
.compare-swatch.cp-0 { background: #2563eb; }
.compare-swatch.cp-1 { background: #10b981; }
.compare-swatch.cp-2 { background: #8b5cf6; }
.compare-swatch.cp-3 { background: #f59e0b; }
.compare-swatch.cp-4 { background: #06b6d4; }
.compare-swatch.cp-5 { background: #ec4899; }
.compare-swatch.cp-6 { background: #f43f5e; }
.compare-swatch.cp-7 { background: #84cc16; }
.compare-swatch.cp-8 { background: #0ea5e9; }
.compare-swatch.cp-9 { background: #a855f7; }
.compare-name { font-weight: 700; }
.compare-sub { font-size: 0.66rem; color: #64748b; margin-top: 1px; }
.status-pass { color: #059669; font-weight: 700; }
.status-fail { color: #dc2626; font-weight: 700; }
.status-pending { color: #d97706; font-weight: 700; }
.status-notrun, .status-notplanned { color: #64748b; font-weight: 700; }
.tbl-exceed { color: #ef4444; font-weight: 700; }
.tbl-muted { font-size: 0.75rem; color: #64748b; }
.tbl-muted-strong { font-weight: 700; color: #64748b; }
.measurement-table td { vertical-align: top; }
.measurement-table .num { color: #64748b; font-weight: 700; white-space: nowrap; }
.appendix-caption { font-size: 0.7rem; color: #334155; margin: 0 0 8px; }
.appendix-caption strong { color: #0f172a; }
@media print {
    @page { size: A4 portrait; margin: 12mm; }
    body { background: none; padding: 0; margin: 0; }
    .no-print-bar { display: none !important; }
    .a4-document-container { margin-top: 0; gap: 0; }
    .a4-page { width: auto; height: 273mm; padding: 0; box-shadow: none; page-break-after: always; page-break-inside: avoid; overflow: hidden; }
    .a4-page:last-child { page-break-after: avoid; }
}
`;

function inlineScriptTag(element: Element): string {
  const text = element.textContent || '';
  return '<script>' + text.replace(/<\/script>/gi, '<\\/script>') + '</script>';
}

function findInlineScript(marker: string): Element | null {
  const scripts = Array.from(document.querySelectorAll('script:not([src])'));
  for (const script of scripts) {
    const text = script.textContent || '';
    // The app's own bundle mentions /vendor/... and the library names in its source;
    // it is not the library. Only an export's inlined vendor copy matches the header.
    if (text.indexOf('var LDV=') !== -1) continue;
    if (text.indexOf(marker) !== -1) return script;
  }
  return null;
}

function vendorTag(id: string, src: string, marker: string): string {
  const element = document.getElementById(id);
  if (element && element.textContent) return inlineScriptTag(element);
  const inline = findInlineScript(marker);
  if (inline) return inlineScriptTag(inline);
  return '<script src="' + src + '"></script>';
}

/** Chart.js and the annotation plugin, inline when the app is an offline export. */
function vendorTags(): string {
  return vendorTag('td-vendor-chartjs', '/vendor/chart.umd.min.js', 'Chart.js v')
    + vendorTag('td-vendor-annotation', '/vendor/chartjs-plugin-annotation.min.js', 'chartjs-plugin-annotation v');
}

function flattenPages(spec: ReportDocumentSpec): ReportPageSpec[] {
  const pages: ReportPageSpec[] = [];
  spec.sections.forEach((section) => { pages.push.apply(pages, section.pages); });
  return pages;
}

function pageScriptNonce(): string {
  try {
    // The response nonce is readable as the IDL .nonce property (getAttribute hides it).
    // CSP style-src-elem requires it on the popup's <style>; about:blank inherits the
    // opener's policy, so without the nonce the report would render unstyled.
    const script = document.querySelector('script[nonce]') as HTMLScriptElement | null;
    const nonce = String((script && script.nonce) || '');
    return /^[A-Za-z0-9+/]+={0,2}$/.test(nonce) ? nonce : '';
  } catch {
    return '';
  }
}

function reportHtml(spec: ReportDocumentSpec, tags: string, nonce = ''): string {
  // The popup is an about:blank document, so give it a base URL before any relative
  // /vendor reference: an offline export has those scripts inline and needs no base.
  let base = '';
  try { base = location.href; } catch { base = ''; }
  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n'
    + '<meta charset="UTF-8">\n'
    + (base ? '<base href="' + escHtml(base) + '">\n' : '')
    + '<title>' + escHtml(spec.title) + '</title>\n'
    + tags + '\n'
    + '<style' + (nonce ? ' nonce="' + nonce + '"' : '') + '>' + REPORT_CSS + '</style>\n'
    + '</head>\n<body>\n'
    + '<div class="no-print-bar">'
    + '<button class="control-btn primary" id="report-print" disabled>Preparing the report…</button>'
    + '<button class="control-btn secondary" id="report-close">Close Preview</button>'
    + '</div>\n'
    + '<div class="a4-document-container" id="report-container"></div>\n'
    + '</body>\n</html>';
}

function waitForLibraries(win: Window): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (win.closed) { resolve(false); return; }
      let ok = false;
      try {
        ok = win.document.readyState === 'complete'
          && typeof (win as unknown as { Chart?: unknown }).Chart === 'function';
      } catch {
        ok = false;
      }
      if (ok) { resolve(true); return; }
      if (Date.now() - started > 10000) { resolve(false); return; }
      setTimeout(tick, 50);
    };
    tick();
  });
}

function whenFontsReady(win: Window): Promise<void> {
  return new Promise((resolve) => {
    try {
      const fonts = win.document.fonts;
      if (!fonts || !fonts.ready) { resolve(); return; }
      fonts.ready.then(() => resolve(), () => resolve());
    } catch {
      resolve();
    }
  });
}

function nextFrame(win: Window): Promise<void> {
  return new Promise((resolve) => {
    try {
      win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
    } catch {
      setTimeout(resolve, 16);
    }
  });
}

function writePages(win: Window, spec: ReportDocumentSpec): void {
  const doc = win.document;
  const container = doc.getElementById('report-container');
  if (!container) return;
  const pages = flattenPages(spec);
  const total = pages.length;
  pages.forEach((page, index) => {
    const pageEl = doc.createElement('div');
    pageEl.className = 'a4-page' + (page.pageClass ? ' ' + page.pageClass : '');
    pageEl.innerHTML = '<div class="header-block"><div><h2>' + escHtml(page.heading) + '</h2></div>'
      + '<div class="page-num">Page ' + (index + 1) + ' of ' + total + '</div></div>'
      + page.bodyHtml
      + '<div class="report-footer"><span>Generated ' + escHtml(spec.generatedAt) + '</span>'
      + '<span>' + escHtml(spec.footerRight) + '</span></div>';
    container.appendChild(pageEl);
  });
}

function drawCharts(win: Window, pages: ReportChartSpec[]): { drawn: number; failed: number } {
  const ChartCtor = (win as unknown as { Chart?: new (canvas: Element, config: unknown) => unknown }).Chart;
  const doc = win.document;
  let drawn = 0;
  let failed = 0;
  if (typeof ChartCtor !== 'function') return { drawn, failed: pages.length };
  pages.forEach((job) => {
    const canvas = doc.getElementById(job.canvasId);
    if (!canvas) { failed += 1; return; }
    try {
      new ChartCtor(canvas, { type: 'line', data: { datasets: job.datasets }, options: job.options });
      drawn += 1;
    } catch (err) {
      failed += 1;
      if (typeof console !== 'undefined') console.error('report chart failed', job.canvasId, err);
    }
  });
  return { drawn, failed };
}

function showError(win: Window, message: string): void {
  const doc = win.document;
  const container = doc.getElementById('report-container');
  if (!container) return;
  const banner = doc.createElement('div');
  banner.className = 'report-error';
  banner.textContent = message;
  if (container.parentElement) container.parentElement.insertBefore(banner, container);
  else doc.body.appendChild(banner);
}

/**
 * Open a report window from a spec and draw it. Returns the window, or null when the
 * browser blocked the pop-up (the spec's notify hook explains what to do).
 *
 * The document is written before any page is built so the popup is a real window with its
 * own Chart.js; the parent then lays out pages and creates the charts, waiting for fonts and
 * one layout frame. The Print button stays disabled until every chart has been created.
 */
export function openReportDocument(spec: ReportDocumentSpec): Window | null {
  let win: Window | null = null;
  try {
    win = window.open('', '_blank');
  } catch {
    win = null;
  }
  if (!win) {
    if (spec.notify) spec.notify('The report window was blocked. Allow pop-ups for this site, then print again.');
    return null;
  }

  const tags = vendorTags();
  try {
    win.document.open();
    win.document.write(reportHtml(spec, tags, pageScriptNonce()));
    win.document.close();
  } catch (err) {
    if (spec.notify) spec.notify('The report window could not be opened. Try again, or allow pop-ups for this site.');
    try { win.close(); } catch { /* already gone */ }
    return null;
  }

  const pages = flattenPages(spec);
  const charts = pages.reduce<ReportChartSpec[]>((all, page) => all.concat(page.charts || []), []);

  const finish = (withCharts: boolean) => {
    const printBtn = win!.document.getElementById('report-print') as HTMLButtonElement | null;
    if (printBtn) {
      printBtn.disabled = false;
      printBtn.textContent = '🖨️ Print (Ctrl+P)';
      printBtn.addEventListener('click', () => win!.print());
    }
    const closeBtn = win!.document.getElementById('report-close');
    if (closeBtn) closeBtn.addEventListener('click', () => win!.close());
    if (spec.autoPrint && withCharts) setTimeout(() => { try { win!.print(); } catch { /* closed */ } }, 300);
    try { win!.focus(); } catch { /* blocked */ }
  };

  waitForLibraries(win).then((ready) => {
    if (win!.closed) return;
    writePages(win!, spec);
    if (!ready) {
      showError(win!, 'The chart library could not be loaded, so the figures are blank. The tables below are still printable.');
      finish(false);
      return;
    }
    whenFontsReady(win!).then(() => nextFrame(win!).then(() => {
      if (win!.closed) return;
      const result = drawCharts(win!, charts);
      if (result.failed > 0) {
        showError(win!, result.drawn + ' of ' + (result.drawn + result.failed)
          + ' figures could not be drawn. The tables are still printable.');
      }
      finish(true);
    }));
  });

  return win;
}
