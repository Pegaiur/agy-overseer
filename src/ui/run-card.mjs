// Run 卡片 DOM 复用池、摘要与详情面板（v4：盲审未公开零正文泄漏、requested/observed、stopEvidence 与 Hermes 不可用提示）。
import { renderMarkdownDocument, renderPreviewMarkdown } from './markdown.mjs';
import {
  ACTIVE_SET,
  STATUS_META,
  WORKTREE_STATE_META,
  appendDetailStatusBanners,
  canUseAuxPane,
  collapseInlinePanel,
  collectWarnings,
  createCardShell,
  createCodexThreadLink,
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
  formatClock,
  formatEvidenceTitle,
  formatSummaryTime,
  formatWorktreeRetentionItem,
  getRunDomIds,
  isEphemeralRun,
  isGptRun,
  isHermesRun,
  isHermesUnavailableInCatalog,
  isRunBlindHidden,
  isWorktreeEvidenceItem,
  isWorktreeRun,
  normalizeNonEmptyString,
  resolveEffectiveWorktreeState,
  resolveRunModelAndEffort,
  resolveRunRoleLabel,
  resolveWorktreeState,
  runTaskLabel,
  toFileUri,
  utf8ByteLength,
} from './primitives.mjs';
import { getRunId, worktreeRetentionItemKey } from './state-store.mjs';

const BLIND_PROGRESS_FALLBACK = '盲审进行中（齐卷广播前已屏蔽内容）';

function readExecutionPair(frozenExec, bindingObj) {
  const req = frozenExec?.requested && typeof frozenExec.requested === 'object' ? frozenExec.requested : null;
  const bindObs = bindingObj?.observed && typeof bindingObj.observed === 'object' ? bindingObj.observed : null;
  const execObs = frozenExec?.observed && typeof frozenExec.observed === 'object' ? frozenExec.observed : null;
  return {
    requestedModel: normalizeNonEmptyString(req?.model ?? frozenExec?.model),
    requestedEffort: normalizeNonEmptyString(req?.thoughtLevel ?? req?.effort ?? frozenExec?.thoughtLevel),
    observedModel: normalizeNonEmptyString(bindObs?.model ?? execObs?.model),
    observedEffort: normalizeNonEmptyString(
      bindObs?.thoughtLevel ?? bindObs?.effort ?? bindObs?.reasoningEffort ??
      execObs?.thoughtLevel ?? execObs?.effort ?? execObs?.reasoningEffort,
    ),
  };
}

function resolveRunDisplayTitle(run) {
  return (
    normalizeNonEmptyString(run?.title) ||
    normalizeNonEmptyString(run?.input?.title) ||
    normalizeNonEmptyString(run?.memberId) ||
    getRunId(run) ||
    '运行任务'
  );
}

export function createRunCardRenderer({ doc, state, actions }) {
  const cardRecords = new Map();

  function appendGptSceneFallback(container, run, threadId) {
    const runId = getRunId(run);
    const wrap = el(doc, 'div', 'ov-scene-fallback');
    wrap.setAttribute('data-testid', 'gpt-scene-fallback');
    if (threadId) {
      const idEl = el(doc, 'span', 'ov-locator', threadId);
      idEl.setAttribute('data-testid', 'gpt-thread-id');
      wrap.append(idEl);

      const copyBtn = el(doc, 'button', 'ov-btn', '复制 Thread ID');
      copyBtn.type = 'button';
      copyBtn.setAttribute('data-action', 'copy-thread-id');
      copyBtn.setAttribute('data-run-id', runId);
      copyBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.copyText(threadId, `已复制 Thread ID：${threadId}`);
      });
      wrap.append(copyBtn);

      wrap.append(createCodexThreadLink(doc, threadId));
    } else {
      wrap.append(el(doc, 'span', 'ov-badge', '已有 Codex 现场（缺少可复制 Thread ID）'));
    }
    if (container) container.append(wrap);
    return wrap;
  }

  function getOrCreateCardRecord(run) {
    const runId = getRunId(run);
    let rec = cardRecords.get(runId);
    if (rec) return rec;

    const { triggerId, panelId } = getRunDomIds(runId);
    const shell = createCardShell(doc, {
      articleClass: 'ov-run-item',
      idAttr: 'data-run-id',
      idValue: runId,
      triggerId,
      panelId,
      title: resolveRunDisplayTitle(run),
      toggleAction: 'toggle-detail',
      onToggle: () => actions.toggleRunDetail(runId),
    });

    rec = {
      runId,
      ...shell,
      summaryKey: null,
      summaryRunRef: null,
      summaryIsActive: null,
      summaryHasServerTools: null,
      summaryBusy: null,
      summaryThreadFilterActive: null,
      summaryHermesUnavailable: null,
      detailKey: 'collapsed',
      detailRef: null,
      fullReportRef: null,
      fullDiffRef: null,
      isActive: false,
    };
    cardRecords.set(runId, rec);
    return rec;
  }

  function updateCardSummary(rec, run, { isActive }) {
    const runId = getRunId(run);
    const busy = state.pendingRuns.has(runId);
    const isSelected = state.selectedRunId === runId;
    const isMuted = !isActive && run.status === 'blocked';
    const isBlindHidden = isRunBlindHidden(run);
    const isEphemeral = isEphemeralRun(run);
    const hermesUnavailable = isHermesRun(run) && isHermesUnavailableInCatalog(state.snapshot?.workers);
    const threadId = isEphemeral
      ? null
      : normalizeNonEmptyString(run.threadId ?? run.binding?.threadId);
    const threadFilterActive = Boolean(threadId && state.threadFilter === threadId);
    rec.isActive = isActive;
    rec.article.className = `ov-run-item${isActive ? ' ov-run-item--active' : ''}${isMuted ? ' ov-run-item--muted' : ''}${isSelected ? ' ov-run-item--selected' : ''}`;
    rec.triggerBtn.setAttribute('aria-expanded', isSelected ? 'true' : 'false');
    rec.triggerBtn.textContent = resolveRunDisplayTitle(run);

    const hasServerTools = state.hasServerTools;
    if (
      rec.summaryRunRef === run &&
      rec.summaryIsActive === isActive &&
      rec.summaryHasServerTools === hasServerTools &&
      rec.summaryBusy === busy &&
      rec.summaryThreadFilterActive === threadFilterActive &&
      rec.summaryHermesUnavailable === hermesUnavailable
    ) {
      return;
    }
    const summaryKey = JSON.stringify({
      isActive,
      hasServerTools,
      busy,
      threadFilterActive,
      hermesUnavailable,
      run,
    });
    rec.summaryRunRef = run;
    rec.summaryIsActive = isActive;
    rec.summaryHasServerTools = hasServerTools;
    rec.summaryBusy = busy;
    rec.summaryThreadFilterActive = threadFilterActive;
    rec.summaryHermesUnavailable = hermesUnavailable;
    if (rec.summaryKey === summaryKey) return;
    rec.summaryKey = summaryKey;

    const nodes = [];
    const top = el(doc, 'div', 'ov-run-top');

    // 第 1 列：状态（含活跃呼吸点）
    const statusSlot = el(doc, 'div', 'ov-slot-status');
    if (isActive) statusSlot.append(el(doc, 'span', 'ov-dot'));
    const statusInfo = STATUS_META[run.status] ?? { label: run.status, cls: '' };
    statusSlot.append(el(doc, 'span', `ov-badge ${statusInfo.cls}`, statusInfo.label));

    // 第 2 列：Worker 身份徽章（GPT / Hermes / ACP / 损坏态）
    const identityGroup = el(doc, 'div', 'ov-slot-identity-group');
    const roleLabel = resolveRunRoleLabel(run);
    const workerVariant = run.executionCorrupt
      ? 'warn'
      : isHermesRun(run)
        ? 'hermes'
        : isGptRun(run)
          ? 'gpt'
          : 'acp';
    const workerBadge = el(
      doc,
      'span',
      `ov-badge ov-worker-badge ov-worker-badge--${workerVariant}`,
      roleLabel,
    );
    workerBadge.setAttribute('data-role-label', roleLabel);
    const workerIdAttr =
      normalizeNonEmptyString(run.execution?.workerId) ?? normalizeNonEmptyString(run.workerId) ?? '';
    const adapterAttr =
      normalizeNonEmptyString(run.execution?.adapter) ?? normalizeNonEmptyString(run.adapter) ?? '';
    workerBadge.setAttribute('data-worker-id', workerIdAttr);
    workerBadge.setAttribute('data-adapter', adapterAttr);
    if (run.executionCorrupt) {
      workerBadge.setAttribute('title', '执行快照异常（待核实）');
    } else if (workerIdAttr && workerIdAttr !== roleLabel) {
      workerBadge.setAttribute('title', `${roleLabel} (${workerIdAttr})`);
    } else {
      workerBadge.setAttribute('title', roleLabel);
    }
    identityGroup.append(workerBadge);

    if (isBlindHidden) {
      const blindBadge = el(doc, 'span', 'ov-badge ov-badge--warn', '盲审进行中');
      blindBadge.setAttribute('data-testid', 'run-blind-badge');
      identityGroup.append(blindBadge);
    }
    if (hermesUnavailable) {
      const huBadge = el(doc, 'span', 'ov-badge ov-badge--warn', 'Hermes 不可用');
      huBadge.setAttribute('data-testid', 'run-hermes-unavailable');
      identityGroup.append(huBadge);
    }

    // 第 3 列：可选元信息（Worktree）
    const metaSlot = el(doc, 'div', 'ov-slot-meta');
    if (isWorktreeRun(run)) {
      const wtBadge = el(doc, 'span', 'ov-badge ov-meta-wt', 'Worktree');
      wtBadge.setAttribute('data-isolation', 'worktree');
      metaSlot.append(wtBadge);
      const wtState = resolveWorktreeState(run);
      if (wtState !== null) {
        const wtMeta = WORKTREE_STATE_META[wtState] ?? WORKTREE_STATE_META.unverified;
        const wtStateBadge = el(
          doc,
          'span',
          `ov-badge ov-meta-wt-state ${wtMeta.cls}`.trim(),
          wtMeta.summaryLabel,
        );
        wtStateBadge.setAttribute('data-worktree-state', wtState);
        wtStateBadge.setAttribute('data-testid', 'worktree-state-badge');
        metaSlot.append(wtStateBadge);
      }
    }

    // 第 4 列：高可读性耗时与智能时刻
    const timeSlot = el(doc, 'div', 'ov-slot-time');
    const timeInfo = formatSummaryTime(run, { kind: 'run', isLive: isActive, nowMs: Date.now() });
    timeSlot.append(createSummaryTimeSlot(doc, timeInfo));

    if (metaSlot.childNodes.length > 0) {
      top.append(statusSlot, identityGroup, metaSlot, timeSlot);
    } else {
      top.append(statusSlot, identityGroup, timeSlot);
    }
    nodes.push(top);
    nodes.push(rec.triggerBtn);

    // 盲审未公开答卷严禁渲染 preview，仅展示进度
    if (isBlindHidden) {
      const progressText = normalizeNonEmptyString(run.activityText) || BLIND_PROGRESS_FALLBACK;
      const blindAct = el(doc, 'p', 'ov-activity', progressText);
      blindAct.setAttribute('data-testid', 'run-blind-progress');
      nodes.push(blindAct);
    } else if (isActive) {
      const actEl = renderPreviewMarkdown(doc, run.activityText || '正在执行…');
      actEl.className = 'ov-activity ov-md-preview';
      nodes.push(actEl);
    } else if (run.preview) {
      const prevEl = renderPreviewMarkdown(doc, run.preview);
      prevEl.className = 'ov-preview ov-md-preview';
      nodes.push(prevEl);
    } else if (run.activityText) {
      const actEl = renderPreviewMarkdown(doc, run.activityText);
      actEl.className = 'ov-activity ov-md-preview';
      nodes.push(actEl);
    }

    const warningList = createWarningBadges(doc, collectWarnings(run), 'run-warnings');
    if (warningList) nodes.push(warningList);

    const bottom = el(doc, 'div', 'ov-row');
    const hasFileCounts =
      !isBlindHidden &&
      Number.isInteger(run.changedCount) &&
      Number.isInteger(run.addedCount) &&
      Number.isInteger(run.deletedCount) &&
      run.changedCount >= 0 &&
      run.addedCount >= 0 &&
      run.deletedCount >= 0;
    if (hasFileCounts) {
      const totalChanges = run.changedCount + run.addedCount + run.deletedCount;
      bottom.append(
        el(
          doc,
          'span',
          'ov-badge',
          totalChanges > 0
            ? `改 ${run.changedCount} · 增 ${run.addedCount} · 删 ${run.deletedCount}`
            : '无文件变更',
        ),
      );
    }
    if (!isBlindHidden && run.beforeCount > 0) {
      bottom.append(el(doc, 'span', 'ov-badge', `输入图片 ${run.beforeCount}`));
    }
    if (!isBlindHidden && run.afterCount > 0) {
      bottom.append(el(doc, 'span', 'ov-badge ov-badge--ok', `输出图片 ${run.afterCount}`));
    }
    if (run.reason && run.status !== 'completed') {
      bottom.append(el(doc, 'span', 'ov-badge', run.reason));
    }

    const summaryWtState = resolveWorktreeState(run);
    const allowWorktreeSceneOnCard = summaryWtState === null || summaryWtState === 'available';
    const canOpenViaServer =
      !isEphemeral && state.hasServerTools && Boolean(run.canOpenScene) && allowWorktreeSceneOnCard;
    const showGptSceneFallback =
      !isEphemeral && !canOpenViaServer && isGptRun(run) && (Boolean(run.hasScene) || Boolean(threadId));

    if (threadId && state.hasServerTools && !showGptSceneFallback) {
      const threadChipBtn = el(
        doc,
        'button',
        threadFilterActive ? 'ov-btn ov-btn--active ov-thread-chip' : 'ov-btn ov-thread-chip',
        `线程 ${threadId.slice(0, 8)}`,
      );
      threadChipBtn.type = 'button';
      threadChipBtn.setAttribute('data-action', 'filter-thread');
      threadChipBtn.setAttribute('data-thread-id', threadId);
      threadChipBtn.setAttribute('data-run-id', runId);
      threadChipBtn.setAttribute('aria-pressed', threadFilterActive ? 'true' : 'false');
      threadChipBtn.setAttribute(
        'title',
        threadFilterActive ? `清除线程筛选：${threadId}` : `按线程筛选：${threadId}`,
      );
      threadChipBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        actions.toggleThreadFilter(threadId);
      });
      bottom.append(threadChipBtn);
    }

    if (state.hasServerTools) {
      if (run.canStop) {
        const stopBtn = el(doc, 'button', 'ov-btn ov-btn--danger', '停止');
        stopBtn.type = 'button';
        stopBtn.disabled = busy;
        stopBtn.setAttribute('aria-label', `停止 ${runTaskLabel(run)}`);
        stopBtn.setAttribute('title', `停止 ${runTaskLabel(run)}`);
        stopBtn.setAttribute('data-action', 'stop');
        stopBtn.setAttribute('data-run-id', runId);
        stopBtn.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          void actions.triggerStop(runId);
        });
        bottom.append(stopBtn);
      }
      if (!isEphemeral && run.canOpenScene && allowWorktreeSceneOnCard) {
        const openBtn = el(doc, 'button', 'ov-btn', '打开现场');
        openBtn.type = 'button';
        openBtn.disabled = busy;
        openBtn.setAttribute('data-action', 'open_scene');
        openBtn.setAttribute('data-run-id', runId);
        openBtn.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          void actions.triggerOpenScene(runId);
        });
        bottom.append(openBtn);
      }
    }

    if (showGptSceneFallback) {
      appendGptSceneFallback(bottom, run, threadId);
    }

    if (bottom.childNodes.length > 0) nodes.push(bottom);
    rec.summaryEl.replaceChildren(...nodes);
  }

  function mergeRunDetailWarnings(run, detail, listRun) {
    const detailWarnings = collectWarnings(run, detail);
    const listWarnings = collectWarnings(listRun);
    if (listWarnings.includes('model_rerouted') && !detailWarnings.includes('model_rerouted')) {
      return [...detailWarnings, 'model_rerouted'];
    }
    return detailWarnings;
  }

  function buildRunExecutionSection({
    run,
    detail,
    listRun,
    isEphemeral,
    effectiveWtState,
    effectiveRetentionItem,
  }) {
    const sec = el(doc, 'div', 'ov-section ov-exec-meta');
    sec.setAttribute('data-anchor', 'execution');
    sec.setAttribute('data-testid', 'detail-execution-section');

    const { dl, appendRow: appendMetaRow } = createMetaGrid(doc);

    const modelInfo = resolveRunModelAndEffort(run);
    const frozenExec =
      (detail.execution && typeof detail.execution === 'object' ? detail.execution : null) ||
      (run.execution && typeof run.execution === 'object' ? run.execution : null);
    const hasRawBinding = Boolean(detail.binding && typeof detail.binding === 'object');
    const bindingObj = hasRawBinding ? detail.binding : {};

    // 1. Worker
    const workerIdText = normalizeNonEmptyString(frozenExec?.workerId) || normalizeNonEmptyString(run.workerId);
    const workerLabelText = normalizeNonEmptyString(frozenExec?.label) || normalizeNonEmptyString(run.workerLabel);
    const workerDisplay =
      workerLabelText && workerIdText && workerLabelText !== workerIdText
        ? `${workerLabelText} (${workerIdText})`
        : (workerLabelText || workerIdText || resolveRunRoleLabel(run));
    const workerDd = el(doc, 'dd', '', workerDisplay);
    workerDd.setAttribute('data-testid', 'detail-worker-meta');
    appendMetaRow('Worker', workerDd);

    // 2. 模型与强度（requested / observed 严格分离）
    const modelDd = el(doc, 'dd', '');
    let modelMetaText = '— / —';
    let bindingStatus = null;
    const detailWarnings = collectWarnings(run, detail);
    const listWarnings = collectWarnings(listRun);
    const detailHasReroute = detailWarnings.includes('model_rerouted');
    const listHasReroute = listWarnings.includes('model_rerouted');
    const isStaleDetailOnReroute = listHasReroute && !detailHasReroute;
    const warningList = mergeRunDetailWarnings(run, detail, listRun);
    const isConfigMismatch = run.reason === 'config_mismatch' || run.reason === 'config_drift';
    const hasConfigDriftWarning = warningList.some(
      (w) => w === 'config_mismatch' || w === 'config_drift',
    );

    const execPair = readExecutionPair(frozenExec, bindingObj);
    if (run.adapter === 'codex-gpt' || isGptRun(run)) {
      const isStaticDetail = !state.hasServerTools;
      const canFallbackToRunModel = !hasRawBinding || (isStaticDetail && !Object.hasOwn(bindingObj, 'model'));
      const canFallbackToRunEffort =
        !hasRawBinding || (isStaticDetail && !Object.hasOwn(bindingObj, 'reasoningEffort'));

      let actualModel =
        hasRawBinding && Object.hasOwn(bindingObj, 'model')
          ? normalizeNonEmptyString(bindingObj.model)
          : (execPair.observedModel || (canFallbackToRunModel ? normalizeNonEmptyString(run.model) : null));

      const effortExplicitNull =
        hasRawBinding && Object.hasOwn(bindingObj, 'reasoningEffort') && bindingObj.reasoningEffort === null;
      let actualEffort = effortExplicitNull
        ? null
        : (hasRawBinding && Object.hasOwn(bindingObj, 'reasoningEffort')
          ? normalizeNonEmptyString(bindingObj.reasoningEffort)
          : (execPair.observedEffort || (canFallbackToRunEffort ? normalizeNonEmptyString(run.effort) : null)));

      const isRerouted = warningList.includes('model_rerouted');
      if (listHasReroute) {
        const listModel = normalizeNonEmptyString(listRun?.model);
        const listIsNewer =
          Number.isFinite(listRun?.updatedAt) &&
          (!Number.isFinite(run?.updatedAt) || listRun.updatedAt > run.updatedAt);
        if (listModel && (isStaleDetailOnReroute || listIsNewer)) {
          actualModel = listModel;
        }
        if (isStaleDetailOnReroute) actualEffort = null;
      }

      const targetModel = execPair.requestedModel;
      const targetEffort = execPair.requestedEffort;
      const hasExplicitTarget = Boolean(targetModel || targetEffort);
      const actualEffortText = actualEffort ?? (isRerouted ? '—（切换后未知）' : '—');

      if (hasExplicitTarget) {
        const targetModelText = targetModel ?? '未指定（随 Codex 默认）';
        const targetEffortText = targetEffort ?? '未指定（随 Codex 默认）';
        modelMetaText = `目标：${targetModelText} / ${targetEffortText}｜实际：${actualModel ?? '—'} / ${actualEffortText}`;
      } else if (isRerouted || actualModel || actualEffort) {
        modelMetaText = `实际：${actualModel ?? '—'} / ${actualEffortText}`;
      } else {
        modelMetaText = '— / —（未回读）';
      }

      if (run.executionCorrupt) {
        bindingStatus = { label: '待核实', cls: 'ov-badge--warn' };
      } else if (isConfigMismatch || hasConfigDriftWarning) {
        bindingStatus = { label: '配置不一致 · 待核实', cls: 'ov-badge--warn' };
      } else if (isRerouted) {
        bindingStatus = { label: '服务端已切换模型', cls: 'ov-badge--warn' };
      } else if (hasExplicitTarget) {
        const hasObserved = Boolean(actualModel || actualEffort);
        if (!hasObserved) {
          bindingStatus = { label: '待核实', cls: 'ov-badge--warn' };
        } else {
          const modelMatches = !targetModel || actualModel === targetModel;
          const effortMatches = !targetEffort || actualEffort === targetEffort;
          bindingStatus = modelMatches && effortMatches
            ? { label: '已确认', cls: 'ov-badge--ok' }
            : { label: '已披露差异', cls: 'ov-badge--info' };
        }
      }
    } else if (isHermesRun(run)) {
      const { requestedModel, requestedEffort, observedModel, observedEffort } = execPair;
      modelMetaText = `目标：${requestedModel ?? '随 Hermes 默认'} / ${requestedEffort ?? '随 Hermes 默认'}｜实际：${observedModel ?? '未观察到'} / ${observedEffort ?? '未观察到'}`;
      if (isHermesUnavailableInCatalog(state.snapshot?.workers) || run.reason === 'executable_not_found') {
        bindingStatus = { label: 'CLI 未安装', cls: 'ov-badge--warn' };
      } else if (observedModel || observedEffort) {
        bindingStatus = { label: '已回读', cls: 'ov-badge--ok' };
      } else {
        bindingStatus = { label: '未观察到', cls: '' };
      }
    } else if (run.adapter === 'agy-acp') {
      const requestedModel = execPair.requestedModel;
      const requestedEffort = execPair.requestedEffort;
      const observedModel = execPair.observedModel || normalizeNonEmptyString(bindingObj.model);
      const observedEffort = execPair.observedEffort || normalizeNonEmptyString(bindingObj.thoughtLevel);
      const fallbackModel = observedModel || modelInfo.rawModel;
      const fallbackEffort = observedEffort || modelInfo.rawEffort;
      if (run.executionCorrupt) {
        bindingStatus = { label: '待核实', cls: 'ov-badge--warn' };
      } else if (isConfigMismatch || hasConfigDriftWarning) {
        bindingStatus = { label: '配置不一致 · 待核实', cls: 'ov-badge--warn' };
      } else if (frozenExec || bindingObj?.observed) {
        const modelMatches = !requestedModel || observedModel === requestedModel;
        const effortMatches = !requestedEffort || observedEffort === requestedEffort;
        const hasObserved = Boolean(observedModel || observedEffort);
        if (hasObserved && modelMatches && effortMatches) {
          bindingStatus = { label: '已确认', cls: 'ov-badge--ok' };
        } else if (hasObserved) {
          bindingStatus = { label: '已披露差异', cls: 'ov-badge--info' };
        } else if (requestedModel || requestedEffort) {
          bindingStatus = { label: '待核实', cls: 'ov-badge--warn' };
        } else {
          bindingStatus = null;
        }
      }
      modelMetaText = (frozenExec || bindingObj?.observed)
        ? `目标：${requestedModel ?? '—'} / ${requestedEffort ?? '—'}｜实际：${observedModel ?? '—'} / ${observedEffort ?? '—'}`
        : modelInfo.isLegacySnapshot
          ? `执行档位：${modelInfo.roleLabel}`
          : `执行档位：${fallbackModel ?? '—'} / ${fallbackEffort ?? '—'}`;
    } else if (modelInfo.rawModel || modelInfo.rawEffort) {
      modelMetaText = `模型：${modelInfo.rawModel ?? '—'} / ${modelInfo.rawEffort ?? '—'}`;
    }

    const modelTextEl = el(doc, 'span', 'ov-locator', modelMetaText);
    modelTextEl.setAttribute('data-testid', 'detail-model-meta');
    modelDd.append(modelTextEl);
    if (bindingStatus) {
      const confirmBadge = el(doc, 'span', `ov-badge ${bindingStatus.cls}`, bindingStatus.label);
      confirmBadge.setAttribute('data-testid', 'detail-binding-status');
      modelDd.append(confirmBadge);
    }
    appendMetaRow('模型与强度', modelDd);

    if (isHermesRun(run)) {
      const memScope = normalizeNonEmptyString(frozenExec?.memoryScope) || 'case';
      const memDd = el(doc, 'dd', 'ov-locator', `memoryScope=${memScope}${run.memoryKey ? ` · ${run.memoryKey}` : ''}`);
      memDd.setAttribute('data-testid', 'detail-memory-scope');
      appendMetaRow('记忆域', memDd);
      if (isHermesUnavailableInCatalog(state.snapshot?.workers) || run.reason === 'executable_not_found') {
        const unavailDd = el(
          doc,
          'dd',
          'ov-badge ov-badge--warn',
          'Hermes CLI 未安装（executable_not_found，实机联通待装机验证）',
        );
        unavailDd.setAttribute('data-testid', 'detail-hermes-unavailable');
        appendMetaRow('驱动状态', unavailDd);
      }
    }

    // 3. 所属项目
    const projectDd = el(doc, 'dd', 'ov-locator', `项目：${run.projectId || detail.projectId || '—'}`);
    projectDd.setAttribute('data-testid', 'detail-project-meta');
    appendMetaRow('所属项目', projectDd);

    // 4. 执行时间
    const isDetailLive = ACTIVE_SET.has(listRun.status) && ACTIVE_SET.has(run.status);
    const effectiveStatus = !ACTIVE_SET.has(listRun.status) && ACTIVE_SET.has(run.status)
      ? listRun.status
      : run.status;
    const listEndMs = Number.isFinite(listRun.endedAt) && listRun.endedAt > 0 ? listRun.endedAt : null;
    const listUpdMs = Number.isFinite(listRun.updatedAt) && listRun.updatedAt > 0 ? listRun.updatedAt : null;
    const detailEndMs = Number.isFinite(run.endedAt) && run.endedAt > 0 ? run.endedAt : null;
    const detailUpdMs = Number.isFinite(run.updatedAt) && run.updatedAt > 0 ? run.updatedAt : null;
    const resolvedEndMs = effectiveStatus !== run.status ? listEndMs : detailEndMs;
    const resolvedUpdMs = effectiveStatus !== run.status ? (listUpdMs ?? detailUpdMs) : detailUpdMs;
    const timeDd = createDetailTimeMeta(doc, {
      testId: 'detail-time-meta',
      isLive: isDetailLive,
      startMs: run.startedAt,
      createdMs: run.createdAt,
      updatedMs: run.updatedAt,
      endMs: resolvedEndMs ?? resolvedUpdMs,
      endLabel: resolvedEndMs !== null ? (effectiveStatus === 'completed' ? '交付' : '结束') : '更新',
      durationLabel: isDetailLive ? '已运行' : '耗时',
    });
    appendMetaRow('执行时间', timeDd);

    // 5. 隔离 / 模式
    let isoText = '—';
    if (isWorktreeRun(run)) isoText = 'Worktree 隔离';
    else if (run.isolation === 'direct') isoText = '直写工作区（direct）';
    else if (isGptRun(run)) isoText = isEphemeral ? '工作区根（临时模式）' : '工作区根';
    const modeText =
      run.adapter === 'agy-acp'
        ? (normalizeNonEmptyString(bindingObj.mode) || normalizeNonEmptyString(frozenExec?.mode))
        : null;
    if (modeText) {
      isoText = isoText === '—' ? `模式：${modeText}` : `${isoText} · 模式：${modeText}`;
    }
    const isoDd = el(doc, 'dd', '', isoText);
    appendMetaRow('隔离/模式', isoDd);

    // 6. 停稳证据（6 键诚实披露）
    const stopEv = detail?.stopEvidence ?? run?.result?.stopEvidence ?? null;
    if (stopEv && typeof stopEv === 'object') {
      const parts = [
        `protocolStop=${stopEv.protocolStop === null || stopEv.protocolStop === undefined ? '—' : String(stopEv.protocolStop)}`,
        `forced=${stopEv.forced === null || stopEv.forced === undefined ? '—' : String(stopEv.forced)}`,
        `killExit=${stopEv.killExit === null || stopEv.killExit === undefined ? '—' : String(stopEv.killExit)}`,
        `exitSeen=${stopEv.exitSeen === null || stopEv.exitSeen === undefined ? '—' : String(stopEv.exitSeen)}`,
        `closeSeen=${stopEv.closeSeen === null || stopEv.closeSeen === undefined ? '—' : String(stopEv.closeSeen)}`,
        `residualRisk=${stopEv.residualRisk === null || stopEv.residualRisk === undefined ? '—' : String(stopEv.residualRisk)}`,
      ];
      const stopEvDd = el(doc, 'dd', 'ov-locator', parts.join(' · '));
      stopEvDd.setAttribute('data-testid', 'detail-stop-evidence');
      appendMetaRow('停稳证据', stopEvDd);
    }

    // 7. ACP worktree 现场状态
    if (effectiveWtState !== null) {
      const wtMeta = WORKTREE_STATE_META[effectiveWtState] ?? WORKTREE_STATE_META.unverified;
      const wtStateDd = el(doc, 'dd', '');
      wtStateDd.setAttribute('data-testid', 'detail-worktree-state');
      const stateBadge = el(doc, 'span', `ov-badge ${wtMeta.cls}`.trim(), wtMeta.label);
      stateBadge.setAttribute('data-worktree-state', effectiveWtState);
      wtStateDd.append(stateBadge);
      if (wtMeta.detailText !== wtMeta.label) {
        wtStateDd.append(el(doc, 'span', 'ov-locator', wtMeta.detailText));
      }
      appendMetaRow('现场状态', wtStateDd);
    }

    // 8. 可选保留分类
    const retentionInfo = isWorktreeRun(run)
      ? formatWorktreeRetentionItem(effectiveRetentionItem)
      : null;
    if (retentionInfo) {
      const retDd = el(doc, 'dd', '', retentionInfo.text);
      retDd.setAttribute('data-testid', 'detail-worktree-retention');
      if (retentionInfo.group) retDd.setAttribute('data-retention-group', retentionInfo.group);
      if (retentionInfo.primaryProtection) {
        retDd.setAttribute('data-retention-reason', retentionInfo.primaryProtection);
      }
      appendMetaRow('保留分类', retDd);
    }

    sec.append(dl);
    return sec;
  }

  function appendRunActionsSection(
    children,
    {
      run,
      detail,
      isEphemeral,
      effectiveCanOpenScene,
      effectiveCanStop,
      canCopyWorktree,
      busy,
      threadFilterActive,
    },
  ) {
    const runId = getRunId(run);
    const threadId = isEphemeral
      ? null
      : normalizeNonEmptyString(detail.binding?.threadId) || normalizeNonEmptyString(run.threadId);
    const showGptSceneFallback =
      !isEphemeral && !effectiveCanOpenScene && isGptRun(run) && (Boolean(run.hasScene) || Boolean(threadId));

    const actionsRow = el(doc, 'div', 'ov-row');
    actionsRow.setAttribute('data-anchor', 'actions');
    actionsRow.append(el(doc, 'span', 'ov-locator', `runId: ${runId}`));
    const copyIdBtn = el(doc, 'button', 'ov-btn', '复制 Run ID');
    copyIdBtn.type = 'button';
    copyIdBtn.setAttribute('data-action', 'copy-run-id');
    copyIdBtn.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      void actions.copyText(runId, `已复制 Run ID：${runId}`);
    });
    actionsRow.append(copyIdBtn);

    if (isEphemeral) {
      const ephNote = el(doc, 'span', 'ov-badge', '临时模式（未持久化至 Codex Desktop）');
      ephNote.setAttribute('data-testid', 'detail-ephemeral-note');
      actionsRow.append(ephNote);
    }

    if (threadId && !showGptSceneFallback) {
      const threadLocator = el(doc, 'span', 'ov-locator', `threadId: ${threadId}`);
      threadLocator.setAttribute('data-testid', 'detail-thread-id');
      actionsRow.append(threadLocator);

      const copyThreadBtn = el(doc, 'button', 'ov-btn', '复制 Thread ID');
      copyThreadBtn.type = 'button';
      copyThreadBtn.setAttribute('data-action', 'copy-thread-id');
      copyThreadBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.copyText(threadId, `已复制 Thread ID：${threadId}`);
      });
      actionsRow.append(copyThreadBtn);

      if (state.hasServerTools) {
        const filterThreadBtn = el(
          doc,
          'button',
          threadFilterActive ? 'ov-btn ov-btn--active' : 'ov-btn',
          threadFilterActive ? '清除线程筛选' : '按线程筛选',
        );
        filterThreadBtn.type = 'button';
        filterThreadBtn.setAttribute('data-action', 'filter-thread');
        filterThreadBtn.setAttribute('data-thread-id', threadId);
        filterThreadBtn.setAttribute('data-run-id', runId);
        filterThreadBtn.setAttribute('aria-pressed', threadFilterActive ? 'true' : 'false');
        filterThreadBtn.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          actions.toggleThreadFilter(threadId);
        });
        actionsRow.append(filterThreadBtn);
      }
    }
    if (canCopyWorktree) {
      const copyWtBtn = el(doc, 'button', 'ov-btn', '复制工作树路径');
      copyWtBtn.type = 'button';
      copyWtBtn.setAttribute('data-action', 'copy-worktree');
      copyWtBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.copyText(detail.binding.worktree, `已复制工作树路径：${detail.binding.worktree}`);
      });
      actionsRow.append(copyWtBtn);
    }
    if (effectiveCanOpenScene) {
      const openBtn = el(doc, 'button', 'ov-btn ov-btn--primary', '打开现场');
      openBtn.type = 'button';
      openBtn.disabled = busy;
      openBtn.setAttribute('data-action', 'open_scene');
      openBtn.setAttribute('data-run-id', runId);
      openBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.triggerOpenScene(runId);
      });
      actionsRow.append(openBtn);
    }
    if (effectiveCanStop) {
      const stopBtn = el(doc, 'button', 'ov-btn ov-btn--danger', `停止 ${runTaskLabel(run)}`);
      stopBtn.type = 'button';
      stopBtn.disabled = busy;
      stopBtn.setAttribute('data-action', 'stop');
      stopBtn.setAttribute('data-run-id', runId);
      stopBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.triggerStop(runId);
      });
      actionsRow.append(stopBtn);
    }
    children.push(actionsRow);
    if (showGptSceneFallback) {
      children.push(appendGptSceneFallback(null, run, threadId));
    }
  }

  function buildRunReportSection({ run, detail, fullReport }) {
    const runId = getRunId(run);
    const reportText = fullReport ? fullReport.content : detail.reportPreview;
    const reportHasMore = state.hasServerTools && (fullReport ? fullReport.hasMore : detail.reportTruncated);
    if (!reportText && !fullReport && !reportHasMore && !state.artifactErrorByKind.report) {
      return null;
    }
    const repSec = el(doc, 'div', 'ov-section');
    repSec.setAttribute('data-anchor', 'report');
    const repHead = el(doc, 'div', 'ov-drawer-header');
    const displayReportBytes =
      typeof detail.reportBytes === 'number' && Number.isFinite(detail.reportBytes) && detail.reportBytes > 0
        ? detail.reportBytes
        : utf8ByteLength(reportText);
    repHead.append(el(doc, 'h4', 'ov-section-title', `模型回复（${displayReportBytes} bytes）`));
    const repBtns = el(doc, 'div', 'ov-row');
    if (reportText) {
      const copyRepBtn = el(doc, 'button', 'ov-btn', '复制回复');
      copyRepBtn.type = 'button';
      copyRepBtn.setAttribute('data-action', 'copy-report');
      copyRepBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.copyText(reportText, '已复制当前回复文本');
      });
      repBtns.append(copyRepBtn);
    }
    if (reportHasMore) {
      const loadingRep = state.loadingArtifactByKind.report;
      const idleLabel = reportText ? '加载更多正文' : '读取全文';
      const moreBtn = el(doc, 'button', 'ov-btn ov-btn--primary', loadingRep ? '加载中…' : idleLabel);
      moreBtn.type = 'button';
      moreBtn.disabled = loadingRep;
      moreBtn.setAttribute('data-action', 'load-report-chunk');
      moreBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.loadArtifactChunk(runId, 'report');
      });
      repBtns.append(moreBtn);
    }
    repHead.append(repBtns);
    repSec.append(repHead);

    if (state.artifactErrorByKind.report) {
      repSec.append(
        createInlineErrorBox(doc, {
          testId: 'report-error',
          message: state.artifactErrorByKind.report,
          retryAction: 'retry-report-chunk',
          retryDisabled: state.loadingArtifactByKind.report,
          onRetry: () => {
            void actions.loadArtifactChunk(runId, 'report');
          },
        }),
      );
    }
    if (reportText) {
      const repEl = renderMarkdownDocument(doc, reportText);
      repEl.className = 'ov-report ov-md-doc';
      repEl.setAttribute('data-scroll-key', 'report');
      repSec.append(repEl);
    }
    return repSec;
  }

  function buildRunChangesSection({ run, detail, fullDiff }) {
    const runId = getRunId(run);
    if (detail.changes === null || detail.changes === undefined) return null;
    const chSec = el(doc, 'div', 'ov-section');
    chSec.setAttribute('data-anchor', 'changes');
    const chHead = el(doc, 'div', 'ov-drawer-header');
    chHead.append(el(doc, 'h4', 'ov-section-title', '代码变更'));
    if (state.hasServerTools && detail.hasDiff) {
      const loadingDiff = state.loadingArtifactByKind.diff;
      const diffBtn = el(
        doc,
        'button',
        'ov-btn',
        loadingDiff
          ? '加载中…'
          : (fullDiff ? (fullDiff.hasMore ? '加载更多 Diff' : '已加载完整 Diff') : `查看 Diff (${detail.diffBytes} B)`),
      );
      diffBtn.type = 'button';
      diffBtn.disabled = loadingDiff || Boolean(fullDiff && !fullDiff.hasMore);
      diffBtn.setAttribute('data-action', 'load-diff-chunk');
      diffBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void actions.loadArtifactChunk(runId, 'diff');
      });
      chHead.append(diffBtn);
    }
    chSec.append(chHead);

    const changed = Array.isArray(detail.changes.changed) ? detail.changes.changed : [];
    const added = Array.isArray(detail.changes.added) ? detail.changes.added : [];
    const deleted = Array.isArray(detail.changes.deleted) ? detail.changes.deleted : [];
    const outOfScope = Array.isArray(detail.changes.outOfScope) ? detail.changes.outOfScope : [];
    const summaryParts = [];
    if (changed.length) summaryParts.push(`修改：${changed.join(', ')}`);
    if (added.length) summaryParts.push(`新增：${added.join(', ')}`);
    if (deleted.length) summaryParts.push(`删除：${deleted.join(', ')}`);
    if (outOfScope.length) summaryParts.push(`参考路径外改动：${outOfScope.join(', ')}`);
    chSec.append(el(doc, 'div', 'ov-activity', summaryParts.join(' ｜ ') || '无文件变更'));

    if (state.artifactErrorByKind.diff) {
      chSec.append(
        createInlineErrorBox(doc, {
          testId: 'diff-error',
          message: state.artifactErrorByKind.diff,
          retryAction: 'retry-diff-chunk',
          retryDisabled: state.loadingArtifactByKind.diff,
          onRetry: () => {
            void actions.loadArtifactChunk(runId, 'diff');
          },
        }),
      );
    }

    if (fullDiff && fullDiff.content) {
      const diffPre = el(doc, 'pre', 'ov-diff', fullDiff.content);
      diffPre.setAttribute('data-scroll-key', 'diff');
      chSec.append(diffPre);
    }
    return chSec;
  }

  function buildRunToolsSection(detail) {
    if (!Array.isArray(detail.toolEvents) || detail.toolEvents.length === 0) return null;
    const tSec = el(doc, 'div', 'ov-section');
    tSec.setAttribute('data-anchor', 'tools');
    tSec.append(el(doc, 'h4', 'ov-section-title', `工具活动（${detail.toolEvents.length} 条）`));
    const ul = el(doc, 'ul', 'ov-timeline');
    for (const te of detail.toolEvents.slice(-20)) {
      const li = el(doc, 'li', '');
      const failed = te.status === 'failed' || te.status === 'error';
      li.append(el(doc, 'span', `ov-badge ${failed ? 'ov-badge--danger' : ''}`, te.status || 'done'));
      li.append(el(doc, 'span', '', te.title || te.id));
      ul.append(li);
    }
    tSec.append(ul);
    return tSec;
  }

  function buildRunEvidenceSection({
    run,
    detail,
    auxPaneEnabled,
    effectiveWtState,
    allowWorktreeScene,
    allowWorktreeActions,
  }) {
    const evidenceList = Array.isArray(detail.evidence) ? detail.evidence : [];
    const beforeCount =
      Number.isInteger(run.beforeCount) && run.beforeCount > 0
        ? run.beforeCount
        : evidenceList.filter((e) => e?.kind === 'before').length;
    if (evidenceList.length === 0 && beforeCount <= 0) return null;

    const evSec = el(doc, 'div', 'ov-section');
    evSec.setAttribute('data-anchor', 'evidence');
    const evHead = el(doc, 'div', 'ov-drawer-header');
    evHead.append(el(doc, 'h4', 'ov-section-title', '产物与现场证据'));
    if (beforeCount > 0) evHead.append(el(doc, 'span', 'ov-badge', `输入图片 ${beforeCount}`));
    evSec.append(evHead);
    for (const evItem of evidenceList) {
      const isWtEvidence = isWorktreeEvidenceItem(evItem);
      if (isWtEvidence && !allowWorktreeScene) {
        const wtMeta = WORKTREE_STATE_META[effectiveWtState] ?? WORKTREE_STATE_META.unverified;
        const row = el(doc, 'div', 'ov-evidence-item ov-evidence-item--unavailable');
        if (evItem.id) row.setAttribute('data-evidence-id', evItem.id);
        row.setAttribute('data-evidence-disabled', 'worktree');
        const info = el(doc, 'div', 'ov-evidence-info');
        info.append(el(doc, 'div', '', formatEvidenceTitle(evItem)));
        info.append(el(doc, 'div', 'ov-locator', `${wtMeta.label}（暂不提供活动工作树定位）`));
        row.append(info);
        evSec.append(row);
        continue;
      }

      const row = el(doc, 'div', 'ov-evidence-item');
      if (evItem.id) row.setAttribute('data-evidence-id', evItem.id);
      const info = el(doc, 'div', 'ov-evidence-info');
      info.append(el(doc, 'div', '', formatEvidenceTitle(evItem)));
      const hideWtLocatorActions = isWtEvidence && !allowWorktreeActions;
      info.append(
        el(
          doc,
          'div',
          'ov-locator',
          hideWtLocatorActions ? '当前暂不可打开或复制活动工作树定位' : evItem.locator,
        ),
      );
      row.append(info);

      if (!hideWtLocatorActions) {
        const btns = el(doc, 'div', 'ov-row');
        const copyBtn = el(doc, 'button', 'ov-btn', '复制定位');
        copyBtn.type = 'button';
        copyBtn.setAttribute('data-action', 'copy-evidence-locator');
        copyBtn.setAttribute('data-evidence-locator', evItem.locator);
        copyBtn.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          void actions.copyText(evItem.locator, `已复制：${evItem.locator}`);
        });
        btns.append(copyBtn);

        if (auxPaneEnabled && toFileUri(evItem.locator)) {
          const auxBtn = el(doc, 'button', 'ov-btn ov-btn--primary', '在侧栏打开');
          auxBtn.type = 'button';
          auxBtn.setAttribute('data-action', 'open-aux-file');
          auxBtn.setAttribute('data-evidence-locator', evItem.locator);
          auxBtn.addEventListener('click', (ev) => {
            ev?.stopPropagation?.();
            void actions.openEvidenceInAuxPane(evItem.locator);
          });
          btns.append(auxBtn);
        }
        row.append(btns);
      }
      evSec.append(row);
    }
    return evSec;
  }

  function appendRunTimelineAndPromptSections(children, detail) {
    if (Array.isArray(detail.events) && detail.events.length > 0) {
      const tlSec = el(doc, 'div', 'ov-section');
      tlSec.setAttribute('data-anchor', 'timeline');
      tlSec.append(el(doc, 'h4', 'ov-section-title', '执行时间线'));
      const ul = el(doc, 'ul', 'ov-timeline');
      for (const evItem of detail.events) {
        const li = el(doc, 'li', '');
        li.append(el(doc, 'span', 'ov-ts', formatClock(evItem.ts)));
        li.append(el(doc, 'span', '', evItem.message));
        ul.append(li);
      }
      tlSec.append(ul);
      children.push(tlSec);
    }

    if (detail.prompt) {
      children.push(
        createCollapsiblePreSection(doc, {
          summaryText: '查看原始派发 Prompt',
          content: detail.prompt,
          scrollKey: 'prompt',
          anchor: 'prompt',
        }),
      );
    }
  }

  function updateCardInlineDetail(rec, listRun) {
    const runId = getRunId(listRun);
    const isExpanded = state.selectedRunId === runId;
    const panel = rec.panelEl;

    if (!isExpanded) {
      collapseInlinePanel(rec);
      return;
    }

    panel.hidden = false;
    panel.removeAttribute?.('hidden');
    panel.setAttribute('data-testid', 'detail-drawer');
    panel.setAttribute('aria-busy', state.detailLoading ? 'true' : 'false');

    const matchingDetail =
      getRunId(state.selectedDetail?.run) === runId ? state.selectedDetail : null;
    const effectiveRun = matchingDetail ? matchingDetail.run : listRun;
    const isBlindHidden = isRunBlindHidden(listRun, matchingDetail);
    const detailInput = matchingDetail?.input ?? effectiveRun?.input ?? listRun?.input;
    const detailBinding = matchingDetail?.binding ?? effectiveRun?.binding ?? listRun?.binding;
    const isEphemeral =
      isEphemeralRun(effectiveRun, detailInput, detailBinding) ||
      (detailBinding?.ephemeral !== false && isEphemeralRun(listRun));
    const effectiveWtState = resolveEffectiveWorktreeState(matchingDetail?.run ?? null, listRun);
    const allowWorktreeScene = effectiveWtState === null || effectiveWtState === 'available';
    const listWtState = resolveWorktreeState(listRun);
    const detailWtState = resolveWorktreeState(matchingDetail?.run ?? null);
    let effectiveRetentionItem;
    if (effectiveWtState !== null && effectiveWtState !== 'available') {
      if (detailWtState === effectiveWtState && listWtState !== effectiveWtState) {
        effectiveRetentionItem = matchingDetail.run.worktreeRetentionItem ?? null;
      } else if (listWtState === effectiveWtState && detailWtState !== effectiveWtState) {
        effectiveRetentionItem = listRun.worktreeRetentionItem ?? null;
      } else {
        effectiveRetentionItem =
          listRun.worktreeRetentionItem ?? matchingDetail?.run?.worktreeRetentionItem ?? null;
      }
      if (
        effectiveRetentionItem &&
        effectiveRetentionItem.group !== undefined &&
        effectiveRetentionItem.group !== null &&
        effectiveRetentionItem.group !== 'unknown'
      ) {
        effectiveRetentionItem = null;
      }
    } else {
      effectiveRetentionItem =
        effectiveRun.worktreeRetentionItem ?? listRun.worktreeRetentionItem ?? null;
    }
    const effectiveCanStop =
      state.hasServerTools &&
      Boolean(effectiveRun.canStop) &&
      Boolean(listRun.canStop) &&
      ACTIVE_SET.has(listRun.status) &&
      ACTIVE_SET.has(effectiveRun.status);
    const effectiveCanOpenScene =
      !isEphemeral &&
      state.hasServerTools &&
      Boolean(effectiveRun.canOpenScene) &&
      Boolean(listRun.canOpenScene) &&
      allowWorktreeScene;
    const allowWorktreeActions =
      effectiveWtState === null
        ? true
        : allowWorktreeScene && (!state.hasServerTools || effectiveCanOpenScene);
    const canCopyWorktree =
      Boolean(matchingDetail?.binding?.worktree) && allowWorktreeScene && allowWorktreeActions;
    const busy = state.pendingRuns.has(runId);
    const auxPaneEnabled = canUseAuxPane(state.hostCapabilities, state.hostContext);
    const fullReport = !isBlindHidden && state.loadedReport?.runId === runId ? state.loadedReport : null;
    const fullDiff = !isBlindHidden && state.loadedDiff?.runId === runId ? state.loadedDiff : null;
    const effectiveThreadId = isEphemeral
      ? null
      : normalizeNonEmptyString(matchingDetail?.binding?.threadId) ||
        normalizeNonEmptyString(effectiveRun.threadId);
    const threadFilterActive = Boolean(effectiveThreadId && state.threadFilter === effectiveThreadId);
    const hermesUnavailable = isHermesRun(effectiveRun) && isHermesUnavailableInCatalog(state.snapshot?.workers);

    const detailKey = JSON.stringify({
      listRun,
      detailLoading: state.detailLoading,
      detailError: state.detailError,
      loadingReport: state.loadingArtifactByKind.report,
      loadingDiff: state.loadingArtifactByKind.diff,
      errorReport: state.artifactErrorByKind.report,
      errorDiff: state.artifactErrorByKind.diff,
      effectiveCanStop,
      effectiveCanOpenScene,
      effectiveWtState,
      retentionKey: worktreeRetentionItemKey(effectiveRetentionItem),
      allowWorktreeScene,
      allowWorktreeActions,
      canCopyWorktree,
      busy,
      hasServerTools: state.hasServerTools,
      auxPaneEnabled,
      isEphemeral,
      isBlindHidden,
      hermesUnavailable,
      threadFilterActive,
    });
    if (
      rec.detailKey === detailKey &&
      rec.detailRef === matchingDetail &&
      rec.fullReportRef === fullReport &&
      rec.fullDiffRef === fullDiff
    ) {
      return;
    }
    rec.detailKey = detailKey;
    rec.detailRef = matchingDetail;
    rec.fullReportRef = fullReport;
    rec.fullDiffRef = fullDiff;

    const children = [];
    const st = STATUS_META[effectiveRun.status] ?? { label: effectiveRun.status, cls: '' };
    const detailRoleBadge = el(doc, 'span', 'ov-badge', resolveRunRoleLabel(effectiveRun));
    detailRoleBadge.setAttribute('data-role-label', resolveRunRoleLabel(effectiveRun));
    const headBadges = [
      el(doc, 'span', `ov-badge ${st.cls}`, st.label),
      detailRoleBadge,
    ];
    if (isBlindHidden) {
      headBadges.push(el(doc, 'span', 'ov-badge ov-badge--warn', '盲审进行中'));
    }
    if (isWorktreeRun(effectiveRun)) {
      const wtBadge = el(doc, 'span', 'ov-badge', 'Worktree');
      wtBadge.setAttribute('data-isolation', 'worktree');
      headBadges.push(wtBadge);
      if (effectiveWtState !== null) {
        const wtMeta = WORKTREE_STATE_META[effectiveWtState] ?? WORKTREE_STATE_META.unverified;
        const wtStateBadge = el(doc, 'span', `ov-badge ${wtMeta.cls}`.trim(), wtMeta.label);
        wtStateBadge.setAttribute('data-worktree-state', effectiveWtState);
        wtStateBadge.setAttribute('data-testid', 'detail-worktree-state-badge');
        headBadges.push(wtStateBadge);
      }
    }
    children.push(
      createDetailHeader(doc, {
        badges: headBadges,
        title: resolveRunDisplayTitle(effectiveRun),
        closeAction: 'close-detail',
        onClose: () => actions.closeRunDetail({ restoreFocus: true }),
      }),
    );

    if (!matchingDetail) {
      appendDetailStatusBanners(doc, children, {
        hasDetail: false,
        loading: state.detailLoading,
        error: state.detailError,
        hasServerTools: state.hasServerTools,
        loadingText: '正在加载运行详情…',
        emptyText: '暂无运行详情。',
        retryAction: 'retry-detail',
        onRetry: () => {
          void actions.openRunDetail(runId, { silent: false, preserveExisting: false });
        },
      });
      panel.replaceChildren(...children);
      return;
    }

    const detail = matchingDetail;
    const run = detail.run;

    const warningBanner = createWarningBanner(doc, mergeRunDetailWarnings(run, detail, listRun), 'detail-warnings');
    if (warningBanner) children.push(warningBanner);

    appendDetailStatusBanners(doc, children, {
      hasDetail: true,
      loading: state.detailLoading,
      error: state.detailError,
      hasServerTools: state.hasServerTools,
      syncingText: '正在同步最新运行详情…',
      retryAction: 'retry-detail',
      onRetry: () => {
        void actions.openRunDetail(runId, { silent: false, preserveExisting: true });
      },
    });

    children.push(
      buildRunExecutionSection({
        run,
        detail,
        listRun,
        isEphemeral,
        effectiveWtState,
        effectiveRetentionItem,
      }),
    );

    appendRunActionsSection(children, {
      run,
      detail,
      isEphemeral,
      effectiveCanOpenScene,
      effectiveCanStop,
      canCopyWorktree,
      busy,
      threadFilterActive,
    });

    // 盲审未公开答卷严禁渲染 reportPreview、报告按钮或 Diff 切片
    if (isBlindHidden) {
      const blindBox = el(
        doc,
        'div',
        'ov-section ov-blind-notice',
        '独立盲审答卷尚未齐卷公开，已屏蔽正文、预览、路径与报告切片。',
      );
      blindBox.setAttribute('data-testid', 'run-blind-notice');
      blindBox.setAttribute('data-anchor', 'report');
      children.push(blindBox);
    } else {
      const reportSec = buildRunReportSection({ run, detail, fullReport });
      if (reportSec) children.push(reportSec);

      const changesSec = buildRunChangesSection({ run, detail, fullDiff });
      if (changesSec) children.push(changesSec);

      const toolsSec = buildRunToolsSection(detail);
      if (toolsSec) children.push(toolsSec);

      const evidenceSec = buildRunEvidenceSection({
        run,
        detail,
        auxPaneEnabled,
        effectiveWtState,
        allowWorktreeScene,
        allowWorktreeActions,
      });
      if (evidenceSec) children.push(evidenceSec);

      appendRunTimelineAndPromptSections(children, detail);
    }

    panel.replaceChildren(...children);
  }

  function syncRunCard(run, { isActive }) {
    const rec = getOrCreateCardRecord(run);
    updateCardSummary(rec, run, { isActive });
    updateCardInlineDetail(rec, run);
    return rec.article;
  }

  function pruneRunCards(activeRunIds) {
    for (const [id, rec] of cardRecords.entries()) {
      if (!activeRunIds.has(id)) {
        collapseInlinePanel(rec);
        detachNode(rec.panelEl);
        detachNode(rec.article);
        cardRecords.delete(id);
      }
    }
  }

  function getCardRecord(runId) {
    return cardRecords.get(runId);
  }

  return {
    syncRunCard,
    pruneRunCards,
    getCardRecord,
  };
}
