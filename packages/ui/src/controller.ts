// packages/ui/src/controller.ts — 看板控制器装配、工具响应解包与 React 19 useSyncExternalStore 订阅/快照出口

import type { BoardListPayload, BoardToolName } from '@ovsr/protocol/ui';
import { z } from 'zod';
import { createBoardActionHandlers } from './controller-actions.ts';
import {
  ARTIFACT_SLICE_LIMIT_BYTES,
  createBoardDetailLoader,
  type BoardControllerContext,
  type ParsedToolResponse,
} from './controller-detail.ts';
import type { McpAppLike, McpToolResultLike } from './host-bridge.ts';
import { createBoardRpcQueue } from './rpc-queue.ts';
import {
  bumpBoardStateVersion,
  getBoardViewSnapshot,
  mergeBoardSnapshot,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardFilters,
  type BoardRunTab,
  type BoardState,
  type BoardViewSnapshot,
} from './state-store.ts';

export { ARTIFACT_SLICE_LIMIT_BYTES, type ParsedToolResponse };

const toolEnvelopeSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      reason: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

export function parseStructuredToolResult<T>(
  raw: McpToolResultLike | null | undefined,
): ParsedToolResponse<T> {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errorCode: 'INVALID_RESPONSE', errorMessage: '工具未返回有效响应。' };
  }
  const sc = raw.structuredContent;
  if (sc && typeof sc === 'object') {
    const parsed = toolEnvelopeSchema.safeParse(sc);
    if (parsed.success) {
      if (parsed.data.ok && !raw.isError) {
        return { ok: true, data: parsed.data.data as T };
      }
      return {
        ok: false,
        errorCode: parsed.data.error?.code ?? 'TOOL_ERROR',
        errorMessage: parsed.data.error?.message ?? '工具调用失败。',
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
  Pick<BoardState, 'hasServerTools' | 'canAuxPane' | 'isWideLayout'>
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
  toggleShowAllHistory(): void;
  toggleUnknownLoadedOnly(force?: boolean): void;
  setActiveDrawer(drawer: BoardDrawerKind): void;
  setCaseTab(tab: BoardCaseTab): void;
  setRunTab(tab: BoardRunTab): void;
  setNarrowDetailOpen(open: boolean): void;
  goBackNarrow(): void;
  notifyStatus(message: string | null): void;
  dismissBanner(kind: 'error' | 'status'): void;
  requestAuxPane(): Promise<void>;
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
    if (patch.canAuxPane !== undefined && patch.canAuxPane !== state.canAuxPane) {
      state.canAuxPane = patch.canAuxPane;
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
    toggleShowAllHistory: actions.toggleShowAllHistory,
    toggleUnknownLoadedOnly: actions.toggleUnknownLoadedOnly,
    setActiveDrawer: actions.setActiveDrawer,
    setCaseTab: actions.setCaseTab,
    setRunTab: actions.setRunTab,
    setNarrowDetailOpen: actions.setNarrowDetailOpen,
    goBackNarrow: actions.goBackNarrow,
    notifyStatus: actions.notifyStatus,
    dismissBanner: actions.dismissBanner,
    requestAuxPane: actions.requestAuxPane,
  };
}
