// packages/ui/src/controller-ui-actions.ts — 停止/现场/文件视图控制动作与本地视图/泳道/抽屉/Tab 切换处理器

import {
  BOARD_TOOL_NAMES,
  type BoardSceneResult,
} from '@ovsr/protocol/ui';
import type {
  BoardControllerContext,
  BoardDetailLoader,
  ParsedToolResponse,
} from './controller-detail.ts';
import { canStopCase, makeUiRequestId } from './formatters.ts';
import { openAuxFileView } from './host-bridge.ts';
import { lookupUiControlReasonLabel } from './reason-labels.ts';
import {
  compareCaseAuthority,
  getBoardViewSnapshot,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardRunTab,
} from './state-store.ts';

type FailedToolResponse = Extract<ParsedToolResponse<unknown>, { readonly ok: false }>;

function formatWriteUncertainBanner(actionLabel: string, res: FailedToolResponse): string {
  const reasonLabel =
    lookupUiControlReasonLabel('write_uncertain') ?? '写请求发出后通信中断，结果待核实';
  const requestId =
    typeof res.error?.requestId === 'string' && res.error.requestId.trim().length > 0
      ? res.error.requestId.trim()
      : null;
  const next =
    typeof res.error?.next === 'string' && res.error.next.trim().length > 0
      ? res.error.next.trim()
      : null;

  if (requestId) {
    const verifyHint =
      next === 'query_request'
        ? '请勿盲目重试，请按 requestId 查询请求回执（query_request）或刷新核实状态。'
        : `请勿盲目重试，请先刷新核实当前状态${next ? `（${next}）` : ''}。`;
    return `${actionLabel}结果待核实：${reasonLabel}（requestId: ${requestId}）；${verifyHint}`;
  }
  return `${actionLabel}结果待核实：${reasonLabel}；请勿盲目重试，请先刷新并核实当前状态${next ? `（${next}）` : ''}。`;
}

function formatStaleControlBanner(
  actionLabel: string,
  res: FailedToolResponse,
  options: { readonly refreshed: boolean; readonly defaultMessage?: string },
): string {
  const reason =
    typeof res.error?.reason === 'string' && res.error.reason.trim().length > 0
      ? res.error.reason.trim()
      : null;
  if (!reason) {
    if (options.defaultMessage) return options.defaultMessage;
    const base = res.errorMessage || '状态已变化';
    return options.refreshed
      ? `${actionLabel}未执行（STALE_CONTROL）：${base}；已自动刷新状态，请确认后再手动操作。`
      : `${actionLabel}未执行（STALE_CONTROL）：${base}。`;
  }

  const label = lookupUiControlReasonLabel(reason) ?? res.errorMessage ?? reason;
  const unresolvedIds = res.error?.unresolvedRunIds?.filter((id) => id.length > 0) ?? [];
  const unresolvedSuffix =
    unresolvedIds.length > 0 ? `（涉及运行：${unresolvedIds.join(', ')}）` : '';

  if (reason === 'case_already_closed' || reason === 'run_already_terminal') {
    return options.refreshed
      ? `${actionLabel}未执行（STALE_CONTROL）：${label}；已自动刷新状态，无需重复操作。`
      : `${actionLabel}未执行（STALE_CONTROL）：${label}。`;
  }
  if (reason === 'unresolved_runs' || reason === 'unresolved_unknown_runs') {
    return options.refreshed
      ? `${actionLabel}未执行（STALE_CONTROL）：${label}${unresolvedSuffix}；已自动刷新状态，请先核实停稳并在主对话释放占位。`
      : `${actionLabel}未执行（STALE_CONTROL）：${label}${unresolvedSuffix}；请先核实停稳并在主对话释放占位。`;
  }
  return options.refreshed
    ? `${actionLabel}未执行（STALE_CONTROL）：${label}${unresolvedSuffix}；已自动刷新状态，请确认后再手动操作。`
    : `${actionLabel}未执行（STALE_CONTROL）：${label}${unresolvedSuffix}。`;
}

function formatBusyBanner(actionLabel: string, res: FailedToolResponse): string {
  const reason =
    typeof res.error?.reason === 'string' && res.error.reason.trim().length > 0
      ? res.error.reason.trim()
      : null;
  const reasonLabel = reason ? lookupUiControlReasonLabel(reason) : null;
  const conflictingRuns = res.error?.conflictingRunIds?.filter((id) => id.length > 0) ?? [];
  const conflictingCases = res.error?.conflictingCaseIds?.filter((id) => id.length > 0) ?? [];
  const conflictParts: string[] = [];
  if (conflictingRuns.length > 0) {
    conflictParts.push(`冲突运行：${conflictingRuns.join(', ')}`);
  }
  if (conflictingCases.length > 0) {
    conflictParts.push(`冲突协作：${conflictingCases.join(', ')}`);
  }
  const primary = reasonLabel ?? (res.errorMessage || '目标资源正忙');
  return conflictParts.length > 0
    ? `${actionLabel}失败（BUSY）：${primary}（${conflictParts.join('；')}）`
    : `${actionLabel}失败（BUSY）：${primary}`;
}

/** 复用既有错误提示条消费结构化 14 字段错误（write_uncertain / STALE_CONTROL / BUSY）。 */
export function formatStructuredBoardError(
  actionLabel: string,
  res: FailedToolResponse,
): string {
  if (res.error?.reason === 'write_uncertain') {
    return formatWriteUncertainBanner(actionLabel, res);
  }
  if (res.errorCode === 'STALE_CONTROL' || res.error?.code === 'STALE_CONTROL') {
    return formatStaleControlBanner(actionLabel, res, { refreshed: false });
  }
  if (res.errorCode === 'BUSY' || res.error?.code === 'BUSY') {
    return formatBusyBanner(actionLabel, res);
  }
  return `${actionLabel}失败：${res.errorMessage || '未知错误'}`;
}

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
  closeDetail(): void;
  goBackDetail(): void;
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

  function closeDetail(): void {
    if (
      isDisposed() ||
      (state.selected === null &&
        state.detailAnchorKey === null &&
        state.originCaseId === null &&
        state.originCaseTab === null &&
        state.detailError === null)
    ) {
      return;
    }
    state.selected = null;
    state.detailAnchorKey = null;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.detailError = null;
    commitState();
  }

  function clearSelection(): void {
    closeDetail();
  }

  async function stopRun(runId: string): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const res = await callBoardTool<Record<string, unknown>>(BOARD_TOOL_NAMES.stop, {
      requestId: makeUiRequestId('stop-run'),
      runId,
    });
    if (isDisposed()) return;
    if (!res.ok) {
      if (res.error?.reason === 'write_uncertain') {
        state.errorBanner = formatWriteUncertainBanner('停止运行', res);
        state.errorBannerSticky = true;
        commitState();
        return;
      }
      state.errorBannerSticky = false;
      if (res.errorCode === 'STALE_CONTROL' || res.error?.code === 'STALE_CONTROL') {
        state.errorBanner = formatStaleControlBanner('停止运行', res, { refreshed: true });
        commitState();
        await deps.refreshList({ silent: true, preserveErrorBanner: true });
        if (state.selected?.kind === 'run' && state.selected.id === runId) {
          await detailLoader.loadRunDetail(runId, { preserveErrorBanner: true });
        }
        return;
      }
      state.errorBanner = formatStructuredBoardError('停止运行', res);
      commitState();
      return;
    }
    state.statusBanner = `已提交停止运行：${runId}`;
    state.errorBanner = null;
    state.errorBannerSticky = false;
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
      if (res.error?.reason === 'write_uncertain') {
        state.errorBanner = formatWriteUncertainBanner('停止协作', res);
        state.errorBannerSticky = true;
        commitState();
        return;
      }
      state.errorBannerSticky = false;
      if (res.errorCode === 'STALE_CONTROL' || res.error?.code === 'STALE_CONTROL') {
        // 状态或版本已变化：刷新列表与详情且保留结构化提示条，绝不自动重发！
        state.errorBanner = formatStaleControlBanner('停止协作', res, {
          refreshed: true,
          defaultMessage: '协作版本已变化（STALE_CONTROL），已自动刷新状态，请确认后再手动操作。',
        });
        commitState();
        await deps.refreshList({ silent: true, preserveErrorBanner: true });
        await detailLoader.loadCaseDetail(caseId, { preserveErrorBanner: true });
        return;
      }
      state.errorBanner = formatStructuredBoardError('停止协作', res);
      commitState();
      return;
    }

    state.statusBanner = `已提交停止协作：${caseId}`;
    state.errorBanner = null;
    state.errorBannerSticky = false;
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
      if (res.error?.reason === 'write_uncertain') {
        state.errorBanner = formatWriteUncertainBanner('打开现场', res);
        state.errorBannerSticky = true;
      } else {
        state.errorBannerSticky = false;
        state.errorBanner = formatStructuredBoardError('打开现场', res);
      }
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
    state.errorBannerSticky = false;
    commitState();
  }

  async function openFileView(runId: string, kind: 'report' | 'diff'): Promise<void> {
    if (isDisposed()) return;
    const runObj = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    if (!runObj) return;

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

  function goBackDetail(): void {
    if (isDisposed()) return;
    if (state.selected?.kind === 'run' && state.originCaseId) {
      const targetCaseId = state.originCaseId;
      const restoreTab = state.originCaseTab;
      state.originCaseId = null;
      state.originCaseTab = null;
      void deps.selectCase(targetCaseId, { preserveTab: restoreTab });
      return;
    }
    closeDetail();
  }

  function notifyStatus(message: string | null): void {
    if (isDisposed()) return;
    state.statusBanner = message;
    commitState();
  }

  function dismissBanner(kind: 'error' | 'status'): void {
    if (isDisposed()) return;
    if (kind === 'error') {
      if (state.errorBanner === null && !state.errorBannerSticky) return;
      state.errorBanner = null;
      state.errorBannerSticky = false;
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
    closeDetail,
    goBackDetail,
    notifyStatus,
    dismissBanner,
  };
}
