// packages/ui/src/state-snapshot.ts — 双泳道派生与面向 React 19 useSyncExternalStore 的只读不可变视图快照

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import { isActiveRun, parseTimestampMs, resolveUnresolvedRunIds } from './formatters.ts';
import type { AttachedModelContextCapsule, HostContextDraft } from './host-context.ts';
import {
  HISTORY_RECENT_WINDOW,
  type ArtifactBufferState,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardFilters,
  type BoardProjectOption,
  type BoardRunTab,
  type BoardSelection,
  type BoardState,
} from './state-model.ts';

export type BoardLaneItem =
  | { readonly kind: 'run'; readonly id: string; readonly run: BoardRunProjection }
  | { readonly kind: 'case'; readonly id: string; readonly caseItem: BoardCompactCaseProjection };

export interface DerivedBoardLanes {
  readonly active: readonly BoardLaneItem[];
  readonly history: readonly BoardLaneItem[];
  readonly totalHistoryCount: number;
  readonly hiddenHistoryCount: number;
}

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
  readonly isWideLayout: boolean;
  readonly attachedContext: AttachedModelContextCapsule | null;
  readonly pendingContextDraft: HostContextDraft | null;
  readonly showAllHistory: boolean;
  readonly unknownLoadedOnly: boolean;
  readonly activeDrawer: BoardDrawerKind;
  readonly activeCaseTab: BoardCaseTab;
  readonly activeRunTab: BoardRunTab;
  readonly narrowDetailOpen: boolean;
  readonly originCaseId: string | null;
  readonly originCaseTab: BoardCaseTab | null;
  readonly projectOptions: readonly BoardProjectOption[];
  readonly loading: boolean;
  readonly loadingMoreRuns: boolean;
  readonly loadingMoreCases: boolean;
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
  readonly hasConversationContext: boolean | null;
  readonly hasLoadedRunTail: boolean;
  readonly hasLoadedCaseTail: boolean;
  readonly workspaces: readonly BoardWorkspaceProjection[];
  readonly workers: readonly Readonly<Record<string, unknown>>[];
  readonly workerWarnings: readonly string[];
  readonly workersStatus: string | null;
  readonly selected: BoardSelection;
  readonly runDetails: Readonly<Record<string, BoardRunDetailProjection>>;
  readonly caseDetails: Readonly<Record<string, BoardCaseDetailProjection>>;
  readonly staleCaseDetailIds: readonly string[];
  readonly incompleteCaseDetailIds: readonly string[];
  readonly artifactBuffers: Readonly<Record<string, ArtifactBufferState>>;
  readonly lanes: DerivedBoardLanes;
}

type LaneInputState = {
  readonly runs: readonly BoardRunProjection[];
  readonly cases: readonly BoardCompactCaseProjection[];
  readonly filters: BoardFilters;
  readonly selected: BoardSelection;
  readonly conversationId: string | null;
  readonly showAllHistory: boolean;
  readonly unknownLoadedOnly?: boolean;
};

function itemConversationRank(
  conversationId: string | null,
  currentConversationId: string | null,
): number {
  if (!currentConversationId || !conversationId) return 1;
  return conversationId === currentConversationId ? 0 : 1;
}

function itemPriorityRank(item: BoardLaneItem): number {
  if (item.kind === 'case' && item.caseItem.state === 'waiting') return 0;
  if (item.kind === 'run' && isActiveRun(item.run)) return 1;
  if (item.kind === 'case' && item.caseItem.state === 'running') return 1;
  return 2;
}

function itemUpdatedAt(item: BoardLaneItem): string {
  return item.kind === 'run' ? item.run.updatedAt : item.caseItem.updatedAt;
}

/**
 * 派生活跃与历史双泳道：
 * - 混合视图：已由 Run 展示的 single Case 自然折叠，选中或 waiting 例外；
 * - 委托视图：展示全部 Case；
 * - 排序：当前会话优先 -> waiting 优先 -> updatedAt 倒序；
 * - 历史泳道默认保留最近 5 条（除非 showAllHistory=true）。
 */
export function deriveBoardLanes(state: LaneInputState): DerivedBoardLanes {
  const runCaseIds = new Set(state.runs.map((r) => r.caseId));
  const selectedCaseId = state.selected?.kind === 'case' ? state.selected.id : null;
  const unknownOnly = state.unknownLoadedOnly === true;

  const active: BoardLaneItem[] = [];
  const allHistory: BoardLaneItem[] = [];

  if (state.filters.viewMode === 'mixed' || state.filters.viewMode === 'runs') {
    for (const run of state.runs) {
      if (unknownOnly && !(run.status === 'unknown' && !run.releasedAt)) {
        continue;
      }
      const item: BoardLaneItem = Object.freeze({ kind: 'run', id: run.runId, run });
      if (isActiveRun(run) || (unknownOnly && run.status === 'unknown' && !run.releasedAt)) {
        active.push(item);
      } else {
        allHistory.push(item);
      }
    }
  }

  if (state.filters.viewMode === 'mixed' || state.filters.viewMode === 'cases') {
    for (const c of state.cases) {
      const hasUnresolved = resolveUnresolvedRunIds(c).length > 0;
      if (unknownOnly && !hasUnresolved) {
        continue;
      }
      if (
        !unknownOnly &&
        state.filters.viewMode === 'mixed' &&
        c.template === 'single' &&
        runCaseIds.has(c.caseId) &&
        c.state !== 'waiting' &&
        c.caseId !== selectedCaseId
      ) {
        continue;
      }
      const item: BoardLaneItem = Object.freeze({ kind: 'case', id: c.caseId, caseItem: c });
      if (c.state === 'running' || c.state === 'waiting' || (unknownOnly && hasUnresolved)) {
        active.push(item);
      } else {
        allHistory.push(item);
      }
    }
  }

  const compareItems = (a: BoardLaneItem, b: BoardLaneItem): number => {
    const convA =
      a.kind === 'run'
        ? itemConversationRank(a.run.conversationId, state.conversationId)
        : itemConversationRank(a.caseItem.conversationId, state.conversationId);
    const convB =
      b.kind === 'run'
        ? itemConversationRank(b.run.conversationId, state.conversationId)
        : itemConversationRank(b.caseItem.conversationId, state.conversationId);
    if (convA !== convB) return convA - convB;

    const priA = itemPriorityRank(a);
    const priB = itemPriorityRank(b);
    if (priA !== priB) return priA - priB;

    const tsA = parseTimestampMs(itemUpdatedAt(a));
    const tsB = parseTimestampMs(itemUpdatedAt(b));
    if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) {
      return tsB - tsA;
    }
    return itemUpdatedAt(b).localeCompare(itemUpdatedAt(a));
  };

  active.sort(compareItems);
  allHistory.sort(compareItems);

  const visibleHistory = state.showAllHistory
    ? allHistory
    : allHistory.slice(0, HISTORY_RECENT_WINDOW);

  return Object.freeze({
    active: Object.freeze(active),
    history: Object.freeze(visibleHistory),
    totalHistoryCount: allHistory.length,
    hiddenHistoryCount: Math.max(0, allHistory.length - visibleHistory.length),
  });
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

  const lanes = deriveBoardLanes({
    runs,
    cases,
    filters,
    selected,
    conversationId: state.conversationId,
    showAllHistory: state.showAllHistory,
    unknownLoadedOnly: state.unknownLoadedOnly,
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
    isWideLayout: state.isWideLayout,
    attachedContext: state.attachedContext ? freezeCloneValue(state.attachedContext) : null,
    pendingContextDraft: state.pendingContextDraft ? freezeCloneValue(state.pendingContextDraft) : null,
    showAllHistory: state.showAllHistory,
    unknownLoadedOnly: state.unknownLoadedOnly,
    activeDrawer: state.activeDrawer,
    activeCaseTab: state.activeCaseTab,
    activeRunTab: state.activeRunTab,
    narrowDetailOpen: state.narrowDetailOpen,
    originCaseId: state.originCaseId,
    originCaseTab: state.originCaseTab,
    projectOptions,
    loading: state.loading,
    loadingMoreRuns: state.loadingMoreRuns,
    loadingMoreCases: state.loadingMoreCases,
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
    hasConversationContext: state.hasConversationContext,
    hasLoadedRunTail: state.hasLoadedRunTail,
    hasLoadedCaseTail: state.hasLoadedCaseTail,
    workspaces: freezeCloneValue(state.workspaces),
    workers: freezeCloneValue(state.workers),
    workerWarnings: Object.freeze([...state.workerWarnings]),
    workersStatus: state.workersStatus,
    selected,
    runDetails: mapToFrozenRecord(state.runDetails),
    caseDetails: mapToFrozenRecord(state.caseDetails),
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
