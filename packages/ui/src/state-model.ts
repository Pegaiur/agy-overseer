// packages/ui/src/state-model.ts — 看板核心状态模型、版本计数、查询参数构造与产物缓存键

import type {
  BoardActiveWorkerSummary,
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import type { AttachedModelContextCapsule, HostContextDraft } from './host-context.ts';

export type BoardScope = 'all' | 'conversation';
export type BoardViewMode = 'mixed' | 'cases' | 'runs';
export type BoardDrawerKind = 'none' | 'workers' | 'workspaces';
export type BoardCaseTab = 'overview' | 'timeline' | 'runs' | 'workspace';
export type BoardRunTab = 'overview' | 'report' | 'diff' | 'workspace';
export type HistoryLaneMode = 'collapsed' | 'recent' | 'all';
export type TailRecoveryState = 'idle' | 'recovering' | 'failed';

export interface HistoryLoadFeedback {
  readonly batchId: number;
  readonly newLaneCount: number;
  readonly addedEntryCount: number;
  readonly addedHiddenCount: number;
  readonly addedNestedRunCount: number;
  readonly addedRawRecordCount: number;
  readonly exhausted: boolean;
}

export interface BoardProjectOption {
  readonly projectId: string;
  readonly projectRoot: string | null;
}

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
  /** 加载中缓存槽对应的请求凭据对象身份，用于拦截跨 reset 或会话重置后的迟到回写。 */
  readonly loadToken?: object;
}

export interface BoardState {
  /** 单调递增的状态提交修订号，用于不可变视图快照缓存失效判定。 */
  stateVersion: number;
  instanceId: string | null;
  conversationId: string | null;
  conversationContextEstablished: boolean;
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
  canUpdateModelContext: boolean;
  pollBackoffResetSeq: number;
  attachedContext: AttachedModelContextCapsule | null;
  pendingContextDraft: HostContextDraft | null;
  showAllHistory: boolean;
  historyLaneOverrides: Map<string, HistoryLaneMode>;
  expandedCaseRunIds: Set<string>;
  unknownLoadedOnly: boolean;
  activeDrawer: BoardDrawerKind;
  activeCaseTab: BoardCaseTab;
  activeRunTab: BoardRunTab;
  detailAnchorKey: string | null;
  originCaseId: string | null;
  originCaseTab: BoardCaseTab | null;
  loading: boolean;
  loadingMoreRuns: boolean;
  loadingMoreCases: boolean;
  lastHistoryLoadFeedback: HistoryLoadFeedback | null;
  historyLoadBatchSeq: number;
  tailRecoveryState: TailRecoveryState;
  errorBanner: string | null;
  /** true 表示当前 errorBanner 为写后待核实指引（静默轮询及其关联详情刷新与非显式引导快照不得覆盖或清除；显式关闭、手动刷新、筛选/分页或后续写动作时重置）。 */
  errorBannerSticky: boolean;
  detailError: string | null;
  statusBanner: string | null;
  runs: BoardRunProjection[];
  cases: BoardCompactCaseProjection[];
  nextCursor: string | null;
  casesNextCursor: string | null;
  activeRunCount: number | null;
  activeCaseCount: number | null;
  waitingCaseCount: number | null;
  unresolvedUnknownCount: number | null;
  totalRunCount: number | null;
  totalCaseCount: number | null;
  hasConversationContext: boolean | null;
  hasLoadedRunTail: boolean;
  hasLoadedCaseTail: boolean;
  workspaces: BoardWorkspaceProjection[];
  workers: Readonly<Record<string, unknown>>[];
  activeWorkers: BoardActiveWorkerSummary[];
  workerWarnings: string[];
  workersStatus: string | null;
  selected: BoardSelection;
  runDetails: Map<string, BoardRunDetailProjection>;
  caseDetails: Map<string, BoardCaseDetailProjection>;
  staleRunDetailIds: Set<string>;
  staleCaseDetailIds: Set<string>;
  forceFullCaseDetailIds: Set<string>;
  incompleteCaseDetailIds: Set<string>;
  artifactBuffers: Map<string, ArtifactBufferState>;
}

export const HISTORY_RECENT_WINDOW = 2 as const;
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
    stateVersion: 0,
    instanceId: null,
    conversationId: null,
    conversationContextEstablished: false,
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
    canUpdateModelContext: false,
    pollBackoffResetSeq: 0,
    attachedContext: null,
    pendingContextDraft: null,
    showAllHistory: false,
    historyLaneOverrides: new Map(),
    expandedCaseRunIds: new Set(),
    unknownLoadedOnly: false,
    activeDrawer: 'none',
    activeCaseTab: 'overview',
    activeRunTab: 'overview',
    detailAnchorKey: null,
    originCaseId: null,
    originCaseTab: null,
    loading: false,
    loadingMoreRuns: false,
    loadingMoreCases: false,
    lastHistoryLoadFeedback: null,
    historyLoadBatchSeq: 0,
    tailRecoveryState: 'idle',
    errorBanner: null,
    errorBannerSticky: false,
    detailError: null,
    statusBanner: null,
    runs: [],
    cases: [],
    nextCursor: null,
    casesNextCursor: null,
    activeRunCount: null,
    activeCaseCount: null,
    waitingCaseCount: null,
    unresolvedUnknownCount: null,
    totalRunCount: null,
    totalCaseCount: null,
    hasConversationContext: null,
    hasLoadedRunTail: false,
    hasLoadedCaseTail: false,
    workspaces: [],
    workers: [],
    activeWorkers: [],
    workerWarnings: [],
    workersStatus: null,
    selected: null,
    runDetails: new Map(),
    caseDetails: new Map(),
    staleRunDetailIds: new Set(),
    staleCaseDetailIds: new Set(),
    forceFullCaseDetailIds: new Set(),
    incompleteCaseDetailIds: new Set(),
    artifactBuffers: new Map(),
  };
}

/** 推进状态修订号，通知不可变视图快照缓存在下次读取时重新物化。 */
export function bumpBoardStateVersion(state: BoardState): number {
  state.stateVersion += 1;
  return state.stateVersion;
}

/** 单点维护错误提示条与粘滞位：空值恒清零粘滞位，非粘滞赋值绝不残留历史粘滞状态。 */
export function setBoardErrorBanner(
  state: BoardState,
  message: string | null,
  sticky = false,
): void {
  state.errorBanner = message;
  state.errorBannerSticky = message !== null && sticky;
}

/** 统一清空双侧分页尾页状态并推进分页代次，令在途迟到尾页自动作废。 */
export function resetBoardTailPagination(state: BoardState): void {
  state.hasLoadedRunTail = false;
  state.hasLoadedCaseTail = false;
  state.nextCursor = null;
  state.casesNextCursor = null;
  state.runPageEpoch += 1;
  state.casePageEpoch += 1;
}

/**
 * 实例或会话上下文切换时单点重置全部会话态缓存、计数、选中态与 9 个内部集合，
 * 保留宿主能力标志（hasServerTools / canUpdateModelContext），杜绝手工漏清字段。
 */
export function resetBoardSessionState(state: BoardState): void {
  state.filterGeneration += 1;
  resetBoardTailPagination(state);
  state.loadingMoreRuns = false;
  state.loadingMoreCases = false;
  state.lastHistoryLoadFeedback = null;
  state.tailRecoveryState = 'idle';
  state.boardListLimit = DEFAULT_BOARD_LIST_LIMIT;
  state.conversationId = null;
  state.conversationContextEstablished = false;
  state.runs = [];
  state.cases = [];
  state.activeWorkers = [];
  state.activeRunCount = null;
  state.activeCaseCount = null;
  state.waitingCaseCount = null;
  state.unresolvedUnknownCount = null;
  state.totalRunCount = null;
  state.totalCaseCount = null;
  state.hasConversationContext = null;
  state.historyLaneOverrides.clear();
  state.expandedCaseRunIds.clear();
  state.runDetails.clear();
  state.caseDetails.clear();
  state.staleRunDetailIds.clear();
  state.staleCaseDetailIds.clear();
  state.forceFullCaseDetailIds.clear();
  state.incompleteCaseDetailIds.clear();
  state.artifactBuffers.clear();
  state.selected = null;
  state.detailAnchorKey = null;
  state.originCaseId = null;
  state.originCaseTab = null;
  state.detailError = null;
  setBoardErrorBanner(state, null);
  state.unknownLoadedOnly = false;
  state.attachedContext = null;
  state.pendingContextDraft = null;
}

/** 构造 overseer_board_list 查询入参：普通加载更多仅发 cursor，委托加载更多仅发 casesCursor。 */
export function buildBoardListParams(
  filters: BoardFilters,
  options: {
    readonly cursor?: string | null;
    readonly casesCursor?: string | null;
    readonly limit?: number;
    readonly includeCatalog?: boolean;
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
  if (typeof options.includeCatalog === 'boolean') {
    params['includeCatalog'] = options.includeCatalog;
  }
  return params;
}

export function artifactBufferKey(runId: string, kind: 'report' | 'diff'): string {
  return `${runId}:${kind}`;
}
