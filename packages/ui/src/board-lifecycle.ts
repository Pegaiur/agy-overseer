// packages/ui/src/board-lifecycle.ts — 统一看板宿主回调、轮询、布局断点与清理生命周期

import type { BoardController } from './controller.ts';
import { isActiveRun } from './formatters.ts';
import {
  WIDE_LAYOUT_BREAKPOINT_PX,
  applyHostThemeAndStyles,
  hasUpdateModelContextCapability,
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
export const IDLE_POLL_SKIP_TICKS = 2;

/** 纯判定当前看板是否存在活跃任务（运行中 Run 或进行中 Case），用于 3s ↔ ~9s 空闲退避决策。 */
export function hasActiveBoardWork(
  state: Pick<BoardState, 'activeRunCount' | 'activeCaseCount' | 'runs' | 'cases'>,
): boolean {
  return (
    (typeof state.activeRunCount === 'number' && state.activeRunCount > 0) ||
    (typeof state.activeCaseCount === 'number' && state.activeCaseCount > 0) ||
    state.runs.some((r) => isActiveRun(r)) ||
    state.cases.some((c) => c.state === 'running')
  );
}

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
    const cachedCtx = app.getHostContext?.();
    // 主题与样式严格按增量 ctx 应用，避免被宿主 SDK 浅合并缓存中的旧 styles 污染（如仅翻转 theme 时误重放旧色板变量）
    if (ctx) {
      applyHostThemeAndStyles(ctx, doc);
    } else if (cachedCtx) {
      applyHostThemeAndStyles(cachedCtx, doc);
    }
    // 容器尺寸等布局上下文仍与宿主缓存合并，防止局部变更（如仅 { theme: 'dark' }）丢失既有容器尺寸
    const mergedCtx: HostContextLike = {
      ...(cachedCtx ?? {}),
      ...(ctx ?? {}),
    };
    const nextWide = readViewportWidth(win, doc, root, mergedCtx) >= WIDE_LAYOUT_BREAKPOINT_PX;
    controller.syncHostState({
      isWideLayout: nextWide,
      canUpdateModelContext: hasUpdateModelContextCapability(app),
    });
  };

  let idleSkippedTicks = 0;
  let seenResetSeq = state.pollBackoffResetSeq;

  const onVisibilityChange = (): void => {
    if (isDisposed()) return;
    if (doc.visibilityState !== 'hidden' && state.hasServerTools) {
      idleSkippedTicks = 0;
      seenResetSeq = state.pollBackoffResetSeq;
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
    if (state.pollBackoffResetSeq !== seenResetSeq) {
      seenResetSeq = state.pollBackoffResetSeq;
      idleSkippedTicks = 0;
    }
    if (hasActiveBoardWork(state)) {
      idleSkippedTicks = 0;
      void controller.refreshList({ silent: true });
      return;
    }
    if (idleSkippedTicks < IDLE_POLL_SKIP_TICKS) {
      idleSkippedTicks += 1;
      return;
    }
    idleSkippedTicks = 0;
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
    canUpdateModelContext: hasUpdateModelContextCapability(app),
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
