// The printable report's document spec: one description of pages and charts that both the
// ordinary graph report and the comparison report hand to the same A4 shell.
//
// A spec is pure data. `openReportDocument` (shell.ts) is the only place that touches the
// report window, so the page builders stay testable and both report types share one page
// model, one footer and one continuous page numbering.

export interface ReportChartSpec {
  canvasId: string;
  datasets: unknown[];
  options: Record<string, unknown>;
}

export interface ReportPageSpec {
  /** The header-block title for this page (plain text; the shell escapes it). */
  heading: string;
  /** Inner HTML between the page header and footer. */
  bodyHtml: string;
  charts: ReportChartSpec[];
  pageClass?: string;
}

export interface ReportSectionSpec {
  /** Stable key for tests/debugging, e.g. "comparison" or "graph:h1". */
  key: string;
  /** Short label for the section, e.g. "Measurement Comparison" / "View 2 of 5 — …". */
  label: string;
  pages: ReportPageSpec[];
}

export interface ReportDocumentSpec {
  title: string;
  generatedAt: string;
  footerRight: string;
  sections: ReportSectionSpec[];
  autoPrint?: boolean;
  /** Popup-blocked / write-failure message hook (added by the app glue). */
  notify?: (message: string) => void;
}
