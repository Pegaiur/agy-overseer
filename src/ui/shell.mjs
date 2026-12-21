// 看板持久 DOM 骨架、响应式 920px 双栏挂载、OVSR 泳道出栈与单对象焦点/滚动快照恢复（v4：委托与 Run 视图、single 自然折叠）。
import {
  ACTIVE_CASE_SET,
  ACTIVE_SET,
  NON_TERMINAL_CASE_SET,
  RECENT_LANE_WINDOW,
  collapseInlinePanel,
  detachNode,
  el,
  findFirstMatch,
  formatLaneHeaderMeta,
  isHermesUnavailableInCatalog,
  isSplitViewport,
  laneKeyToDomKey,
  nodeContains,
  normalizeNonEmptyString,
  syncChildrenOrder,
} from './primitives.mjs';
import {
  closeCaseDetail as closeCaseDetailState,
  closeRunDetail as closeRunDetailState,
  getCaseId,
  getRunId,
  isSingleCase,
  sortWorkspaces,
} from './state-store.mjs';

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function itemSelectionKey(kind, id) {
  return `${kind}:${id}`;
}

function normalizeLinkHref(rawHref) {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

function findLinkScopeAncestors(node, boundary) {
  let anchorEl = null;
  let childRunEl = null;
  let postIdEl = null;
  let cur = node?.parentNode ?? null;
  while (cur && cur !== boundary && (!anchorEl || !childRunEl || !postIdEl)) {
    if (!anchorEl && cur.getAttribute?.('data-anchor') !== null) {
      anchorEl = cur;
    }
    if (
      !childRunEl &&
      cur.tagName !== 'BUTTON' &&
      cur.getAttribute?.('data-child-run-id') !== null
    ) {
      childRunEl = cur;
    }
    if (!postIdEl && cur.getAttribute?.('data-post-id') !== null) {
      postIdEl = cur;
    }
    cur = cur.parentNode ?? null;
  }
  return { anchorEl, childRunEl, postIdEl };
}

function scanScopedLink(
  scopeRoot,
  { targetHref, rawTargetHref = null, expectedChildRunId = null, targetEl = null, targetIndex = -1 },
) {
  let idx = 0;
  let foundIndex = -1;
  let foundNode = null;
  const hrefCache = new Map();

  const resolveHref = (raw) => {
    if (rawTargetHref !== null && raw === rawTargetHref) return targetHref;
    if (hrefCache.has(raw)) return hrefCache.get(raw);
    const norm = normalizeLinkHref(raw);
    hrefCache.set(raw, norm);
    return norm;
  };

  const walk = (node, curChildRunId) => {
    if (!node || node.nodeType === 3 || foundIndex >= 0 || foundNode) return;
    for (const child of node.childNodes || []) {
      if (child.nodeType === 3) continue;
      if (child.tagName === 'A' && !child.getAttribute?.('data-action')) {
        if (
          curChildRunId === expectedChildRunId &&
          resolveHref(child.getAttribute?.('href')) === targetHref
        ) {
          if (targetEl !== null) {
            if (child === targetEl) {
              foundIndex = idx;
              return;
            }
          } else if (idx === targetIndex) {
            foundNode = child;
            return;
          }
          idx += 1;
        }
      }
      const nextChildRunId =
        child.tagName !== 'BUTTON' && child.getAttribute?.('data-child-run-id') !== null
          ? (child.getAttribute?.('data-child-run-id') ?? null)
          : curChildRunId;
      walk(child, nextChildRunId);
      if (foundIndex >= 0 || foundNode) return;
    }
  };

  walk(scopeRoot, expectedChildRunId);
  return targetEl !== null ? foundIndex : foundNode;
}

function compareLaneEntries(a, b) {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  const kindCmp = compareStrings(a.kind, b.kind);
  if (kindCmp !== 0) return kindCmp;
  return compareStrings(a.id, b.id);
}

function compareLaneOrder(a, b, tieBreaker = null) {
  if (a.isCurrentConv !== b.isCurrentConv) return a.isCurrentConv ? -1 : 1;
  const aNull = a.key === null;
  const bNull = b.key === null;
  if (aNull !== bNull) return aNull ? 1 : -1;
  if (tieBreaker) {
    const tie = tieBreaker(a, b);
    if (tie !== 0) return tie;
  }
  if (b.latestUpdatedAt !== a.latestUpdatedAt) return b.latestUpdatedAt - a.latestUpdatedAt;
  return compareStrings(a.key ?? '', b.key ?? '');
}

function groupByConversationLane(entries, currentConvId, { createExtra, onEntry } = {}) {
  const laneMap = new Map();
  for (const entry of entries) {
    const laneKey = entry.conversationId;
    let lane = laneMap.get(laneKey);
    if (!lane) {
      lane = {
        key: laneKey,
        domKey: laneKeyToDomKey(laneKey),
        isCurrentConv: laneKey !== null && currentConvId !== null && laneKey === currentConvId,
        items: [],
        latestUpdatedAt: 0,
        ...(createExtra ? createExtra() : {}),
      };
      laneMap.set(laneKey, lane);
    }
    lane.items.push(entry);
    if (entry.updatedAt > lane.latestUpdatedAt) {
      lane.latestUpdatedAt = entry.updatedAt;
    }
    if (onEntry) onEntry(lane, entry);
  }
  return [...laneMap.values()];
}

function pruneLaneMap(pool, keepKeys) {
  for (const [key, rec] of pool.entries()) {
    if (!keepKeys.has(key)) {
      detachNode(rec.sectionEl);
      pool.delete(key);
    }
  }
}

function resolveGptWorkerNotice(workers) {
  if (!Array.isArray(workers)) return null;
  const gpt = workers.find((w) => w?.id === 'gpt-expert');
  if (!gpt) return null;
  if (gpt.enabled === false) {
    return {
      kind: 'disabled',
      text: 'GPT 已禁用（纯 AGY 模式）',
    };
  }
  if (gpt.adapter === 'codex-gpt' && gpt.available === false) {
    return {
      kind: 'unavailable',
      text: '未检测到 Codex（纯 AGY 模式，安装后自动生效）',
    };
  }
  return null;
}

function resolveHermesWorkerNotice(workers) {
  if (!isHermesUnavailableInCatalog(workers)) return null;
  return {
    kind: 'hermes_unavailable',
    text: '未检测到 Hermes CLI（按需安装后可用）',
  };
}

function hasHermesPresence(state) {
  if (state.adapterFilter === 'hermes-acp') return true;
  if (Array.isArray(state.snapshot?.workers) && state.snapshot.workers.some((w) => w?.adapter === 'hermes-acp')) {
    return true;
  }
  if (Array.isArray(state.snapshot?.runs) && state.snapshot.runs.some((r) => r?.adapter === 'hermes-acp')) {
    return true;
  }
  return false;
}

export function createBoardShell({
  root,
  doc,
  win,
  state,
  actions,
  runCardRenderer,
  caseCardRenderer,
}) {
  let domMounted = false;
  let shellEl = null;
  let headerEl = null;
  let headerStatusEl = null;
  let refreshBtnEl = null;
  let toolbarEl = null;
  let toolbarKey = null;
  let bannerEl = null;
  let toastEl = null;
  let workspaceEl = null;
  let listPaneEl = null;
  let detailPaneEl = null;
  let detailEmptyEl = null;
  let activeGroupEl = null;
  let activeGroupTitleEl = null;
  let activeCountEl = null;
  let activeListEl = null;
  let recentGroupEl = null;
  let recentCountEl = null;
  let recentListEl = null;
  let emptyEl = null;
  let paginationEl = null;
  let loadMoreBtnEl = null;

  let mounted = null;
  let lastSplitMode = false;
  const activeLaneRecords = new Map();
  const laneRecords = new Map();

  function ensureShellSkeleton() {
    if (domMounted) return;
    domMounted = true;

    shellEl = el(doc, 'div', 'ov-shell');

    headerEl = el(doc, 'header', 'ov-header');
    const hLeft = el(doc, 'div', 'ov-row');
    hLeft.append(el(doc, 'h1', 'ov-title', 'AGY Overseer'));
    headerStatusEl = el(doc, 'span', 'ov-badge', '连接中');
    hLeft.append(headerStatusEl);
    headerEl.append(hLeft);

    refreshBtnEl = el(doc, 'button', 'ov-btn', '刷新');
    refreshBtnEl.type = 'button';
    refreshBtnEl.setAttribute('data-action', 'refresh');
    refreshBtnEl.addEventListener('click', () => {
      void actions.refreshList({ manual: true });
    });
    headerEl.append(refreshBtnEl);
    shellEl.append(headerEl);

    toolbarEl = el(doc, 'div', 'ov-toolbar');
    shellEl.append(toolbarEl);

    bannerEl = el(doc, 'div', 'ov-banner');
    bannerEl.setAttribute('data-testid', 'status-banner');

    toastEl = el(doc, 'div', 'ov-toast');
    toastEl.setAttribute('data-testid', 'toast-banner');

    workspaceEl = el(doc, 'div', 'ov-workspace');
    listPaneEl = el(doc, 'div', 'ov-list-pane');
    detailPaneEl = el(doc, 'aside', 'ov-detail-pane');
    detailPaneEl.setAttribute('data-testid', 'split-detail-pane');
    detailEmptyEl = el(
      doc,
      'div',
      'ov-detail-empty',
      '点击左侧任意运行或委托条目，在此查看完整报告、交接时间线与现场状态。',
    );
    detailEmptyEl.setAttribute('data-testid', 'split-detail-empty');

    activeGroupEl = el(doc, 'section', 'ov-group');
    activeGroupEl.setAttribute('data-section', 'active');
    const agh = el(doc, 'div', 'ov-group-header');
    activeGroupTitleEl = el(doc, 'span', '', '运行中');
    activeCountEl = el(doc, 'span', 'ov-badge ov-badge--info', '0');
    agh.append(activeGroupTitleEl, activeCountEl);
    activeListEl = el(doc, 'div', 'ov-lane-list');
    activeGroupEl.append(agh, activeListEl);

    recentGroupEl = el(doc, 'section', 'ov-group');
    recentGroupEl.setAttribute('data-section', 'recent');
    const rgh = el(doc, 'div', 'ov-group-header');
    recentCountEl = el(doc, 'span', 'ov-badge', '0');
    rgh.append(el(doc, 'span', '', '最近执行'), recentCountEl);
    recentListEl = el(doc, 'div', 'ov-lane-list');
    recentGroupEl.append(rgh, recentListEl);

    emptyEl = el(doc, 'div', 'ov-empty', '');

    paginationEl = el(doc, 'div', 'ov-pagination');
    loadMoreBtnEl = el(doc, 'button', 'ov-btn ov-btn--primary', '加载更多运行记录');
    loadMoreBtnEl.type = 'button';
    loadMoreBtnEl.setAttribute('data-action', 'load-more');
    loadMoreBtnEl.addEventListener('click', () => {
      void actions.loadMore();
    });
    paginationEl.append(loadMoreBtnEl);

    listPaneEl.append(recentGroupEl);
    workspaceEl.append(listPaneEl);
    shellEl.append(workspaceEl);
    root.replaceChildren(shellEl);
  }

  function updateHeader(totalRunningCount, totalWaitingCount) {
    let statusText = '连接中';
    let statusCls = 'ov-badge';
    if (state.connectionError) {
      statusText = '离线';
      statusCls = 'ov-badge ov-badge--danger';
    } else if (state.connected && !state.hasServerTools) {
      statusText = '静态只读';
      statusCls = 'ov-badge ov-badge--warn';
    } else if (state.connected) {
      if (!state.hasFullList) {
        const snap = state.snapshot;
        const bootActiveRuns = Number.isFinite(snap?.activeRunCount) ? snap.activeRunCount : 0;
        const bootActiveCases = Number.isFinite(snap?.activeCaseCount) ? snap.activeCaseCount : 0;
        const bootRunningFallback = Number.isFinite(snap?.activeCount) ? snap.activeCount : 0;
        const bootRunning = Math.max(
          totalRunningCount,
          bootActiveRuns + bootActiveCases > 0 ? bootActiveRuns + bootActiveCases : bootRunningFallback,
        );
        const bootWaiting = Math.max(
          totalWaitingCount,
          Number.isFinite(snap?.waitingCaseCount) ? snap.waitingCaseCount : 0,
        );
        const prefix = snap?.bootstrapOnly ? '在线 · 仅首屏' : '在线 · 加载中';
        if (bootRunning > 0 && bootWaiting > 0) {
          statusText = `${prefix} · ${bootRunning} 项进行中 · ${bootWaiting} 项待决策`;
          statusCls = 'ov-badge ov-badge--info';
        } else if (bootRunning > 0) {
          statusText = `${prefix} · ${bootRunning} 项进行中`;
          statusCls = 'ov-badge ov-badge--info';
        } else if (bootWaiting > 0) {
          statusText = `${prefix} · ${bootWaiting} 项待决策`;
          statusCls = 'ov-badge ov-badge--warn';
        } else {
          statusText = state.refreshInFlight ? '在线 · 加载中' : prefix;
          statusCls = 'ov-badge';
        }
      } else {
        const hasMorePages = state.caseOnly
          ? Boolean(state.snapshot?.casesNextCursor)
          : Boolean(state.snapshot?.nextCursor);
        const scopePrefix = hasMorePages ? '在线 · 已加载 ' : '在线 · ';
        if (totalRunningCount > 0 && totalWaitingCount > 0) {
          statusText = `${scopePrefix}${totalRunningCount} 项进行中 · ${totalWaitingCount} 项待决策`;
          statusCls = 'ov-badge ov-badge--info';
        } else if (totalRunningCount > 0) {
          statusText = `${scopePrefix}${totalRunningCount} 项进行中`;
          statusCls = 'ov-badge ov-badge--info';
        } else if (totalWaitingCount > 0) {
          statusText = `${scopePrefix}${totalWaitingCount} 项待决策`;
          statusCls = 'ov-badge ov-badge--warn';
        } else if (hasMorePages) {
          statusText = '在线 · 已加载无活跃';
          statusCls = 'ov-badge';
        } else {
          statusText = '在线 · 空闲';
          statusCls = 'ov-badge ov-badge--ok';
        }
      }
    }
    headerStatusEl.className = statusCls;
    headerStatusEl.textContent = statusText;

    refreshBtnEl.textContent = state.manualRefreshInFlight ? '刷新中…' : '刷新';
    refreshBtnEl.disabled = !state.hasServerTools || state.manualRefreshInFlight;
  }

  function formatWorkspaceOptionLabel(ws) {
    const name = ws.displayName || ws.projectId || ws.checkoutRoot || 'workspace';
    const activeCount = (ws.activeRuns ?? 0) + (ws.activeCases ?? 0);
    const waitingCount = ws.waitingCases ?? 0;
    const statusParts = [];
    if (activeCount > 0) statusParts.push(`${activeCount} 活跃`);
    if (waitingCount > 0) statusParts.push(`${waitingCount} 待决策`);
    if (ws.available === false) statusParts.push('目录不可用');
    const prefix = ws.isFocused ? '[当前] ' : (activeCount + waitingCount === 0 ? '历史 · ' : '');
    return statusParts.length > 0
      ? `${prefix}${name} (${statusParts.join(' · ')})`
      : `${prefix}${name}`;
  }

  function updateToolbar() {
    const hasConv = Boolean(state.snapshot?.conversationId);
    const rawWorkspaces = Array.isArray(state.snapshot?.workspaces) ? state.snapshot.workspaces : null;
    const sortedWorkspaces = rawWorkspaces ? sortWorkspaces(rawWorkspaces) : [];
    const legacyProjects = sortedWorkspaces.length === 0 ? (state.snapshot?.projects ?? []) : [];
    const gptNotice = resolveGptWorkerNotice(state.snapshot?.workers);
    const hermesNotice = resolveHermesWorkerNotice(state.snapshot?.workers);
    const showHermesFilter = hasHermesPresence(state);
    const workerWarnings = Array.isArray(state.snapshot?.workerWarnings)
      ? state.snapshot.workerWarnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
      : [];
    const nextKey = JSON.stringify({
      hasConv,
      workspaces: sortedWorkspaces.map((w) => ({
        checkoutRoot: w.checkoutRoot ?? null,
        projectId: w.projectId ?? null,
        displayName: w.displayName ?? null,
        isFocused: Boolean(w.isFocused),
        activeRuns: w.activeRuns ?? 0,
        activeCases: w.activeCases ?? 0,
        waitingCases: w.waitingCases ?? 0,
        available: w.available !== false,
      })),
      legacyProjects,
      scopeFilter: state.scopeFilter,
      projectFilter: state.projectFilter,
      adapterFilter: state.adapterFilter,
      threadFilter: state.threadFilter,
      caseOnly: state.caseOnly,
      hasServerTools: state.hasServerTools,
      gptNotice,
      hermesNotice,
      showHermesFilter,
      workerWarnings,
    });
    if (toolbarKey === nextKey) return;
    toolbarKey = nextKey;

    const nodes = [];
    if (hasConv) {
      for (const [key, label] of [['all', '全部对话'], ['conversation', '当前对话']]) {
        const isScopeActive = state.scopeFilter === key;
        const btn = el(doc, 'button', isScopeActive ? 'ov-btn ov-btn--active' : 'ov-btn', label);
        btn.type = 'button';
        btn.disabled = !state.hasServerTools;
        btn.setAttribute('data-scope', key);
        btn.setAttribute('aria-pressed', isScopeActive ? 'true' : 'false');
        btn.addEventListener('click', () => {
          if (!state.hasServerTools || state.scopeFilter === key) return;
          state.scopeFilter = key;
          actions.onFilterChanged();
        });
        nodes.push(btn);
      }
    }

    if (sortedWorkspaces.length > 0) {
      const sel = el(doc, 'select', 'ov-select');
      sel.disabled = !state.hasServerTools;
      sel.setAttribute('data-filter', 'project');
      sel.setAttribute('aria-label', '筛选工作区');
      const optAll = el(doc, 'option', '', '全部工作区');
      optAll.value = 'all';
      optAll.setAttribute('title', '展示所有工作区的运行与委托记录');
      sel.append(optAll);
      let selectedWs = null;
      for (const ws of sortedWorkspaces) {
        const val = ws.checkoutRoot || ws.projectId || '';
        if (!val) continue;
        const opt = el(doc, 'option', '', formatWorkspaceOptionLabel(ws));
        opt.value = val;
        if (ws.checkoutRoot) opt.setAttribute('title', ws.checkoutRoot);
        if (val === state.projectFilter) selectedWs = ws;
        sel.append(opt);
      }
      if (state.projectFilter !== 'all' && !selectedWs) {
        const optKeep = el(doc, 'option', '', state.projectFilter);
        optKeep.value = state.projectFilter;
        optKeep.setAttribute('title', state.projectFilter);
        sel.append(optKeep);
      }
      sel.value = state.projectFilter;
      sel.setAttribute('title', selectedWs?.checkoutRoot || (state.projectFilter !== 'all' ? state.projectFilter : '全部工作区'));
      sel.addEventListener('change', () => {
        if (!state.hasServerTools || state.projectFilter === sel.value) return;
        state.projectFilter = sel.value;
        actions.onFilterChanged();
      });
      nodes.push(sel);
    } else if (legacyProjects.length > 1) {
      const sel = el(doc, 'select', 'ov-select');
      sel.disabled = !state.hasServerTools;
      sel.setAttribute('data-filter', 'project');
      const optAll = el(doc, 'option', '', '全部工作区');
      optAll.value = 'all';
      sel.append(optAll);
      for (const p of legacyProjects) {
        const opt = el(doc, 'option', '', p);
        opt.value = p;
        opt.setAttribute('title', p);
        sel.append(opt);
      }
      sel.value = state.projectFilter;
      sel.addEventListener('change', () => {
        if (!state.hasServerTools || state.projectFilter === sel.value) return;
        state.projectFilter = sel.value;
        actions.onFilterChanged();
      });
      nodes.push(sel);
    }

    const adapterButtons = [['all', '全部'], ['codex-gpt', 'GPT'], ['agy-acp', 'ACP']];
    if (showHermesFilter) adapterButtons.push(['hermes-acp', 'Hermes']);

    for (const [key, label] of adapterButtons) {
      const isBtnActive = !state.caseOnly && state.adapterFilter === key;
      const btn = el(doc, 'button', isBtnActive ? 'ov-btn ov-btn--active' : 'ov-btn', label);
      btn.type = 'button';
      btn.disabled = !state.hasServerTools;
      btn.setAttribute('data-adapter', key);
      btn.addEventListener('click', () => {
        const clearsThread = key === 'agy-acp' || key === 'hermes-acp';
        if (
          !state.hasServerTools ||
          (!state.caseOnly && state.adapterFilter === key && !(clearsThread && state.threadFilter))
        ) {
          return;
        }
        state.caseOnly = false;
        state.adapterFilter = key;
        if (clearsThread) state.threadFilter = null;
        actions.onFilterChanged();
      });
      nodes.push(btn);
    }

    const caseBtn = el(doc, 'button', state.caseOnly ? 'ov-btn ov-btn--active' : 'ov-btn', '委托');
    caseBtn.type = 'button';
    caseBtn.disabled = !state.hasServerTools;
    caseBtn.setAttribute('data-kind', 'case');
    caseBtn.setAttribute('aria-pressed', state.caseOnly ? 'true' : 'false');
    caseBtn.addEventListener('click', () => {
      if (!state.hasServerTools) return;
      state.caseOnly = !state.caseOnly;
      if (state.caseOnly) state.adapterFilter = 'all';
      state.threadFilter = null;
      actions.onFilterChanged();
    });
    nodes.push(caseBtn);

    if (state.threadFilter) {
      const clearThreadBtn = el(
        doc,
        'button',
        'ov-btn ov-btn--active ov-thread-chip',
        `线程 ${state.threadFilter.slice(0, 8)} ×`,
      );
      clearThreadBtn.type = 'button';
      clearThreadBtn.disabled = !state.hasServerTools;
      clearThreadBtn.setAttribute('data-filter', 'thread');
      clearThreadBtn.setAttribute('data-action', 'clear-thread-filter');
      clearThreadBtn.setAttribute('data-thread-id', state.threadFilter);
      clearThreadBtn.setAttribute('title', `清除线程筛选：${state.threadFilter}`);
      clearThreadBtn.setAttribute('aria-label', `清除线程筛选 ${state.threadFilter}`);
      clearThreadBtn.addEventListener('click', () => {
        actions.clearThreadFilter();
      });
      nodes.push(clearThreadBtn);
    }

    if (gptNotice) {
      const noticeEl = el(doc, 'span', 'ov-worker-notice', gptNotice.text);
      noticeEl.setAttribute('data-testid', 'gpt-worker-notice');
      noticeEl.setAttribute('data-notice-kind', gptNotice.kind);
      nodes.push(noticeEl);
    }

    if (hermesNotice) {
      const hNoticeEl = el(doc, 'span', 'ov-worker-notice ov-worker-notice--warn', hermesNotice.text);
      hNoticeEl.setAttribute('data-testid', 'hermes-worker-notice');
      hNoticeEl.setAttribute('data-notice-kind', hermesNotice.kind);
      nodes.push(hNoticeEl);
    }

    if (workerWarnings.length > 0) {
      const warnText = `Worker 配置提示：${workerWarnings.join('；')}`;
      const warnEl = el(doc, 'span', 'ov-worker-notice ov-worker-notice--warn', warnText);
      warnEl.setAttribute('data-testid', 'worker-warnings');
      warnEl.setAttribute('title', warnText);
      nodes.push(warnEl);
    }

    toolbarEl.replaceChildren(...nodes);
  }

  function updateNoticesAndToast() {
    const notices = [];
    if (state.connectionError) notices.push(state.connectionError);
    if (state.connected && !state.hasServerTools) {
      notices.push(
        state.snapshot?.bootstrapOnly
          ? '当前宿主缺少 serverTools 能力，已降级为静态只读视图（仅展示首屏快照）。'
          : '当前宿主缺少 serverTools 能力，已降级为静态只读视图。',
      );
    }
    if (notices.length > 0) {
      bannerEl.textContent = notices.join(' ');
    }

    if (state.toast) {
      toastEl.className = state.toast.isError ? 'ov-toast ov-toast--error' : 'ov-toast';
      const msgEl = el(doc, 'div', 'ov-toast-msg', state.toast.text);
      msgEl.setAttribute('data-testid', 'toast-message');
      const dismiss = el(doc, 'button', 'ov-btn ov-toast-dismiss', '忽略');
      dismiss.type = 'button';
      dismiss.setAttribute('data-action', 'dismiss-toast');
      dismiss.addEventListener('click', () => {
        state.toast = null;
        render();
      });
      toastEl.replaceChildren(msgEl, dismiss);
    }
    return notices;
  }

  function findOuterScrollContainer() {
    let cur = shellEl?.parentNode ?? null;
    while (cur && cur !== doc) {
      if (typeof win?.getComputedStyle === 'function' && cur.nodeType === 1) {
        try {
          const style = win.getComputedStyle(cur);
          const ovY = style?.overflowY;
          if ((ovY === 'auto' || ovY === 'scroll') && cur.scrollHeight > cur.clientHeight) {
            return cur;
          }
        } catch {}
      }
      cur = cur.parentNode ?? null;
    }
    return doc.scrollingElement ?? doc.documentElement ?? null;
  }

  function getContainerBounds(container) {
    const viewHeight = win?.innerHeight || container?.clientHeight || 0;
    if (
      container &&
      container !== doc.documentElement &&
      container !== doc.body &&
      container !== doc.scrollingElement &&
      typeof container.getBoundingClientRect === 'function'
    ) {
      const rect = container.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    }
    return { top: 0, bottom: viewHeight };
  }

  function collectScrollTops(node, out) {
    if (!node || node.nodeType === 3) return;
    const key = node.getAttribute?.('data-scroll-key');
    if (key && typeof node.scrollTop === 'number') {
      out.set(key, node.scrollTop);
    }
    for (const child of node.childNodes || []) {
      collectScrollTops(child, out);
    }
  }

  function captureVisibleDetailAnchor(panel, selectionKey, bounds) {
    if (!panel || !selectionKey || typeof panel.getBoundingClientRect !== 'function') return null;
    if (bounds.bottom <= bounds.top) return null;
    const panelRect = panel.getBoundingClientRect();
    if (panelRect.top >= bounds.bottom || panelRect.bottom <= bounds.top) return null;

    let anchorKey = null;
    let anchorRect = panelRect;
    let fallbackIntersecting = null;
    for (const child of panel.childNodes || []) {
      const key = child.getAttribute?.('data-anchor');
      if (!key || typeof child.getBoundingClientRect !== 'function') continue;
      const r = child.getBoundingClientRect();
      if (r.top >= bounds.top && r.top <= bounds.bottom) {
        anchorKey = key;
        anchorRect = r;
        break;
      }
      if (!fallbackIntersecting && r.bottom > bounds.top && r.top < bounds.bottom) {
        fallbackIntersecting = { key, rect: r };
      }
    }
    if (!anchorKey && fallbackIntersecting) {
      anchorKey = fallbackIntersecting.key;
      anchorRect = fallbackIntersecting.rect;
    }
    return {
      selectionKey,
      anchorKey,
      offset: anchorRect.top - bounds.top,
    };
  }

  function captureVisibleListAnchor(container, bounds) {
    if (!container || bounds.bottom <= bounds.top) return null;
    const card = findFirstMatch(container, (n) => {
      if (n.tagName !== 'ARTICLE' || typeof n.getBoundingClientRect !== 'function') return false;
      const r = n.getBoundingClientRect();
      return r.bottom > bounds.top && r.top < bounds.bottom;
    });
    if (!card) return null;
    const runId = card.getAttribute?.('data-run-id') ?? null;
    const caseId = card.getAttribute?.('data-case-id') ?? null;
    if (!runId && !caseId) return null;
    return {
      kind: runId ? 'run' : 'case',
      id: runId || caseId,
      offset: card.getBoundingClientRect().top - bounds.top,
    };
  }

  function captureRenderSnapshot() {
    const prevKey = mounted?.key ?? null;
    const prevRec = mounted?.rec ?? null;
    const prevPanel = prevRec && !prevRec.panelEl.hidden ? prevRec.panelEl : null;

    const scrollTops = new Map();
    let detailsOpen = false;
    let activeInfo = null;
    let detailAnchor = null;
    let listAnchor = null;

    if (prevPanel) {
      collectScrollTops(prevPanel, scrollTops);
      const det = findFirstMatch(prevPanel, (n) => n.tagName === 'DETAILS');
      if (det) {
        detailsOpen = Boolean(det.open || det.getAttribute?.('open') !== null);
      }
    }

    const activeEl = doc.activeElement ?? null;
    if (activeEl && nodeContains(root, activeEl)) {
      if (prevPanel && mounted && nodeContains(prevPanel, activeEl)) {
        const action = activeEl.getAttribute?.('data-action') ?? null;
        let linkAnchor = null;
        let linkChildRunId = null;
        let linkPostId = null;
        let linkHref = null;
        let linkRawHref = null;
        let linkHrefIndex = -1;
        if (activeEl.tagName === 'A' && !action) {
          linkRawHref = activeEl.getAttribute?.('href') ?? null;
          linkHref = normalizeLinkHref(linkRawHref);
          if (linkHref) {
            const { anchorEl, childRunEl, postIdEl } = findLinkScopeAncestors(activeEl, prevPanel);
            linkAnchor = anchorEl?.getAttribute?.('data-anchor') ?? null;
            linkChildRunId = childRunEl?.getAttribute?.('data-child-run-id') ?? null;
            linkPostId = postIdEl?.getAttribute?.('data-post-id') ?? null;
            const scopeRoot = childRunEl || postIdEl || anchorEl || prevPanel;
            linkHrefIndex = scanScopedLink(scopeRoot, {
              targetHref: linkHref,
              rawTargetHref: linkRawHref,
              expectedChildRunId: linkChildRunId,
              targetEl: activeEl,
            });
          }
        }
        activeInfo = {
          inPanel: true,
          selectionKey: prevKey,
          kind: mounted.kind,
          id: mounted.id,
          node: activeEl,
          action,
          childRunId: activeEl.getAttribute?.('data-child-run-id') ?? null,
          locator: activeEl.getAttribute?.('data-evidence-locator') ?? null,
          tagName: activeEl.tagName ?? null,
          linkAnchor,
          linkChildRunId,
          linkPostId,
          linkHref,
          linkRawHref,
          linkHrefIndex,
        };
      } else {
        const ownerCard = findFirstMatch(root, (n) => n.tagName === 'ARTICLE' && nodeContains(n, activeEl));
        if (ownerCard) {
          activeInfo = {
            inCard: true,
            runId: ownerCard.getAttribute?.('data-run-id') ?? null,
            caseId: ownerCard.getAttribute?.('data-case-id') ?? null,
            id: activeEl.getAttribute?.('id') ?? activeEl.id ?? null,
            action: activeEl.getAttribute?.('data-action') ?? null,
            threadId: activeEl.getAttribute?.('data-thread-id') ?? null,
            tagName: activeEl.tagName ?? null,
            node: activeEl,
          };
        } else {
          const ownerLane = findFirstMatch(
            recentListEl,
            (n) => n.getAttribute?.('data-lane-key') !== null && nodeContains(n, activeEl),
          );
          if (ownerLane) {
            activeInfo = {
              inLane: true,
              laneDomKey: ownerLane.getAttribute?.('data-lane-key') ?? null,
              action: activeEl.getAttribute?.('data-action') ?? null,
              node: activeEl,
            };
          } else if (toolbarEl && nodeContains(toolbarEl, activeEl)) {
            activeInfo = {
              inToolbar: true,
              scope: activeEl.getAttribute?.('data-scope') ?? null,
              adapter: activeEl.getAttribute?.('data-adapter') ?? null,
              kind: activeEl.getAttribute?.('data-kind') ?? null,
              filter: activeEl.getAttribute?.('data-filter') ?? null,
              node: activeEl,
            };
          } else if (activeEl === refreshBtnEl || activeEl === loadMoreBtnEl) {
            activeInfo = {
              inControl: true,
              action: activeEl.getAttribute?.('data-action') ?? null,
              node: activeEl,
            };
          }
        }
      }
    }

    let listAtTop = false;
    if (lastSplitMode) {
      const detailBounds = getContainerBounds(detailPaneEl);
      detailAnchor = captureVisibleDetailAnchor(prevPanel, prevKey, detailBounds);
      const listBounds = getContainerBounds(listPaneEl);
      listAtTop = (listPaneEl?.scrollTop ?? 0) <= 1;
      listAnchor = captureVisibleListAnchor(listPaneEl, listBounds);
    } else {
      const outerScroller = findOuterScrollContainer();
      const outerBounds = getContainerBounds(outerScroller);
      const outerScrollTop =
        typeof outerScroller?.scrollTop === 'number'
          ? outerScroller.scrollTop
          : (Number.isFinite(win?.scrollY) ? win.scrollY : 0);
      listAtTop = outerScrollTop <= 1;
      detailAnchor = captureVisibleDetailAnchor(prevPanel, prevKey, outerBounds);
      listAnchor = captureVisibleListAnchor(listPaneEl, outerBounds);
    }

    return {
      prevSelectionKey: prevKey,
      scrollTops,
      detailsOpen,
      activeInfo,
      detailAnchor,
      listAnchor,
      listAtTop,
    };
  }

  function isElementVisibleInTree(node) {
    let cur = node;
    while (cur && cur !== root) {
      if (cur.hidden) return false;
      cur = cur.parentNode;
    }
    return Boolean(cur === root);
  }

  function compensateContainerScroll(container, targetEl, beforeOffset) {
    if (!container || !targetEl || typeof targetEl.getBoundingClientRect !== 'function') return;
    const newBounds = getContainerBounds(container);
    const afterOffset = targetEl.getBoundingClientRect().top - newBounds.top;
    const delta = afterOffset - beforeOffset;
    if (!Number.isFinite(delta) || Math.abs(delta) < 1) return;
    if (typeof container.scrollTop === 'number') {
      container.scrollTop += delta;
    } else if (typeof win?.scrollBy === 'function') {
      win.scrollBy(0, delta);
    }
  }

  function restoreRenderSnapshot(snap, splitMode, sameLayout) {
    if (!snap) return;

    const curKey = mounted?.key ?? null;
    const curPanel = mounted?.rec?.panelEl && !mounted.rec.panelEl.hidden ? mounted.rec.panelEl : null;
    const sameSelection = Boolean(curKey && curKey === snap.prevSelectionKey);

    if (sameSelection && curPanel) {
      if (snap.detailsOpen) {
        const det = findFirstMatch(curPanel, (n) => n.tagName === 'DETAILS');
        if (det) {
          det.open = true;
          det.setAttribute('open', '');
        }
      }
      for (const [key, top] of snap.scrollTops.entries()) {
        const scroller = findFirstMatch(curPanel, (n) => n.getAttribute?.('data-scroll-key') === key);
        if (scroller && top > 0) scroller.scrollTop = top;
      }
    }

    if (state.pendingFocusRunId) {
      const targetRec = runCardRenderer.getCardRecord(state.pendingFocusRunId);
      state.pendingFocusRunId = null;
      if (
        targetRec?.triggerBtn &&
        isElementVisibleInTree(targetRec.triggerBtn) &&
        typeof targetRec.triggerBtn.focus === 'function'
      ) {
        targetRec.triggerBtn.focus({ preventScroll: true });
      }
    } else if (state.pendingFocusCaseId) {
      const targetRec = caseCardRenderer.getCaseCardRecord(state.pendingFocusCaseId);
      state.pendingFocusCaseId = null;
      if (
        targetRec?.triggerBtn &&
        isElementVisibleInTree(targetRec.triggerBtn) &&
        typeof targetRec.triggerBtn.focus === 'function'
      ) {
        targetRec.triggerBtn.focus({ preventScroll: true });
      }
    } else if (state.pendingFocusLaneKey !== undefined) {
      const laneKey = state.pendingFocusLaneKey;
      state.pendingFocusLaneKey = undefined;
      const laneRec = laneRecords.get(laneKey);
      if (
        laneRec?.headerBtnEl &&
        isElementVisibleInTree(laneRec.headerBtnEl) &&
        typeof laneRec.headerBtnEl.focus === 'function'
      ) {
        laneRec.headerBtnEl.focus({ preventScroll: true });
      }
    } else if (snap.activeInfo) {
      let target = null;
      const info = snap.activeInfo;
      if (info.inPanel) {
        if (sameSelection && curPanel) {
          if (info.node && nodeContains(curPanel, info.node) && isElementVisibleInTree(info.node)) {
            target = info.node;
          } else if (info.action) {
            target = findFirstMatch(
              curPanel,
              (n) =>
                n.getAttribute?.('data-action') === info.action &&
                (!info.childRunId || n.getAttribute?.('data-child-run-id') === info.childRunId) &&
                (!info.locator || n.getAttribute?.('data-evidence-locator') === info.locator),
            );
          } else if (info.tagName === 'A' && info.linkHref && info.linkHrefIndex >= 0) {
            let scopeRoot = curPanel;
            if (info.linkAnchor) {
              scopeRoot =
                findFirstMatch(curPanel, (n) => n.getAttribute?.('data-anchor') === info.linkAnchor) ?? null;
            }
            if (scopeRoot && info.linkChildRunId) {
              scopeRoot =
                findFirstMatch(
                  scopeRoot,
                  (n) => n.tagName !== 'BUTTON' && n.getAttribute?.('data-child-run-id') === info.linkChildRunId,
                ) ?? null;
            } else if (scopeRoot && info.linkPostId) {
              scopeRoot =
                findFirstMatch(scopeRoot, (n) => n.getAttribute?.('data-post-id') === info.linkPostId) ?? null;
            }
            if (scopeRoot) {
              target = scanScopedLink(scopeRoot, {
                targetHref: info.linkHref,
                rawTargetHref: info.linkRawHref,
                expectedChildRunId: info.linkChildRunId,
                targetIndex: info.linkHrefIndex,
              });
            }
          } else if (info.tagName === 'SUMMARY') {
            target = findFirstMatch(curPanel, (n) => n.tagName === 'SUMMARY');
          }
        }
      } else if (info.inCard) {
        const ownerRec = info.runId
          ? runCardRenderer.getCardRecord(info.runId)
          : caseCardRenderer.getCaseCardRecord(info.caseId);
        if (ownerRec && isElementVisibleInTree(ownerRec.article)) {
          if (info.node && nodeContains(ownerRec.summaryEl, info.node)) {
            target = info.node;
          } else if (info.id && ownerRec.triggerBtn.getAttribute?.('id') === info.id) {
            target = ownerRec.triggerBtn;
          } else if (info.action) {
            target = findFirstMatch(
              ownerRec.summaryEl,
              (n) =>
                n.getAttribute?.('data-action') === info.action &&
                (!info.threadId || n.getAttribute?.('data-thread-id') === info.threadId),
            );
          }
        }
      } else if (info.inLane) {
        const laneSec = findFirstMatch(
          recentListEl,
          (n) => n.getAttribute?.('data-lane-key') === info.laneDomKey,
        );
        if (laneSec && info.action) {
          target = findFirstMatch(laneSec, (n) => n.getAttribute?.('data-action') === info.action);
        }
      } else if (info.inToolbar && toolbarEl) {
        if (info.scope) {
          target = findFirstMatch(toolbarEl, (n) => n.getAttribute?.('data-scope') === info.scope);
        } else if (info.adapter) {
          target = findFirstMatch(toolbarEl, (n) => n.getAttribute?.('data-adapter') === info.adapter);
        } else if (info.kind) {
          target = findFirstMatch(toolbarEl, (n) => n.getAttribute?.('data-kind') === info.kind);
        } else if (info.filter) {
          target = findFirstMatch(toolbarEl, (n) => n.getAttribute?.('data-filter') === info.filter);
        }
      } else if (info.inControl) {
        if (info.action === 'refresh' && !refreshBtnEl.disabled) target = refreshBtnEl;
        else if (info.action === 'load-more' && !loadMoreBtnEl.disabled) target = loadMoreBtnEl;
      }

      if (
        target &&
        isElementVisibleInTree(target) &&
        doc.activeElement !== target &&
        typeof target.focus === 'function'
      ) {
        target.focus({ preventScroll: true });
      }
    }

    const resolveDetailTarget = () => {
      if (!sameSelection || !curPanel || !snap.detailAnchor || snap.detailAnchor.selectionKey !== curKey) {
        return null;
      }
      return snap.detailAnchor.anchorKey
        ? (findFirstMatch(curPanel, (n) => n.getAttribute?.('data-anchor') === snap.detailAnchor.anchorKey) ?? curPanel)
        : curPanel;
    };
    const resolveListTarget = () => {
      if (!snap.listAnchor) return null;
      const rec =
        snap.listAnchor.kind === 'run'
          ? runCardRenderer.getCardRecord(snap.listAnchor.id)
          : caseCardRenderer.getCaseCardRecord(snap.listAnchor.id);
      return rec && nodeContains(listPaneEl, rec.article) ? rec.article : null;
    };

    if (splitMode) {
      if (!sameLayout || !snap.listAtTop) {
        const listEl = resolveListTarget();
        if (listEl) compensateContainerScroll(listPaneEl, listEl, snap.listAnchor.offset);
      }
      const detEl = resolveDetailTarget();
      if (detEl) compensateContainerScroll(detailPaneEl, detEl, snap.detailAnchor.offset);
    } else if (!sameLayout || !snap.listAtTop) {
      const outerScroller = findOuterScrollContainer();
      const detEl = resolveDetailTarget();
      if (detEl) {
        compensateContainerScroll(outerScroller, detEl, snap.detailAnchor.offset);
      } else {
        const listEl = resolveListTarget();
        if (listEl) compensateContainerScroll(outerScroller, listEl, snap.listAnchor.offset);
      }
    }
  }

  /** 按当前快照一次性派生活跃置顶区与终态 OVSR 泳道，自然折叠已由 Run 卡片承载的 single 模板单发。 */
  function deriveViewModel(keepAliveKeys) {
    const currentConvId = normalizeNonEmptyString(state.snapshot?.conversationId);
    const allRuns = state.snapshot?.runs ?? [];
    const allCases = Array.isArray(state.snapshot?.cases) ? state.snapshot.cases : [];
    const visibleRuns = state.caseOnly ? [] : allRuns;

    const loadedRunCaseIds = new Set();
    for (const r of visibleRuns) {
      if (r?.caseId) loadedRunCaseIds.add(r.caseId);
    }

    // 减轻视觉负担：非「委托」视图下，已由 Run 卡片展示的普通 single 模板委托自然折叠
    const visibleCases = state.caseOnly
      ? allCases
      : allCases.filter((c) => {
          const cid = getCaseId(c);
          if (!cid) return false;
          if (!isSingleCase(c)) return true;
          if (state.selectedCaseId === cid) return true;
          if (c.state === 'waiting') return true;
          return !loadedRunCaseIds.has(cid);
        });

    const activeItems = [];
    const terminalItems = [];
    let totalRunningCount = 0;
    let totalWaitingCount = 0;

    for (const caseItem of visibleCases) {
      const cid = getCaseId(caseItem);
      if (!cid) continue;
      const entry = {
        kind: 'case',
        id: cid,
        key: itemSelectionKey('case', cid),
        item: caseItem,
        updatedAt: Number.isFinite(caseItem.updatedAt) ? caseItem.updatedAt : 0,
        conversationId: normalizeNonEmptyString(caseItem.conversationId),
      };
      if (NON_TERMINAL_CASE_SET.has(caseItem.state)) {
        activeItems.push(entry);
        if (caseItem.state === 'waiting') totalWaitingCount += 1;
        else if (ACTIVE_CASE_SET.has(caseItem.state)) totalRunningCount += 1;
      } else {
        terminalItems.push(entry);
      }
    }

    for (const run of visibleRuns) {
      const rid = getRunId(run);
      if (!rid) continue;
      const entry = {
        kind: 'run',
        id: rid,
        key: itemSelectionKey('run', rid),
        item: run,
        updatedAt: Number.isFinite(run.updatedAt) ? run.updatedAt : 0,
        conversationId: normalizeNonEmptyString(run.conversationId),
      };
      if (ACTIVE_SET.has(run.status)) {
        activeItems.push(entry);
        totalRunningCount += 1;
      } else {
        terminalItems.push(entry);
      }
    }

    const activeLanes = groupByConversationLane(activeItems, currentConvId, {
      createExtra: () => ({ runningCount: 0, waitingCount: 0, hasWaiting: false }),
      onEntry: (lane, entry) => {
        if (entry.kind === 'case' && entry.item.state === 'waiting') {
          lane.waitingCount += 1;
          lane.hasWaiting = true;
        } else {
          lane.runningCount += 1;
        }
      },
    });
    for (const lane of activeLanes) {
      lane.items.sort((a, b) => {
        const rankA = a.kind === 'case' && a.item.state === 'waiting' ? 0 : 1;
        const rankB = b.kind === 'case' && b.item.state === 'waiting' ? 0 : 1;
        if (rankA !== rankB) return rankA - rankB;
        return compareLaneEntries(a, b);
      });
    }
    activeLanes.sort((a, b) =>
      compareLaneOrder(a, b, (x, y) => (x.hasWaiting !== y.hasWaiting ? (x.hasWaiting ? -1 : 1) : 0)),
    );

    const lanes = groupByConversationLane(terminalItems, currentConvId);
    for (const lane of lanes) lane.items.sort(compareLaneEntries);
    lanes.sort((a, b) => compareLaneOrder(a, b));

    let otherExpandedCount = 0;
    for (const lane of lanes) {
      if (lanes.length === 1 || lane.isCurrentConv) {
        lane.defaultMode = 'recent';
      } else if (lane.key !== null && otherExpandedCount < 1) {
        lane.defaultMode = 'recent';
        otherExpandedCount += 1;
      } else {
        lane.defaultMode = 'collapsed';
      }

      const manualMode = state.laneOverrides.get(lane.key) ?? null;
      const baseMode = manualMode ?? lane.defaultMode;
      const hasKeepAlive = lane.items.some((e) => keepAliveKeys.has(e.key));

      if (baseMode === 'collapsed' && !hasKeepAlive) {
        lane.isCollapsed = true;
        lane.effectiveMode = 'collapsed';
        lane.visibleItems = [];
      } else if (baseMode === 'all') {
        lane.isCollapsed = false;
        lane.effectiveMode = 'all';
        lane.visibleItems = lane.items;
      } else {
        lane.isCollapsed = false;
        lane.effectiveMode = 'recent';
        lane.visibleItems = lane.items.filter(
          (entry, idx) => idx < RECENT_LANE_WINDOW || keepAliveKeys.has(entry.key),
        );
      }
      lane.hiddenCount = lane.items.length - lane.visibleItems.length;
    }

    return {
      currentConvId,
      activeItems,
      activeLanes,
      lanes,
      totalActiveCount: activeItems.length,
      totalRunningCount,
      totalWaitingCount,
      totalRecentCount: terminalItems.length,
    };
  }

  function formatActiveLaneCountText(lane) {
    if (lane.runningCount > 0 && lane.waitingCount > 0) {
      return `${lane.runningCount} 项进行中 · ${lane.waitingCount} 项待决策`;
    }
    if (lane.waitingCount > 0) {
      return `${lane.waitingCount} 项待决策`;
    }
    return `${lane.runningCount} 项进行中`;
  }

  function getOrCreateActiveLaneRecord(laneKey) {
    let rec = activeLaneRecords.get(laneKey);
    if (rec) return rec;

    const domKey = laneKeyToDomKey(laneKey);
    const sectionEl = el(doc, 'section', 'ov-lane');
    sectionEl.setAttribute('data-lane-key', domKey);
    sectionEl.setAttribute('data-lane-section', 'active');

    const headerEl = el(doc, 'div', 'ov-lane-header');
    headerEl.setAttribute('data-lane-key', domKey);

    const leftEl = el(doc, 'span', 'ov-lane-title-wrap');
    const titleEl = el(doc, 'span', 'ov-lane-title', '');
    leftEl.append(titleEl);

    const countEl = el(doc, 'span', 'ov-lane-count', '');
    headerEl.append(leftEl, countEl);

    const listEl = el(doc, 'div', 'ov-run-list ov-lane-body');
    sectionEl.append(headerEl, listEl);

    rec = { laneKey, domKey, sectionEl, headerEl, titleEl, countEl, listEl };
    activeLaneRecords.set(laneKey, rec);
    return rec;
  }

  function syncLaneCards(items, { isActive, renderedRunIds, renderedCaseIds }) {
    const laneCardNodes = [];
    for (const entry of items) {
      if (entry.kind === 'case') {
        renderedCaseIds.add(entry.id);
        laneCardNodes.push(caseCardRenderer.syncCaseCard(entry.item, { isActive }));
      } else {
        renderedRunIds.add(entry.id);
        laneCardNodes.push(runCardRenderer.syncRunCard(entry.item, { isActive }));
      }
    }
    return laneCardNodes;
  }

  function getOrCreateLaneRecord(laneKey) {
    let rec = laneRecords.get(laneKey);
    if (rec) return rec;

    const domKey = laneKeyToDomKey(laneKey);
    const sectionEl = el(doc, 'section', 'ov-lane');
    sectionEl.setAttribute('data-lane-key', domKey);

    const headerBtnEl = el(doc, 'button', 'ov-lane-toggle');
    headerBtnEl.type = 'button';
    headerBtnEl.setAttribute('data-action', 'toggle-lane');
    headerBtnEl.setAttribute('data-lane-key', domKey);

    const leftEl = el(doc, 'span', 'ov-lane-title-wrap');
    const chevronEl = el(doc, 'span', 'ov-lane-chevron', '▾');
    const titleEl = el(doc, 'span', 'ov-lane-title', '');
    leftEl.append(chevronEl, titleEl);

    const countEl = el(doc, 'span', 'ov-lane-count', '');
    headerBtnEl.append(leftEl, countEl);

    const listEl = el(doc, 'div', 'ov-run-list ov-lane-body');
    const footerEl = el(doc, 'div', 'ov-lane-footer');
    const footerBtnEl = el(doc, 'button', 'ov-btn ov-lane-more-btn', '');
    footerBtnEl.type = 'button';
    footerBtnEl.setAttribute('data-lane-key', domKey);
    footerEl.append(footerBtnEl);

    rec = {
      laneKey,
      domKey,
      sectionEl,
      headerBtnEl,
      chevronEl,
      titleEl,
      countEl,
      listEl,
      footerEl,
      footerBtnEl,
      isCollapsed: false,
      footerAction: null,
      itemKeys: new Set(),
    };

    headerBtnEl.addEventListener('click', () => {
      if (rec.isCollapsed) {
        state.laneOverrides.set(laneKey, 'recent');
        state.pendingFocusLaneKey = laneKey;
        render();
        return;
      }
      const curSelKey = state.selectedRunId
        ? itemSelectionKey('run', state.selectedRunId)
        : (state.selectedCaseId ? itemSelectionKey('case', state.selectedCaseId) : null);
      if (curSelKey && rec.itemKeys.has(curSelKey)) {
        if (state.selectedRunId) closeRunDetailState(state, { restoreFocus: false });
        if (state.selectedCaseId) closeCaseDetailState(state, { restoreFocus: false });
      }
      state.laneOverrides.set(laneKey, 'collapsed');
      state.pendingFocusLaneKey = laneKey;
      render();
    });

    footerBtnEl.addEventListener('click', () => {
      if (rec.footerAction === 'expand-lane-all') {
        state.laneOverrides.set(laneKey, 'all');
        render();
      } else if (rec.footerAction === 'collapse-lane-recent') {
        state.laneOverrides.set(laneKey, 'recent');
        render();
      }
    });

    laneRecords.set(laneKey, rec);
    return rec;
  }

  function releaseMountedPanel() {
    if (!mounted) return;
    const prevRec = mounted.rec;
    if (
      prevRec.panelEl.parentNode !== prevRec.article ||
      prevRec.article.childNodes[1] !== prevRec.panelEl
    ) {
      syncChildrenOrder(prevRec.article, [prevRec.summaryEl, prevRec.panelEl]);
    }
    collapseInlinePanel(prevRec, mounted.kind === 'case' ? ['data-case-detail'] : []);
    mounted = null;
    detailPaneEl.scrollTop = 0;
  }

  function render() {
    if (state.disposed || !root) return;
    ensureShellSkeleton();

    const wasSplitMode = lastSplitMode;
    const snapBefore = captureRenderSnapshot();

    const splitMode = isSplitViewport(win);
    const selectedKey = state.selectedRunId
      ? itemSelectionKey('run', state.selectedRunId)
      : (state.selectedCaseId ? itemSelectionKey('case', state.selectedCaseId) : null);

    const keepAliveKeys = new Set();
    if (selectedKey) keepAliveKeys.add(selectedKey);
    if (state.pendingFocusRunId) keepAliveKeys.add(itemSelectionKey('run', state.pendingFocusRunId));
    if (state.pendingFocusCaseId) keepAliveKeys.add(itemSelectionKey('case', state.pendingFocusCaseId));
    if (snapBefore.activeInfo?.inCard && state.pendingFocusLaneKey === undefined) {
      if (snapBefore.activeInfo.runId) keepAliveKeys.add(itemSelectionKey('run', snapBefore.activeInfo.runId));
      else if (snapBefore.activeInfo.caseId) keepAliveKeys.add(itemSelectionKey('case', snapBefore.activeInfo.caseId));
    }

    const vm = deriveViewModel(keepAliveKeys);
    const visibleItemKeys = new Set();
    for (const entry of vm.activeItems) visibleItemKeys.add(entry.key);
    for (const lane of vm.lanes) {
      for (const entry of lane.visibleItems) visibleItemKeys.add(entry.key);
    }

    const nextSelectedKey = selectedKey && visibleItemKeys.has(selectedKey) ? selectedKey : null;
    if (mounted && mounted.key !== nextSelectedKey) {
      releaseMountedPanel();
    }

    shellEl.className = splitMode ? 'ov-shell ov-shell--split' : 'ov-shell';
    workspaceEl.className = splitMode ? 'ov-workspace ov-workspace--split' : 'ov-workspace';

    updateHeader(vm.totalRunningCount, vm.totalWaitingCount);
    updateToolbar();
    const notices = updateNoticesAndToast();

    const renderedRunIds = new Set();
    const renderedCaseIds = new Set();

    const activeSectionLaneKeys = new Set();
    const activeLaneNodes = [];
    for (const lane of vm.activeLanes) {
      activeSectionLaneKeys.add(lane.key);
      const laneRec = getOrCreateActiveLaneRecord(lane.key);
      const headerMeta = formatLaneHeaderMeta(lane.key, lane.isCurrentConv);
      laneRec.headerEl.setAttribute('title', headerMeta.fullLabel);
      laneRec.headerEl.setAttribute('aria-label', headerMeta.fullLabel);
      laneRec.titleEl.textContent = headerMeta.label;
      laneRec.countEl.textContent = formatActiveLaneCountText(lane);

      const laneCardNodes = syncLaneCards(lane.items, {
        isActive: true,
        renderedRunIds,
        renderedCaseIds,
      });
      syncChildrenOrder(laneRec.listEl, laneCardNodes);
      syncChildrenOrder(laneRec.sectionEl, [laneRec.headerEl, laneRec.listEl]);
      activeLaneNodes.push(laneRec.sectionEl);
    }

    const activeLaneKeys = new Set();
    const laneSectionNodes = [];
    for (const lane of vm.lanes) {
      activeLaneKeys.add(lane.key);
      const laneRec = getOrCreateLaneRecord(lane.key);
      laneRec.isCollapsed = lane.isCollapsed;
      laneRec.itemKeys = new Set(lane.items.map((e) => e.key));

      const headerMeta = formatLaneHeaderMeta(lane.key, lane.isCurrentConv);
      laneRec.sectionEl.className = 'ov-lane';
      laneRec.headerBtnEl.setAttribute('aria-expanded', lane.isCollapsed ? 'false' : 'true');
      laneRec.headerBtnEl.setAttribute('title', headerMeta.fullLabel);
      laneRec.headerBtnEl.setAttribute('aria-label', headerMeta.fullLabel);
      laneRec.chevronEl.textContent = lane.isCollapsed ? '▸' : '▾';
      laneRec.titleEl.textContent = headerMeta.label;
      laneRec.countEl.textContent =
        !lane.isCollapsed && lane.visibleItems.length < lane.items.length
          ? `已加载 ${lane.items.length} 条终态 · 展示 ${lane.visibleItems.length} 条`
          : `已加载 ${lane.items.length} 条终态`;

      const laneCardNodes = syncLaneCards(lane.visibleItems, {
        isActive: false,
        renderedRunIds,
        renderedCaseIds,
      });
      syncChildrenOrder(laneRec.listEl, laneCardNodes);

      const desiredLaneChildren = [laneRec.headerBtnEl];
      if (!lane.isCollapsed) {
        desiredLaneChildren.push(laneRec.listEl);
        if (lane.hiddenCount > 0) {
          laneRec.footerAction = 'expand-lane-all';
          laneRec.footerBtnEl.setAttribute('data-action', 'expand-lane-all');
          laneRec.footerBtnEl.textContent = `展开其余 ${lane.hiddenCount} 条`;
          desiredLaneChildren.push(laneRec.footerEl);
        } else if (lane.items.length > RECENT_LANE_WINDOW && lane.effectiveMode === 'all') {
          laneRec.footerAction = 'collapse-lane-recent';
          laneRec.footerBtnEl.setAttribute('data-action', 'collapse-lane-recent');
          laneRec.footerBtnEl.textContent = `收起至近期 ${RECENT_LANE_WINDOW} 条`;
          desiredLaneChildren.push(laneRec.footerEl);
        } else {
          laneRec.footerAction = null;
        }
      } else {
        laneRec.footerAction = null;
      }
      syncChildrenOrder(laneRec.sectionEl, desiredLaneChildren);
      laneSectionNodes.push(laneRec.sectionEl);
    }

    pruneLaneMap(activeLaneRecords, activeSectionLaneKeys);
    pruneLaneMap(laneRecords, activeLaneKeys);
    runCardRenderer.pruneRunCards(renderedRunIds);
    caseCardRenderer.pruneCaseCards(renderedCaseIds);

    let nextMounted = null;
    if (nextSelectedKey) {
      const isRun = nextSelectedKey.startsWith('run:');
      const id = isRun ? state.selectedRunId : state.selectedCaseId;
      const nextRec = isRun
        ? runCardRenderer.getCardRecord(id)
        : caseCardRenderer.getCaseCardRecord(id);
      if (nextRec && !nextRec.panelEl.hidden) {
        if (splitMode) {
          if (
            nextRec.panelEl.parentNode !== detailPaneEl ||
            detailPaneEl.childNodes.length !== 1 ||
            detailPaneEl.childNodes[0] !== nextRec.panelEl
          ) {
            detailPaneEl.replaceChildren(nextRec.panelEl);
          }
        } else {
          if (
            nextRec.panelEl.parentNode !== nextRec.article ||
            nextRec.article.childNodes[1] !== nextRec.panelEl
          ) {
            syncChildrenOrder(nextRec.article, [nextRec.summaryEl, nextRec.panelEl]);
          }
          if (detailPaneEl.childNodes.length > 0) {
            detailPaneEl.replaceChildren();
          }
        }
        nextMounted = {
          key: nextSelectedKey,
          kind: isRun ? 'run' : 'case',
          id,
          rec: nextRec,
        };
      }
    }

    if (!nextMounted) {
      if (splitMode) {
        detailPaneEl.scrollTop = 0;
        if (detailPaneEl.childNodes.length !== 1 || detailPaneEl.childNodes[0] !== detailEmptyEl) {
          detailPaneEl.replaceChildren(detailEmptyEl);
        }
      } else if (detailPaneEl.childNodes.length > 0) {
        detailPaneEl.replaceChildren();
      }
    }
    mounted = nextMounted;

    if (vm.totalRunningCount > 0 && vm.totalWaitingCount > 0) {
      activeGroupTitleEl.textContent = '进行中与待决策';
      activeCountEl.className = 'ov-badge ov-badge--info';
    } else if (vm.totalWaitingCount > 0) {
      activeGroupTitleEl.textContent = '待决策';
      activeCountEl.className = 'ov-badge ov-badge--warn';
    } else {
      activeGroupTitleEl.textContent = '运行中';
      activeCountEl.className = 'ov-badge ov-badge--info';
    }
    activeCountEl.textContent = String(vm.totalActiveCount);
    syncChildrenOrder(activeListEl, activeLaneNodes);

    recentCountEl.textContent = String(vm.totalRecentCount);
    if (vm.totalRecentCount === 0) {
      emptyEl.textContent =
        vm.totalActiveCount === 0
          ? (state.threadFilter
              ? '当前线程筛选下暂无匹配记录'
              : state.projectFilter !== 'all'
                ? '当前工作区暂无匹配记录，可切换至「全部工作区」或在对话中派发任务。'
                : state.caseOnly
                  ? '暂无委托记录，可在对话中发起协作委托。'
                  : '还没有调度记录，直接在对话中派发任务即可开箱使用。')
          : '暂无已完成的历史记录';
      syncChildrenOrder(recentListEl, [emptyEl]);
    } else {
      syncChildrenOrder(recentListEl, laneSectionNodes);
    }

    if (state.filterSwitchInFlight) {
      listPaneEl.setAttribute('aria-busy', 'true');
      listPaneEl.setAttribute('inert', '');
    } else {
      listPaneEl.removeAttribute('aria-busy');
      listPaneEl.removeAttribute('inert');
    }

    const desiredListChildren = [];
    if (vm.totalActiveCount > 0) desiredListChildren.push(activeGroupEl);
    desiredListChildren.push(recentGroupEl);
    const activeNextCursor = state.caseOnly
      ? state.snapshot?.casesNextCursor
      : state.snapshot?.nextCursor;
    if (state.hasServerTools && activeNextCursor) {
      loadMoreBtnEl.textContent = state.loadingMore
        ? '加载中…'
        : (state.caseOnly ? '加载更多委托记录' : '加载更多运行记录');
      loadMoreBtnEl.disabled = state.loadingMore || state.filterSwitchInFlight;
      desiredListChildren.push(paginationEl);
    }
    syncChildrenOrder(listPaneEl, desiredListChildren);

    syncChildrenOrder(workspaceEl, splitMode ? [listPaneEl, detailPaneEl] : [listPaneEl]);

    const desiredShellChildren = [headerEl, toolbarEl];
    if (notices.length > 0) desiredShellChildren.push(bannerEl);
    if (state.toast) desiredShellChildren.push(toastEl);
    desiredShellChildren.push(workspaceEl);
    syncChildrenOrder(shellEl, desiredShellChildren);

    lastSplitMode = splitMode;

    restoreRenderSnapshot(snapBefore, splitMode, wasSplitMode === splitMode);
  }

  return { render };
}
