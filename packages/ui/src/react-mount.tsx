// packages/ui/src/react-mount.tsx — React 19 浏览器挂载桥（复用共享 board-lifecycle.ts，零漂移宿主生命周期）

import { createRoot } from 'react-dom/client';
import { BoardApp } from './BoardApp.tsx';
import {
  attachBoardLifecycle,
  readViewportWidth,
  resolveBoardMountEnv,
} from './board-lifecycle.ts';
import { createLiveClock } from './components/live-clock.tsx';
import { createBoardController } from './controller.ts';
import { WIDE_LAYOUT_BREAKPOINT_PX } from './host-bridge.ts';
import type { MountBoardOptions } from './index.ts';
import { createInitialBoardState } from './state-store.ts';

/**
 * 使用 React 19 createRoot 挂载完整双形态 <BoardApp />，与 mountBoard 共享统一 board-lifecycle.ts：
 * - 注册 ontoolinput / ontoolresult / onhostcontextchanged；
 * - connect() 后同步宿主能力与主题、拉取初始列表；
 * - 维护 3s 可见轮询、1s 叶子级局部耗时 tick、visibilitychange 刷新与 resize / ResizeObserver 断点监听；
 * - 返回同步 cleanup()，清理双定时器、监听器与 React 根节点（root.unmount()）。
 */
export async function mountReactBoard(options: MountBoardOptions = {}): Promise<() => void> {
  const env = resolveBoardMountEnv(options, 'mountReactBoard');
  const state = createInitialBoardState();
  state.isWideLayout =
    readViewportWidth(env.win, env.doc, env.root) >= WIDE_LAYOUT_BREAKPOINT_PX;

  let disposed = false;
  const liveClock = createLiveClock();

  const controller = createBoardController({
    app: env.app,
    state,
    onRender: () => {},
    isDisposed: () => disposed,
  });

  const reactRoot = createRoot(env.root as unknown as Element);
  reactRoot.render(<BoardApp controller={controller} liveClock={liveClock} />);

  return await attachBoardLifecycle({
    env,
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
    onTick: (nowMs) => {
      liveClock.tick(nowMs);
    },
    onCleanupExtra: () => {
      reactRoot.unmount();
    },
  });
}
