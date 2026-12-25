// packages/ui/src/board-lifecycle.ts — 统一收敛 index.ts 与 react-mount.tsx 的宿主回调、轮询、布局断点与清理生命周期

import type { BoardController } from './controller.ts';
import {
  WIDE_LAYOUT_BREAKPOINT_PX,
  applyHostThemeAndStyles,
  canUseAuxPane,
  type HostContextLike,
  type McpAppLike,
  type UiDocumentLike,
  type UiElementLike,
  type UiResizeObserverLike,
  type UiWindowLike,
} from './host-bridge.ts';
import type { BoardState } from './state-store.ts';

export const BOARD_POLL_INTERVAL_MS = 3_000;
export const BOARD_TICK_INTERVAL_MS = 1_000;

export interface ResolvedBoardMountEnv {
  readonly doc: UiDocumentLike;
  readonly win: UiWindowLike | undefined;
  readonly root: UiElementLike;
  readonly app: McpAppLike;
}

export interface BoardMountEnvOptions {
  readonly app?: McpAppLike;
  readonly root?: UiElementLike | null;
  readonly doc?: UiDocumentLike;
  readonly win?: UiWindowLike;
}

export function readViewportWidth(
  win: UiWindowLike | undefined,
  doc: UiDocumentLike | undefined,
  root: UiElementLike | null | undefined,
  hostCtx?: HostContextLike,
): number {
  const candidates = [
    root?.clientWidth,
    win?.innerWidth,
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

/** 解析看板挂载所需的文档、窗口、根元素与宿主应用实例。 */
export function resolveBoardMountEnv(
  options: BoardMountEnvOptions,
  entryName: string,
): ResolvedBoardMountEnv {
  const doc =
    options.doc ?? (globalThis as unknown as { document?: UiDocumentLike }).document;
  const win =
    options.win ?? (globalThis as unknown as { window?: UiWindowLike }).window;
  const root = options.root ?? doc?.getElementById?.('overseer-root') ?? null;

  if (!doc || !root) {
    throw new Error(`${entryName} 需要有效的文档与挂载根元素（#overseer-root）。`);
  }

  return {
    doc,
    win,
    root,
    app: options.app ?? {},
  };
}

export interface AttachBoardLifecycleParams {
  readonly env: ResolvedBoardMountEnv;
  readonly state: BoardState;
  readonly controller: BoardController;
  readonly isDisposed: () => boolean;
  readonly markDisposed: () => void;
  readonly onToolInput?: () => void;
  readonly onTick?: (nowMs: number) => void;
  readonly onInitialUnsynced?: () => void;
  readonly onCleanupExtra?: () => void;
}

/**
 * 统一绑定看板宿主回调、可见性刷新、resize / ResizeObserver 断点监听、3s 轮询与 1s 耗时 tick，
 * 完成 connect() 与首屏同步后返回幂等 cleanup()，消除 index.ts 与 react-mount.tsx 双份漂移。
 */
export async function attachBoardLifecycle(
  params: AttachBoardLifecycleParams,
): Promise<() => void> {
  const {
    env: { app, doc, win, root },
    state,
    controller,
    isDisposed,
    markDisposed,
    onToolInput,
    onTick,
    onInitialUnsynced,
    onCleanupExtra,
  } = params;

  // 连接前先注册全部宿主回调，避免错过首帧通知
  app.ontoolinput = () => {
    if (isDisposed()) return;
    onToolInput?.();
  };

  app.ontoolresult = (result) => {
    if (isDisposed()) return;
    controller.handleBootstrapResult(result);
  };

  app.onhostcontextchanged = (ctx) => {
    if (isDisposed()) return;
    // 合并宿主已缓存上下文与增量通知，防止局部变更（如仅 { theme: 'dark' }）覆写 availableDisplayModes / canAuxPane
    const mergedCtx: HostContextLike = {
      ...(app.getHostContext?.() ?? {}),
      ...(ctx ?? {}),
    };
    applyHostThemeAndStyles(mergedCtx, doc);
    const nextAux = canUseAuxPane(app, mergedCtx);
    const nextWide = readViewportWidth(win, doc, root, mergedCtx) >= WIDE_LAYOUT_BREAKPOINT_PX;
    controller.syncHostState({ canAuxPane: nextAux, isWideLayout: nextWide });
  };

  const onVisibilityChange = (): void => {
    if (isDisposed()) return;
    if (doc.visibilityState !== 'hidden' && state.hasServerTools) {
      void controller.refreshList({ silent: true });
    }
  };

  const syncLayoutWidth = (): void => {
    if (isDisposed()) return;
    const nextWide =
      readViewportWidth(win, doc, root, app.getHostContext?.()) >= WIDE_LAYOUT_BREAKPOINT_PX;
    controller.syncHostState({ isWideLayout: nextWide });
  };

  doc.addEventListener?.('visibilitychange', onVisibilityChange);
  win?.addEventListener?.('resize', syncLayoutWidth);

  const ResizeObserverCtor =
    win?.ResizeObserver ??
    (globalThis as unknown as {
      ResizeObserver?: new (callback: () => void) => UiResizeObserverLike;
    }).ResizeObserver;
  let resizeObserver: UiResizeObserverLike | null = null;
  if (typeof ResizeObserverCtor === 'function') {
    resizeObserver = new ResizeObserverCtor(() => {
      syncLayoutWidth();
    });
    resizeObserver.observe(root);
  }

  const scheduleInterval =
    win?.setInterval?.bind(win) ?? globalThis.setInterval.bind(globalThis);
  const cancelInterval =
    win?.clearInterval?.bind(win) ?? globalThis.clearInterval.bind(globalThis);

  const pollTimer = scheduleInterval(() => {
    if (isDisposed()) return;
    if (doc.visibilityState === 'hidden' || !state.hasServerTools) return;
    void controller.refreshList({ silent: true });
  }, BOARD_POLL_INTERVAL_MS);

  const tickTimer = scheduleInterval(() => {
    if (isDisposed()) return;
    onTick?.(Date.now());
  }, BOARD_TICK_INTERVAL_MS);

  const cleanup = (): void => {
    if (isDisposed()) return;
    markDisposed();
    cancelInterval(pollTimer as ReturnType<typeof setInterval>);
    cancelInterval(tickTimer as ReturnType<typeof setInterval>);
    doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    win?.removeEventListener?.('resize', syncLayoutWidth);
    resizeObserver?.disconnect();
    resizeObserver = null;
    app.ontoolinput = undefined;
    app.ontoolresult = undefined;
    app.onhostcontextchanged = undefined;
    onCleanupExtra?.();
  };

  if (typeof app.connect === 'function') {
    try {
      await app.connect();
    } catch {
      // 离线/预览模式下连接失败保持静态壳可用
    }
  }

  if (isDisposed()) {
    return cleanup;
  }

  const hostCaps = app.getHostCapabilities?.();
  const hostCtx = app.getHostContext?.();
  if (hostCtx) {
    applyHostThemeAndStyles(hostCtx, doc);
  }
  const synced = controller.syncHostState({
    hasServerTools: Boolean(hostCaps?.serverTools) && typeof app.callServerTool === 'function',
    canAuxPane: canUseAuxPane(app, hostCtx),
    isWideLayout: readViewportWidth(win, doc, root, hostCtx) >= WIDE_LAYOUT_BREAKPOINT_PX,
  });
  if (!synced) {
    onInitialUnsynced?.();
  }

  if (state.hasServerTools) {
    await controller.refreshList();
  }

  return cleanup;
}
