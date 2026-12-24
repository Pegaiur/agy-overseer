// packages/ui/src/index.ts — 纯浏览器零框架看板唯一装配入口（导入零副作用，精确 4 个运行时导出）

import { createBoardController } from './controller.ts';
import {
  WIDE_LAYOUT_BREAKPOINT_PX,
  applyHostThemeAndStyles,
  canUseAuxPane,
  toFileUri,
  type HostContextLike,
  type McpAppLike,
  type UiDocumentLike,
  type UiElementLike,
  type UiResizeObserverLike,
  type UiWindowLike,
} from './primitives.ts';
import { createBoardShell } from './shell.ts';
import { createInitialBoardState } from './state-store.ts';

export { applyHostThemeAndStyles, canUseAuxPane, toFileUri };
export type {
  HostCapabilitiesLike,
  HostContextLike,
  McpAppLike,
  McpToolResultLike,
  UiDocumentLike,
  UiElementLike,
  UiResizeObserverLike,
  UiTextNodeLike,
  UiWindowLike,
} from './primitives.ts';
export type { BoardFilters, BoardScope, BoardState, BoardViewMode } from './state-store.ts';

export interface MountBoardOptions {
  readonly app?: McpAppLike;
  readonly root?: UiElementLike | null;
  readonly doc?: UiDocumentLike;
  readonly win?: UiWindowLike;
}

const POLL_INTERVAL_MS = 3_000;
const TICK_INTERVAL_MS = 1_000;

function readViewportWidth(
  win: UiWindowLike | undefined,
  doc: UiDocumentLike | undefined,
  root: UiElementLike | null | undefined,
  hostCtx?: HostContextLike,
  preferRootWidth = false,
): number {
  const candidates = preferRootWidth
    ? [
        root?.clientWidth,
        win?.innerWidth,
        doc?.documentElement?.clientWidth,
        hostCtx?.containerDimensions?.width,
        hostCtx?.containerDimensions?.maxWidth,
      ]
    : [
        win?.innerWidth,
        root?.clientWidth,
        doc?.documentElement?.clientWidth,
        hostCtx?.containerDimensions?.width,
        hostCtx?.containerDimensions?.maxWidth,
      ];
  for (const w of candidates) {
    if (typeof w === 'number' && Number.isFinite(w) && w > 0) {
      return w;
    }
  }
  return 0;
}

/**
 * 装配并启动纯浏览器零框架协作看板：
 * - 注册 ontoolinput / ontoolresult / onhostcontextchanged；
 * - connect() 后读取宿主 capabilities 与 context，应用主题与 CSS 变量，具备 serverTools 时拉取完整列表；
 * - 可见且具备工具时每 3s 轮询、重新可见立即刷新；每 1s 原地更新耗时与跨午夜日期；仅跨越 >=920px 断点重排；
 * - 返回同步 cleanup() 函数，标记 disposed、清理双定时器并解绑全部监听器。
 */
export async function mountBoard(options: MountBoardOptions = {}): Promise<() => void> {
  const doc =
    options.doc ?? (globalThis as unknown as { document?: UiDocumentLike }).document;
  const win =
    options.win ?? (globalThis as unknown as { window?: UiWindowLike }).window;
  const root = options.root ?? doc?.getElementById?.('overseer-root') ?? null;

  if (!doc || !root) {
    throw new Error('mountBoard 需要有效的文档与挂载根元素（#overseer-root）。');
  }

  const app: McpAppLike = options.app ?? {};
  const state = createInitialBoardState();
  state.isWideLayout = readViewportWidth(win, doc, root) >= WIDE_LAYOUT_BREAKPOINT_PX;

  let disposed = false;

  const shell = createBoardShell(doc, root, {
    onUpdateFilters: (patch) => {
      void controller.updateFilters(patch);
    },
    onRefresh: () => {
      void controller.refreshList();
    },
    onLoadMoreRuns: () => {
      void controller.loadMoreRuns();
    },
    onLoadMoreCases: () => {
      void controller.loadMoreCases();
    },
    onSelectRun: (runId) => {
      void controller.selectRun(runId);
    },
    onSelectCase: (caseId) => {
      void controller.selectCase(caseId);
    },
    onClearSelection: () => {
      controller.clearSelection();
    },
    onStopRun: (runId) => {
      void controller.stopRun(runId);
    },
    onStopCase: (caseId) => {
      void controller.stopCase(caseId);
    },
    onOpenSceneRun: (runId) => {
      void controller.openScene({ runId });
    },
    onOpenSceneCase: (caseId) => {
      void controller.openScene({ caseId });
    },
    onLoadArtifact: (runId, kind, reset) => {
      void controller.loadArtifactSlice(runId, kind, reset);
    },
    onToggleShowAllHistory: () => {
      controller.toggleShowAllHistory();
    },
    onRequestAuxPane: () => {
      void controller.requestAuxPane();
    },
  });

  const renderNow = (): void => {
    if (disposed) return;
    shell.render(state);
  };

  const controller = createBoardController({
    app,
    state,
    onRender: renderNow,
    isDisposed: () => disposed,
  });

  // 连接前先注册全部宿主回调，避免错过首帧通知
  app.ontoolinput = () => {
    if (disposed) return;
    renderNow();
  };

  app.ontoolresult = (result) => {
    if (disposed) return;
    controller.handleBootstrapResult(result);
  };

  app.onhostcontextchanged = (ctx) => {
    if (disposed) return;
    // 合并宿主已缓存上下文与增量通知，防止局部变更（如仅 { theme: 'dark' }）覆写 availableDisplayModes / canAuxPane
    const mergedCtx: HostContextLike = {
      ...(app.getHostContext?.() ?? {}),
      ...(ctx ?? {}),
    };
    applyHostThemeAndStyles(mergedCtx, doc);
    const nextAux = canUseAuxPane(app, mergedCtx);
    const nextWide = readViewportWidth(win, doc, root, mergedCtx) >= WIDE_LAYOUT_BREAKPOINT_PX;
    if (nextAux !== state.canAuxPane || nextWide !== state.isWideLayout) {
      state.canAuxPane = nextAux;
      state.isWideLayout = nextWide;
      renderNow();
    }
  };

  // 初次渲染空壳
  renderNow();

  const onVisibilityChange = (): void => {
    if (disposed) return;
    if (doc.visibilityState !== 'hidden' && state.hasServerTools) {
      void controller.refreshList({ silent: true });
    }
  };

  const syncLayoutWidth = (preferRootWidth = false): void => {
    if (disposed) return;
    const nextWide =
      readViewportWidth(win, doc, root, app.getHostContext?.(), preferRootWidth) >=
      WIDE_LAYOUT_BREAKPOINT_PX;
    if (nextWide !== state.isWideLayout) {
      state.isWideLayout = nextWide;
      renderNow();
    }
  };
  const onWindowResize = (): void => {
    syncLayoutWidth(false);
  };

  doc.addEventListener?.('visibilitychange', onVisibilityChange);
  win?.addEventListener?.('resize', onWindowResize);

  const ResizeObserverCtor =
    win?.ResizeObserver ??
    (globalThis as unknown as {
      ResizeObserver?: new (callback: () => void) => UiResizeObserverLike;
    }).ResizeObserver;
  let resizeObserver: UiResizeObserverLike | null = null;
  if (typeof ResizeObserverCtor === 'function') {
    resizeObserver = new ResizeObserverCtor(() => {
      syncLayoutWidth(true);
    });
    resizeObserver.observe(root);
  }

  const scheduleInterval =
    win?.setInterval?.bind(win) ?? globalThis.setInterval.bind(globalThis);
  const cancelInterval =
    win?.clearInterval?.bind(win) ?? globalThis.clearInterval.bind(globalThis);

  const pollTimer = scheduleInterval(() => {
    if (disposed) return;
    if (doc.visibilityState === 'hidden' || !state.hasServerTools) return;
    void controller.refreshList({ silent: true });
  }, POLL_INTERVAL_MS);

  const tickTimer = scheduleInterval(() => {
    if (disposed) return;
    shell.updateLiveTimestamps();
  }, TICK_INTERVAL_MS);

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    cancelInterval(pollTimer as ReturnType<typeof setInterval>);
    cancelInterval(tickTimer as ReturnType<typeof setInterval>);
    doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    win?.removeEventListener?.('resize', onWindowResize);
    resizeObserver?.disconnect();
    resizeObserver = null;
    app.ontoolinput = undefined;
    app.ontoolresult = undefined;
    app.onhostcontextchanged = undefined;
  };

  if (typeof app.connect === 'function') {
    try {
      await app.connect();
    } catch {
      // 离线/预览模式下连接失败保持静态壳可用
    }
  }

  if (disposed) {
    return cleanup;
  }

  const hostCaps = app.getHostCapabilities?.();
  const hostCtx = app.getHostContext?.();
  if (hostCtx) {
    applyHostThemeAndStyles(hostCtx, doc);
  }
  state.hasServerTools = Boolean(hostCaps?.serverTools) && typeof app.callServerTool === 'function';
  state.canAuxPane = canUseAuxPane(app, hostCtx);
  const initialWide = readViewportWidth(win, doc, root, hostCtx) >= WIDE_LAYOUT_BREAKPOINT_PX;
  if (initialWide !== state.isWideLayout) {
    state.isWideLayout = initialWide;
  }
  renderNow();

  if (state.hasServerTools) {
    await controller.refreshList();
  }

  return cleanup;
}
