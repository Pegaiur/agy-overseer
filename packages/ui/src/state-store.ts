// packages/ui/src/state-store.ts — 看板纯状态管理统一出口（向后兼容汇聚 state-model / case-merge / state-merge / state-snapshot）

export {
  DEFAULT_BOARD_LIST_LIMIT,
  HISTORY_RECENT_WINDOW,
  artifactBufferKey,
  buildBoardListParams,
  bumpBoardStateVersion,
  createInitialBoardState,
  resetBoardSessionState,
  resetBoardTailPagination,
  setBoardErrorBanner,
  type ArtifactBufferState,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardFilters,
  type BoardProjectOption,
  type BoardRunTab,
  type BoardScope,
  type BoardSelection,
  type BoardState,
  type BoardViewMode,
  type HistoryLaneMode,
  type HistoryLoadFeedback,
  type TailRecoveryState,
} from './state-model.ts';

export {
  compareCaseAuthority,
  hasWorkerMetaChanged,
  isRunDetailStale,
  mergeCaseDetailProjection,
  mergeCaseProjection,
  mergePostsAscending,
  syncAuthoritativeCaseToDetail,
} from './case-merge.ts';

export {
  applyArtifactSliceToBuffer,
  invalidateStalePendingContextDraft,
  isContextDraftStillValid,
  mergeBoardSnapshot,
  mergeListRunIntoCachedDetail,
  pruneSelectionAfterFilter,
  shouldRefreshSelectedDetail,
  type SnapshotMergeMode,
} from './state-merge.ts';

export {
  createBoardViewSnapshot,
  deriveBoardLanes,
  getBoardViewSnapshot,
  normalizeConversationId,
  toConversationDomKey,
  type ActiveConversationLane,
  type ActiveFlatCard,
  type BoardLaneItem,
  type BoardViewSnapshot,
  type CaseGroupEntry,
  type ConversationLaneEntry,
  type DerivedBoardLanes,
  type HistoryConversationLane,
  type LaneDerivationInput,
} from './state-snapshot.ts';
