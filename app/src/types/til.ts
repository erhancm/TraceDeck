// TIL (Tile) binary-file domain types. Leaf module — no runtime, no imports.

/** Classification of a detected object inside a .TIL file. */
export type TILObjectType = 'trace' | 'limit' | 'cf' | 'other';

/** One entry of a window's Display Data list: an object that window draws. */
export interface TILDisplayItem {
  /** The document-wide object handle, or null for a list's first entry (it stores none). */
  handle: number | null;
  /** The entry's description as TILE's dialog shows it ("Emission", "Limit -2dB"), or null. */
  label: string | null;
  /** The data object the handle resolves to, or null when the document does not name it. */
  name: string | null;
  /**
   * That object's GUID, when the document's handle table writes one (the newer saves do, the
   * older ones name the object alone). The table's label for an object is the user's to edit,
   * so the GUID — not the name — is what identifies the object the entry really draws.
   */
  guid?: string | null;
}

/** What a document's handle table says about one object. */
export interface TILHandleName {
  name: string;
  guid: string | null;
}

/** What produced an object, read from the object's own text fields. */
export type TILObjectOrigin = 'measurement' | 'equation' | 'file' | 'correction';

/**
 * One data object extracted from a .TIL file. For trace/limit types `data` holds
 * {x, y} points; for cf/other it holds a flat scalar array. pointCount mirrors
 * data.length and is kept for callers that only need the count.
 *
 * A Tile data object also carries its own text: `spec` is the expression or source
 * file that produced it ("raw_QP+ccf_Total", "CISPR11_CLASSB_GROUP1_30M1G.dat"),
 * `sourcePath` the folder it was loaded from, `note` any prose it carries, and
 * `origin` the Data Editor's Type column. All are best-effort and null when the
 * record does not hold them.
 */
export interface TILObject {
  name: string;
  type: TILObjectType;
  /**
   * The object's GUID as the document writes it after its name, or null when the record has
   * none. It is the identity a window's Display Data entry shares with the object, whatever
   * name the document's own table gives it.
   */
  guid?: string | null;
  byteOffset: number;
  dataStart: number;
  data: Array<{ x: number; y: number }> | number[];
  pointCount: number;
  spec?: string | null;
  sourcePath?: string | null;
  note?: string | null;
  origin?: TILObjectOrigin;
  /**
   * Display name for the import UI, when the object's own name is not the useful one.
   * A conducted limit that only referenced an external table gets the resolved standard's
   * name ("CISPR 11 Class B QP (CE)"); most objects leave this unset and keep `name`.
   */
  label?: string | null;
  /**
   * Where the points came from. `standard` marks a limit object whose data was resolved
   * from a built-in table because the file stored only a reference to it — the note says
   * which table, so a report cannot pass it off as the file's own numbers.
   */
  dataSource?: 'file' | 'standard';
}

/**
 * One box of TILE's Graph Setup dialog, in percent of the graph area.
 *
 * The four slots are (height, left, top, width) — pinned by a controlled diff: setting
 * Legend → Left to 37 % moved the second value of the legend box and nothing else in the
 * record.
 */
export interface TILBoxPercent {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** Result of parsing one .TIL byte buffer. */
export interface TILParseResult {
  objects: TILObject[];
  /**
   * Radiated or conducted, from the document's own wording and band. The workspace uses
   * it to land the import in the right role and to file it under a matching test.
   */
  category?: import('./project').EmissionCategory;
  /** Object URL for the embedded PNG preview, or null (also null in non-browser envs). */
  pngUrl: string | null;
  /** Report-metadata suggestions, when extracted. Optional — added by the richer path. */
  metaCandidates?: TILMetaCandidate[];
  /** The document's own title, which the file name does not always match. */
  documentTitle?: string | null;
  /**
   * When the test session ran, as an ISO date-time read from the first object stamp the
   * document carries. Null when the file stores no stamp (older saves). TILE prints this
   * date in the document's tables; the importer uses it for the run's date instead of the
   * day the file happened to be imported.
   */
  profileDate?: string | null;
  /**
   * Every distinct date stamp in the document, oldest first. A reused profile keeps its
   * original first stamp while the sweeps carry the later session's stamps, so the
   * workspace can offer the latest day as a correction to `profileDate`.
   */
  dateStamps?: string[];
  /** Captions of the graph/table windows the document opens (user-typed labels). */
  windows?: string[];
  /**
   * The same windows with their kind, the series each one draws in legend order
   * (`['Limit', 'Emission']`) and the objects each one draws (`members`) — the window's own
   * Display Data selection, read out of the window record and resolved through the document's
   * handle table. `members` is empty for a document that carries no such list (or names none
   * of its handles), and a window is then a label plus its series, with no membership.
   */
  graphs?: Array<{
    name: string;
    kind: 'graph' | 'table';
    series?: string[];
    /** The objects this window draws, in the order its Display Data dialog lists them. */
    display?: TILDisplayItem[];
    /** The names of those objects, deduped — this window's membership. */
    members?: string[];
    /** The window's own Graph Setup block, as far as the record has been decoded. */
    setup?: {
      title?: string;
      line1?: string;
      xMinHz?: number;
      xMaxHz?: number;
      yMax?: number;
      plotBox?: TILBoxPercent;
      legendBox?: TILBoxPercent;
      legendBackgroundEnum?: number;
      xTitle?: string;
      yTitle?: string;
    };
  }>;
}

/**
 * A report-metadata suggestion pulled from a TIL property object.
 * targetKey names a built-in doc field, or null for a custom field named `label`.
 */
export interface TILMetaCandidate {
  label: string;
  value: string;
  targetKey: string | null;
}

/** Per-file outcome when batch-importing multiple dropped .TIL files. */
export interface TILBatchResult {
  file: File;
  objects: TILObject[];
  error: string | null;
}
