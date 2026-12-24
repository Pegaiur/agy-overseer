// packages/ui/src/state-store.ts — 看板纯状态管理、双游标独立合并、防截断、Case 权威版本比较与泳道派生

import { isTerminalRunStatus } from '@ovsr/protocol/ui';
import type {
  BoardArtifactSlice,
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardListPayload,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import { isActiveRun, parseTimestampMs } from './primitives.ts';

export type BoardScope = 'all' | 'conversation';
export type BoardViewMode = 'mixed' | 'cases';

export interface BoardFilters {
  readonly scope: BoardScope;
  readonly viewMode: BoardViewMode;
  readonly projectId: string;
  readonly adapter: string;
  readonly status: string;
  readonly threadId: string;
}

export type BoardSelection =
  | { readonly kind: 'run'; readonly id: string }
  | { readonly kind: 'case'; readonly id: string }
  | null;

export interface ArtifactBufferState {
  readonly kind: 'report' | 'diff';
  readonly runId: string;
  readonly content: string;
  readonly nextOffset: number | null;
  readonly totalBytes: number | null;
  readonly hasMore: boolean;
  readonly hidden: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface BoardState {
  instanceId: string | null;
  conversationId: string | null;
  asOf: string | null;
  filters: BoardFilters;
  committedFilters: BoardFilters;
  pendingFilterOps: number;
  needsTailReset: boolean;
  filterGeneration: number;
  boardListLimit: number;
  runPageEpoch: number;
  casePageEpoch: number;
  latestListSeq: number;
  requestSeq: number;
  bootstrapReceived: boolean;
  fullListReceived: boolean;
  hasServerTools: boolean;
  canAuxPane: boolean;
  isWideLayout: boolean;
  showAllHistory: boolean;
  loading: boolean;
  loadingMoreRuns: boolean;
  loadingMoreCases: boolean;
  errorBanner: string | null;
  statusBanner: string | null;
  runs: BoardRunProjection[];
  cases: BoardCompactCaseProjection[];
  nextCursor: string | null;
  casesNextCursor: string | null;
  hasLoadedRunTail: boolean;
  hasLoadedCaseTail: boolean;
  workspaces: BoardWorkspaceProjection[];
  workers: Readonly<Record<string, unknown>>[];
  workerWarnings: string[];
  workersStatus: string | null;
  selected: BoardSelection;
  runDetails: Map<string, BoardRunDetailProjection>;
  caseDetails: Map<string, BoardCaseDetailProjection>;
  staleCaseDetailIds: Set<string>;
  incompleteCaseDetailIds: Set<string>;
  artifactBuffers: Map<string, ArtifactBufferState>;
}

export const HISTORY_RECENT_WINDOW = 5 as const;
export const DEFAULT_BOARD_LIST_LIMIT = 30 as const;

export function createInitialBoardState(): BoardState {
  const initialFilters: BoardFilters = {
    scope: 'all',
    viewMode: 'mixed',
    projectId: '',
    adapter: '',
    status: '',
    threadId: '',
  };
  return {
    instanceId: null,
    conversationId: null,
    asOf: null,
    filters: { ...initialFilters },
    committedFilters: { ...initialFilters },
    pendingFilterOps: 0,
    needsTailReset: false,
    filterGeneration: 0,
    boardListLimit: DEFAULT_BOARD_LIST_LIMIT,
    runPageEpoch: 0,
    casePageEpoch: 0,
    latestListSeq: 0,
    requestSeq: 0,
    bootstrapReceived: false,
    fullListReceived: false,
    hasServerTools: false,
    canAuxPane: false,
    isWideLayout: false,
    showAllHistory: false,
    loading: false,
    loadingMoreRuns: false,
    loadingMoreCases: false,
    errorBanner: null,
    statusBanner: null,
    runs: [],
    cases: [],
    nextCursor: null,
    casesNextCursor: null,
    hasLoadedRunTail: false,
    hasLoadedCaseTail: false,
    workspaces: [],
    workers: [],
    workerWarnings: [],
    workersStatus: null,
    selected: null,
    runDetails: new Map(),
    caseDetails: new Map(),
    staleCaseDetailIds: new Set(),
    incompleteCaseDetailIds: new Set(),
    artifactBuffers: new Map(),
  };
}

/** 构造 overseer_board_list 查询入参：普通加载更多仅发 cursor，委托加载更多仅发 casesCursor。 */
export function buildBoardListParams(
  filters: BoardFilters,
  options: {
    readonly cursor?: string | null;
    readonly casesCursor?: string | null;
    readonly limit?: number;
  } = {},
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    scope: filters.scope,
  };
  if (filters.projectId.trim().length > 0) params['projectId'] = filters.projectId.trim();
  if (filters.adapter.trim().length > 0) params['adapter'] = filters.adapter.trim();
  if (filters.status.trim().length > 0) params['status'] = filters.status.trim();
  if (filters.threadId.trim().length > 0) params['threadId'] = filters.threadId.trim();
  if (typeof options.cursor === 'string' && options.cursor.length > 0) {
    params['cursor'] = options.cursor;
  }
  if (typeof options.casesCursor === 'string' && options.casesCursor.length > 0) {
    params['casesCursor'] = options.casesCursor;
  }
  if (typeof options.limit === 'number' && Number.isInteger(options.limit)) {
    params['limit'] = options.limit;
  }
  return params;
}

/**
 * Case 权威来源严格比较：revision -> segment -> updatedAt。
 * 返回值 > 0 表示 incoming 更权威，< 0 表示 existing 更权威，0 表示版本与时间相等。
 */
export function compareCaseAuthority(
  incoming: Pick<BoardCompactCaseProjection, 'revision' | 'segment' | 'updatedAt'>,
  existing: Pick<BoardCompactCaseProjection, 'revision' | 'segment' | 'updatedAt'>,
): number {
  const revA = Number.isFinite(incoming.revision) ? incoming.revision : 0;
  const revB = Number.isFinite(existing.revision) ? existing.revision : 0;
  if (revA !== revB) return revA - revB;

  const segA = Number.isFinite(incoming.segment) ? incoming.segment : 0;
  const segB = Number.isFinite(existing.segment) ? existing.segment : 0;
  if (segA !== segB) return segA - segB;

  const timeA = parseTimestampMs(incoming.updatedAt);
  const timeB = parseTimestampMs(existing.updatedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return (incoming.updatedAt ?? '').localeCompare(existing.updatedAt ?? '');
}

/**
 * 合并两个同 ID Case 投影：
 * - 严格按 revision -> segment -> updatedAt 选出权威版本；
 * - 禁止从旧版本恢复旧 exit 或已 release 占位（unresolvedRunIds）；
 * - 仅当 revision 相等且 segment 兼容（相等）时才互补可选字段；
 * - running 状态一律清除 exit。
 */
export function mergeCaseProjection<T extends BoardCompactCaseProjection>(
  existing: T | undefined,
  incoming: T,
): T {
  if (!existing) {
    return incoming.state === 'running' ? { ...incoming, exit: null } : incoming;
  }

  const cmp = compareCaseAuthority(incoming, existing);
  if (cmp < 0) {
    // 拒绝陈旧版本覆盖权威新版本
    return existing;
  }

  if (cmp > 0) {
    // 新版本严格胜出：不回填旧 exit、不回填旧 unresolvedRunIds
    return incoming.state === 'running' ? { ...incoming, exit: null } : incoming;
  }

  // 版本相等且段兼容：以 incoming 为主，仅在 incoming 明确缺省时保留兼容字段
  const sameRevAndSeg =
    existing.revision === incoming.revision && existing.segment === incoming.segment;
  if (!sameRevAndSeg) {
    return incoming.state === 'running' ? { ...incoming, exit: null } : incoming;
  }

  const mergedExit =
    incoming.state === 'running'
      ? null
      : incoming.exit !== null && incoming.exit !== undefined
        ? incoming.exit
        : existing.exit;

  // unresolvedRunIds 空数组具有清除语义：只要 incoming 提供了数组就完全采用
  const mergedUnresolved = Array.isArray(incoming.unresolvedRunIds)
    ? incoming.unresolvedRunIds
    : existing.unresolvedRunIds;

  return {
    ...existing,
    ...incoming,
    exit: mergedExit,
    unresolvedRunIds: mergedUnresolved,
  };
}

/**
 * 将更权威的列表紧凑 Case 同步到已缓存详情，防止旧缓存保留已释放占位或旧状态：
 * - 当权威列表 unresolvedRunIds 为空数组 [] 时，同步清理缓存旧 runs 的未释放 unknown 标记与对应遗留 writerRunId；
 * - 同步更新 state / revision / segment / exit / unresolvedRunIds 等全部权威字段。
 */
export function syncAuthoritativeCaseToDetail(
  cachedDetail: BoardCaseDetailProjection,
  authoritative: BoardCompactCaseProjection,
): BoardCaseDetailProjection {
  const nextUnresolved = authoritative.unresolvedRunIds;
  const unresolvedSet = new Set(nextUnresolved);
  const releasedNow = authoritative.updatedAt;

  // 若权威列表已明确清除某 unknown Run 的占位（或清空全部 unresolvedRunIds），同步更新缓存中的旧 runs 与旧 writerRunId
  const clearedUnknownIds = new Set<string>();
  const nextRuns = cachedDetail.runs.map((r) => {
    if (r.status === 'unknown' && !r.releasedAt && !unresolvedSet.has(r.runId)) {
      clearedUnknownIds.add(r.runId);
      return { ...r, releasedAt: releasedNow, isUnresolvedUnknown: false };
    }
    return r;
  });

  const nextWorkspaces = cachedDetail.workspaces.map((w) => {
    const wid = typeof w.writerRunId === 'string' ? w.writerRunId.trim() : '';
    if (
      wid.length > 0 &&
      (clearedUnknownIds.has(wid) ||
        (authoritative.state === 'closed' && authoritative.activeRunCount === 0))
    ) {
      return { ...w, writerRunId: null };
    }
    return w;
  });

  return {
    ...cachedDetail,
    ...authoritative,
    exit: authoritative.state === 'running' ? null : authoritative.exit,
    unresolvedRunIds: nextUnresolved,
    runs: nextRuns,
    workspaces: nextWorkspaces,
  };
}

/** 合并 Case 详情：同时与已有详情及权威列表项比较，拒绝低版本详情倒退覆写高版本状态。 */
export function mergeCaseDetailProjection(
  existing: BoardCaseDetailProjection | undefined,
  incoming: BoardCaseDetailProjection,
  authoritativeListCase?: BoardCompactCaseProjection,
): BoardCaseDetailProjection {
  const normalizedIncoming: BoardCaseDetailProjection =
    incoming.state === 'running' ? { ...incoming, exit: null } : incoming;

  if (
    authoritativeListCase &&
    compareCaseAuthority(authoritativeListCase, normalizedIncoming) > 0
  ) {
    // 返回的详情严格旧于当前列表权威版本：保留旧详情基础数据（若有）并强制以更高版本列表状态覆盖权威字段
    const base = existing ?? normalizedIncoming;
    return syncAuthoritativeCaseToDetail(base, authoritativeListCase);
  }

  if (!existing) {
    return normalizedIncoming;
  }
  const cmp = compareCaseAuthority(normalizedIncoming, existing);
  if (cmp < 0) return existing;
  if (cmp > 0) {
    return normalizedIncoming;
  }
  const mergedCompact = mergeCaseProjection(existing, normalizedIncoming);
  return {
    ...existing,
    ...normalizedIncoming,
    ...mergedCompact,
  };
}

/**
 * 判断新到达的 Run 详情是否陈旧（防止迟到的旧活跃态详情覆盖已终态或更新时间戳的 Run 状态）。
 */
export function isRunDetailStale(
  incoming: Pick<BoardRunProjection, 'status' | 'updatedAt'>,
  existing?: Pick<BoardRunProjection, 'status' | 'updatedAt'> | null,
  listRun?: Pick<BoardRunProjection, 'status' | 'updatedAt'> | null,
): boolean {
  const incomingTerminal = isTerminalRunStatus(incoming.status);
  const incomingTime = parseTimestampMs(incoming.updatedAt);

  for (const ref of [existing, listRun]) {
    if (!ref) continue;
    // 终态不可倒退回活跃态
    if (isTerminalRunStatus(ref.status) && !incomingTerminal) {
      return true;
    }
    const refTime = parseTimestampMs(ref.updatedAt);
    if (Number.isFinite(incomingTime) && Number.isFinite(refTime) && incomingTime < refTime) {
      return true;
    }
  }
  return false;
}

/** 校验新列表或详情到达时，已选中详情是否需要刷新（版本/更新时间/状态变化）。 */
export function shouldRefreshSelectedDetail(
  state: BoardState,
  prevRuns: readonly BoardRunProjection[],
  prevCases: readonly BoardCompactCaseProjection[],
): boolean {
  if (!state.selected) return false;
  if (state.selected.kind === 'run') {
    const id = state.selected.id;
    const prev = prevRuns.find((r) => r.runId === id);
    const next = state.runs.find((r) => r.runId === id);
    if (!next) return false;
    if (!prev) return true;
    return prev.updatedAt !== next.updatedAt || prev.status !== next.status;
  }
  const id = state.selected.id;
  const prev = prevCases.find((c) => c.caseId === id);
  const next = state.cases.find((c) => c.caseId === id);
  if (!next) return false;
  if (state.staleCaseDetailIds.has(id) || state.incompleteCaseDetailIds.has(id)) return true;
  if (!prev) return true;
  return (
    prev.revision !== next.revision ||
    prev.segment !== next.segment ||
    prev.updatedAt !== next.updatedAt ||
    prev.state !== next.state
  );
}

/** 筛选切换成功后裁剪已脱离当前结果集的选中项，防止跨会话/跨筛选旧详情与停止按钮继续可见。 */
export function pruneSelectionAfterFilter(state: BoardState): void {
  if (!state.selected) return;
  if (state.selected.kind === 'run') {
    if (!state.runs.some((r) => r.runId === state.selected!.id)) {
      state.selected = null;
    }
    return;
  }
  if (!state.cases.some((c) => c.caseId === state.selected!.id)) {
    state.selected = null;
  }
}

export function mergePostsAscending(
  existing: readonly BoardPostProjection[],
  incoming: readonly BoardPostProjection[],
): BoardPostProjection[] {
  const byId = new Map<number, BoardPostProjection>();
  for (const p of existing) byId.set(p.id, p);
  for (const p of incoming) byId.set(p.id, p);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function dedupeRunsByOrder(
  primary: readonly BoardRunProjection[],
  tail: readonly BoardRunProjection[],
): BoardRunProjection[] {
  const byId = new Map<string, BoardRunProjection>();
  const order: string[] = [];
  for (const r of primary) {
    if (!byId.has(r.runId)) order.push(r.runId);
    byId.set(r.runId, r);
  }
  for (const r of tail) {
    if (!byId.has(r.runId)) {
      order.push(r.runId);
      byId.set(r.runId, r);
    }
  }
  return order.map((id) => byId.get(id)!);
}

function dedupeCasesWithAuthority(
  primary: readonly BoardCompactCaseProjection[],
  tail: readonly BoardCompactCaseProjection[],
  existingMap: ReadonlyMap<string, BoardCompactCaseProjection>,
): BoardCompactCaseProjection[] {
  const byId = new Map<string, BoardCompactCaseProjection>();
  const order: string[] = [];

  for (const c of primary) {
    const prev = byId.get(c.caseId) ?? existingMap.get(c.caseId);
    const merged = mergeCaseProjection(prev, c);
    if (!byId.has(c.caseId)) order.push(c.caseId);
    byId.set(c.caseId, merged);
  }
  for (const c of tail) {
    if (!byId.has(c.caseId)) {
      const prev = existingMap.get(c.caseId);
      order.push(c.caseId);
      byId.set(c.caseId, mergeCaseProjection(prev, c));
    }
  }
  return order.map((id) => byId.get(id)!);
}

export type SnapshotMergeMode = 'bootstrap' | 'refresh' | 'more_runs' | 'more_cases';

/**
 * 合并服务端快照：
 * - 完整列表到达后直接忽略迟到 bootstrap；
 * - instanceId 或 conversationId 变更时重置旧缓存与尾页防串台；
 * - 双游标独立分页：more_runs 仅追加 runs 与 nextCursor，more_cases 仅追加 cases 与 casesNextCursor；
 * - 轮询 refresh 不截断已加载的尾页，仅当新首屏返回游标为 null 确认无续页时才丢弃失效尾页。
 */
export function mergeBoardSnapshot(
  state: BoardState,
  payload: BoardListPayload,
  mode: SnapshotMergeMode,
): { readonly applied: boolean; readonly contextChanged: boolean } {
  if (mode === 'bootstrap' && state.fullListReceived) {
    return { applied: false, contextChanged: false };
  }

  let contextChanged = false;
  if (
    typeof payload.instanceId === 'string' &&
    payload.instanceId.length > 0 &&
    state.instanceId !== null &&
    state.instanceId !== payload.instanceId
  ) {
    contextChanged = true;
  }
  if (
    typeof payload.conversationId === 'string' &&
    payload.conversationId.length > 0 &&
    state.conversationId !== null &&
    state.conversationId !== payload.conversationId
  ) {
    contextChanged = true;
  }

  // 分页尾页请求（more_runs / more_cases）严禁切回旧实例或旧会话：检测到上下文不匹配直接丢弃！
  if (contextChanged && (mode === 'more_runs' || mode === 'more_cases')) {
    return { applied: false, contextChanged: false };
  }

  if (contextChanged) {
    state.filterGeneration += 1;
    state.runPageEpoch += 1;
    state.casePageEpoch += 1;
    state.boardListLimit = DEFAULT_BOARD_LIST_LIMIT;
    state.runs = [];
    state.cases = [];
    state.nextCursor = null;
    state.casesNextCursor = null;
    state.hasLoadedRunTail = false;
    state.hasLoadedCaseTail = false;
    state.runDetails.clear();
    state.caseDetails.clear();
    state.staleCaseDetailIds.clear();
    state.incompleteCaseDetailIds.clear();
    state.artifactBuffers.clear();
    state.selected = null;
  }

  if (typeof payload.instanceId === 'string' && payload.instanceId.length > 0) {
    state.instanceId = payload.instanceId;
  }
  if (typeof payload.conversationId === 'string' && payload.conversationId.length > 0) {
    state.conversationId = payload.conversationId;
  }
  if (typeof payload.asOf === 'string') {
    state.asOf = payload.asOf;
  }
  if (Array.isArray(payload.workspaces)) {
    state.workspaces = [...payload.workspaces];
  }
  if (Array.isArray(payload.workers)) {
    state.workers = [...payload.workers];
  }
  if (Array.isArray(payload.workerWarnings)) {
    state.workerWarnings = payload.workerWarnings.filter((w): w is string => typeof w === 'string');
  }
  if (typeof payload.workersStatus === 'string') {
    state.workersStatus = payload.workersStatus;
  }

  const incomingRuns = Array.isArray(payload.runs) ? payload.runs : [];
  const incomingCases = Array.isArray(payload.cases) ? payload.cases : [];
  const existingCaseMap = new Map(state.cases.map((c) => [c.caseId, c]));

  if (mode === 'bootstrap') {
    state.bootstrapReceived = true;
    state.runs = dedupeRunsByOrder(incomingRuns, []);
    state.cases = dedupeCasesWithAuthority(incomingCases, [], existingCaseMap);
    state.nextCursor = null;
    state.casesNextCursor = null;
    return { applied: true, contextChanged };
  }

  state.fullListReceived = true;

  if (mode === 'more_runs') {
    state.runs = dedupeRunsByOrder(state.runs, incomingRuns);
    state.nextCursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : null;
    state.hasLoadedRunTail = true;
    return { applied: true, contextChanged };
  }

  if (mode === 'more_cases') {
    state.cases = dedupeCasesWithAuthority(state.cases, incomingCases, existingCaseMap);
    state.casesNextCursor =
      typeof payload.casesNextCursor === 'string' ? payload.casesNextCursor : null;
    state.hasLoadedCaseTail = true;
    return { applied: true, contextChanged };
  }

  // mode === 'refresh'（首屏或 3s 轮询）：
  // 只有新首屏明确确认无续页（nextCursor === null）时才丢弃尾页，否则保留已翻尾页并按 ID 去重合并
  const freshRunCursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : null;
  const freshCaseCursor =
    typeof payload.casesNextCursor === 'string' ? payload.casesNextCursor : null;

  if (state.hasLoadedRunTail && freshRunCursor !== null) {
    state.runs = dedupeRunsByOrder(incomingRuns, state.runs);
    // 保留尾页对应的游标（避免轮询把已翻到第 2/3 页的游标倒退回第 1 页）
  } else {
    state.runs = dedupeRunsByOrder(incomingRuns, []);
    state.nextCursor = freshRunCursor;
    state.hasLoadedRunTail = false;
    // 首屏确认无续页（freshRunCursor === null）时推进分页代次，令任何在途迟到尾页自动作废
    if (freshRunCursor === null) {
      state.runPageEpoch += 1;
    }
  }

  if (state.hasLoadedCaseTail && freshCaseCursor !== null) {
    state.cases = dedupeCasesWithAuthority(incomingCases, state.cases, existingCaseMap);
  } else {
    state.cases = dedupeCasesWithAuthority(incomingCases, [], existingCaseMap);
    state.casesNextCursor = freshCaseCursor;
    state.hasLoadedCaseTail = false;
    if (freshCaseCursor === null) {
      state.casePageEpoch += 1;
    }
  }

  // 同步用更新后的列表 Run 校验已缓存 Run 详情，防止详情缓存落后于已终态的列表状态
  for (const r of state.runs) {
    const cachedRun = state.runDetails.get(r.runId);
    if (cachedRun && isRunDetailStale(cachedRun, r, null)) {
      state.runDetails.set(r.runId, { ...cachedRun, ...r });
    }
  }

  // 同步用更新后的列表 Case 更新已缓存详情中的权威字段与占位清除（不倒退），并标记帖子需重拉
  for (const c of state.cases) {
    const cachedDetail = state.caseDetails.get(c.caseId);
    if (cachedDetail && compareCaseAuthority(c, cachedDetail) > 0) {
      state.caseDetails.set(c.caseId, syncAuthoritativeCaseToDetail(cachedDetail, c));
      state.staleCaseDetailIds.add(c.caseId);
    }
  }

  return { applied: true, contextChanged };
}

export function artifactBufferKey(runId: string, kind: 'report' | 'diff'): string {
  return `${runId}:${kind}`;
}

export function applyArtifactSliceToBuffer(
  state: BoardState,
  slice: BoardArtifactSlice,
  reset: boolean,
): ArtifactBufferState {
  const key = artifactBufferKey(slice.runId, slice.kind);
  const prev = reset ? undefined : state.artifactBuffers.get(key);
  const nextContent = slice.hidden
    ? ''
    : `${prev?.content ?? ''}${typeof slice.content === 'string' ? slice.content : ''}`;
  const updated: ArtifactBufferState = {
    kind: slice.kind,
    runId: slice.runId,
    content: nextContent,
    nextOffset: slice.nextOffset ?? null,
    totalBytes: slice.totalBytes ?? null,
    hasMore: slice.hidden ? false : slice.hasMore === true,
    hidden: slice.hidden === true || slice.blindPending === true,
    loading: false,
    error: null,
  };
  state.artifactBuffers.set(key, updated);
  return updated;
}

export type BoardLaneItem =
  | { readonly kind: 'run'; readonly id: string; readonly run: BoardRunProjection }
  | { readonly kind: 'case'; readonly id: string; readonly caseItem: BoardCompactCaseProjection };

export interface DerivedBoardLanes {
  readonly active: readonly BoardLaneItem[];
  readonly history: readonly BoardLaneItem[];
  readonly totalHistoryCount: number;
  readonly hiddenHistoryCount: number;
}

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
export function deriveBoardLanes(state: BoardState): DerivedBoardLanes {
  const runCaseIds = new Set(state.runs.map((r) => r.caseId));
  const selectedCaseId = state.selected?.kind === 'case' ? state.selected.id : null;

  const active: BoardLaneItem[] = [];
  const allHistory: BoardLaneItem[] = [];

  if (state.filters.viewMode === 'mixed') {
    for (const run of state.runs) {
      const item: BoardLaneItem = { kind: 'run', id: run.runId, run };
      if (isActiveRun(run)) {
        active.push(item);
      } else {
        allHistory.push(item);
      }
    }
  }

  for (const c of state.cases) {
    if (
      state.filters.viewMode === 'mixed' &&
      c.template === 'single' &&
      runCaseIds.has(c.caseId) &&
      c.state !== 'waiting' &&
      c.caseId !== selectedCaseId
    ) {
      continue;
    }
    const item: BoardLaneItem = { kind: 'case', id: c.caseId, caseItem: c };
    if (c.state === 'running' || c.state === 'waiting') {
      active.push(item);
    } else {
      allHistory.push(item);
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

  return {
    active,
    history: visibleHistory,
    totalHistoryCount: allHistory.length,
    hiddenHistoryCount: Math.max(0, allHistory.length - visibleHistory.length),
  };
}
