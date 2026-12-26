// packages/ui/src/controller-ui-actions.ts — 停止/现场/文件视图控制动作与本地视图/泳道/抽屉/Tab 切换处理器

import {
  BOARD_TOOL_NAMES,
  type BoardSceneResult,
} from '@ovsr/protocol/ui';
import { isRunBlindHiddenWithDetail } from './blind-visibility.ts';
import type { BoardControllerContext, BoardDetailLoader } from './controller-detail.ts';
import { canStopCase, makeUiRequestId } from './formatters.ts';
import { openAuxFileView } from './host-bridge.ts';
import {
  compareCaseAuthority,
  getBoardViewSnapshot,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardRunTab,
} from './state-store.ts';

export interface BoardControlAndViewHandlers {
  clearSelection(): void;
  stopRun(runId: string): Promise<void>;
  stopCase(caseId: string): Promise<void>;
  openScene(target: { readonly runId: string } | { readonly caseId: string }): Promise<void>;
  openFileView(runId: string, kind: 'report' | 'diff'): Promise<void>;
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

/** 创建服务端控制动作（stop / openScene / openFileView）与纯本地 UI 视图切换处理器。 */
export function createBoardControlAndViewHandlers(
  ctx: BoardControllerContext,
  detailLoader: BoardDetailLoader,
  deps: {
    readonly refreshList: (options?: {
      readonly silent?: boolean;
      readonly preserveErrorBanner?: boolean;
    }) => Promise<boolean>;
    readonly selectCase: (
      caseId: string,
      options?: { readonly preserveTab?: BoardCaseTab | null },
    ) => Promise<void>;
  },
): BoardControlAndViewHandlers {
  const { app, state, isDisposed, commitState, callBoardTool } = ctx;

  function clearSelection(): void {
    if (isDisposed() || state.selected === null) return;
    state.selected = null;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.narrowDetailOpen = false;
    state.detailError = null;
    commitState();
  }

  async function stopRun(runId: string): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const res = await callBoardTool<Record<string, unknown>>(BOARD_TOOL_NAMES.stop, {
      requestId: makeUiRequestId('stop-run'),
      runId,
    });
    if (isDisposed()) return;
    if (!res.ok) {
      state.errorBanner = `停止运行失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return;
    }
    state.statusBanner = `已提交停止运行：${runId}`;
    state.errorBanner = null;
    commitState();
    await deps.refreshList({ silent: true });
    if (state.selected?.kind === 'run' && state.selected.id === runId) {
      await detailLoader.loadRunDetail(runId);
    }
  }

  function getAuthoritativeCase(caseId: string) {
    const detail = state.caseDetails.get(caseId);
    const listItem = state.cases.find((c) => c.caseId === caseId);
    if (detail && listItem) {
      return compareCaseAuthority(listItem, detail) > 0 ? listItem : detail;
    }
    return detail ?? listItem ?? null;
  }

  async function stopCase(caseId: string): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    let current = getAuthoritativeCase(caseId);

    // 统一按唯一权威停控谓词早退（closed 及零活跃 waiting 直接禁停，绝不回退尾页 runs 缓存）
    if (current && !canStopCase(current)) {
      return;
    }

    // 缺少有效 expectedRevision 时先刷新 Case 详情再重新按 canStopCase 判定
    let revision =
      current && Number.isInteger(current.revision) && current.revision >= 1
        ? current.revision
        : null;
    if (revision === null) {
      await detailLoader.loadCaseDetail(caseId);
      if (isDisposed()) return;
      current = getAuthoritativeCase(caseId);
      if (!current || !canStopCase(current)) return;
      revision =
        Number.isInteger(current.revision) && current.revision >= 1
          ? current.revision
          : null;
    }
    if (revision === null) {
      state.errorBanner = '无法获取协作最新版本号，请先刷新后重试停止。';
      commitState();
      return;
    }

    const res = await callBoardTool<Record<string, unknown>>(BOARD_TOOL_NAMES.stop, {
      requestId: makeUiRequestId('stop-case'),
      caseId,
      expectedRevision: revision,
    });
    if (isDisposed()) return;

    if (!res.ok) {
      if (res.errorCode === 'STALE_CONTROL') {
        // 版本过期：刷新列表与详情且保留提示条，绝不自动重发！
        state.errorBanner =
          '协作版本已变化（STALE_CONTROL），已自动刷新状态，请确认后再手动操作。';
        commitState();
        await deps.refreshList({ silent: true, preserveErrorBanner: true });
        await detailLoader.loadCaseDetail(caseId, { preserveErrorBanner: true });
        return;
      }
      state.errorBanner = `停止协作失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return;
    }

    state.statusBanner = `已提交停止协作：${caseId}`;
    state.errorBanner = null;
    commitState();
    await deps.refreshList({ silent: true });
    await detailLoader.loadCaseDetail(caseId);
  }

  async function openScene(
    target: { readonly runId: string } | { readonly caseId: string },
  ): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const res = await callBoardTool<{ readonly scene?: BoardSceneResult }>(
      BOARD_TOOL_NAMES.openScene,
      target,
    );
    if (isDisposed()) return;
    if (!res.ok) {
      state.errorBanner = `打开现场失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return;
    }
    const scene = res.data?.scene;
    if (scene) {
      state.statusBanner = scene.opened
        ? `已打开${scene.label}：${scene.copyId}`
        : `无法自动打开${scene.label}，目标位置：${scene.fallback ?? scene.copyId}`;
    } else {
      state.statusBanner = '现场指令已返回。';
    }
    state.errorBanner = null;
    commitState();
  }

  async function openFileView(runId: string, kind: 'report' | 'diff'): Promise<void> {
    if (isDisposed()) return;
    const runObj = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    if (!runObj) return;

    const parentDetail = state.caseDetails.get(runObj.caseId);
    const parentCase = state.cases.find((c) => c.caseId === runObj.caseId) ?? parentDetail;
    // 盲审硬拦截：统一走传递隐藏闭包，盲审隐藏 Run 严禁触发 fileView 或暴露路径
    if (isRunBlindHiddenWithDetail(runObj, parentCase, parentDetail)) {
      return;
    }

    const authorizedPath = kind === 'report' ? runObj.reportPath : runObj.diffPath;
    if (typeof authorizedPath !== 'string' || authorizedPath.trim().length === 0) {
      state.statusBanner = `当前运行暂无已授权的${kind === 'report' ? '报告' : 'Diff'}文件路径。`;
      commitState();
      return;
    }

    const result = await openAuxFileView(app, authorizedPath);
    if (isDisposed()) return;
    if (result.opened) {
      state.statusBanner = `已在侧栏打开${kind === 'report' ? '报告' : 'Diff'}文件：${authorizedPath}`;
      state.errorBanner = null;
    } else {
      state.statusBanner = `${result.reason ?? '无法在侧栏打开文件视图。'} 路径：${authorizedPath}`;
    }
    commitState();
  }

  function toggleShowAllHistory(): void {
    if (isDisposed()) return;
    state.showAllHistory = !state.showAllHistory;
    state.historyLaneOverrides.clear();
    commitState();
  }

  function toggleHistoryLane(domKey: string): void {
    if (isDisposed() || typeof domKey !== 'string' || domKey.length === 0) return;
    const lane = getBoardViewSnapshot(state).lanes.historyLanes.find((l) => l.domKey === domKey);
    const currentMode = lane?.mode ?? state.historyLaneOverrides.get(domKey) ?? 'collapsed';
    const nextMode =
      currentMode === 'collapsed' ? (state.showAllHistory ? 'all' : 'recent') : 'collapsed';
    state.historyLaneOverrides.set(domKey, nextMode);
    commitState();
  }

  function setHistoryLaneMode(domKey: string, mode: 'all' | 'recent'): void {
    if (isDisposed() || typeof domKey !== 'string' || domKey.length === 0) return;
    if (state.historyLaneOverrides.get(domKey) === mode) {
      const lane = getBoardViewSnapshot(state).lanes.historyLanes.find((l) => l.domKey === domKey);
      if (lane?.mode === mode) return;
    }
    state.historyLaneOverrides.set(domKey, mode);
    commitState();
  }

  function toggleCaseRuns(caseId: string): void {
    if (isDisposed() || typeof caseId !== 'string' || caseId.length === 0) return;
    if (state.expandedCaseRunIds.has(caseId)) {
      state.expandedCaseRunIds.delete(caseId);
    } else {
      state.expandedCaseRunIds.add(caseId);
    }
    commitState();
  }

  function toggleUnknownLoadedOnly(force?: boolean): void {
    if (isDisposed()) return;
    const next = typeof force === 'boolean' ? force : !state.unknownLoadedOnly;
    if (next === state.unknownLoadedOnly) return;
    // 严格仅筛选已加载范围：绝不修改 filters.status，绝不遍历历史分页
    state.unknownLoadedOnly = next;
    commitState();
  }

  function setActiveDrawer(drawer: BoardDrawerKind): void {
    if (isDisposed()) return;
    const next: BoardDrawerKind = state.activeDrawer === drawer ? 'none' : drawer;
    if (next === state.activeDrawer) return;
    state.activeDrawer = next;
    commitState();
  }

  function setCaseTab(tab: BoardCaseTab): void {
    if (isDisposed() || state.activeCaseTab === tab) return;
    state.activeCaseTab = tab;
    commitState();
  }

  function setRunTab(tab: BoardRunTab): void {
    if (isDisposed() || state.activeRunTab === tab) return;
    state.activeRunTab = tab;
    commitState();
  }

  function setNarrowDetailOpen(open: boolean): void {
    if (isDisposed() || state.narrowDetailOpen === open) return;
    state.narrowDetailOpen = open;
    commitState();
  }

  function goBackNarrow(): void {
    if (isDisposed()) return;
    if (state.selected?.kind === 'run' && state.originCaseId) {
      const targetCaseId = state.originCaseId;
      const restoreTab = state.originCaseTab;
      void deps.selectCase(targetCaseId, { preserveTab: restoreTab });
      return;
    }
    if (state.narrowDetailOpen) {
      state.narrowDetailOpen = false;
      commitState();
    }
  }

  function notifyStatus(message: string | null): void {
    if (isDisposed()) return;
    state.statusBanner = message;
    commitState();
  }

  function dismissBanner(kind: 'error' | 'status'): void {
    if (isDisposed()) return;
    if (kind === 'error') {
      if (state.errorBanner === null) return;
      state.errorBanner = null;
    } else {
      if (state.statusBanner === null) return;
      state.statusBanner = null;
    }
    commitState();
  }

  return {
    clearSelection,
    stopRun,
    stopCase,
    openScene,
    openFileView,
    toggleShowAllHistory,
    toggleHistoryLane,
    setHistoryLaneMode,
    toggleCaseRuns,
    toggleUnknownLoadedOnly,
    setActiveDrawer,
    setCaseTab,
    setRunTab,
    setNarrowDetailOpen,
    goBackNarrow,
    notifyStatus,
    dismissBanner,
  };
}
