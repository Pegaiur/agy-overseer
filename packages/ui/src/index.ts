// packages/ui/src/index.ts — 纯 .ts、零副作用的看板逻辑与宿主生命周期导出面（不含 .tsx 以兼容 Node 22 test:portable）

export {
  attachBoardLifecycle,
  hasActiveBoardWork,
  type AttachBoardLifecycleParams,
  type BoardMountEnvOptions,
  type BoardMountEnvOptions as MountBoardOptions,
  type ResolvedBoardMountEnv,
} from './board-lifecycle.ts';
export {
  createBoardController,
  type BoardController,
  type BoardControllerOptions,
  type BoardHostStatePatch,
} from './controller.ts';
export {
  applyHostThemeAndStyles,
  hasUpdateModelContextCapability,
  openAuxFileView,
  toFileUri,
  type HostCapabilitiesLike,
  type HostContextLike,
  type HostModelContextTextBlock,
  type HostModelContextUiMeta,
  type HostUpdateModelContextParams,
  type McpAppLike,
  type McpToolResultLike,
  type OpenAuxFileViewResult,
  type UiDocumentLike,
  type UiElementLike,
  type UiResizeObserverLike,
  type UiTextNodeLike,
  type UiWindowLike,
} from './host-bridge.ts';
export {
  attachHostModelContext,
  buildAskHumanContextDraft,
  buildCaseActionContextDraft,
  buildRunSummaryContextDraft,
  clearHostModelContext,
  containsInternalToolToken,
  validateHostContextDraft,
  type AttachedModelContextCapsule,
  type HostContextBuildResult,
  type HostContextDraft,
  type HostModelContextOpResult,
} from './host-context.ts';
export {
  parseMarkdownAst,
  type MarkdownBlockNode,
  type MarkdownDocument,
  type MarkdownInlineNode,
  type ParseMarkdownAstOptions,
} from './markdown-ast.ts';
export {
  createInitialBoardState,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardFilters,
  type BoardProjectOption,
  type BoardRunTab,
  type BoardScope,
  type BoardState,
  type BoardViewMode,
  type BoardViewSnapshot,
} from './state-store.ts';
