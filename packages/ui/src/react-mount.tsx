// packages/ui/src/react-mount.tsx — React 19 浏览器挂载桥（与 mountBoard 同签名，保留全部宿主生命周期与定时刷新）

import { createRoot } from 'react-dom/client';
import { BoardApp } from './BoardApp.tsx';
import { createBoardController } from './controller.ts';
import type { MountBoardOptions } from './index.ts';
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
} from './primitives.ts';
import type { BoardShell } from './shell.ts';
import { createInitialBoardState } from './state-store.ts';

const POLL_INTERVAL_MS = 3_000;
const TICK_INTERVAL_MS = 1_000;

function readViewportWidth(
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

/**
 * 使用 React 19 createRoot 挂载 <BoardApp />，与 mountBoard 保持完全一致的签名与宿主生命周期：
 * - 注册 ontoolinput / ontoolresult / onhostcontextchanged；
 * - connect() 后同步宿主能力与主题、拉取初始列表；
 * - 维护 3s 可见轮询、1s 原地耗时刷新、visibilitychange 刷新与 resize / ResizeObserver 断点监听；
 * - 返回同步 cleanup()，清理双定时器、监听器与 React 根节点（root.unmount()）。
 */
export async function mountReactBoard(options: MountBoardOptions = {}): Promise<() => void> {
  const doc =
    options.doc ?? (globalThis as unknown as { document?: UiDocumentLike }).document;
  const win =
    options.win ?? (globalThis as unknown as { window?: UiWindowLike }).window;
  const root = options.root ?? doc?.getElementById?.('overseer-root') ?? null;

  if (!doc || !root) {
    throw new Error('mountReactBoard 需要有效的文档与挂载根元素（#overseer-root）。');
  }

  const app: McpAppLike = options.app ?? {};
  const state = createInitialBoardState();
  state.isWideLayout = readViewportWidth(win, doc, root) >= WIDE_LAYOUT_BREAKPOINT_PX;

  let disposed = false;
  const shellSlot: { current: BoardShell | null } = { current: null };
  const handleShellReady = (shell: BoardShell | null): void => {
    shellSlot.current = shell;
  };

  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => disposed,
  });

  const reactRoot = createRoot(root as unknown as Element);
  reactRoot.render(
    <BoardApp
      controller={controller}
      state={state}
      doc={doc}
      onShellReady={handleShellReady}
    />,
  );

  // 连接前先注册全部宿主回调，避免错过首帧通知
  app.ontoolinput = () => {
    if (disposed) return;
    shellSlot.current?.render(state);
  };

  app.ontoolresult = (result) => {
    if (disposed) return;
    controller.handleBootstrapResult(result);
  };

  app.onhostcontextchanged = (ctx) => {
    if (disposed) return;
    // 合并宿主已缓存上下文与增量通知，防止局部变更覆写 availableDisplayModes / canAuxPane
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
    if (disposed) return;
    if (doc.visibilityState !== 'hidden' && state.hasServerTools) {
      void controller.refreshList({ silent: true });
    }
  };

  const syncLayoutWidth = (): void => {
    if (disposed) return;
    const nextWide =
      readViewportWidth(win, doc, root, app.getHostContext?.()) >=
      WIDE_LAYOUT_BREAKPOINT_PX;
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
    if (disposed) return;
    if (doc.visibilityState === 'hidden' || !state.hasServerTools) return;
    void controller.refreshList({ silent: true });
  }, POLL_INTERVAL_MS);

  const tickTimer = scheduleInterval(() => {
    if (disposed) return;
    shellSlot.current?.updateLiveTimestamps();
  }, TICK_INTERVAL_MS);

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    cancelInterval(pollTimer as ReturnType<typeof setInterval>);
    cancelInterval(tickTimer as ReturnType<typeof setInterval>);
    doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    win?.removeEventListener?.('resize', syncLayoutWidth);
    resizeObserver?.disconnect();
    resizeObserver = null;
    app.ontoolinput = undefined;
    app.ontoolresult = undefined;
    app.onhostcontextchanged = undefined;
    shellSlot.current = null;
    reactRoot.unmount();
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
  const synced = controller.syncHostState({
    hasServerTools: Boolean(hostCaps?.serverTools) && typeof app.callServerTool === 'function',
    canAuxPane: canUseAuxPane(app, hostCtx),
    isWideLayout: readViewportWidth(win, doc, root, hostCtx) >= WIDE_LAYOUT_BREAKPOINT_PX,
  });
  if (!synced) {
    shellSlot.current?.render(state);
  }

  if (state.hasServerTools) {
    await controller.refreshList();
  }

  return cleanup;
}
