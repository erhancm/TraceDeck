// Which emission category a .TIL document is, from what the document itself says.
//
// The parser hands over the objects and graph windows it read; this module looks at their
// wording first (a conducted limit's spec says "CISPR11 CE - QP limit - AC pwr", a
// radiated window says "DO160D Radiated emissions") and falls back to the band. The file
// name is not available here — the workspace may use it as a tie-breaker — but the
// document's own content is the stronger evidence anyway.

import type { EmissionCategory } from '../types/project';
import { categoryFromRange, categoryFromText, inferEmissionCategory } from '../core/emission';

export interface TILEmissionInput {
  documentTitle?: string | null;
  windows?: string[];
  graphs?: Array<{
    name?: string;
    setup?: {
      title?: string;
      line1?: string;
      xMinHz?: number;
      xMaxHz?: number;
    };
  }>;
  objects?: Array<{
    name?: string;
    label?: string | null;
    spec?: string | null;
    note?: string | null;
    type?: string;
    data?: Array<{ x?: number; y?: number }> | number[];
  }>;
}

/** The category the document names, or its band when it names neither. */
export function detectTILEmissionCategory(input: TILEmissionInput): EmissionCategory {
  const graphs = input.graphs || [];
  const objects = input.objects || [];
  const text = [
    input.documentTitle || '',
    ...(input.windows || []),
    ...graphs.map((g) => [g && g.name, g && g.setup && g.setup.title, g && g.setup && g.setup.line1].filter(Boolean).join(' ')),
    ...objects.map((o) => [o && o.name, o && o.label, o && o.spec, o && o.note].filter(Boolean).join(' ')),
  ].join(' ');

  const byText = categoryFromText(text);
  if (byText) return byText;

  // No wording either way: the band decides. The sweep objects are the measurement;
  // graph setup axes are the second source for a window whose data is only in a picture.
  let min = Infinity;
  let max = -Infinity;
  const visit = (value: number) => {
    if (!Number.isFinite(value)) return;
    if (value < min) min = value;
    if (value > max) max = value;
  };
  objects.forEach((object) => {
    const data = object && object.data;
    if (!Array.isArray(data) || data.length === 0) return;
    const first = data[0] as { x?: number };
    const last = data[data.length - 1] as { x?: number };
    if (first && typeof first === 'object') visit(Number(first.x));
    if (last && typeof last === 'object') visit(Number(last.x));
  });
  graphs.forEach((graph) => {
    const setup = graph && graph.setup;
    if (!setup) return;
    if (Number.isFinite(setup.xMinHz)) visit(Number(setup.xMinHz) / 1e6);
    if (Number.isFinite(setup.xMaxHz)) visit(Number(setup.xMaxHz) / 1e6);
  });

  return inferEmissionCategory({
    text: '',
    rangeMin: min,
    rangeMax: max,
  });
}

/** The category a file name names, used when the document itself is silent. */
export function categoryFromFileName(name: string): EmissionCategory | null {
  return categoryFromText(String(name || ''));
}

/** Exposed for tests that want the band rule alone. */
export { categoryFromRange };
