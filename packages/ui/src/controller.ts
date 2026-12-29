// packages/ui/src/controller.ts — 看板控制器装配、工具响应解包与 React 19 useSyncExternalStore 订阅/快照出口

import type {
  BoardListPayload,
  BoardToolName,
  McpErrorResultBranch,
  PublicErrorCode,
} from '@ovsr/protocol/ui';
import { createBoardActionHandlers } from './controller-actions.ts';
import {
  ARTIFACT_SLICE_LIMIT_BYTES,
  createBoardDetailLoader,
  type BoardControllerContext,
  type ParsedToolResponse,
} from './controller-detail.ts';
import type { McpAppLike, McpToolResultLike } from './host-bridge.ts';
import {
  attachHostModelContext,
  clearHostModelContext,
  validateHostContextDraft,
  type HostContextDraft,
  type HostModelContextOpResult,
} from './host-context.ts';
import { createBoardRpcQueue } from './rpc-queue.ts';
import {
  bumpBoardStateVersion,
  getBoardViewSnapshot,
  isContextDraftStillValid,
  mergeBoardSnapshot,
  setBoardErrorBanner,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardFilters,
  type BoardRunTab,
  type BoardState,
  type BoardViewSnapshot,
} from './state-store.ts';

export { ARTIFACT_SLICE_LIMIT_BYTES, type ParsedToolResponse };

interface ParsedToolEnvelope {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly rawErrorCode?: string;
  readonly error?: Partial<McpErrorResultBranch>;
}

const PUBLIC_ERROR_CODE_SET: ReadonlySet<string> = new Set<PublicErrorCode>([
  'WORKSPACE_REQUIRED',
  'WORKSPACE_AMBIGUOUS',
  'NOT_FOUND',
  'REQUEST_CONFLICT',
  'STALE_CONTROL',
  'BUSY',
  'SIDECAR_OFFLINE',
  'UNSUPPORTED',
  'TOO_LARGE',
  'INVALID_INPUT',
  'INTERNAL_ERROR',
]);

function readOptionalStringList(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0) {
      out.push(item);
    }
  }
  return out.length > 0 || raw.length === 0 ? out : undefined;
}

function parseToolEnvelope(raw: unknown): ParsedToolEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['ok'] !== 'boolean') return null;
  let rawErrorCode: string | undefined;
  let errorObj: Partial<McpErrorResultBranch> | undefined;
  if (obj['error'] !== undefined) {
    if (!obj['error'] || typeof obj['error'] !== 'object' || Array.isArray(obj['error'])) {
      return null;
    }
    const rawErr = obj['error'] as Record<string, unknown>;
    if (
      (rawErr['code'] !== undefined && typeof rawErr['code'] !== 'string') ||
      (rawErr['message'] !== undefined && typeof rawErr['message'] !== 'string') ||
      (rawErr['reason'] !== undefined && typeof rawErr['reason'] !== 'string')
    ) {
      return null;
    }
    rawErrorCode = typeof rawErr['code'] === 'string' ? rawErr['code'] : undefined;
    const candidates = readOptionalStringList(rawErr['candidates']);
    const conflictingRunIds = readOptionalStringList(rawErr['conflictingRunIds']);
    const conflictingCaseIds = readOptionalStringList(rawErr['conflictingCaseIds']);
    const alternatives = readOptionalStringList(rawErr['alternatives']);
    const suggestedActions = readOptionalStringList(rawErr['suggestedActions']) as
      | McpErrorResultBranch['suggestedActions']
      | undefined;
    const unresolvedRunIds = readOptionalStringList(rawErr['unresolvedRunIds']);

    errorObj = {
      ...(rawErrorCode !== undefined && PUBLIC_ERROR_CODE_SET.has(rawErrorCode)
        ? { code: rawErrorCode as PublicErrorCode }
        : {}),
      ...(typeof rawErr['message'] === 'string' ? { message: rawErr['message'] } : {}),
      ...(typeof rawErr['next'] === 'string' ? { next: rawErr['next'] } : {}),
      ...(typeof rawErr['requestId'] === 'string' ? { requestId: rawErr['requestId'] } : {}),
      ...(typeof rawErr['reason'] === 'string' ? { reason: rawErr['reason'] } : {}),
      ...(typeof rawErr['projectId'] === 'string' ? { projectId: rawErr['projectId'] } : {}),
      ...(typeof rawErr['checkoutRoot'] === 'string'
        ? { checkoutRoot: rawErr['checkoutRoot'] }
        : {}),
      ...(typeof rawErr['accepted'] === 'boolean' ? { accepted: rawErr['accepted'] } : {}),
      ...(candidates !== undefined ? { candidates } : {}),
      ...(conflictingRunIds !== undefined ? { conflictingRunIds } : {}),
      ...(conflictingCaseIds !== undefined ? { conflictingCaseIds } : {}),
      ...(alternatives !== undefined ? { alternatives } : {}),
      ...(suggestedActions !== undefined ? { suggestedActions } : {}),
      ...(unresolvedRunIds !== undefined ? { unresolvedRunIds } : {}),
    };
  }
  return {
    ok: obj['ok'],
    ...(Object.prototype.hasOwnProperty.call(obj, 'data') ? { data: obj['data'] } : {}),
    ...(rawErrorCode !== undefined ? { rawErrorCode } : {}),
    ...(errorObj !== undefined ? { error: errorObj } : {}),
  };
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function isOptionalNullableString(raw: unknown): boolean {
  return raw === undefined || raw === null || typeof raw === 'string';
}

function isOptionalNonNegativeCount(raw: unknown): boolean {
  return raw === undefined || (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0);
}

/**
 * 校验 handleBootstrapResult 的最小运行时结构：
 * - 精确兼容 packages/sidecar/src/board-service.ts#handleOpenBoard（bootstrapOnly: true，不含 casesNextCursor）
 *   与 handleBoardList 精简返回结构；
 * - 拒绝 overseer_stop / overseer_open_scene / overseer_board_detail / overseer_query 等无关工具结果误入刷新路径。
 */
function isBoardBootstrapPayload(raw: unknown): raw is BoardListPayload {
  if (!isPlainRecord(raw)) return false;
  if (!Array.isArray(raw['runs']) || !Array.isArray(raw['cases'])) return false;

  for (const item of raw['runs']) {
    if (
      !isPlainRecord(item) ||
      typeof item['runId'] !== 'string' ||
      item['runId'].length === 0 ||
      typeof item['status'] !== 'string'
    ) {
      return false;
    }
  }
  for (const item of raw['cases']) {
    if (
      !isPlainRecord(item) ||
      typeof item['caseId'] !== 'string' ||
      item['caseId'].length === 0 ||
      typeof item['state'] !== 'string'
    ) {
      return false;
    }
  }

  if (raw['bootstrapOnly'] !== undefined && typeof raw['bootstrapOnly'] !== 'boolean') return false;
  if (
    raw['instanceId'] !== undefined &&
    (typeof raw['instanceId'] !== 'string' || raw['instanceId'].length === 0)
  ) {
    return false;
  }
  if (!isOptionalNullableString(raw['conversationId'])) return false;
  if (raw['asOf'] !== undefined && typeof raw['asOf'] !== 'string') return false;
  if (!isOptionalNullableString(raw['nextCursor'])) return false;
  if (!isOptionalNullableString(raw['casesNextCursor'])) return false;
  if (
    raw['hasConversationContext'] !== undefined &&
    typeof raw['hasConversationContext'] !== 'boolean'
  ) {
    return false;
  }
  if (raw['workspaces'] !== undefined && !Array.isArray(raw['workspaces'])) return false;
  if (raw['workers'] !== undefined && !Array.isArray(raw['workers'])) return false;
  if (raw['activeWorkers'] !== undefined && !Array.isArray(raw['activeWorkers'])) return false;
  if (raw['workerWarnings'] !== undefined && !Array.isArray(raw['workerWarnings'])) return false;
  if (raw['blockedBy'] !== undefined && !Array.isArray(raw['blockedBy'])) return false;
  if (
    !isOptionalNonNegativeCount(raw['activeCount']) ||
    !isOptionalNonNegativeCount(raw['activeRunCount']) ||
    !isOptionalNonNegativeCount(raw['activeCaseCount']) ||
    !isOptionalNonNegativeCount(raw['waitingCaseCount']) ||
    !isOptionalNonNegativeCount(raw['unresolvedUnknownCount']) ||
    !isOptionalNonNegativeCount(raw['totalRunCount']) ||
    !isOptionalNonNegativeCount(raw['totalCaseCount'])
  ) {
    return false;
  }

  // 至少具备一项看板快照锚定字段，避免无关对象恰好包含空 runs/cases 时被误判为有效看板快照
  return (
    raw['bootstrapOnly'] === true ||
    typeof raw['asOf'] === 'string' ||
    typeof raw['instanceId'] === 'string' ||
    Object.prototype.hasOwnProperty.call(raw, 'nextCursor') ||
    Object.prototype.hasOwnProperty.call(raw, 'casesNextCursor') ||
    typeof raw['hasConversationContext'] === 'boolean'
  );
}

export function parseStructuredToolResult<T>(
  raw: McpToolResultLike | null | undefined,
): ParsedToolResponse<T> {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errorCode: 'INVALID_RESPONSE', errorMessage: '工具未返回有效响应。' };
  }
  const sc = raw.structuredContent;
  if (sc && typeof sc === 'object') {
    const parsed = parseToolEnvelope(sc);
    if (parsed) {
      if (parsed.ok && !raw.isError) {
        return { ok: true, data: parsed.data as T };
      }
      return {
        ok: false,
        errorCode: parsed.rawErrorCode ?? 'TOOL_ERROR',
        errorMessage: parsed.error?.message ?? '工具调用失败。',
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    }
  }
  if (raw.isError) {
    const firstText = raw.content?.find((c) => typeof c['text'] === 'string')?.['text'];
    return {
      ok: false,
      errorCode: 'TOOL_ERROR',
      errorMessage: typeof firstText === 'string' ? firstText : '工具返回错误。',
    };
  }
  return { ok: false, errorCode: 'INVALID_RESPONSE', errorMessage: '响应缺少 structuredContent。' };
}

export interface BoardControllerOptions {
  readonly app: McpAppLike;
  readonly state: BoardState;
  readonly onRender: () => void;
  readonly isDisposed: () => boolean;
}

export type BoardHostStatePatch = Partial<
  Pick<BoardState, 'hasServerTools' | 'canUpdateModelContext'>
>;

export interface BoardController {
  subscribe(listener: () => void): () => void;
  getSnapshot(): BoardViewSnapshot;
  syncHostState(patch: BoardHostStatePatch): boolean;
  handleBootstrapResult(result: McpToolResultLike): void;
  refreshList(options?: {
    readonly silent?: boolean;
    readonly preserveErrorBanner?: boolean;
  }): Promise<boolean>;
  updateFilters(patch: Partial<BoardFilters>): Promise<boolean>;
  loadMoreHistory(): Promise<boolean>;
  loadMoreRuns(): Promise<boolean>;
  loadMoreCases(): Promise<boolean>;
  selectRun(
    runId: string,
    options?: { readonly fromCaseId?: string; readonly fromCaseTab?: BoardCaseTab | null },
  ): Promise<void>;
  selectCase(
    caseId: string,
    options?: { readonly preserveTab?: BoardCaseTab | null },
  ): Promise<void>;
  clearSelection(): void;
  loadArtifactSlice(runId: string, kind: 'report' | 'diff', reset?: boolean): Promise<void>;
  stopRun(runId: string): Promise<void>;
  stopCase(caseId: string): Promise<void>;
  openScene(target: { readonly runId: string } | { readonly caseId: string }): Promise<void>;
  openFileView(runId: string, kind: 'report' | 'diff'): Promise<void>;
  openContextPreview(draft: HostContextDraft): boolean;
  closeContextPreview(): void;
  validateContextDraftForUse(
    draft: HostContextDraft,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  attachModelContext(draft: HostContextDraft): Promise<HostModelContextOpResult>;
  clearModelContext(): Promise<HostModelContextOpResult>;
  toggleShowAllHistory(): void;
  toggleHistoryLane(domKey: string): void;
  setHistoryLaneMode(domKey: string, mode: 'all' | 'recent'): void;
  toggleCaseRuns(caseId: string): void;
  toggleUnknownLoadedOnly(force?: boolean): void;
  setActiveDrawer(drawer: BoardDrawerKind): void;
  setCaseTab(tab: BoardCaseTab): void;
  setRunTab(tab: BoardRunTab): void;
  closeDetail(): void;
  goBackDetail(): void;
  notifyStatus(message: string | null): void;
  dismissBanner(kind: 'error' | 'status'): void;
}

export function createBoardController(options: BoardControllerOptions): BoardController {
  const { app, state, onRender, isDisposed } = options;
  const listeners = new Set<() => void>();
  const rpcQueue = createBoardRpcQueue(app);

  function commitState(): void {
    if (isDisposed()) return;
    bumpBoardStateVersion(state);
    onRender();
    for (const listener of [...listeners]) {
      if (isDisposed()) break;
      if (listeners.has(listener)) {
        listener();
      }
    }
  }

  function subscribe(listener: () => void): () => void {
    if (isDisposed()) {
      return () => {};
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): BoardViewSnapshot {
    return getBoardViewSnapshot(state);
  }

  function syncHostState(patch: BoardHostStatePatch): boolean {
    if (isDisposed()) return false;
    let changed = false;
    if (patch.hasServerTools !== undefined && patch.hasServerTools !== state.hasServerTools) {
      state.hasServerTools = patch.hasServerTools;
      changed = true;
    }
    if (
      patch.canUpdateModelContext !== undefined &&
      patch.canUpdateModelContext !== state.canUpdateModelContext
    ) {
      state.canUpdateModelContext = patch.canUpdateModelContext;
      if (!patch.canUpdateModelContext) {
        // 仅关闭未确认预览弹窗，保留 attachedContext 以便切回具备能力的视图时仍可显式清除宿主胶囊
        state.pendingContextDraft = null;
      }
      changed = true;
    }
    if (changed) {
      commitState();
    }
    return changed;
  }

  async function callBoardTool<T>(
    toolName: BoardToolName,
    args: Readonly<Record<string, unknown>>,
  ): Promise<ParsedToolResponse<T>> {
    if (typeof app.callServerTool !== 'function') {
      return { ok: false, errorCode: 'UNSUPPORTED', errorMessage: '当前宿主不支持工具调用。' };
    }
    try {
      const raw = await rpcQueue.callServerTool(toolName, args);
      return parseStructuredToolResult<T>(raw);
    } catch (err) {
      return {
        ok: false,
        errorCode: 'CALL_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const ctx: BoardControllerContext = {
    app,
    state,
    isDisposed,
    commitState,
    callBoardTool,
  };

  const detailLoader = createBoardDetailLoader(ctx);
  const actions = createBoardActionHandlers(ctx, detailLoader);

  function handleBootstrapResult(result: McpToolResultLike): void {
    if (isDisposed()) return;
    const parsed = parseStructuredToolResult<unknown>(result);
    if (!parsed.ok || !isBoardBootstrapPayload(parsed.data)) return;
    const data = parsed.data;
    const isBootstrap = data.bootstrapOnly === true;
    const { applied } = mergeBoardSnapshot(state, data, isBootstrap ? 'bootstrap' : 'refresh');
    if (applied) {
      if (!state.errorBannerSticky) {
        setBoardErrorBanner(state, null);
      }
      commitState();
    }
  }

  function validateContextDraftForUse(
    draft: HostContextDraft,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const checked = validateHostContextDraft(draft);
    if (!checked.ok) {
      state.pendingContextDraft = null;
      setBoardErrorBanner(state, checked.reason);
      commitState();
      return checked;
    }
    if (!isContextDraftStillValid(state, draft)) {
      const targetLabel = draft.sourceCaseId ?? draft.label;
      const reason = `协作 ${targetLabel} 状态或详情完整性已变化，过期草稿不可使用，请刷新详情后重试。`;
      state.pendingContextDraft = null;
      setBoardErrorBanner(state, reason);
      commitState();
      return { ok: false, reason };
    }
    return { ok: true };
  }

  function openContextPreview(draft: HostContextDraft): boolean {
    if (isDisposed()) return false;
    const checked = validateContextDraftForUse(draft);
    if (!checked.ok) {
      return false;
    }
    if (!state.canUpdateModelContext) {
      state.statusBanner = '当前宿主视图不支持挂载对话上下文，可使用纯文本复制。';
      commitState();
      return false;
    }
    state.pendingContextDraft = draft;
    commitState();
    return true;
  }

  function closeContextPreview(): void {
    if (isDisposed() || state.pendingContextDraft === null) return;
    state.pendingContextDraft = null;
    commitState();
  }

  async function attachModelContext(draft: HostContextDraft): Promise<HostModelContextOpResult> {
    if (isDisposed()) return { ok: false, reason: '看板已卸载。' };
    const checked = validateContextDraftForUse(draft);
    if (!checked.ok) {
      return checked;
    }
    const result = await attachHostModelContext(app, draft);
    if (isDisposed()) return result;
    if (result.ok && result.capsule) {
      state.attachedContext = result.capsule;
      state.pendingContextDraft = null;
      setBoardErrorBanner(state, null);
      state.statusBanner = `已挂载上下文胶囊：${result.capsule.label}`;
      commitState();
      return result;
    }
    setBoardErrorBanner(state, result.ok ? null : result.reason);
    commitState();
    return result;
  }

  async function clearModelContext(): Promise<HostModelContextOpResult> {
    if (isDisposed()) return { ok: false, reason: '看板已卸载。' };
    const result = await clearHostModelContext(app);
    if (isDisposed()) return result;
    if (result.ok) {
      state.attachedContext = null;
      setBoardErrorBanner(state, null);
      state.statusBanner = '已清除挂载的对话上下文。';
      commitState();
      return result;
    }
    setBoardErrorBanner(state, result.reason);
    commitState();
    return result;
  }

  return {
    subscribe,
    getSnapshot,
    syncHostState,
    handleBootstrapResult,
    refreshList: actions.refreshList,
    updateFilters: actions.updateFilters,
    loadMoreHistory: actions.loadMoreHistory,
    loadMoreRuns: actions.loadMoreRuns,
    loadMoreCases: actions.loadMoreCases,
    selectRun: actions.selectRun,
    selectCase: actions.selectCase,
    clearSelection: actions.clearSelection,
    loadArtifactSlice: detailLoader.loadArtifactSlice,
    stopRun: actions.stopRun,
    stopCase: actions.stopCase,
    openScene: actions.openScene,
    openFileView: actions.openFileView,
    openContextPreview,
    closeContextPreview,
    validateContextDraftForUse,
    attachModelContext,
    clearModelContext,
    toggleShowAllHistory: actions.toggleShowAllHistory,
    toggleHistoryLane: actions.toggleHistoryLane,
    setHistoryLaneMode: actions.setHistoryLaneMode,
    toggleCaseRuns: actions.toggleCaseRuns,
    toggleUnknownLoadedOnly: actions.toggleUnknownLoadedOnly,
    setActiveDrawer: actions.setActiveDrawer,
    setCaseTab: actions.setCaseTab,
    setRunTab: actions.setRunTab,
    closeDetail: actions.closeDetail,
    goBackDetail: actions.goBackDetail,
    notifyStatus: actions.notifyStatus,
    dismissBanner: actions.dismissBanner,
  };
}
