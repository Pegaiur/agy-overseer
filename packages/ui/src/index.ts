// packages/ui/src/index.ts — 纯浏览器零框架看板装配入口（导入零副作用，精确 4 个运行时导出；复用共享 board-lifecycle.ts）

import {
  attachBoardLifecycle,
  readViewportWidth,
  resolveBoardMountEnv,
  type BoardMountEnvOptions,
} from './board-lifecycle.ts';
import { createBoardController } from './controller.ts';
import {
  WIDE_LAYOUT_BREAKPOINT_PX,
  applyHostThemeAndStyles,
  canUseAuxPane,
  toFileUri,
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
export type {
  BoardCaseTab,
  BoardDrawerKind,
  BoardFilters,
  BoardProjectOption,
  BoardRunTab,
  BoardScope,
  BoardState,
  BoardViewMode,
  BoardViewSnapshot,
} from './state-store.ts';

export type MountBoardOptions = BoardMountEnvOptions;

/**
 * 装配并启动命令式看板（Batch 2B-1 保留以维持既有 6 份单测与 Gate 5 兼容，Batch 2B-2 集中清理迁移）：
 * - 宿主回调、轮询、断点监听与清理统一复用 board-lifecycle.ts，消除与 react-mount.tsx 双份漂移。
 */
export async function mountBoard(options: MountBoardOptions = {}): Promise<() => void> {
  const env = resolveBoardMountEnv(options, 'mountBoard');
  const state = createInitialBoardState();
  state.isWideLayout =
    readViewportWidth(env.win, env.doc, env.root) >= WIDE_LAYOUT_BREAKPOINT_PX;

  let disposed = false;

  const shell = createBoardShell(env.doc, env.root, {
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
    app: env.app,
    state,
    onRender: renderNow,
    isDisposed: () => disposed,
  });

  // 初次渲染空壳
  renderNow();

  return await attachBoardLifecycle({
    env,
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
    onToolInput: renderNow,
    onTick: (nowMs) => {
      shell.updateLiveTimestamps(nowMs);
    },
    onInitialUnsynced: renderNow,
  });
}
