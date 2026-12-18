// IIFE bundle entry: exposes the extracted modules on `window.LDV` so the legacy
// graph_viewer.html can consume them while the strangler migration proceeds. Built
// by `npm run bundle` (vite lib, IIFE, global name LDV) and spliced into
// graph_viewer.html by `npm run wire`.
//
// Exposing a broad surface is harmless — the monolith only *uses* what it has been
// wired to (inline copies deleted + aliased to LDV.*). Each migration phase deletes
// more inline copies and points them here, shrinking the monolith.

export { escHtml, customFieldDomId, genId } from './core/format';
export {
  isModelArray,
  toModelArray,
  toModelArrayOrEmpty,
  copyModelArray,
  toTraceBuffer,
} from './core/model-array';
export {
  projectNameKey,
  findProjectByName,
  decideLocalSaveTarget,
} from './core/project-name';
export {
  locateXIndex,
  getViewportSample,
  buildTraceEnvelope,
  getEnvelopeSample,
  logInterpolate,
  computeAutoRange,
  mergeSortedPointsDedupeMax,
} from './core/signal';
export { getLimitAtFreq, CUSTOM_DO160_LIMITS } from './core/limits';
export {
  EMISSION_CATEGORIES,
  CATEGORY_LABELS,
  CATEGORY_UNITS,
  CATEGORY_VIEWS,
  CATEGORY_POLARITIES,
  CATEGORY_DEFAULT_VIEWS,
  CONDUCTORS,
  CONDUCTOR_LABELS,
  CONDUCTOR_SHORT,
  conductorLabel,
  isConductor,
  categoryLabel,
  categoryUnit,
  categoryViews,
  categoryDefaultViews,
  categoryPolarities,
  categoryFromText,
  categoryFromRange,
  inferEmissionCategory,
  isEmissionCategory,
} from './core/emission';
export {
  CONDUCTED_LIMIT_TEMPLATES,
  conductedLimitDefinition,
  conductedLimitTemplate,
  conductedLimitDefKey,
} from './parsers/conducted-limits';
export { detectPreviewPane } from './core/preview-pane';
export { calculatePeaksForTrace, calculatePeaksForPrint } from './core/peaks';
export { pickTraceColor, traceColors } from './core/color';
export {
  createDrawBudget,
  nextDrawBudget,
  interactiveTargetPoints,
  DRAW_BUDGET_MIN,
  DRAW_BUDGET_MAX,
  DRAW_BUDGET_MIN_PER_TRACE,
} from './chart/draw-budget';
export {
  filterNamesByTerms,
  filterObjects,
  isImportableType,
  matchesTypeFilter,
  typeCounts,
  objectSearchText,
  suggestCombinedName,
  suggestMergeLabel,
  newTabTarget,
  planTabAssignments,
  ruleSourceFiles,
  ruleObjectNames,
  ruleObjects,
  ruleObjectInstances,
  ruleObjectKey,
  ruleOutputName,
  ruleOutputCounts,
  totalStagedCounts,
  mergeRulePoints,
  ruleOutputs,
} from './core/import-rules';

export {
  planImportSet,
  conductorFromValue,
  conductorFromFileName,
  modeFromFile,
  importSetIsReady,
  importSetPolarities,
} from './core/import-set';

export {
  parseTILBinary,
  readCString,
  findAllMarkerPositions,
  extractFloatArrayAbsolute,
  extractTILMetaCandidates,
  extractTILDocumentTitle,
  extractTILWindowTitles,
  extractTILGraphs,
  mapTILMetaLabel,
  summarizeTILBatchFile,
} from './parsers/til';
export { parseBinaryResultBuffer } from './parsers/binary-result';
export { parseCsvRows } from './parsers/csv';
export { detectTILEmissionCategory, categoryFromFileName } from './parsers/emission-category';

export { deriveSnapshotKey, encryptSnapshotBytes, decryptSnapshotBytes } from './services/crypto';
export {
  gzipCompressToBase64,
  gzipCompressToBytes,
  gzipDecompressFromBase64,
  gunzipJson,
  gunzipToString,
} from './services/compression';
export {
  writeChunksAtomic,
  chunkedWrite,
  chunkedWriteRaw,
  chunkedRead,
  readChunkedState,
  chunkedDelete,
  readLocalProjectManifest,
  writeLocalProjectManifest,
  readRecentProjects,
  pushRecentProject,
  readLastOpenedProject,
  writeLastOpenedProject,
  clearLastOpenedProject,
  readProjectViewState,
  writeProjectViewState,
  clearProjectViewState,
  readLocalFolders,
  writeLocalFolders,
  localFoldersMap,
} from './services/storage-local';
export {
  IdbBlobStore,
  PROJECT_BLOB_PREFIX,
  legacyProjectBlobKey,
  stagedProjectBlobKey,
  projectEntryBlobKey,
  pruneStagedProjectBlobs,
  writeProjectBlob,
  readProjectBlob,
  readProjectBlobState,
  deleteProjectBlob,
  createKeyedSerialQueue,
} from './services/storage-local-idb';
export { uploadSnapshot, revokeShareLink, readMyShareLinks, writeMyShareLinks } from './services/share';
export {
  v2Fetch,
  flattenFolderTree,
  fetchFolderTree,
  saveProjectToCloud,
  loadProjectFromCloud,
} from './services/storage-cloud';

export { generateAnnotationBoxes } from './chart/annotations';
export {
  computeTileFigure,
  drawTileFigure,
  renderTileFigure,
  tileAxisLabel,
  tileSeriesStyle,
  tileSeriesDropDb,
  tileLogTicks,
  tileNiceStep,
  tileUsesLogX,
  tileLegendBackground,
  decimateTileSeries,
  TILE_LEGEND_COLOURS,
  TILE_DEFAULT_PLOT_BOX,
  TILE_DEFAULT_LEGEND_BOX,
  TILE_DEFAULT_EUT_BOX,
} from './chart/tile-style';
export { buildActiveChartLimitDatasets, LIMIT_DASH_MAP } from './chart/limits';
export {
  VIEW_MODE_OPTIONS,
  normalizeViewMode,
  viewModeLabel,
  isDeltaViewMode,
  viewModeAxisTitle,
  viewModeTooltipUnit,
  ghostColor,
  colorWithAlpha,
  createLimitLookup,
  resolveViewTraceId,
  combineEnvelope,
  interpolateSeriesValue,
  applyDeltaToPoints,
  deltaYRange,
  applyViewModeToDatasets,
} from './chart/view-mode';
export { toggleChartMarker, buildMarkerDataset, buildAutoPeakMarkerDataset } from './chart/markers';
export {
  computeAutoScaleRange,
  DEFAULT_VIEWPORT,
  createDefaultViewport,
  sanitizeViewport,
} from './chart/range';
export {
  printLimitChecked,
  buildGraphPrintPayload,
  buildGraphMetaTableHTML,
  buildPeaksTableHTML,
  buildMarkersTableHTML,
  getChartHeight,
} from './report/payload';
export { buildSpectrumSvg } from './export/svg';
export {
  buildFolderTrail,
  buildBreadcrumbHTML,
  filterByNameSearch,
  emptyListMessage,
  collectFolderIdsWithDescendants,
} from './ui/folder-browser';
export {
  coverageColumnMeta,
  coverageColumnTitle,
  coverageColumnOptionLabel,
  coverageScopeColumns,
  coverageScopeLabel,
  coverageGroups,
  coverageTestSlot,
  coverageTestMatchesStatus,
  coverageTestSearchText,
  coverageModeSearchText,
  coverageVisibleTests,
  coverageModeVisible,
  coverageVisibleMatrix,
  coverageTestStats,
  coverageModeBadges,
  coverageMissingColumns,
  coverageStats,
  coverageScopeCounts,
  coveragePct,
  coverageStatusLabel,
  coverageTrack,
  coverageStatCard,
  coverageStatsHtml,
  coverageEutsHtml,
  coverageLedeHtml,
  coverageShowingHtml,
} from './ui/coverage-overview';
export {
  coverageLaneCount,
  coverageEutGroups,
  coverageMatrixHeadHtml,
  coverageEutRowHtml,
  coverageModeHeadHtml,
  coverageTestRowHtml,
  coverageGapRowHtml,
} from './ui/coverage-matrix';
export {
  coverageCellDetailState,
  coverageCellDetailHtml,
} from './ui/coverage-cell-detail';
export {
  coverageCompareTrayState,
  coverageCompareTrayChipsHtml,
} from './ui/coverage-compare-tray';
export {
  compareMeasureCellHtml,
  compareWindowsPanelHtml,
  comparePeaksPanelHtml,
  comparePointsPanelHtml,
  comparePanelsHtml,
} from './ui/compare-panels';
export {
  compareFreqLabel,
  compareSummaryHtml,
  compareTableHtml,
} from './ui/compare-overview';
export {
  COMPARE_X_LIMITS,
  COMPARE_Y_LIMITS,
  COMPARE_ZOOM_SPEED,
  COMPARE_ZOOM_MIN_DECADES,
  COMPARE_PAN_THRESHOLD_PX,
  COMPARE_BOX_MIN_PX,
  clampViewportSpan,
  clampCompareView,
  wheelZoomCompare,
  panCompareView,
  pinchZoomCompare,
  boxZoomPixels,
  compareCaptureFrame,
  windowHoldsFrame,
} from './compare/viewport';
export {
  CHART_X_LIMITS,
  CHART_ZOOM_MIN_DECADES,
  pinchZoomChart,
} from './chart/viewport';

export {
  ensureOrganizer,
  isOrganized,
  currentTest,
  sortedEuts,
  modesForEut,
  testsForMode,
  sortedTests,
  scopeForTest,
  scopeForGraph,
  polarityForView,
  viewForPolarity,
  evaluateGraphStatus,
  testCategory,
  graphCategory,
  graphUnit,
  testViewOrder,
  testLaneOrder,
  testLanes,
  testViewLimitKey,
  migrateConductedTests,
  coerceViewForCategory,
  VIEW_KINDS,
  VIEW_LABELS,
  VIEW_SHORT,
} from './state/organizer';
export {
  uniqueEutName,
  uniqueModeName,
  uniqueTestName,
  addEut,
  addMode,
  addTest,
} from './state/organizer-create';
export {
  addRun,
  runsForTest,
  latestRunForView,
  selectedRunForView,
  testViewGraphId,
  selectRun,
  setSelectedTest,
  assignGraphToView,
  detachGraphFromRun,
  visibleGraphIds,
  graphTabLabel,
} from './state/organizer-selection';
export {
  scopeFieldsForGraph,
  syncGraphScopeFields,
  printGraphView,
  printGraphIds,
} from './state/organizer-print';
export {
  coverageMatrix,
  testColumnKey,
} from './state/organizer-coverage';
export { rangeLabel } from './state/organizer-views';
export {
  TEST_TEMPLATES,
  TEST_TEMPLATE_ORDER,
  testTemplateDefaults,
  testTemplateLabel,
  testTemplateOrder,
  applyTestTemplateToDraft,
} from './state/test-templates';
export {
  testsPlural,
  testsOptionHtml,
  testsWhen,
  testsWhenShort,
  testsLocalInputValue,
  testsStatusText,
  testsStatusShort,
  testsStatusIcon,
  testsStatusClass,
  testsOverallStatus,
  testsCardStatus,
  testsCardPath,
  testsCardSummaryHtml,
  testsCardRowHtml,
  testsCardListHtml,
  testsCardView,
} from './ui/tests-card';
export { testsContextStripView } from './ui/tests-context';
export {
  correspondingTest,
  testsInFilter,
  planFilterSync,
  openTestTarget,
} from './ui/tests-navigation';
export {
  addRunDefaultOperator,
  addRunDialogView,
  addRunRoles,
  addRunViewCheckboxId,
} from './ui/tests-add-run';
export {
  organizeDialogView,
  organizeGroupHtml,
} from './ui/tests-organize';
export {
  assignableViews,
  assignRunOptions,
  assignTestOptions,
  assignViewRoleOptions,
  assignViewsDialogView,
} from './ui/tests-assign-views';
export {
  addTestDialogView,
  addTestScopeHtml,
  addTestSetupHtml,
} from './ui/tests-add-test-markup';
export {
  createAddTestDraft,
  addTestDialogRoles,
  normalizeAddTestExpectedPols,
  addTestStep1Error,
  applyAddTestNextDefaults,
  addTestCreatePlan,
  applyAddTestCategory,
} from './ui/tests-add-test';
export {
  testsManageDialogView,
  testsRunsDialogView,
} from './ui/tests-dialogs';
export {
  renameEut,
  renameMode,
  renameTest,
  deleteRun,
  deleteTest,
  deleteMode,
  deleteEut,
} from './state/organizer-edit';
export {
  comparisonMeasurements,
  comparisonPickKey,
  comparisonPeak,
} from './state/organizer-compare';
export {
  planLegacyMigration,
  applyLegacyMigration,
} from './state/organizer-migration';
export {
  COMPARE_PALETTE,
  comparisonColor,
  comparisonColorClass,
  comparisonViewLabel,
  comparisonPickName,
  sortComparisonPicks,
  orderedComparisonMeasurements,
  comparisonMeasureName,
  comparisonCategory,
  comparisonUnit,
  activeComparisonLimits,
  comparisonExceedancePeaks,
  comparisonPeakCacheKey,
  comparisonWindows,
  comparisonVisibleWindows,
  comparisonWindowRows,
  comparisonMarkerTarget,
  comparisonPointRows,
  comparisonSummary,
  comparisonFitRange,
  comparisonViewportRange,
  comparisonDecimate,
  comparisonTraceDatasets,
  applyComparisonViewMode,
  comparisonLimitDatasets,
  comparisonViewModeOwner,
  comparisonViewMode,
  comparisonActiveLimitLookup,
  comparisonWindowAnnotations,
  comparisonFrameKey,
  comparisonAppendixFrames,
  comparisonMeasurementLabel,
  comparisonStatusLabel,
  comparisonStatusIcon,
  comparisonStatusText,
} from './compare/model';
export {
  ProjectState,
  normalizeProjectShape,
  normalizeGraphShape,
  createGraphShape,
  store,
  computeProjectManifestStats,
} from './state/store';
export { session, isViewOnly, setViewOnly, isMemorySaver, setMemorySaver } from './state/session';
export { validateImportedProject, validateExportedSnapshot, validateViewSnapshot } from './services/project-file';
export {
  graphDataCache,
  unloadSingleTraceData,
  restoreSingleTraceFromCache,
  restoreAllGraphTracesFromCache,
  deepCopyTraceArrays,
} from './state/cache';
export { REPORT_CSS, openReportDocument } from './report/shell';
export { limitStyleKey, limitDataEqual } from './report/limit-picker';
export { buildGraphSection, buildGraphReportSpec } from './report/graph-report';
export {
  buildComparisonPrintPayload,
  buildComparisonReportSpec,
} from './report/comparison';
