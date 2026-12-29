// packages/ui/src/state-snapshot.ts — 双泳道派生与面向 React 19 useSyncExternalStore 的只读不可变视图快照

import type {
  BoardActiveWorkerSummary,
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import {
  deriveBoardLanes,
  normalizeConversationId,
  toConversationDomKey,
  type ActiveConversationLane,
  type ActiveFlatCard,
  type BoardLaneItem,
  type CaseGroupEntry,
  type ConversationLaneEntry,
  type DerivedBoardLanes,
  type HistoryConversationLane,
  type LaneDerivationInput,
} from './conversation-lanes.ts';
import type { AttachedModelContextCapsule, HostContextDraft } from './host-context.ts';
import type {
  ArtifactBufferState,
  BoardCaseTab,
  BoardDrawerKind,
  BoardFilters,
  BoardProjectOption,
  BoardRunTab,
  BoardSelection,
  BoardState,
  HistoryLaneMode,
  HistoryLoadFeedback,
  TailRecoveryState,
} from './state-model.ts';

export {
  deriveBoardLanes,
  normalizeConversationId,
  toConversationDomKey,
  type ActiveConversationLane,
  type ActiveFlatCard,
  type BoardLaneItem,
  type CaseGroupEntry,
  type ConversationLaneEntry,
  type DerivedBoardLanes,
  type HistoryConversationLane,
  type LaneDerivationInput,
};

export interface BoardViewSnapshot {
  readonly version: number;
  readonly instanceId: string | null;
  readonly conversationId: string | null;
  readonly asOf: string | null;
  readonly filters: BoardFilters;
  readonly committedFilters: BoardFilters;
  readonly bootstrapReceived: boolean;
  readonly fullListReceived: boolean;
  readonly hasServerTools: boolean;
  readonly canUpdateModelContext: boolean;
  readonly attachedContext: AttachedModelContextCapsule | null;
  readonly pendingContextDraft: HostContextDraft | null;
  readonly showAllHistory: boolean;
  readonly historyLaneOverrides: Readonly<Record<string, HistoryLaneMode>>;
  readonly expandedCaseRunIds: readonly string[];
  readonly unknownLoadedOnly: boolean;
  readonly activeDrawer: BoardDrawerKind;
  readonly activeCaseTab: BoardCaseTab;
  readonly activeRunTab: BoardRunTab;
  readonly detailAnchorKey: string | null;
  readonly originCaseId: string | null;
  readonly originCaseTab: BoardCaseTab | null;
  readonly projectOptions: readonly BoardProjectOption[];
  readonly loading: boolean;
  readonly loadingMoreRuns: boolean;
  readonly loadingMoreCases: boolean;
  readonly lastHistoryLoadFeedback: HistoryLoadFeedback | null;
  readonly tailRecoveryState: TailRecoveryState;
  readonly errorBanner: string | null;
  readonly detailError: string | null;
  readonly statusBanner: string | null;
  readonly runs: readonly BoardRunProjection[];
  readonly cases: readonly BoardCompactCaseProjection[];
  readonly nextCursor: string | null;
  readonly casesNextCursor: string | null;
  readonly activeRunCount: number | null;
  readonly activeCaseCount: number | null;
  readonly waitingCaseCount: number | null;
  readonly unresolvedUnknownCount: number | null;
  readonly totalRunCount: number | null;
  readonly totalCaseCount: number | null;
  readonly hasConversationContext: boolean | null;
  readonly hasLoadedRunTail: boolean;
  readonly hasLoadedCaseTail: boolean;
  readonly workspaces: readonly BoardWorkspaceProjection[];
  readonly workers: readonly Readonly<Record<string, unknown>>[];
  readonly activeWorkers: readonly BoardActiveWorkerSummary[];
  readonly workerWarnings: readonly string[];
  readonly workersStatus: string | null;
  readonly selected: BoardSelection;
  readonly runDetails: Readonly<Record<string, BoardRunDetailProjection>>;
  readonly caseDetails: Readonly<Record<string, BoardCaseDetailProjection>>;
  readonly staleRunDetailIds: readonly string[];
  readonly staleCaseDetailIds: readonly string[];
  readonly incompleteCaseDetailIds: readonly string[];
  readonly artifactBuffers: Readonly<Record<string, ArtifactBufferState>>;
  readonly lanes: DerivedBoardLanes;
}

function freezeCloneValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const clonedArr = value.map((item) => freezeCloneValue(item));
    return Object.freeze(clonedArr) as unknown as T;
  }
  if (value instanceof Set) {
    const clonedSetArr = [...value].map((item) => freezeCloneValue(item));
    return Object.freeze(clonedSetArr) as unknown as T;
  }
  if (value instanceof Map) {
    const clonedMapObj: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) {
      Object.defineProperty(clonedMapObj, String(k), {
        value: freezeCloneValue(v),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    return Object.freeze(clonedMapObj) as unknown as T;
  }
  const clonedObj: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    Object.defineProperty(clonedObj, key, {
      value: freezeCloneValue(val),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(clonedObj) as T;
}

function mapToFrozenRecord<V>(map: ReadonlyMap<string, V>): Readonly<Record<string, V>> {
  const out: Record<string, V> = {};
  for (const [key, val] of map.entries()) {
    Object.defineProperty(out, key, {
      value: freezeCloneValue(val),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

function deriveProjectOptions(state: BoardState): readonly BoardProjectOption[] {
  const byId = new Map<string, string | null>();
  for (const c of state.cases) {
    const pid = typeof c.projectId === 'string' ? c.projectId.trim() : '';
    if (!pid) continue;
    const root = typeof c.projectRoot === 'string' && c.projectRoot.trim().length > 0 ? c.projectRoot.trim() : null;
    if (!byId.has(pid) || (byId.get(pid) === null && root !== null)) {
      byId.set(pid, root);
    }
  }
  for (const detail of state.caseDetails.values()) {
    const pid = typeof detail.projectId === 'string' ? detail.projectId.trim() : '';
    if (!pid) continue;
    const root =
      typeof detail.projectRoot === 'string' && detail.projectRoot.trim().length > 0
        ? detail.projectRoot.trim()
        : null;
    if (!byId.has(pid) || (byId.get(pid) === null && root !== null)) {
      byId.set(pid, root);
    }
  }
  for (const r of state.runs) {
    const pid = typeof r.projectId === 'string' ? r.projectId.trim() : '';
    if (!pid) continue;
    const detailRoot = state.runDetails.get(r.runId)?.projectRoot ?? null;
    const root =
      typeof detailRoot === 'string' && detailRoot.trim().length > 0 ? detailRoot.trim() : null;
    if (!byId.has(pid) || (byId.get(pid) === null && root !== null)) {
      byId.set(pid, root);
    }
  }
  const activeFilterProject = state.filters.projectId.trim();
  if (activeFilterProject.length > 0 && !byId.has(activeFilterProject)) {
    byId.set(activeFilterProject, null);
  }
  return Object.freeze(
    [...byId.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([projectId, projectRoot]) => Object.freeze({ projectId, projectRoot })),
  );
}

/** 从当前 BoardState 深拷贝并冻结出一份完全隔离的不可变视图快照（零 Map/Set/可变数组暴露）。 */
export function createBoardViewSnapshot(state: BoardState): BoardViewSnapshot {
  const filters: BoardFilters = Object.freeze({ ...state.filters });
  const committedFilters: BoardFilters = Object.freeze({ ...state.committedFilters });
  const selected: BoardSelection = state.selected ? Object.freeze({ ...state.selected }) : null;
  const runs = freezeCloneValue(state.runs);
  const cases = freezeCloneValue(state.cases);
  const caseDetails = mapToFrozenRecord(state.caseDetails);
  const historyLaneOverrides = mapToFrozenRecord(state.historyLaneOverrides);
  const expandedCaseRunIds = Object.freeze([...state.expandedCaseRunIds]);

  const lanes = deriveBoardLanes({
    runs,
    cases,
    filters,
    selected,
    detailAnchorKey: state.detailAnchorKey,
    conversationId: state.conversationId,
    showAllHistory: state.showAllHistory,
    unknownLoadedOnly: state.unknownLoadedOnly,
    historyLaneOverrides,
    expandedCaseRunIds,
    caseDetails,
  });

  const projectOptions = deriveProjectOptions(state);

  return Object.freeze({
    version: state.stateVersion,
    instanceId: state.instanceId,
    conversationId: state.conversationId,
    asOf: state.asOf,
    filters,
    committedFilters,
    bootstrapReceived: state.bootstrapReceived,
    fullListReceived: state.fullListReceived,
    hasServerTools: state.hasServerTools,
    canUpdateModelContext: state.canUpdateModelContext,
    attachedContext: state.attachedContext ? freezeCloneValue(state.attachedContext) : null,
    pendingContextDraft: state.pendingContextDraft ? freezeCloneValue(state.pendingContextDraft) : null,
    showAllHistory: state.showAllHistory,
    historyLaneOverrides,
    expandedCaseRunIds,
    unknownLoadedOnly: state.unknownLoadedOnly,
    activeDrawer: state.activeDrawer,
    activeCaseTab: state.activeCaseTab,
    activeRunTab: state.activeRunTab,
    detailAnchorKey: state.detailAnchorKey,
    originCaseId: state.originCaseId,
    originCaseTab: state.originCaseTab,
    projectOptions,
    loading: state.loading,
    loadingMoreRuns: state.loadingMoreRuns,
    loadingMoreCases: state.loadingMoreCases,
    lastHistoryLoadFeedback: state.lastHistoryLoadFeedback
      ? freezeCloneValue(state.lastHistoryLoadFeedback)
      : null,
    tailRecoveryState: state.tailRecoveryState,
    errorBanner: state.errorBanner,
    detailError: state.detailError,
    statusBanner: state.statusBanner,
    runs,
    cases,
    nextCursor: state.nextCursor,
    casesNextCursor: state.casesNextCursor,
    activeRunCount: state.activeRunCount,
    activeCaseCount: state.activeCaseCount,
    waitingCaseCount: state.waitingCaseCount,
    unresolvedUnknownCount: state.unresolvedUnknownCount,
    totalRunCount: state.totalRunCount,
    totalCaseCount: state.totalCaseCount,
    hasConversationContext: state.hasConversationContext,
    hasLoadedRunTail: state.hasLoadedRunTail,
    hasLoadedCaseTail: state.hasLoadedCaseTail,
    workspaces: freezeCloneValue(state.workspaces),
    workers: freezeCloneValue(state.workers),
    activeWorkers: freezeCloneValue(state.activeWorkers),
    workerWarnings: Object.freeze([...state.workerWarnings]),
    workersStatus: state.workersStatus,
    selected,
    runDetails: mapToFrozenRecord(state.runDetails),
    caseDetails,
    staleRunDetailIds: Object.freeze([...state.staleRunDetailIds]),
    staleCaseDetailIds: Object.freeze([...state.staleCaseDetailIds]),
    incompleteCaseDetailIds: Object.freeze([...state.incompleteCaseDetailIds]),
    artifactBuffers: mapToFrozenRecord(state.artifactBuffers),
    lanes,
  });
}

interface SnapshotCacheEntry {
  readonly version: number;
  readonly snapshot: BoardViewSnapshot;
}

const snapshotCache = new WeakMap<BoardState, SnapshotCacheEntry>();

/**
 * 基于 state.stateVersion 获取缓存的不可变视图快照：
 * - 状态未提交变更时严格返回同一对象引用（Object.is 为 true），满足 React 19 useSyncExternalStore 契约；
 * - 修订号推进后生成全新冻结快照，绝不污染已捕获的旧快照。
 */
export function getBoardViewSnapshot(state: BoardState): BoardViewSnapshot {
  const cached = snapshotCache.get(state);
  if (cached && cached.version === state.stateVersion) {
    return cached.snapshot;
  }
  const snapshot = createBoardViewSnapshot(state);
  snapshotCache.set(state, { version: state.stateVersion, snapshot });
  return snapshot;
}
