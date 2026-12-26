// packages/ui/src/state-store.ts — 看板纯状态管理统一出口（向后兼容汇聚 state-model / state-merge / state-snapshot）

export {
  DEFAULT_BOARD_LIST_LIMIT,
  HISTORY_RECENT_WINDOW,
  artifactBufferKey,
  buildBoardListParams,
  bumpBoardStateVersion,
  createInitialBoardState,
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
} from './state-model.ts';

export {
  applyArtifactSliceToBuffer,
  compareCaseAuthority,
  invalidateStalePendingContextDraft,
  isContextDraftStillValid,
  isRunDetailStale,
  mergeBoardSnapshot,
  mergeCaseDetailProjection,
  mergeCaseProjection,
  mergeListRunIntoCachedDetail,
  mergePostsAscending,
  pruneSelectionAfterFilter,
  shouldRefreshSelectedDetail,
  syncAuthoritativeCaseToDetail,
  type SnapshotMergeMode,
} from './state-merge.ts';

export {
  createBoardViewSnapshot,
  deriveBoardLanes,
  getBoardViewSnapshot,
  normalizeConversationId,
  toConversationDomKey,
  type ActiveConversationLane,
  type BoardLaneItem,
  type BoardViewSnapshot,
  type CaseGroupEntry,
  type ConversationLaneEntry,
  type DerivedBoardLanes,
  type HistoryConversationLane,
  type LaneDerivationInput,
} from './state-snapshot.ts';
