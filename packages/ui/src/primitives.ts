// packages/ui/src/primitives.ts — 纯浏览器原语统一出口（向后兼容汇聚 host-bridge / blind-visibility / formatters）

export {
  WIDE_LAYOUT_BREAKPOINT_PX,
  applyHostThemeAndStyles,
  openAuxFileView,
  toFileUri,
  type HostCapabilitiesLike,
  type HostContextLike,
  type McpAppLike,
  type McpToolResultLike,
  type OpenAuxFileViewResult,
  type UiDocumentLike,
  type UiElementLike,
  type UiResizeObserverLike,
  type UiStyleLike,
  type UiTextNodeLike,
  type UiWindowLike,
} from './host-bridge.ts';

export {
  BLIND_MASK_NOTICE,
  collectUnpublishedBlindSolicitIds,
  computeBlindHiddenSets,
  extractLatestVisibleAskHumanQuestion,
  isPostBlindHidden,
  isRunBlindHidden,
  isRunBlindHiddenWithDetail,
  type UiBlindHiddenSets,
} from './blind-visibility.ts';

export {
  collectRunWarnings,
  extractSuggestedActions,
  formatBytes,
  formatCaseTemplateLabel,
  formatClockOrDate,
  formatElapsed,
  formatRunStatusLabel,
  isActiveRun,
  isEphemeralBoardRun,
  makeUiRequestId,
  normalizeProjectPathForMatch,
  parseTimestampMs,
  resolveCaseExitDisplay,
  resolveCaseOccupancySummary,
  resolveRunExecutionSpecs,
  resolveUnresolvedRunIds,
  workspaceMatchesProjectPath,
  type CaseOccupancySummary,
  type ResolvedCaseExitDisplay,
  type ResolvedSuggestedAction,
  type RunExecutionSpecs,
} from './formatters.ts';
