// Case 委托卡片 DOM 复用池、摘要与详情面板（v4：三态、四模板、成员名册、额度、current_v/current_q、现场持有者与交接时间线）。
import { renderMarkdownDocument, renderPreviewMarkdown } from './markdown.mjs';
import {
  ACTIVE_CASE_SET,
  ACTIVE_SET,
  CASE_STATUS_META,
  CASE_TEMPLATE_META,
  POST_KIND_LABELS,
  STATUS_META,
  appendDetailStatusBanners,
  collapseInlinePanel,
  collectWarnings,
  compareCaseVersion,
  createCardShell,
  createCollapsiblePreSection,
  createDetailHeader,
  createDetailTimeMeta,
  createInlineErrorBox,
  createMetaGrid,
  createSummaryTimeSlot,
  createWarningBadges,
  createWarningBanner,
  detachNode,
  el,
  formatCaseLabel,
  formatCaseMembersShort,
  formatCaseReasonLabel,
  formatCaseTemplateLabel,
  formatClock,
  formatSuggestedActionLabel,
  formatSummaryTime,
  getCaseDomIds,
  hasStructuredCaseExit,
  isPostBlindHidden,
  isRunBlindHidden,
  normalizeNonEmptyString,
  resolveCaseExitInfo,
} from './primitives.mjs';
import { getCaseId, getRunId } from './state-store.mjs';

const BLIND_PROGRESS_FALLBACK = '盲审进行中（齐卷广播前已屏蔽内容）';

function canStopCase(caseItem, detailCase = null) {
  if (!caseItem || caseItem.state === 'closed') return false;
  if (ACTIVE_CASE_SET.has(caseItem.state)) return true;
  if (Number.isSafeInteger(caseItem.activeRunCount) && caseItem.activeRunCount > 0) return true;
  if (Number.isSafeInteger(detailCase?.activeRunCount) && detailCase.activeRunCount > 0) return true;
  const runs = Array.isArray(detailCase?.runs)
    ? detailCase.runs
    : (Array.isArray(caseItem.runs) ? caseItem.runs : []);
  return runs.some((r) => r && ACTIVE_SET.has(r.status));
}

function extractPostBodyText(post) {
  const payload = post?.payload && typeof post.payload === 'object' ? post.payload : {};
  for (const key of ['message', 'text', 'body', 'content', 'summary', 'question', 'nextStep', 'preview']) {
    const val = normalizeNonEmptyString(payload[key]);
    if (val) return val;
  }
  if (post?.kind === 'control') {
    const act = normalizeNonEmptyString(payload.action);
    const reason = normalizeNonEmptyString(payload.intent?.reason) || normalizeNonEmptyString(post?.receipt?.state);
    if (act) return reason ? `控制动作：${act}（${reason}）` : `控制动作：${act}`;
  }
  if (post?.kind === 'broadcast' && Array.isArray(payload.replies)) {
    return `已齐卷公开 ${payload.replies.length} 份答卷`;
  }
  return '';
}

function findLingeringOccupancy(caseData, detailData) {
  const versionCmp = compareCaseVersion(caseData, detailData);
  const listIsNewer = versionCmp > 0;
  const detailIsNewer = versionCmp < 0;

  const workspaces = Array.isArray(detailData?.workspaces)
    ? detailData.workspaces
    : (Array.isArray(caseData?.workspaces) ? caseData.workspaces : []);
  const runs = Array.isArray(detailData?.runs)
    ? detailData.runs
    : (Array.isArray(caseData?.runs) ? caseData.runs : []);

  const runById = new Map();
  for (const r of runs) {
    const rid = getRunId(r);
    if (rid) runById.set(rid, r);
  }

  // 严格采信最新版本来源的 unresolvedRunIds，绝不把更旧列表或更旧详情里已 release 的占位重新并回
  let authoritativeUnresolved = null;
  if (listIsNewer) {
    if (Array.isArray(caseData?.unresolvedRunIds)) authoritativeUnresolved = caseData.unresolvedRunIds;
    else if (Array.isArray(caseData?.exit?.unresolvedRunIds)) authoritativeUnresolved = caseData.exit.unresolvedRunIds;
  } else if (detailIsNewer) {
    if (Array.isArray(detailData?.unresolvedRunIds)) authoritativeUnresolved = detailData.unresolvedRunIds;
    else if (Array.isArray(detailData?.exit?.unresolvedRunIds)) authoritativeUnresolved = detailData.exit.unresolvedRunIds;
  } else if (Array.isArray(detailData?.unresolvedRunIds)) {
    authoritativeUnresolved = detailData.unresolvedRunIds;
  } else if (Array.isArray(detailData?.exit?.unresolvedRunIds)) {
    authoritativeUnresolved = detailData.exit.unresolvedRunIds;
  } else if (Array.isArray(caseData?.unresolvedRunIds)) {
    authoritativeUnresolved = caseData.unresolvedRunIds;
  } else if (Array.isArray(caseData?.exit?.unresolvedRunIds)) {
    authoritativeUnresolved = caseData.exit.unresolvedRunIds;
  }

  const authoritativeSet = Array.isArray(authoritativeUnresolved)
    ? new Set(authoritativeUnresolved.map((id) => normalizeNonEmptyString(id)).filter(Boolean))
    : null;

  const rawUnknownRuns = runs.filter(
    (r) => r?.status === 'unknown' && (r.releasedAt === null || r.releasedAt === undefined),
  );
  // 若列表行版本更新且显式提供了最新 unresolvedRunIds（如刚执行 release），以新版本为准过滤陈旧详情里的 unknown
  const lingeringRuns =
    listIsNewer && authoritativeSet !== null
      ? rawUnknownRuns.filter((r) => authoritativeSet.has(getRunId(r)))
      : rawUnknownRuns;

  const seenLingeringIds = new Set(lingeringRuns.map((r) => getRunId(r)).filter(Boolean));
  const extraUnresolvedIds = [];
  if (authoritativeSet !== null) {
    for (const id of authoritativeSet) {
      if (!seenLingeringIds.has(id)) {
        seenLingeringIds.add(id);
        extraUnresolvedIds.push(id);
      }
    }
  }

  const occupiedWorkspaces = [];
  for (const ws of workspaces) {
    if (!ws || !ws.writerRunId) continue;
    const writer = runById.get(ws.writerRunId) ?? null;
    if (listIsNewer && authoritativeSet !== null && writer?.status === 'unknown' && !authoritativeSet.has(ws.writerRunId)) {
      occupiedWorkspaces.push({ ws, writer, lingering: false });
      continue;
    }
    if (!writer || writer.status === 'unknown' || writer.status === 'blocked' || writer.status === 'failed' || writer.status === 'cancelled') {
      occupiedWorkspaces.push({ ws, writer, lingering: true });
    } else {
      occupiedWorkspaces.push({ ws, writer, lingering: false });
    }
  }
  const hasLingering =
    lingeringRuns.length > 0 ||
    extraUnresolvedIds.length > 0 ||
    occupiedWorkspaces.some((item) => item.lingering);
  return { lingeringRuns, extraUnresolvedIds, occupiedWorkspaces, hasLingering };
}

function formatPermissionsLabel(perm) {
  if (perm === true) return '全名册';
  if (Array.isArray(perm) && perm.length > 0) return perm.join(', ');
  return null;
}

function findLatestMemberRun(runs, memberId) {
  if (!Array.isArray(runs) || !memberId) return null;
  let best = null;
  let bestTs = -Infinity;
  for (const r of runs) {
    if (!r || r.memberId !== memberId) continue;
    const ts = Number.isFinite(r.updatedAt) ? r.updatedAt : (Number.isFinite(r.createdAt) ? r.createdAt : 0);
    if (!best || ts >= bestTs) {
      best = r;
      bestTs = ts;
    }
  }
  return best;
}

function resolveMemberInlinePeerLabel(member, latestRun, caseRecord) {
  if (member?.inlinePeer === false) return '轮内直连: 已禁用';
  if (caseRecord?.config?.peerMode !== 'inline') return '轮内直连: 关闭';
  if (!Array.isArray(member?.canAsk) || member.canAsk.length === 0) return null;
  const active = latestRun?.execution?.inlinePeerActive;
  if (active === true) return '轮内直连: 开启';
  if (active === false) return '轮内直连: 关闭';
  if (caseRecord?.blindReviewPending === true) return '轮内直连: 盲审期间关闭';
  const execInline = latestRun?.execution?.inlinePeer;
  if (execInline === false) return '轮内直连: 关闭';
  if (execInline === true || member?.inlinePeer === true) return '轮内直连: 请求开启';
  return null;
}

export function createCaseCardRenderer({ doc, state, actions }) {
  const caseCardRecords = new Map();

  function getOrCreateCaseCardRecord(caseItem) {
    const caseId = getCaseId(caseItem);
    let rec = caseCardRecords.get(caseId);
    if (rec) return rec;

    const { triggerId, panelId } = getCaseDomIds(caseId);
    const shell = createCardShell(doc, {
      articleClass: 'ov-run-item ov-case-item',
      idAttr: 'data-case-id',
      idValue: caseId,
      cardKind: 'case',
      triggerId,
      panelId,
      title: formatCaseLabel(caseItem),
      toggleAction: 'toggle-case-detail',
      onToggle: () => actions.toggleCaseDetail(caseId),
    });

    rec = {
      caseId,
      ...shell,
      summaryKey: null,
      summaryCaseRef: null,
      summaryIsActive: null,
      summaryHasServerTools: null,
      summaryBusy: null,
      detailKey: 'collapsed',
      detailRef: null,
      isActive: false,
    };
    caseCardRecords.set(caseId, rec);
    return rec;
  }

  function updateCaseCardSummary(rec, caseItem, { isActive }) {
    const caseId = getCaseId(caseItem);
    const busy = state.pendingCases.has(caseId);
    const isSelected = state.selectedCaseId === caseId;
    const isRunning = ACTIVE_CASE_SET.has(caseItem.state);
    const isWaiting = caseItem.state === 'waiting';
    const isClosed = caseItem.state === 'closed';
    const tpl = caseItem.template || 'single';
    const exitInfo = isWaiting
      ? resolveCaseExitInfo(caseItem)
      : (isClosed && hasStructuredCaseExit(caseItem) ? resolveCaseExitInfo(caseItem) : null);
    const exitClassMod = isWaiting && exitInfo ? ` ov-case-item--exit-${exitInfo.exitClass.replace(/_/g, '-')}` : '';
    rec.isActive = isActive;
    rec.article.setAttribute('data-case-template', tpl);
    if (exitInfo) {
      rec.article.setAttribute('data-exit-class', exitInfo.exitClass);
    } else {
      rec.article.removeAttribute?.('data-exit-class');
    }
    rec.article.className = `ov-run-item ov-case-item${isRunning ? ' ov-run-item--active' : (isWaiting ? ` ov-run-item--awaiting${exitClassMod}` : '')}${isClosed ? ' ov-run-item--muted' : ''}${isSelected ? ' ov-run-item--selected' : ''}`;
    rec.triggerBtn.setAttribute('aria-expanded', isSelected ? 'true' : 'false');
    const displayTitle = caseItem.title || formatCaseLabel(caseItem);
    rec.triggerBtn.textContent = displayTitle;

    const hasServerTools = state.hasServerTools;
    if (
      rec.summaryCaseRef === caseItem &&
      rec.summaryIsActive === isActive &&
      rec.summaryHasServerTools === hasServerTools &&
      rec.summaryBusy === busy
    ) {
      return;
    }
    const summaryKey = JSON.stringify({ isActive, hasServerTools, busy, caseItem });
    rec.summaryCaseRef = caseItem;
    rec.summaryIsActive = isActive;
    rec.summaryHasServerTools = hasServerTools;
    rec.summaryBusy = busy;
    if (rec.summaryKey === summaryKey) return;
    rec.summaryKey = summaryKey;

    const nodes = [];
    const top = el(doc, 'div', 'ov-run-top');

    // 第 1 列：三态状态（仅 running 挂呼吸点）
    const statusSlot = el(doc, 'div', 'ov-slot-status');
    if (isRunning) statusSlot.append(el(doc, 'span', 'ov-dot'));
    const statusInfo = CASE_STATUS_META[caseItem.state] ?? { label: caseItem.state || '未知', cls: '' };
    const statusBadge = el(doc, 'span', `ov-badge ${statusInfo.cls}`, statusInfo.label);
    statusBadge.setAttribute('data-case-state', caseItem.state || '');
    statusSlot.append(statusBadge);

    // 第 2 列：模板徽章 + 修订/段号 + 剩余额度 + 盲审标记
    const identityGroup = el(doc, 'div', 'ov-slot-identity-group');
    const tplMeta = CASE_TEMPLATE_META[tpl] ?? { label: formatCaseTemplateLabel(tpl), cls: '' };
    const tplBadge = el(doc, 'span', `ov-badge ov-case-tpl-badge ${tplMeta.cls}`.trim(), tplMeta.label);
    tplBadge.setAttribute('data-case-template', tpl);
    identityGroup.append(tplBadge);

    if (Number.isSafeInteger(caseItem.revision) && Number.isSafeInteger(caseItem.segment)) {
      const verBadge = el(doc, 'span', 'ov-badge ov-turns-badge', `r${caseItem.revision} · s${caseItem.segment}`);
      verBadge.setAttribute('data-case-revision', String(caseItem.revision));
      identityGroup.append(verBadge);
    }

    if (Number.isSafeInteger(caseItem.remainingRuns)) {
      const quotaBadge = el(doc, 'span', 'ov-badge', `额度 ${caseItem.remainingRuns}`);
      quotaBadge.setAttribute('data-case-quota', String(caseItem.remainingRuns));
      identityGroup.append(quotaBadge);
    }

    if (caseItem.blindReviewPending === true) {
      const blindBadge = el(doc, 'span', 'ov-badge ov-badge--warn', '盲审中');
      blindBadge.setAttribute('data-testid', 'case-blind-badge');
      identityGroup.append(blindBadge);
    }

    if (exitInfo) {
      const exitBadge = el(doc, 'span', `ov-badge ov-exit-badge ${exitInfo.meta.badgeCls}`, exitInfo.meta.label);
      exitBadge.setAttribute('data-testid', 'case-exit-badge');
      exitBadge.setAttribute('data-exit-class', exitInfo.exitClass);
      identityGroup.append(exitBadge);
    }

    // 第 3 列：成员短摘要
    const metaSlot = el(doc, 'div', 'ov-slot-meta');
    const membersShort = formatCaseMembersShort(caseItem);
    if (membersShort) {
      const membersSpan = el(doc, 'span', 'ov-meta-peers', membersShort);
      membersSpan.setAttribute('data-case-members', membersShort);
      membersSpan.setAttribute('title', membersShort);
      metaSlot.append(membersSpan);
    }

    // 第 4 列：诚实累计历时与智能时刻（waiting 绝不挂 liveStart）
    const timeSlot = el(doc, 'div', 'ov-slot-time');
    const timeInfo = formatSummaryTime(caseItem, { kind: 'case', isLive: isRunning, nowMs: Date.now() });
    timeSlot.append(createSummaryTimeSlot(doc, timeInfo));

    if (metaSlot.childNodes.length > 0) {
      top.append(statusSlot, identityGroup, metaSlot, timeSlot);
    } else {
      top.append(statusSlot, identityGroup, timeSlot);
    }
    nodes.push(top);
    nodes.push(rec.triggerBtn);

    if (isWaiting && exitInfo) {
      const baseWaitText = exitInfo.meta.summaryPrefix
        ? `${exitInfo.meta.summaryPrefix}${exitInfo.reasonLabel}`
        : exitInfo.reasonLabel;
      const unresolvedSuffix = exitInfo.unresolvedRunIds.length > 0
        ? `（未停稳占位 ${exitInfo.unresolvedRunIds.length} 项）`
        : '';
      const waitEl = renderPreviewMarkdown(doc, `${baseWaitText}${unresolvedSuffix}`);
      waitEl.className = 'ov-activity ov-md-preview';
      waitEl.setAttribute('data-testid', 'case-waiting-summary');
      waitEl.setAttribute('data-exit-class', exitInfo.exitClass);
      nodes.push(waitEl);
    } else if (isClosed && exitInfo) {
      const baseClosedText = exitInfo.meta.summaryPrefix
        ? `${exitInfo.meta.summaryPrefix}${exitInfo.reasonLabel}`
        : exitInfo.reasonLabel;
      const unresolvedSuffix = exitInfo.unresolvedRunIds.length > 0
        ? `（未停稳占位 ${exitInfo.unresolvedRunIds.length} 项）`
        : '';
      const closedEl = renderPreviewMarkdown(doc, `${baseClosedText}${unresolvedSuffix}`);
      closedEl.className = 'ov-activity ov-md-preview';
      closedEl.setAttribute('data-testid', 'case-closed-summary');
      closedEl.setAttribute('data-exit-class', exitInfo.exitClass);
      nodes.push(closedEl);
    } else if (caseItem.reason && !isClosed) {
      const reasonText = formatCaseReasonLabel(caseItem.reason);
      if (reasonText) {
        const reasonEl = el(doc, 'div', 'ov-activity', reasonText);
        nodes.push(reasonEl);
      }
    }

    const warningList = createWarningBadges(doc, collectWarnings(caseItem), 'case-warnings');
    if (warningList) nodes.push(warningList);

    const bottom = el(doc, 'div', 'ov-row');
    if (caseItem.currentV !== null && caseItem.currentV !== undefined) {
      bottom.append(el(doc, 'span', 'ov-badge', `V:#${caseItem.currentV}`));
    }
    if (caseItem.currentQ !== null && caseItem.currentQ !== undefined) {
      bottom.append(el(doc, 'span', 'ov-badge', `Q:#${caseItem.currentQ}`));
    }

    if (state.hasServerTools) {
      if (canStopCase(caseItem)) {
        const stopBtn = el(doc, 'button', 'ov-btn ov-btn--danger', '停止');
        stopBtn.type = 'button';
        stopBtn.disabled = busy;
        stopBtn.setAttribute('aria-label', `停止 ${formatCaseLabel(caseItem)}`);
        stopBtn.setAttribute('title', `停止 ${formatCaseLabel(caseItem)}`);
        stopBtn.setAttribute('data-action', 'stop-case');
        stopBtn.setAttribute('data-case-id', caseId);
        if (Number.isSafeInteger(caseItem.revision)) {
          stopBtn.setAttribute('data-revision', String(caseItem.revision));
        }
        stopBtn.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          void actions.triggerStopCase(caseId, caseItem.revision);
        });
        bottom.append(stopBtn);
      }
      const openBtn = el(doc, 'button', 'ov-btn', '打开现场');
      openBtn.type = 'button';
      openBtn.disabled = busy;
      openBtn.setAttribute('data-action', 'open-case-scene');
      openBtn.setAttribute('data-case-id', caseId);
      openBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.triggerOpenCaseScene(caseId);
      });
      bottom.append(openBtn);
    }

    if (bottom.childNodes.length > 0) nodes.push(bottom);
    rec.summaryEl.replaceChildren(...nodes);
  }

  function resolveCaseMetaSource(listCase, detailCase) {
    const versionCmp = compareCaseVersion(listCase, detailCase);
    const isListNewer = versionCmp > 0;
    const isListPausedFromRunning =
      !ACTIVE_CASE_SET.has(listCase.state) && ACTIVE_CASE_SET.has(detailCase.state);
    const preferListMeta = isListNewer || isListPausedFromRunning;
    return {
      isListNewer,
      preferListMeta,
      metaCase: preferListMeta ? listCase : detailCase,
    };
  }

  function buildCaseInfoSection({ detailCase, listCase }) {
    const sec = el(doc, 'div', 'ov-section ov-exec-meta');
    sec.setAttribute('data-anchor', 'case-info');
    sec.setAttribute('data-testid', 'case-meta-section');

    const { dl, appendRow } = createMetaGrid(doc);
    const { preferListMeta, metaCase } = resolveCaseMetaSource(listCase, detailCase);
    const fallbackCase = preferListMeta ? detailCase : listCase;

    const projectDd = el(doc, 'dd', 'ov-locator', `项目：${metaCase.projectId || fallbackCase.projectId || '—'}`);
    projectDd.setAttribute('data-testid', 'case-project-meta');
    appendRow('所属项目', projectDd);

    const tpl = metaCase.template || fallbackCase.template || 'single';
    const tplDd = el(doc, 'dd', '', formatCaseTemplateLabel(tpl));
    tplDd.setAttribute('data-testid', 'case-template-meta');
    appendRow('协作模板', tplDd);

    const remaining = Number.isSafeInteger(metaCase.remainingRuns)
      ? metaCase.remainingRuns
      : (Number.isSafeInteger(fallbackCase.remainingRuns) ? fallbackCase.remainingRuns : null);
    const holdsObj = detailCase.returnHolds && typeof detailCase.returnHolds === 'object' ? detailCase.returnHolds : {};
    const holdEntries = Object.entries(holdsObj).filter(([, v]) => Number(v) > 0);
    const quotaText = remaining !== null ? `剩余 ${remaining} 次执行` : '—';
    const holdSuffix = holdEntries.length > 0
      ? `（含返航预留 ${holdEntries.reduce((s, [, v]) => s + Number(v), 0)} 次）`
      : '';
    const quotaDd = el(doc, 'dd', '', `${quotaText}${holdSuffix}`);
    quotaDd.setAttribute('data-testid', 'case-quota-meta');
    appendRow('执行额度', quotaDd);

    const curV = metaCase.currentV ?? fallbackCase.currentV ?? null;
    const curQ = metaCase.currentQ ?? fallbackCase.currentQ ?? null;
    const ptrDd = el(doc, 'dd', 'ov-locator', `current_v: ${curV !== null ? `#${curV}` : '—'} ｜ current_q: ${curQ !== null ? `#${curQ}` : '—'}`);
    ptrDd.setAttribute('data-testid', 'case-pointers-meta');
    appendRow('当前指针', ptrDd);

    const waitId = metaCase.waitId || fallbackCase.waitId || `${getCaseId(metaCase)}.s${metaCase.segment ?? 1}`;
    const waitDd = el(doc, 'dd', 'ov-locator', waitId);
    waitDd.setAttribute('data-testid', 'case-wait-id');
    appendRow('等待标识', waitDd);

    const isListRunning = ACTIVE_CASE_SET.has(listCase.state);
    const isDetailRunning = isListRunning && ACTIVE_CASE_SET.has(detailCase.state);
    const startMs =
      Number.isFinite(metaCase.createdAt) && metaCase.createdAt > 0
        ? metaCase.createdAt
        : (Number.isFinite(fallbackCase.createdAt) && fallbackCase.createdAt > 0 ? fallbackCase.createdAt : null);
    const updatedMs = preferListMeta
      ? (listCase.updatedAt ?? detailCase.updatedAt ?? null)
      : (detailCase.updatedAt ?? listCase.updatedAt ?? null);
    const closedMs = preferListMeta
      ? (listCase.closedAt ?? detailCase.closedAt ?? null)
      : (detailCase.closedAt ?? listCase.closedAt ?? null);
    const effectiveState = metaCase.state;
    const isEffRunning = ACTIVE_CASE_SET.has(effectiveState);
    const endTs = effectiveState === 'waiting' || isEffRunning ? updatedMs : (closedMs ?? updatedMs);
    const endLabel =
      effectiveState === 'waiting'
        ? resolveCaseExitInfo(metaCase, fallbackCase).meta.timePrefix
        : isEffRunning || closedMs === null
          ? '更新'
          : '结案';
    const timeDd = createDetailTimeMeta(doc, {
      testId: 'case-time-meta',
      isLive: isDetailRunning,
      startMs,
      createdMs: startMs,
      updatedMs,
      endMs: endTs,
      endLabel,
      durationLabel: '累计历时',
    });
    appendRow('执行时间', timeDd);

    sec.append(dl);
    return sec;
  }

  function buildCaseActionsSection({ caseId, expectedRevision, canStop, busy }) {
    const actionsRow = el(doc, 'div', 'ov-row');
    actionsRow.setAttribute('data-anchor', 'actions');
    actionsRow.append(el(doc, 'span', 'ov-locator', `caseId: ${caseId}`));

    const copyIdBtn = el(doc, 'button', 'ov-btn', '复制 Case ID');
    copyIdBtn.type = 'button';
    copyIdBtn.setAttribute('data-action', 'copy-case-id');
    copyIdBtn.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      void actions.copyText(caseId, `已复制 Case ID：${caseId}`);
    });
    actionsRow.append(copyIdBtn);

    if (state.hasServerTools) {
      const openBtn = el(doc, 'button', 'ov-btn ov-btn--primary', '打开现场');
      openBtn.type = 'button';
      openBtn.disabled = busy;
      openBtn.setAttribute('data-action', 'open-case-scene');
      openBtn.setAttribute('data-case-id', caseId);
      openBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.triggerOpenCaseScene(caseId);
      });
      actionsRow.append(openBtn);

      if (canStop) {
        const stopBtn = el(doc, 'button', 'ov-btn ov-btn--danger', '停止委托');
        stopBtn.type = 'button';
        stopBtn.disabled = busy;
        stopBtn.setAttribute('data-action', 'stop-case');
        stopBtn.setAttribute('data-case-id', caseId);
        if (Number.isSafeInteger(expectedRevision)) {
          stopBtn.setAttribute('data-revision', String(expectedRevision));
        }
        stopBtn.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          void actions.triggerStopCase(caseId, expectedRevision);
        });
        actionsRow.append(stopBtn);
      }
    }
    return actionsRow;
  }

  function buildCaseWaitingSection(headerCase, detailCase) {
    if (headerCase.state !== 'waiting') return null;
    const exitInfo = resolveCaseExitInfo(headerCase, detailCase);
    const sec = el(doc, 'div', `ov-section ov-case-waiting ${exitInfo.meta.panelCls}`);
    sec.setAttribute('data-testid', 'case-waiting-panel');
    sec.setAttribute('data-exit-class', exitInfo.exitClass);
    sec.setAttribute('data-anchor', 'waiting');

    const head = el(doc, 'div', 'ov-row');
    head.append(el(doc, 'h4', 'ov-section-title', exitInfo.meta.panelTitle));
    const classBadge = el(doc, 'span', `ov-badge ov-exit-badge ${exitInfo.meta.badgeCls}`, exitInfo.meta.label);
    classBadge.setAttribute('data-testid', 'case-waiting-exit-class');
    classBadge.setAttribute('data-exit-class', exitInfo.exitClass);
    head.append(classBadge);
    const reasonBadge = el(doc, 'span', `ov-badge ${exitInfo.meta.badgeCls}`, exitInfo.reasonLabel);
    reasonBadge.setAttribute('data-testid', 'case-waiting-reason');
    head.append(reasonBadge);
    sec.append(head);

    const readPostActionObj = (post) => {
      const payload = post?.payload;
      if (!payload || typeof payload !== 'object') return null;
      if (payload.action && typeof payload.action === 'object') return payload.action;
      return null;
    };
    const blindActive =
      headerCase.blindReviewPending === true ||
      detailCase.blindReviewPending === true ||
      headerCase.blockingBlind?.blocked === true ||
      detailCase.blockingBlind?.blocked === true;
    const blockingQ =
      detailCase.blockingBlind?.solicitPostId ??
      headerCase.blockingBlind?.solicitPostId ??
      headerCase.currentQ ??
      detailCase.currentQ ??
      null;
    const isMaskedAskHumanPost = (p) => {
      if (isPostBlindHidden(p)) return true;
      if (!blindActive) return false;
      if (p?.kind === 'reply') {
        if (blockingQ === null || p.refPostId === undefined || p.refPostId === null || p.refPostId === blockingQ) {
          return true;
        }
        if (p?.payload?.independentReview === true) return true;
      }
      return false;
    };
    const posts = Array.isArray(detailCase.posts) ? detailCase.posts : [];
    const lastAskHuman = [...posts].reverse().find(
      (p) => !isMaskedAskHumanPost(p) && readPostActionObj(p)?.action === 'ask_human',
    );
    const askQuestion = normalizeNonEmptyString(readPostActionObj(lastAskHuman)?.question);
    if (askQuestion) {
      const qEl = renderMarkdownDocument(doc, askQuestion);
      qEl.className = 'ov-checkpoint-question ov-md-doc';
      qEl.setAttribute('data-testid', 'case-waiting-question');
      sec.append(qEl);
    }

    if (exitInfo.unresolvedRunIds.length > 0) {
      const unresolvedEl = el(
        doc,
        'div',
        'ov-exit-unresolved',
        `未停稳占位（请先在主对话执行 release 后再恢复）：${exitInfo.unresolvedRunIds.join('、')}`,
      );
      unresolvedEl.setAttribute('data-testid', 'case-waiting-unresolved');
      sec.append(unresolvedEl);
    }

    if (exitInfo.suggestedActions.length > 0) {
      const actionsRow = el(doc, 'div', 'ov-exit-actions');
      actionsRow.setAttribute('data-testid', 'case-waiting-suggested-actions');
      actionsRow.append(el(doc, 'span', 'ov-ts', '建议动作：'));
      for (const act of exitInfo.suggestedActions) {
        const badge = el(doc, 'span', 'ov-badge ov-exit-action-badge', formatSuggestedActionLabel(act));
        badge.setAttribute('data-suggested-action', act);
        actionsRow.append(badge);
      }
      sec.append(actionsRow);
    }

    const hint = el(
      doc,
      'p',
      'ov-calm-hint',
      '请在主对话通知协调者继续（continue）、评审（review）、原树返工（rework）、公开（publish）、释放占位（release）或结案（close）。',
    );
    hint.setAttribute('data-testid', 'case-waiting-hint');
    sec.append(hint);
    return sec;
  }

  function buildCaseLingeringSection(occupancy) {
    if (!occupancy.hasLingering) return null;
    const sec = el(doc, 'div', 'ov-section ov-case-occupancy');
    sec.setAttribute('data-testid', 'case-lingering-occupancy');
    sec.setAttribute('data-anchor', 'occupancy');

    sec.append(el(doc, 'h4', 'ov-section-title', '遗留未核实占用'));
    const ul = el(doc, 'ul', 'ov-checkpoint-options');
    for (const item of occupancy.occupiedWorkspaces) {
      if (!item.lingering) continue;
      const ws = item.ws;
      const li = el(
        doc,
        'li',
        'ov-locator',
        `工作现场 ${ws.checkoutRoot}（${ws.id}）写占位未释放：writerRunId=${ws.writerRunId}${item.writer ? ` · 状态=${item.writer.status}` : ''}`,
      );
      ul.append(li);
    }
    for (const r of occupancy.lingeringRuns) {
      const rid = getRunId(r);
      const li = el(
        doc,
        'li',
        'ov-locator',
        `运行 ${rid}（${r.memberId || r.adapter}）处于 unknown 未释放态${r.reason ? ` · ${r.reason}` : ''}`,
      );
      ul.append(li);
    }
    for (const rid of occupancy.extraUnresolvedIds || []) {
      const li = el(
        doc,
        'li',
        'ov-locator',
        `运行 ${rid} 处于未停稳占位态（需确认停稳后显式 release）`,
      );
      ul.append(li);
    }
    sec.append(ul);
    sec.append(
      el(
        doc,
        'p',
        'ov-calm-hint',
        '为防止误释放仍在写入的进程，系统不会自动清除 unknown 占用；确认停稳后请在主对话通过 release 动作按原 runId 显式释放。',
      ),
    );
    return sec;
  }

  function buildCaseMembersSection(detailCase, listCase) {
    const members = Array.isArray(detailCase.members) && detailCase.members.length > 0
      ? detailCase.members
      : (Array.isArray(listCase.members) ? listCase.members : []);
    if (members.length === 0) return null;

    const sec = el(doc, 'div', 'ov-section');
    sec.setAttribute('data-testid', 'case-members');
    sec.setAttribute('data-anchor', 'members');
    sec.append(el(doc, 'h4', 'ov-section-title', `成员名册（${members.length} 人）`));

    const runs = Array.isArray(detailCase.runs)
      ? detailCase.runs
      : (Array.isArray(listCase.runs) ? listCase.runs : []);
    const roster = el(doc, 'div', 'ov-case-roster');
    for (const m of members) {
      const card = el(doc, 'div', 'ov-case-member-chip');
      const parts = [m.alias || m.id];
      if (m.id && m.alias && m.alias !== m.id) parts.push(`(${m.id})`);
      if (m.role) parts.push(`· ${m.role}`);
      const headLine = el(doc, 'div', 'ov-row');
      headLine.append(el(doc, 'strong', '', parts.join(' ')));
      if (m.purpose) headLine.append(el(doc, 'span', 'ov-badge', m.purpose));
      if (m.access) headLine.append(el(doc, 'span', 'ov-badge', m.access === 'write' ? '可写' : '只读'));
      if (m.adapter) headLine.append(el(doc, 'span', 'ov-badge', m.adapter));
      card.append(headLine);

      const metaParts = [];
      if (m.workerId) metaParts.push(`worker: ${m.workerId}`);
      if (m.memoryScope) metaParts.push(`记忆域: ${m.memoryScope}`);
      const baseCaseForInline = detailCase?.config ? detailCase : listCase;
      const peerModeForInline = detailCase?.config?.peerMode ?? listCase?.config?.peerMode;
      const inlinePeerLabel = resolveMemberInlinePeerLabel(m, findLatestMemberRun(runs, m.id), {
        ...baseCaseForInline,
        ...(peerModeForInline !== undefined
          ? { config: { ...(baseCaseForInline?.config || {}), peerMode: peerModeForInline } }
          : {}),
        blindReviewPending: detailCase?.blindReviewPending === true || listCase?.blindReviewPending === true,
      });
      if (inlinePeerLabel) metaParts.push(inlinePeerLabel);
      const askLabel = formatPermissionsLabel(m.canAsk);
      if (askLabel) metaParts.push(`可求助: ${askLabel}`);
      const handLabel = formatPermissionsLabel(m.canHandover);
      if (handLabel) metaParts.push(`可交棒: ${handLabel}`);
      if (metaParts.length > 0) {
        card.append(el(doc, 'div', 'ov-locator', metaParts.join(' · ')));
      }
      roster.append(card);
    }
    sec.append(roster);
    return sec;
  }

  function buildCaseWorkspacesSection(detailCase) {
    const workspaces = Array.isArray(detailCase.workspaces) ? detailCase.workspaces : [];
    if (workspaces.length === 0) return null;

    const sec = el(doc, 'div', 'ov-section');
    sec.setAttribute('data-testid', 'case-workspaces');
    sec.setAttribute('data-anchor', 'workspaces');
    sec.append(el(doc, 'h4', 'ov-section-title', `工作现场（${workspaces.length} 个）`));

    const list = el(doc, 'div', 'ov-sample-list');
    for (const ws of workspaces) {
      const row = el(doc, 'div', 'ov-evidence-item ov-sample-item');
      const info = el(doc, 'div', 'ov-evidence-info');
      const head = el(doc, 'div', 'ov-row');
      head.append(el(doc, 'span', 'ov-badge', ws.kind === 'worktree' ? 'Worktree' : '原树直写'));
      if (ws.ownerCaseId) {
        head.append(el(doc, 'span', 'ov-badge ov-badge--info', `持有: ${ws.ownerCaseId}`));
      }
      if (ws.writerRunId) {
        head.append(el(doc, 'span', 'ov-badge ov-badge--warn', `写者: ${ws.writerRunId}`));
      } else {
        head.append(el(doc, 'span', 'ov-badge ov-badge--ok', '写锁空闲'));
      }
      info.append(head);
      info.append(el(doc, 'div', 'ov-locator', ws.checkoutRoot || ws.id));
      if (ws.baseCommit) {
        info.append(el(doc, 'div', 'ov-locator', `base: ${ws.baseCommit.slice(0, 12)}`));
      }
      row.append(info);
      list.append(row);
    }
    sec.append(list);
    return sec;
  }

  function buildCasePostsSection(caseId, detailCase) {
    const posts = Array.isArray(detailCase.posts) ? detailCase.posts : [];
    const sec = el(doc, 'div', 'ov-section');
    sec.setAttribute('data-testid', 'case-posts');
    sec.setAttribute('data-anchor', 'posts');
    sec.append(el(doc, 'h4', 'ov-section-title', `交接时间线（${posts.length} 条）`));

    if (posts.length === 0) {
      sec.append(el(doc, 'p', 'ov-activity', '暂无交接记录。'));
      return sec;
    }

    const ul = el(doc, 'ul', 'ov-case-post-list');
    for (const post of posts) {
      const li = el(doc, 'li', 'ov-case-post-item');
      li.setAttribute('data-post-id', String(post.id));
      li.setAttribute('data-post-kind', String(post.kind || ''));

      const meta = el(doc, 'div', 'ov-case-post-meta');
      meta.append(el(doc, 'span', 'ov-ts', `#${post.id}`));
      if (Number.isSafeInteger(post.segment)) {
        meta.append(el(doc, 'span', 'ov-badge', `s${post.segment}`));
      }
      const kindLabel = POST_KIND_LABELS[post.kind] ?? post.kind ?? 'post';
      meta.append(el(doc, 'span', 'ov-badge', kindLabel));
      if (post.fromMember) {
        const toText = Array.isArray(post.toMembers) && post.toMembers.length > 0
          ? ` → ${post.toMembers.join(', ')}`
          : '';
        meta.append(el(doc, 'span', 'ov-badge', `${post.fromMember}${toText}`));
      } else if (Array.isArray(post.toMembers) && post.toMembers.length > 0) {
        meta.append(el(doc, 'span', 'ov-badge', `→ ${post.toMembers.join(', ')}`));
      }
      if (post.refPostId !== null && post.refPostId !== undefined) {
        meta.append(el(doc, 'span', 'ov-ts', `引用 #${post.refPostId}`));
      }
      meta.append(el(doc, 'span', 'ov-ts', formatClock(post.createdAt)));
      li.append(meta);

      const hidden = isPostBlindHidden(post);
      if (hidden) {
        const blindEl = el(doc, 'div', 'ov-blind-notice', BLIND_PROGRESS_FALLBACK);
        blindEl.setAttribute('data-testid', 'post-blind-masked');
        li.append(blindEl);
      } else {
        const bodyText = extractPostBodyText(post);
        if (bodyText) {
          const bodyEl = renderMarkdownDocument(doc, bodyText);
          bodyEl.className = 'ov-case-post-body ov-md-doc';
          li.append(bodyEl);
        }

        if (post.sourceRunId && state.hasServerTools) {
          const repState = state.casePostReports.get(post.sourceRunId);
          const isRepExpanded = Boolean(repState?.expanded);
          const repControls = el(doc, 'div', 'ov-row');
          const toggleRepBtn = el(
            doc,
            'button',
            'ov-btn',
            isRepExpanded ? '收起 report.md' : '查看 report.md',
          );
          toggleRepBtn.type = 'button';
          toggleRepBtn.setAttribute('data-action', 'toggle-post-report');
          toggleRepBtn.setAttribute('data-child-run-id', post.sourceRunId);
          toggleRepBtn.addEventListener('click', (ev) => {
            ev?.stopPropagation?.();
            actions.togglePostReport(caseId, post.sourceRunId);
          });
          repControls.append(toggleRepBtn);

          if (isRepExpanded && repState?.content) {
            const copyBtn = el(doc, 'button', 'ov-btn', '复制 report.md');
            copyBtn.type = 'button';
            copyBtn.setAttribute('data-action', 'copy-post-report');
            copyBtn.setAttribute('data-child-run-id', post.sourceRunId);
            copyBtn.addEventListener('click', (ev) => {
              ev?.stopPropagation?.();
              void actions.copyText(repState.content, '已复制该帖 report.md');
            });
            repControls.append(copyBtn);
          }
          if (isRepExpanded && repState?.hasMore) {
            const moreBtn = el(
              doc,
              'button',
              'ov-btn ov-btn--primary',
              repState.loading ? '加载中…' : '加载更多正文',
            );
            moreBtn.type = 'button';
            moreBtn.disabled = Boolean(repState.loading);
            moreBtn.setAttribute('data-action', 'load-post-report-more');
            moreBtn.setAttribute('data-child-run-id', post.sourceRunId);
            moreBtn.addEventListener('click', (ev) => {
              ev?.stopPropagation?.();
              void actions.fetchPostReportChunk(caseId, post.sourceRunId);
            });
            repControls.append(moreBtn);
          }
          li.append(repControls);

          if (isRepExpanded) {
            if (repState?.loading && !repState.content) {
              const repLoading = el(doc, 'div', 'ov-loading', '正在加载 report.md…');
              repLoading.setAttribute('data-testid', 'post-report-loading');
              li.append(repLoading);
            }
            if (repState?.error) {
              li.append(
                createInlineErrorBox(doc, {
                  testId: 'post-report-error',
                  message: repState.error,
                  retryAction: null,
                  retryDisabled: Boolean(repState.loading),
                  onRetry: () => {
                    void actions.fetchPostReportChunk(caseId, post.sourceRunId);
                  },
                }),
              );
            }
            if (repState?.content) {
              const repEl = renderMarkdownDocument(doc, repState.content);
              repEl.className = 'ov-report ov-case-post-report ov-md-doc';
              repEl.setAttribute('data-testid', 'post-report-content');
              repEl.setAttribute('data-child-run-id', post.sourceRunId);
              repEl.setAttribute('data-scroll-key', `post-report-${post.sourceRunId}`);
              li.append(repEl);
            }
          }
        }
      }

      ul.append(li);
    }
    sec.append(ul);
    return sec;
  }

  function buildCaseRunsSection(detailCase) {
    const runs = Array.isArray(detailCase.runs) ? detailCase.runs : [];
    if (runs.length === 0) return null;

    const sec = el(doc, 'div', 'ov-section');
    sec.setAttribute('data-testid', 'case-runs');
    sec.setAttribute('data-anchor', 'runs');
    sec.append(el(doc, 'h4', 'ov-section-title', `关联执行（${runs.length} 条）`));

    const ul = el(doc, 'ul', 'ov-step-list');
    for (const r of runs) {
      const rid = getRunId(r);
      const li = el(doc, 'li', 'ov-step-item');
      li.setAttribute('data-case-run-id', String(rid || ''));
      const meta = el(doc, 'div', 'ov-step-meta');
      const st = STATUS_META[r.status] ?? { label: r.status || 'unknown', cls: '' };
      meta.append(el(doc, 'span', `ov-badge ${st.cls}`, st.label));
      if (r.memberId) meta.append(el(doc, 'span', 'ov-badge', r.memberId));
      if (r.adapter) meta.append(el(doc, 'span', 'ov-badge', r.adapter));
      if (r.purpose) meta.append(el(doc, 'span', 'ov-badge', r.purpose));
      if (r.access) meta.append(el(doc, 'span', 'ov-badge', r.access === 'write' ? '可写' : '只读'));
      if (isRunBlindHidden(r)) {
        meta.append(el(doc, 'span', 'ov-badge ov-badge--warn', '盲审屏蔽中'));
      }
      meta.append(el(doc, 'span', 'ov-ts', formatClock(r.updatedAt)));
      li.append(meta);
      const text = isRunBlindHidden(r)
        ? BLIND_PROGRESS_FALLBACK
        : (normalizeNonEmptyString(r.activityText) || normalizeNonEmptyString(r.reason) || '');
      if (text) {
        li.append(el(doc, 'div', 'ov-activity', text));
      }
      ul.append(li);
    }
    sec.append(ul);
    return sec;
  }

  function updateCaseInlineDetail(rec, listCase) {
    const caseId = getCaseId(listCase);
    const isExpanded = state.selectedCaseId === caseId;
    const panel = rec.panelEl;

    if (!isExpanded) {
      collapseInlinePanel(rec, ['data-case-detail']);
      return;
    }

    panel.hidden = false;
    panel.removeAttribute?.('hidden');
    panel.setAttribute('data-testid', 'detail-drawer');
    panel.setAttribute('data-case-detail', caseId);
    panel.setAttribute('aria-busy', state.caseDetailLoading ? 'true' : 'false');

    const matchingDetail =
      getCaseId(state.selectedCaseDetail) === caseId ? state.selectedCaseDetail : null;
    const effectiveCase = matchingDetail ?? listCase;
    const busy = state.pendingCases.has(caseId);

    const postReportsSnapshot = [];
    for (const p of matchingDetail?.posts ?? []) {
      if (p?.sourceRunId && state.casePostReports.has(p.sourceRunId)) {
        const rep = state.casePostReports.get(p.sourceRunId);
        postReportsSnapshot.push({
          childRunId: p.sourceRunId,
          expanded: rep.expanded,
          len: rep.content?.length ?? 0,
          reqSeq: rep.reqSeq ?? 0,
          nextOffset: rep.nextOffset ?? null,
          hasMore: Boolean(rep.hasMore),
          loading: Boolean(rep.loading),
          error: rep.error ?? null,
        });
      }
    }

    const detailKey = JSON.stringify({
      listCase,
      caseDetailLoading: state.caseDetailLoading,
      caseDetailError: state.caseDetailError,
      busy,
      hasServerTools: state.hasServerTools,
      postReportsSnapshot,
    });
    if (rec.detailKey === detailKey && rec.detailRef === matchingDetail) return;
    rec.detailKey = detailKey;
    rec.detailRef = matchingDetail;

    const children = [];
    const { metaCase: headerCase } = resolveCaseMetaSource(listCase, effectiveCase);
    const st = CASE_STATUS_META[headerCase.state] ?? { label: headerCase.state || '未知', cls: '' };
    const tpl = headerCase.template || effectiveCase.template || 'single';
    const tplMeta = CASE_TEMPLATE_META[tpl] ?? { label: formatCaseTemplateLabel(tpl), cls: '' };
    const badges = [
      el(doc, 'span', `ov-badge ${st.cls}`, st.label),
      el(doc, 'span', `ov-badge ov-case-tpl-badge ${tplMeta.cls}`.trim(), tplMeta.label),
      el(doc, 'span', 'ov-badge', `r${headerCase.revision ?? 1} · s${headerCase.segment ?? 1}`),
    ];
    if (Number.isSafeInteger(headerCase.remainingRuns)) {
      badges.push(el(doc, 'span', 'ov-badge', `额度 ${headerCase.remainingRuns}`));
    }
    const headerBlindPending =
      headerCase.blindReviewPending !== undefined
        ? headerCase.blindReviewPending === true
        : effectiveCase.blindReviewPending === true;
    if (headerBlindPending) {
      badges.push(el(doc, 'span', 'ov-badge ov-badge--warn', '盲审中'));
    }
    if (headerCase.state === 'closed' && hasStructuredCaseExit(headerCase)) {
      const closedExit = resolveCaseExitInfo(headerCase, effectiveCase);
      const closedExitBadge = el(doc, 'span', `ov-badge ov-exit-badge ${closedExit.meta.badgeCls}`, closedExit.meta.label);
      closedExitBadge.setAttribute('data-testid', 'case-detail-exit-badge');
      closedExitBadge.setAttribute('data-exit-class', closedExit.exitClass);
      badges.push(closedExitBadge);
    }

    children.push(
      createDetailHeader(doc, {
        badges,
        title: headerCase.title || effectiveCase.title || formatCaseLabel(headerCase),
        closeAction: 'close-case-detail',
        onClose: () => actions.closeCaseDetail({ restoreFocus: true }),
      }),
    );

    if (!matchingDetail) {
      appendDetailStatusBanners(doc, children, {
        hasDetail: false,
        loading: state.caseDetailLoading,
        error: state.caseDetailError,
        hasServerTools: state.hasServerTools,
        loadingText: '正在加载委托详情…',
        emptyText: '暂无委托详情。',
        retryAction: 'retry-case-detail',
        onRetry: () => {
          void actions.openCaseDetail(caseId, { silent: false, preserveExisting: false });
        },
      });
      panel.replaceChildren(...children);
      return;
    }

    const warningBanner = createWarningBanner(
      doc,
      collectWarnings(matchingDetail),
      'case-detail-warnings',
    );
    if (warningBanner) children.push(warningBanner);

    appendDetailStatusBanners(doc, children, {
      hasDetail: true,
      loading: state.caseDetailLoading,
      error: state.caseDetailError,
      hasServerTools: state.hasServerTools,
      syncingText: '正在同步最新委托详情…',
      retryAction: 'retry-case-detail',
      onRetry: () => {
        void actions.openCaseDetail(caseId, { silent: false, preserveExisting: true });
      },
    });

    children.push(buildCaseInfoSection({ detailCase: matchingDetail, listCase }));
    children.push(
      buildCaseActionsSection({
        caseId,
        expectedRevision: headerCase.revision,
        canStop: canStopCase(headerCase, matchingDetail),
        busy,
      }),
    );

    const waitingSec = buildCaseWaitingSection(headerCase, matchingDetail);
    if (waitingSec) children.push(waitingSec);

    const occupancy = findLingeringOccupancy(listCase, matchingDetail);
    const lingeringSec = buildCaseLingeringSection(occupancy);
    if (lingeringSec) children.push(lingeringSec);

    const membersSec = buildCaseMembersSection(matchingDetail, listCase);
    if (membersSec) children.push(membersSec);

    const workspacesSec = buildCaseWorkspacesSection(matchingDetail);
    if (workspacesSec) children.push(workspacesSec);

    if (matchingDetail.brief) {
      children.push(
        createCollapsiblePreSection(doc, {
          summaryText: '查看委托议题（Brief）',
          content: matchingDetail.brief,
          scrollKey: 'brief',
          anchor: 'brief',
        }),
      );
    }

    children.push(buildCasePostsSection(caseId, matchingDetail));

    const runsSec = buildCaseRunsSection(matchingDetail);
    if (runsSec) children.push(runsSec);

    panel.replaceChildren(...children);
  }

  function syncCaseCard(caseItem, { isActive }) {
    const rec = getOrCreateCaseCardRecord(caseItem);
    updateCaseCardSummary(rec, caseItem, { isActive });
    updateCaseInlineDetail(rec, caseItem);
    return rec.article;
  }

  function pruneCaseCards(activeCaseIds) {
    for (const [id, rec] of caseCardRecords.entries()) {
      if (!activeCaseIds.has(id)) {
        collapseInlinePanel(rec, ['data-case-detail']);
        detachNode(rec.panelEl);
        detachNode(rec.article);
        caseCardRecords.delete(id);
      }
    }
  }

  function getCaseCardRecord(caseId) {
    return caseCardRecords.get(caseId);
  }

  return {
    syncCaseCard,
    pruneCaseCards,
    getCaseCardRecord,
  };
}
