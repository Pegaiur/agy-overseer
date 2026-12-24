// packages/ui/src/shell.ts — 持久看板外壳 DOM、工具栏、活跃/历史双泳道、响应式双栏与焦点滚动恢复

import { OVERSEER_VERSION, isTerminalRunStatus } from '@ovsr/protocol/ui';
import { renderCaseDetailPanel, renderOrReuseCaseCard } from './case-card.ts';
import {
  createEl,
  formatClockOrDate,
  formatElapsed,
  type UiDocumentLike,
  type UiElementLike,
} from './primitives.ts';
import { renderOrReuseRunCard, renderRunDetailPanel } from './run-card.ts';
import {
  deriveBoardLanes,
  type BoardFilters,
  type BoardLaneItem,
  type BoardState,
} from './state-store.ts';

export interface BoardShellCallbacks {
  readonly onUpdateFilters: (patch: Partial<BoardFilters>) => void;
  readonly onRefresh: () => void;
  readonly onLoadMoreRuns: () => void;
  readonly onLoadMoreCases: () => void;
  readonly onSelectRun: (runId: string) => void;
  readonly onSelectCase: (caseId: string) => void;
  readonly onClearSelection: () => void;
  readonly onStopRun: (runId: string) => void;
  readonly onStopCase: (caseId: string) => void;
  readonly onOpenSceneRun: (runId: string) => void;
  readonly onOpenSceneCase: (caseId: string) => void;
  readonly onLoadArtifact: (runId: string, kind: 'report' | 'diff', reset?: boolean) => void;
  readonly onToggleShowAllHistory: () => void;
  readonly onRequestAuxPane: () => void;
}

export interface BoardShell {
  render(state: BoardState, nowMs?: number): void;
  updateLiveTimestamps(nowMs?: number): void;
}

export function createBoardShell(
  doc: UiDocumentLike,
  root: UiElementLike,
  callbacks: BoardShellCallbacks,
): BoardShell {
  const container = createEl(doc, 'section', {
    class: 'ov-board',
    'data-layout': 'auto',
  });

  // 1. 持久顶部工具栏
  const toolbar = createEl(doc, 'header', { class: 'ov-toolbar' });
  const brand = createEl(doc, 'div', { class: 'ov-brand' });
  brand.appendChild(createEl(doc, 'h1', { class: 'ov-title' }, 'AGY Overseer'));
  const versionBadge = createEl(doc, 'span', { class: 'ov-version' }, `v${OVERSEER_VERSION}`);
  brand.appendChild(versionBadge);
  toolbar.appendChild(brand);

  const controls = createEl(doc, 'div', { class: 'ov-controls' });

  const scopeAllBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-tab', 'data-filter-scope': 'all' },
    '全部对话',
  );
  scopeAllBtn.addEventListener?.('click', () => callbacks.onUpdateFilters({ scope: 'all' }));

  const scopeConvBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-tab', 'data-filter-scope': 'conversation' },
    '当前对话',
  );
  scopeConvBtn.addEventListener?.('click', () =>
    callbacks.onUpdateFilters({ scope: 'conversation' }),
  );

  const viewMixedBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-tab', 'data-view-mode': 'mixed' },
    '混合视图',
  );
  viewMixedBtn.addEventListener?.('click', () => callbacks.onUpdateFilters({ viewMode: 'mixed' }));

  const viewCasesBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-tab', 'data-view-mode': 'cases' },
    '委托视图',
  );
  viewCasesBtn.addEventListener?.('click', () => callbacks.onUpdateFilters({ viewMode: 'cases' }));

  const adapterSelect = createEl(doc, 'select', {
    class: 'ov-select',
    'aria-label': '驱动筛选',
    'data-filter': 'adapter',
  });
  for (const [val, label] of [
    ['', '全部驱动'],
    ['agy-acp', 'agy-acp'],
    ['codex-gpt', 'codex-gpt'],
    ['hermes-acp', 'hermes-acp'],
  ] as const) {
    adapterSelect.appendChild(createEl(doc, 'option', { value: val }, label));
  }
  adapterSelect.addEventListener?.('change', () => {
    callbacks.onUpdateFilters({ adapter: adapterSelect.value ?? '' });
  });

  const statusSelect = createEl(doc, 'select', {
    class: 'ov-select',
    'aria-label': '状态筛选',
    'data-filter': 'status',
  });
  for (const [val, label] of [
    ['', '全部状态'],
    ['running', '运行中'],
    ['waiting', '待决策'],
    ['completed', '已完成'],
    ['closed', '已结案'],
    ['failed', '已失败'],
    ['unknown', '未停稳'],
  ] as const) {
    statusSelect.appendChild(createEl(doc, 'option', { value: val }, label));
  }
  statusSelect.addEventListener?.('change', () => {
    callbacks.onUpdateFilters({ status: statusSelect.value ?? '' });
  });

  const refreshBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-btn', 'data-action': 'refresh' },
    '刷新',
  );
  refreshBtn.addEventListener?.('click', () => callbacks.onRefresh());

  const auxBtn = createEl(
    doc,
    'button',
    { type: 'button', class: 'ov-btn ov-btn-ghost', 'data-action': 'aux-pane' },
    '扩展视图',
  );
  auxBtn.addEventListener?.('click', () => callbacks.onRequestAuxPane());

  controls.appendChild(scopeAllBtn);
  controls.appendChild(scopeConvBtn);
  controls.appendChild(viewMixedBtn);
  controls.appendChild(viewCasesBtn);
  controls.appendChild(adapterSelect);
  controls.appendChild(statusSelect);
  controls.appendChild(refreshBtn);
  controls.appendChild(auxBtn);
  toolbar.appendChild(controls);

  // 2. 横幅区（错误 / 状态 / Worker 配置告警）
  const banners = createEl(doc, 'div', { class: 'ov-banners' });

  // 3. 主体区（双泳道列表 + 详情面板）
  const body = createEl(doc, 'div', { class: 'ov-body' });
  const listPane = createEl(doc, 'div', { class: 'ov-list-pane' });
  const detailPane = createEl(doc, 'aside', { class: 'ov-detail-pane' });
  body.appendChild(listPane);
  body.appendChild(detailPane);

  container.appendChild(toolbar);
  container.appendChild(banners);
  container.appendChild(body);
  root.replaceChildren(container);

  const runCardPool = new Map<string, UiElementLike>();
  const caseCardPool = new Map<string, UiElementLike>();
  let lastAnchorCaseId: string | null = null;
  let anchoredRunFromCase: { readonly runId: string; readonly caseId: string } | null = null;

  function buildSelectedDetailNode(state: BoardState, nowMs: number): UiElementLike | null {
    if (!state.selected) return null;
    if (state.selected.kind === 'run') {
      const runObj =
        state.runDetails.get(state.selected.id) ??
        state.runs.find((r) => r.runId === state.selected!.id);
      if (runObj) {
        const parentCase =
          state.caseDetails.get(runObj.caseId) ??
          state.cases.find((c) => c.caseId === runObj.caseId);
        return renderRunDetailPanel(doc, runObj, parentCase, state.artifactBuffers, nowMs, {
          onSelectRun: callbacks.onSelectRun,
          onStopRun: callbacks.onStopRun,
          onOpenScene: callbacks.onOpenSceneRun,
          onLoadArtifact: callbacks.onLoadArtifact,
        });
      }
      return createEl(doc, 'div', { class: 'ov-detail-empty' }, '运行详情加载中…');
    }

    const caseObj =
      state.caseDetails.get(state.selected.id) ??
      state.cases.find((c) => c.caseId === state.selected!.id);
    if (caseObj) {
      const knownActiveRunIds = new Set(
        state.runs.filter((r) => !isTerminalRunStatus(r.status)).map((r) => r.runId),
      );
      return renderCaseDetailPanel(
        doc,
        caseObj,
        nowMs,
        {
          onSelectCase: callbacks.onSelectCase,
          onSelectRun: (runId) => {
            anchoredRunFromCase = { runId, caseId: caseObj.caseId };
            callbacks.onSelectRun(runId);
          },
          onStopCase: callbacks.onStopCase,
          onOpenSceneCase: callbacks.onOpenSceneCase,
        },
        knownActiveRunIds,
        state.incompleteCaseDetailIds.has(caseObj.caseId),
      );
    }
    return createEl(doc, 'div', { class: 'ov-detail-empty' }, '协作详情加载中…');
  }

  function renderLaneSection(
    title: string,
    laneKey: string,
    items: readonly BoardLaneItem[],
    state: BoardState,
    nowMs: number,
    inlineDetail: {
      readonly el: UiElementLike;
      readonly anchorCaseId: string | null;
      readonly hasDirectTarget: boolean;
      mounted: boolean;
    } | null,
  ): UiElementLike {
    const section = createEl(doc, 'section', {
      class: 'ov-lane',
      'data-lane': laneKey,
    });
    const head = createEl(doc, 'div', { class: 'ov-lane-head' });
    head.appendChild(createEl(doc, 'h2', undefined, `${title}（${items.length}）`));
    section.appendChild(head);

    const grid = createEl(doc, 'div', { class: 'ov-card-list' });
    if (items.length === 0) {
      grid.appendChild(createEl(doc, 'p', { class: 'ov-empty' }, '暂无条目。'));
    } else {
      const caseById = new Map(state.cases.map((c) => [c.caseId, c]));
      for (const item of items) {
        if (item.kind === 'run') {
          const selected =
            state.selected?.kind === 'run' && state.selected.id === item.run.runId;
          grid.appendChild(
            renderOrReuseRunCard(
              doc,
              runCardPool,
              item.run,
              caseById.get(item.run.caseId),
              selected,
              nowMs,
              {
                onSelectRun: (runId) => {
                  anchoredRunFromCase = null;
                  callbacks.onSelectRun(runId);
                },
                onStopRun: callbacks.onStopRun,
                onOpenScene: callbacks.onOpenSceneRun,
                onLoadArtifact: callbacks.onLoadArtifact,
              },
            ),
          );
          if (selected && inlineDetail && !inlineDetail.anchorCaseId && !inlineDetail.mounted) {
            const wrap = createEl(doc, 'div', {
              class: 'ov-inline-detail',
              'data-inline-for': `run:${item.run.runId}`,
            });
            wrap.appendChild(inlineDetail.el);
            grid.appendChild(wrap);
            inlineDetail.mounted = true;
          }
        } else {
          const selected =
            state.selected?.kind === 'case' && state.selected.id === item.caseItem.caseId;
          grid.appendChild(
            renderOrReuseCaseCard(doc, caseCardPool, item.caseItem, selected, nowMs, {
              onSelectCase: callbacks.onSelectCase,
              onSelectRun: callbacks.onSelectRun,
              onStopCase: callbacks.onStopCase,
              onOpenSceneCase: callbacks.onOpenSceneCase,
            }),
          );
          const anchoredHere =
            state.selected?.kind === 'run' &&
            inlineDetail?.anchorCaseId === item.caseItem.caseId;
          if ((selected || anchoredHere) && inlineDetail && !inlineDetail.mounted) {
            const wrap = createEl(doc, 'div', {
              class: 'ov-inline-detail',
              'data-inline-for': `${state.selected!.kind}:${state.selected!.id}`,
              ...(anchoredHere ? { 'data-inline-anchor': `case:${item.caseItem.caseId}` } : {}),
            });
            if (anchoredHere) {
              const backBar = createEl(doc, 'div', { class: 'ov-inline-anchor-bar' });
              const backBtn = createEl(
                doc,
                'button',
                {
                  type: 'button',
                  class: 'ov-btn ov-btn-ghost',
                  'data-action': 'back-to-case',
                  'data-case-id': item.caseItem.caseId,
                },
                '返回所属协作',
              );
              backBtn.addEventListener?.('click', () => callbacks.onSelectCase(item.caseItem.caseId));
              backBar.appendChild(backBtn);
              wrap.appendChild(backBar);
            }
            wrap.appendChild(inlineDetail.el);
            grid.appendChild(wrap);
            inlineDetail.mounted = true;
          }
        }
      }
    }
    section.appendChild(grid);
    return section;
  }

  function render(state: BoardState, nowMs: number = Date.now()): void {
    // 保留滚动位置与当前焦点标识
    const prevListScrollTop = listPane.scrollTop ?? 0;
    const prevDetailScrollTop = detailPane.scrollTop ?? 0;
    const activeEl = doc.activeElement ?? null;
    const focusRunId = activeEl?.getAttribute?.('data-run-id') ?? null;
    const focusCaseId = activeEl?.getAttribute?.('data-case-id') ?? null;

    container.setAttribute('data-layout', state.isWideLayout ? 'wide' : 'narrow');
    container.setAttribute('data-scope', state.filters.scope);
    container.setAttribute('data-view-mode', state.filters.viewMode);

    scopeAllBtn.setAttribute('aria-pressed', String(state.filters.scope === 'all'));
    scopeConvBtn.setAttribute('aria-pressed', String(state.filters.scope === 'conversation'));
    viewMixedBtn.setAttribute('aria-pressed', String(state.filters.viewMode === 'mixed'));
    viewCasesBtn.setAttribute('aria-pressed', String(state.filters.viewMode === 'cases'));
    adapterSelect.value = state.filters.adapter;
    statusSelect.value = state.filters.status;

    refreshBtn.textContent = state.loading ? '刷新中…' : '刷新';
    auxBtn.setAttribute('data-available', String(state.canAuxPane));
    auxBtn.setAttribute('style', state.canAuxPane ? '' : 'display:none');

    // 横幅
    const bannerNodes: UiElementLike[] = [];
    if (state.errorBanner) {
      bannerNodes.push(
        createEl(doc, 'div', { class: 'ov-banner ov-banner-error', role: 'alert' }, state.errorBanner),
      );
    }
    if (state.statusBanner) {
      bannerNodes.push(
        createEl(doc, 'div', { class: 'ov-banner ov-banner-info', role: 'status' }, state.statusBanner),
      );
    }
    if (state.workerWarnings.length > 0) {
      bannerNodes.push(
        createEl(
          doc,
          'div',
          { class: 'ov-banner ov-banner-warn' },
          `Worker 配置提示：${state.workerWarnings.join('；')}`,
        ),
      );
    }
    banners.replaceChildren(...bannerNodes);

    if (state.selected?.kind === 'case') {
      lastAnchorCaseId = state.selected.id;
      anchoredRunFromCase = null;
    } else if (!state.selected) {
      lastAnchorCaseId = null;
      anchoredRunFromCase = null;
    } else if (
      state.selected.kind === 'run' &&
      anchoredRunFromCase &&
      anchoredRunFromCase.runId !== state.selected.id
    ) {
      anchoredRunFromCase = null;
    }

    // 列表双泳道 + 独立分页按钮
    const lanes = deriveBoardLanes(state);
    const allLaneItems = [...lanes.active, ...lanes.history];
    const hasDirectTarget =
      state.selected !== null &&
      allLaneItems.some(
        (item) => item.kind === state.selected!.kind && item.id === state.selected!.id,
      );
    let anchorCaseId: string | null = null;
    if (!state.isWideLayout && state.selected?.kind === 'run') {
      const targetRunId = state.selected.id;
      const explicitSourceCaseId =
        anchoredRunFromCase?.runId === targetRunId ? anchoredRunFromCase.caseId : null;
      if (
        explicitSourceCaseId &&
        allLaneItems.some((item) => item.kind === 'case' && item.id === explicitSourceCaseId)
      ) {
        anchorCaseId = explicitSourceCaseId;
      } else if (!hasDirectTarget) {
        const runCaseId =
          state.runDetails.get(targetRunId)?.caseId ??
          state.runs.find((r) => r.runId === targetRunId)?.caseId ??
          null;
        const candidateCaseId = runCaseId ?? lastAnchorCaseId;
        if (
          candidateCaseId &&
          allLaneItems.some((item) => item.kind === 'case' && item.id === candidateCaseId)
        ) {
          anchorCaseId = candidateCaseId;
        }
      }
    }

    // 构建当前选中项详情节点：宽屏放右侧固定栏，窄屏原地内联于选中卡片（或其所属协作卡片）正下方
    const detailNode = buildSelectedDetailNode(state, nowMs);
    const inlineDetail =
      !state.isWideLayout && detailNode
        ? { el: detailNode, anchorCaseId, hasDirectTarget, mounted: false }
        : null;

    const listChildren: UiElementLike[] = [
      renderLaneSection('活跃任务与待决策', 'active', lanes.active, state, nowMs, inlineDetail),
      renderLaneSection('历史记录', 'history', lanes.history, state, nowMs, inlineDetail),
    ];

    if (lanes.hiddenHistoryCount > 0 || (state.showAllHistory && lanes.totalHistoryCount > 5)) {
      const toggleBtn = createEl(
        doc,
        'button',
        { type: 'button', class: 'ov-btn ov-btn-ghost', 'data-action': 'toggle-history' },
        state.showAllHistory
          ? '仅显示最近 5 条历史'
          : `展开其余 ${lanes.hiddenHistoryCount} 条历史`,
      );
      toggleBtn.addEventListener?.('click', () => callbacks.onToggleShowAllHistory());
      listChildren.push(toggleBtn);
    }

    const pager = createEl(doc, 'div', { class: 'ov-pager' });
    if (state.filters.viewMode === 'mixed' && state.nextCursor) {
      const moreRunsBtn = createEl(
        doc,
        'button',
        { type: 'button', class: 'ov-btn', 'data-action': 'load-more-runs' },
        state.loadingMoreRuns ? '加载中…' : '加载更多运行',
      );
      moreRunsBtn.addEventListener?.('click', () => callbacks.onLoadMoreRuns());
      pager.appendChild(moreRunsBtn);
    }
    if (state.casesNextCursor) {
      const moreCasesBtn = createEl(
        doc,
        'button',
        { type: 'button', class: 'ov-btn', 'data-action': 'load-more-cases' },
        state.loadingMoreCases ? '加载中…' : '加载更多协作',
      );
      moreCasesBtn.addEventListener?.('click', () => callbacks.onLoadMoreCases());
      pager.appendChild(moreCasesBtn);
    }
    if ((pager.children?.length ?? 0) > 0) {
      listChildren.push(pager);
    }
    listPane.replaceChildren(...listChildren);

    // 右侧固定详情面板：宽屏常驻；窄屏仅在选中项未出现在当前泳道卡片内（如内嵌 Run 跳转）时回退显示
    if (state.isWideLayout) {
      detailPane.removeAttribute?.('data-fallback');
      detailPane.replaceChildren(
        detailNode ??
          createEl(doc, 'div', { class: 'ov-detail-empty' }, '选择左侧任意运行或协作卡片查看详情。'),
      );
    } else if (inlineDetail && !inlineDetail.mounted) {
      detailPane.setAttribute('data-fallback', 'true');
      const wrap = createEl(doc, 'div', {
        class: 'ov-inline-detail',
        'data-inline-for': `${state.selected!.kind}:${state.selected!.id}`,
      });
      wrap.appendChild(inlineDetail.el);
      detailPane.replaceChildren(wrap);
    } else {
      detailPane.removeAttribute?.('data-fallback');
      detailPane.replaceChildren();
    }

    // 恢复滚动位置与焦点
    listPane.scrollTop = prevListScrollTop;
    detailPane.scrollTop = prevDetailScrollTop;
    if (focusRunId) {
      runCardPool.get(focusRunId)?.focus?.();
    } else if (focusCaseId) {
      caseCardPool.get(focusCaseId)?.focus?.();
    }
  }

  /** 每 1 秒原地更新耗时与跨午夜日期，不触发整树重绘。 */
  function updateLiveTimestamps(nowMs: number = Date.now()): void {
    const walk = (node: UiElementLike): void => {
      const started = node.getAttribute?.('data-live-elapsed');
      if (typeof started === 'string' && started.length > 0) {
        const ended = node.getAttribute?.('data-live-ended') ?? '';
        node.textContent = formatElapsed(started, ended.length > 0 ? ended : null, nowMs);
      }
      const timeIso = node.getAttribute?.('data-live-time');
      if (typeof timeIso === 'string' && timeIso.length > 0) {
        const prefix = node.getAttribute?.('data-time-prefix') ?? '';
        const formatted = formatClockOrDate(timeIso, nowMs);
        node.textContent = prefix.length > 0 ? `${prefix} ${formatted}` : formatted;
      }
      const children = node.children;
      if (children) {
        for (let i = 0; i < children.length; i += 1) {
          walk(children[i]!);
        }
      }
    };
    walk(container);
  }

  return {
    render,
    updateLiveTimestamps,
  };
}
