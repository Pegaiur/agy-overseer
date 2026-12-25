// packages/ui/src/primitives.ts — 纯浏览器原语统一出口（向后兼容汇聚 host-bridge / blind-visibility / formatters）

export {
  WIDE_LAYOUT_BREAKPOINT_PX,
  applyHostThemeAndStyles,
  canUseAuxPane,
  toFileUri,
  type HostCapabilitiesLike,
  type HostContextLike,
  type McpAppLike,
  type McpToolResultLike,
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
  isPostBlindHidden,
  isRunBlindHidden,
  type UiBlindHiddenSets,
} from './blind-visibility.ts';

export {
  appendText,
  collectRunWarnings,
  createEl,
  extractSuggestedActions,
  formatBytes,
  formatCaseTemplateLabel,
  formatClockOrDate,
  formatElapsed,
  formatRunStatusLabel,
  isActiveRun,
  isEphemeralBoardRun,
  makeUiRequestId,
  parseTimestampMs,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
  type ResolvedCaseExitDisplay,
  type ResolvedSuggestedAction,
} from './formatters.ts';
