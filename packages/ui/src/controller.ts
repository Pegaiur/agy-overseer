// packages/ui/src/controller.ts — 看板控制器装配、工具响应解包与 React 19 useSyncExternalStore 订阅/快照出口

import type { BoardListPayload, BoardToolName } from '@ovsr/protocol/ui';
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
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly reason?: string;
  };
}

function parseToolEnvelope(raw: unknown): ParsedToolEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['ok'] !== 'boolean') return null;
  let errorObj: ParsedToolEnvelope['error'];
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
    errorObj = {
      ...(typeof rawErr['code'] === 'string' ? { code: rawErr['code'] } : {}),
      ...(typeof rawErr['message'] === 'string' ? { message: rawErr['message'] } : {}),
      ...(typeof rawErr['reason'] === 'string' ? { reason: rawErr['reason'] } : {}),
    };
  }
  return {
    ok: obj['ok'],
    ...(Object.prototype.hasOwnProperty.call(obj, 'data') ? { data: obj['data'] } : {}),
    ...(errorObj !== undefined ? { error: errorObj } : {}),
  };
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
        errorCode: parsed.error?.code ?? 'TOOL_ERROR',
        errorMessage: parsed.error?.message ?? '工具调用失败。',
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
  Pick<BoardState, 'hasServerTools' | 'canUpdateModelContext' | 'isWideLayout'>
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
  setNarrowDetailOpen(open: boolean): void;
  goBackNarrow(): void;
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
    if (patch.isWideLayout !== undefined && patch.isWideLayout !== state.isWideLayout) {
      state.isWideLayout = patch.isWideLayout;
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
    const parsed = parseStructuredToolResult<BoardListPayload>(result);
    if (!parsed.ok || !parsed.data) return;
    const data = parsed.data;
    const isBootstrap = data.bootstrapOnly === true;
    const { applied } = mergeBoardSnapshot(state, data, isBootstrap ? 'bootstrap' : 'refresh');
    if (applied) {
      state.errorBanner = null;
      commitState();
    }
  }

  function validateContextDraftForUse(
    draft: HostContextDraft,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const checked = validateHostContextDraft(draft);
    if (!checked.ok) {
      state.pendingContextDraft = null;
      state.errorBanner = checked.reason;
      commitState();
      return checked;
    }
    if (!isContextDraftStillValid(state, draft)) {
      const targetLabel = draft.sourceCaseId ?? draft.label;
      const reason = `协作 ${targetLabel} 状态或详情完整性已变化，过期草稿不可使用，请刷新详情后重试。`;
      state.pendingContextDraft = null;
      state.errorBanner = reason;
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
      state.errorBanner = null;
      state.statusBanner = `已挂载上下文胶囊：${result.capsule.label}`;
      commitState();
      return result;
    }
    state.errorBanner = result.ok ? null : result.reason;
    commitState();
    return result;
  }

  async function clearModelContext(): Promise<HostModelContextOpResult> {
    if (isDisposed()) return { ok: false, reason: '看板已卸载。' };
    const result = await clearHostModelContext(app);
    if (isDisposed()) return result;
    if (result.ok) {
      state.attachedContext = null;
      state.errorBanner = null;
      state.statusBanner = '已清除挂载的对话上下文。';
      commitState();
      return result;
    }
    state.errorBanner = result.reason;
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
    setNarrowDetailOpen: actions.setNarrowDetailOpen,
    goBackNarrow: actions.goBackNarrow,
    notifyStatus: actions.notifyStatus,
    dismissBanner: actions.dismissBanner,
  };
}
