// 看板异步交互控制器：列表/分页拉取、独立 Run/Case 详情加载、产物/交接帖报告切片、停止与现场打开。
import {
  AUX_PANE_RESULT_SCHEMA,
  compareCaseVersion,
  formatCaseLabel,
  resolveWorktreeState,
  runTaskLabel,
  toFileUri,
} from './primitives.mjs';
import {
  applySnapshotToState,
  buildListArgs,
  captureFilterState,
  closeCaseDetail as closeCaseDetailState,
  closeRunDetail as closeRunDetailState,
  getCaseId,
  getRunId,
  hasCaseSummaryChanged,
  needsCaseDetailRefresh,
  needsRunDetailRefresh,
  patchDetailCheckedListVersion,
  resetPagination,
  restoreFilterState,
  snapshotSignature,
  worktreeObservationKey,
} from './state-store.mjs';

const MAX_TOAST_ERROR_LEN = 180;
const DETAIL_EVICTION_CODES = new Set(['NOT_FOUND']);

function matchesVersionDescriptor(actual, expected) {
  if (!actual || !expected) return false;
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) return false;
  }
  return true;
}

/** 归一化 v4 扁平 Run 详情返回（兼容顶层与嵌套 result.* 产物字段，严格保持盲审屏蔽与 runId 匹配校验）。 */
function normalizeRunDetailPayload(data, runId) {
  if (!data || typeof data !== 'object') return null;
  const flatId = getRunId(data);
  if (flatId !== runId) return null;
  const hidden = data.hidden === true || data.blindPending === true;
  const resultObj = !hidden && data.result && typeof data.result === 'object' ? data.result : null;
  const hasChanges =
    !hidden &&
    resultObj &&
    (Array.isArray(resultObj.changed) || Array.isArray(resultObj.added) || Array.isArray(resultObj.deleted));
  const stopEvidence = hidden
    ? null
    : (data.stopEvidence && typeof data.stopEvidence === 'object'
        ? data.stopEvidence
        : (resultObj?.stopEvidence && typeof resultObj.stopEvidence === 'object' ? resultObj.stopEvidence : null));
  const evidence = hidden
    ? []
    : (Array.isArray(data.evidence)
        ? data.evidence
        : (Array.isArray(resultObj?.evidence) ? resultObj.evidence : []));
  const toolEvents = hidden
    ? []
    : (Array.isArray(data.toolEvents)
        ? data.toolEvents
        : (Array.isArray(resultObj?.toolEvents) ? resultObj.toolEvents : []));
  const warnings = hidden
    ? []
    : (Array.isArray(data.warnings)
        ? data.warnings
        : (Array.isArray(resultObj?.warnings) ? resultObj.warnings : []));
  return {
    run: {
      ...data,
      runId: flatId,
      title: data.title || data.input?.title || data.memberId || flatId,
    },
    execution: data.execution ?? null,
    binding: data.binding && typeof data.binding === 'object' ? data.binding : {},
    prompt: hidden ? '' : (typeof data.input?.brief === 'string' ? data.input.brief : ''),
    events: hidden ? [] : (Array.isArray(data.events) ? data.events : []),
    evidence,
    toolEvents,
    warnings,
    stopEvidence,
    hasReport: hidden ? false : Boolean(data.hasReport),
    reportPreview: hidden ? null : (data.reportPreview ?? null),
    reportTruncated: hidden ? false : Boolean(data.reportTruncated),
    reportBytes: hidden ? 0 : (Number.isFinite(data.reportBytes) ? data.reportBytes : 0),
    changes: hasChanges
      ? {
          changed: Array.isArray(resultObj.changed) ? resultObj.changed : [],
          added: Array.isArray(resultObj.added) ? resultObj.added : [],
          deleted: Array.isArray(resultObj.deleted) ? resultObj.deleted : [],
          outOfScope: Array.isArray(resultObj.outOfScope) ? resultObj.outOfScope : [],
        }
      : null,
    hasDiff: hidden ? false : Boolean(data.hasDiff),
    diffBytes: hidden ? 0 : (Number.isFinite(data.diffBytes) ? data.diffBytes : 0),
    hidden,
    blindPending: data.blindPending === true,
  };
}

export function createBoardController({ app, state, win, render }) {
  function applySnapshot(nextSnap, seq = null, opts = {}) {
    const result = applySnapshotToState(state, nextSnap, seq, opts);
    if (result.applied) render();
    return result;
  }

  function closeRunDetail({ restoreFocus = false } = {}) {
    closeRunDetailState(state, { restoreFocus });
    render();
  }

  function closeCaseDetail({ restoreFocus = false } = {}) {
    closeCaseDetailState(state, { restoreFocus });
    render();
  }

  function toggleRunDetail(runId) {
    if (state.filterSwitchInFlight) return;
    if (state.selectedRunId === runId) {
      closeRunDetail({ restoreFocus: true });
      return;
    }
    closeCaseDetailState(state, { restoreFocus: false });
    void openRunDetail(runId, { silent: false });
  }

  function toggleCaseDetail(caseId) {
    if (state.filterSwitchInFlight) return;
    if (state.selectedCaseId === caseId) {
      closeCaseDetail({ restoreFocus: true });
      return;
    }
    closeRunDetailState(state, { restoreFocus: false });
    void openCaseDetail(caseId, { silent: false });
  }

  function rollbackFailedFilterRefresh(errorText) {
    restoreFilterState(state, state.committedFilters);
    state.filterRefreshRequired = false;
    state.filterSwitchInFlight = false;
    const pg = state.rollbackPagination;
    if (pg) {
      state.loadedExtraPages = pg.loadedExtraPages;
      state.extraTailCursor = pg.extraTailCursor;
      state.headHasMore = pg.headHasMore;
      state.latestLoadMoreSeq = pg.latestLoadMoreSeq;
      state.loadedExtraCasePages = pg.loadedExtraCasePages;
      state.extraCasesTailCursor = pg.extraCasesTailCursor;
      state.headCasesHasMore = pg.headCasesHasMore;
      state.latestLoadMoreCasesSeq = pg.latestLoadMoreCasesSeq;
      if (state.snapshot) {
        let patched = state.snapshot;
        if (pg.nextCursor !== null && patched.nextCursor == null) {
          patched = { ...patched, nextCursor: pg.nextCursor };
        }
        if (pg.casesNextCursor !== null && patched.casesNextCursor == null) {
          patched = { ...patched, casesNextCursor: pg.casesNextCursor };
        }
        if (patched !== state.snapshot) {
          state.snapshot = patched;
          state.snapshotSignature = snapshotSignature(state.snapshot);
        }
      }
    }
    state.rollbackPagination = null;
    state.toast = { text: errorText, isError: true };
    render();
  }

  function onFilterChanged() {
    if (!state.filterSwitchInFlight) {
      state.rollbackPagination = {
        nextCursor: state.snapshot?.nextCursor ?? null,
        casesNextCursor: state.snapshot?.casesNextCursor ?? null,
        loadedExtraPages: state.loadedExtraPages,
        extraTailCursor: state.extraTailCursor,
        headHasMore: state.headHasMore,
        latestLoadMoreSeq: state.latestLoadMoreSeq,
        loadedExtraCasePages: state.loadedExtraCasePages,
        extraCasesTailCursor: state.extraCasesTailCursor,
        headCasesHasMore: state.headCasesHasMore,
        latestLoadMoreCasesSeq: state.latestLoadMoreCasesSeq,
      };
    }
    state.filterEpoch += 1;
    state.snapshotEpoch += 1;
    state.filterRefreshRequired = true;
    state.filterSwitchInFlight = true;
    resetPagination(state, 'both');
    state.loadingMore = false;
    state.laneOverrides.clear();
    state.pendingFocusLaneKey = undefined;
    if (state.snapshot && (state.snapshot.nextCursor != null || state.snapshot.casesNextCursor != null)) {
      state.snapshot = { ...state.snapshot, nextCursor: null, casesNextCursor: null };
      state.snapshotSignature = snapshotSignature(state.snapshot);
    }
    closeRunDetailState(state, { restoreFocus: false });
    closeCaseDetailState(state, { restoreFocus: false });
    render();
    if (state.refreshInFlight) {
      state.pendingFilterRefresh = true;
    } else {
      void refreshList({ forceRender: true, fromFilterChange: true });
    }
  }

  function toggleThreadFilter(threadId) {
    if (!state.hasServerTools || state.filterSwitchInFlight || typeof threadId !== 'string' || threadId.trim().length === 0) {
      return;
    }
    const normalizedId = threadId.trim();
    if (state.threadFilter === normalizedId) {
      state.threadFilter = null;
    } else {
      state.threadFilter = normalizedId;
      state.caseOnly = false;
      if (state.adapterFilter === 'agy-acp' || state.adapterFilter === 'hermes-acp') {
        state.adapterFilter = 'all';
      }
    }
    onFilterChanged();
  }

  function clearThreadFilter() {
    if (!state.hasServerTools || !state.threadFilter) return;
    state.threadFilter = null;
    onFilterChanged();
  }

  async function copyText(text, label) {
    try {
      const clip = win?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
      if (clip && typeof clip.writeText === 'function') {
        await clip.writeText(text);
        state.toast = { text: label, isError: false };
      } else {
        state.toast = { text: `可手动复制：${text}`, isError: false };
      }
    } catch {
      state.toast = { text: `可手动复制：${text}`, isError: false };
    }
    if (!state.disposed) render();
  }

  async function refreshList({ manual = false, forceRender = false, fromFilterChange = false } = {}) {
    if (state.disposed || !state.hasServerTools || state.refreshInFlight) return null;
    state.refreshInFlight = true;
    if (manual) {
      state.manualRefreshInFlight = true;
      render();
    }
    const seq = ++state.refreshSeq;
    const reqFilterEpoch = state.filterEpoch;
    const isFilterRefresh = fromFilterChange || state.filterRefreshRequired;
    let shouldTriggerPendingFilter = false;

    try {
      const res = await app.callServerTool({
        name: 'overseer_board_list',
        arguments: buildListArgs(state),
      });
      if (state.disposed) return null;
      if (reqFilterEpoch !== state.filterEpoch) {
        return null;
      }
      const sc = res?.structuredContent;
      if (res?.isError !== true && sc?.ok === true && sc.data) {
        if (isFilterRefresh) {
          state.committedFilters = captureFilterState(state);
          state.filterRefreshRequired = false;
          state.filterSwitchInFlight = false;
          state.rollbackPagination = null;
        }
        if (manual || isFilterRefresh) {
          patchDetailCheckedListVersion(state);
        }
        const nextSnap =
          !manual && !isFilterRefresh
            ? patchDetailCheckedListVersion(state, { incomingData: sc.data })
            : sc.data;
        const { applied, verifyRunId } = applySnapshot(nextSnap, seq, {
          isFullReplace: isFilterRefresh,
          silentIfUnchanged: !manual && !forceRender && !isFilterRefresh,
          markFullList: sc.data.bootstrapOnly !== true,
        });
        if (isFilterRefresh && !applied) {
          render();
        }
        if (verifyRunId) {
          void openRunDetail(verifyRunId, { silent: true, forceVerify: true });
        } else {
          const refreshRunId = needsRunDetailRefresh(state);
          if (refreshRunId) {
            void openRunDetail(refreshRunId, { silent: true });
          }
        }
        const refreshCaseId = needsCaseDetailRefresh(state);
        if (refreshCaseId) {
          void openCaseDetail(refreshCaseId, { silent: true });
        }
        return state.snapshot;
      }
      if (sc?.ok === false && sc.error) {
        if (isFilterRefresh) {
          rollbackFailedFilterRefresh(`切换筛选失败 [${sc.error.code}]：${sc.error.message}`);
        } else {
          state.toast = { text: `刷新失败 [${sc.error.code}]：${sc.error.message}`, isError: true };
          render();
        }
      } else if (isFilterRefresh) {
        const detail = extractContentErrorText(res);
        rollbackFailedFilterRefresh(
          detail ? `切换筛选失败：${detail}` : '切换筛选失败，响应数据异常，已恢复原筛选条件。',
        );
      } else if (manual) {
        const detail = extractContentErrorText(res);
        state.toast = { text: detail ? `刷新失败：${detail}` : '刷新失败，响应数据异常。', isError: true };
        render();
      }
    } catch (err) {
      if (!state.disposed && reqFilterEpoch === state.filterEpoch) {
        if (isFilterRefresh) {
          const detail = formatBoundedErrorText(err?.message);
          rollbackFailedFilterRefresh(
            detail ? `切换筛选失败：${detail}` : '切换筛选失败，Sidecar 可能暂时离线，已恢复原筛选条件。',
          );
        } else if (manual) {
          state.toast = { text: '刷新失败，Sidecar 可能暂时离线。', isError: true };
          render();
        }
      }
    } finally {
      state.refreshInFlight = false;
      state.manualRefreshInFlight = false;
      if (!state.disposed && state.pendingFilterRefresh) {
        state.pendingFilterRefresh = false;
        shouldTriggerPendingFilter = true;
      }
      if (!state.disposed && manual && !shouldTriggerPendingFilter) render();
      if (shouldTriggerPendingFilter && !state.disposed) {
        void refreshList({ forceRender: true, fromFilterChange: state.filterRefreshRequired });
      }
    }
    return null;
  }

  async function loadMore() {
    const isCaseMode = state.caseOnly === true;
    const cursor = isCaseMode ? state.snapshot?.casesNextCursor : state.snapshot?.nextCursor;
    if (state.disposed || !state.hasServerTools || !cursor || state.loadingMore || state.filterSwitchInFlight) return;
    state.loadingMore = true;
    const reqEpoch = state.snapshotEpoch;
    const reqFilterEpoch = state.filterEpoch;
    const reqSeq = ++state.refreshSeq;
    const reqInstanceId = state.snapshot?.instanceId ?? null;
    const reqConversationId = state.snapshot?.conversationId ?? null;
    let triggerFreshReload = false;
    render();
    try {
      const args = isCaseMode
        ? buildListArgs(state, undefined, { casesCursor: cursor })
        : buildListArgs(state, cursor);
      const res = await app.callServerTool({
        name: 'overseer_board_list',
        arguments: args,
      });
      if (state.disposed || reqEpoch !== state.snapshotEpoch || reqFilterEpoch !== state.filterEpoch) return;
      const sc = res?.structuredContent;
      if (sc?.ok === true && sc.data) {
        const curInst = state.snapshot?.instanceId ?? null;
        const curConv = state.snapshot?.conversationId ?? null;
        const respInst = sc.data.instanceId ?? null;
        const respConv = sc.data.conversationId ?? null;
        if (
          curInst !== reqInstanceId ||
          curConv !== reqConversationId ||
          respInst !== reqInstanceId ||
          respConv !== reqConversationId
        ) {
          triggerFreshReload = true;
          return;
        }
        const snapRes = applySnapshot(sc.data, null, {
          isFullReplace: false,
          markFullList: true,
          ...(isCaseMode ? { fromLoadMoreCases: true } : { fromLoadMore: true }),
          loadMoreSeq: reqSeq,
        });
        if (snapRes.applied) {
          const refreshCaseId = needsCaseDetailRefresh(state);
          if (refreshCaseId) {
            void openCaseDetail(refreshCaseId, { silent: true });
          }
        }
      } else if (sc?.ok === false && sc.error) {
        state.toast = { text: `加载更多失败 [${sc.error.code}]：${sc.error.message}`, isError: true };
      }
    } catch {
      if (!state.disposed && reqEpoch === state.snapshotEpoch && reqFilterEpoch === state.filterEpoch) {
        state.toast = { text: '加载更多失败，请稍后重试。', isError: true };
      }
    } finally {
      if (reqEpoch === state.snapshotEpoch && reqFilterEpoch === state.filterEpoch) {
        state.loadingMore = false;
      }
      if (!state.disposed) render();
      if (triggerFreshReload && !state.disposed) {
        if (state.refreshInFlight) {
          state.pendingFilterRefresh = true;
        } else {
          void refreshList({ forceRender: true });
        }
      }
    }
  }

  function evictEntityFromSnapshot(listKey, readId, entityId, closeFn, toastText) {
    if (state.snapshot && Array.isArray(state.snapshot[listKey])) {
      const filtered = state.snapshot[listKey].filter((item) => readId(item) !== entityId);
      state.snapshot = { ...state.snapshot, [listKey]: filtered };
      state.snapshotSignature = snapshotSignature(state.snapshot);
    }
    closeFn(state, { restoreFocus: false });
    state.toast = { text: toastText, isError: true };
    render();
  }

  async function executeDetailOpen({
    entityId,
    silent = false,
    preserveExisting = false,
    skipSilentDedup = false,
    idKey,
    readId,
    listKey,
    selectedIdKey,
    selectedDetailKey,
    loadingKey,
    errorKey,
    inFlightKey,
    failedKey,
    reqSeqKey,
    epochKey,
    closeSelf,
    closeOther,
    buildVersionDescriptor,
    onPrepareState,
    buildStaticDetail,
    matchResponse,
    onSuccess,
    onRefetchSilent,
    readFailPrefix,
    readEntityFailPrefix,
    silentFailPrefix,
    entityNoun,
  }) {
    if (state.filterSwitchInFlight) return;
    const listItem = (state.snapshot?.[listKey] ?? []).find((item) => readId(item) === entityId) ?? null;
    const versionDesc = buildVersionDescriptor(entityId, listItem);

    if (silent) {
      if (state[selectedIdKey] !== entityId) return;
      if (!skipSilentDedup) {
        if (matchesVersionDescriptor(state[inFlightKey], versionDesc)) return;
        if (matchesVersionDescriptor(state[failedKey], versionDesc)) return;
      }
    }

    const reqSeq = ++state[reqSeqKey];
    const isSwitching = state[selectedIdKey] !== entityId;
    if (isSwitching) {
      state[epochKey] += 1;
    }
    if (!silent) {
      closeOther(state, { restoreFocus: false });
    }
    const shouldReset = isSwitching || (!silent && !preserveExisting);
    if (!silent || isSwitching) {
      state[selectedIdKey] = entityId;
      state[errorKey] = null;
      state[failedKey] = null;
      onPrepareState({ isSwitching, shouldReset });
    }

    if (!state.hasServerTools) {
      if (listItem) {
        state[selectedDetailKey] = buildStaticDetail(listItem);
        state[loadingKey] = false;
        state[errorKey] = null;
        state[inFlightKey] = null;
        render();
      }
      return;
    }

    state[loadingKey] = true;
    state[inFlightKey] = { reqSeq, ...versionDesc };
    render();

    const recordFailure = (errorMsg) => {
      if (silent) {
        state[failedKey] = versionDesc;
      }
      state[errorKey] = errorMsg;
    };

    let shouldRefetchSilent = false;
    try {
      const res = await app.callServerTool({
        name: 'overseer_board_detail',
        arguments: { [idKey]: entityId },
      });
      if (state.disposed || reqSeq !== state[reqSeqKey] || state[selectedIdKey] !== entityId) return;
      const sc = res?.structuredContent;
      if (sc?.ok === true && sc.data) {
        const matchedPayload = matchResponse(sc.data);
        if (matchedPayload) {
          const idx =
            state.snapshot && Array.isArray(state.snapshot[listKey])
              ? state.snapshot[listKey].findIndex((item) => readId(item) === entityId)
              : -1;
          const curRow = idx >= 0 ? state.snapshot[listKey][idx] : null;
          const outcome = onSuccess({ data: matchedPayload, idx, curRow, listItem });
          if (outcome?.refetchSilent) {
            shouldRefetchSilent = true;
          }
        } else {
          recordFailure(
            silent
              ? `${silentFailPrefix}：响应与当前${entityNoun}不匹配，当前显示上次已加载数据。`
              : `${readEntityFailPrefix}：响应数据与当前${entityNoun}不匹配。`,
          );
        }
      } else if (sc?.ok === false && sc.error) {
        if (DETAIL_EVICTION_CODES.has(sc.error.code)) {
          evictEntityFromSnapshot(
            listKey,
            readId,
            entityId,
            closeSelf,
            `${readFailPrefix} [${sc.error.code}]：${sc.error.message}`,
          );
          return;
        }
        recordFailure(
          silent
            ? `${silentFailPrefix} [${sc.error.code}]：${sc.error.message}（当前显示上次已加载数据）`
            : `${readFailPrefix} [${sc.error.code}]：${sc.error.message}`,
        );
      } else {
        recordFailure(
          silent
            ? `${silentFailPrefix}：响应与当前${entityNoun}不匹配，当前显示上次已加载数据。`
            : `${readEntityFailPrefix}：响应数据与当前${entityNoun}不匹配。`,
        );
      }
    } catch {
      if (state.disposed || reqSeq !== state[reqSeqKey] || state[selectedIdKey] !== entityId) return;
      recordFailure(
        silent
          ? `${silentFailPrefix}（网络或宿主异常），当前显示上次已加载数据。`
          : `${readEntityFailPrefix}，请检查连接后重试。`,
      );
    } finally {
      if (!state.disposed && reqSeq === state[reqSeqKey] && state[selectedIdKey] === entityId) {
        state[loadingKey] = false;
        state[inFlightKey] = null;
        render();
        if (shouldRefetchSilent && onRefetchSilent) {
          onRefetchSilent();
        }
      }
    }
  }

  async function openRunDetail(
    runId,
    { silent = false, forceVerify = false, preserveExisting = false } = {},
  ) {
    const listRun = (state.snapshot?.runs ?? []).find((r) => getRunId(r) === runId) ?? null;
    const targetUpdatedAt = listRun?.updatedAt ?? null;
    const targetStatus = listRun?.status ?? null;
    const targetObsKey = worktreeObservationKey(listRun);
    const reqCanOpenScene = listRun?.canOpenScene ?? null;
    const reqCanStop = listRun?.canStop ?? null;
    const reqAppliedSeq = state.latestAppliedSeq;

    return executeDetailOpen({
      entityId: runId,
      silent,
      preserveExisting,
      skipSilentDedup: forceVerify,
      idKey: 'runId',
      readId: getRunId,
      listKey: 'runs',
      selectedIdKey: 'selectedRunId',
      selectedDetailKey: 'selectedDetail',
      loadingKey: 'detailLoading',
      errorKey: 'detailError',
      inFlightKey: 'detailInFlight',
      failedKey: 'failedDetailVersion',
      reqSeqKey: 'detailReqSeq',
      epochKey: 'runSelectionEpoch',
      closeSelf: closeRunDetailState,
      closeOther: closeCaseDetailState,
      buildVersionDescriptor: () => ({
        runId,
        updatedAt: targetUpdatedAt,
        status: targetStatus,
        worktreeObsKey: targetObsKey,
      }),
      onPrepareState: ({ isSwitching, shouldReset }) => {
        if (shouldReset) {
          state.artifactReqSeqByKind.report += 1;
          state.artifactReqSeqByKind.diff += 1;
          state.selectedDetail = null;
          state.loadedReport = null;
          state.loadedDiff = null;
          state.loadingArtifactByKind = { report: false, diff: false };
          state.artifactErrorByKind = { report: null, diff: null };
          patchDetailCheckedListVersion(state);
        }
        if (isSwitching) {
          state.slidOutVerified = false;
        }
      },
      buildStaticDetail: (staticRun) => {
        const hidden = staticRun.hidden === true || staticRun.blindPending === true;
        const resultObj = !hidden && staticRun.result && typeof staticRun.result === 'object' ? staticRun.result : null;
        const staticWtState = resolveWorktreeState(staticRun);
        const exposedStaticWorktree =
          hidden || (staticWtState !== null && staticWtState !== 'available')
            ? null
            : (staticRun.worktree ?? null);
        return {
          run: { ...staticRun, runId: getRunId(staticRun) },
          prompt: '',
          binding: {
            ...(staticRun.binding && typeof staticRun.binding === 'object' ? staticRun.binding : {}),
            threadId: hidden ? null : (staticRun.threadId ?? staticRun.binding?.threadId ?? null),
            worktree: exposedStaticWorktree,
          },
          events: [],
          evidence: hidden
            ? []
            : (Array.isArray(staticRun.evidence)
                ? staticRun.evidence
                : (Array.isArray(resultObj?.evidence) ? resultObj.evidence : [])),
          toolEvents: hidden
            ? []
            : (Array.isArray(staticRun.toolEvents)
                ? staticRun.toolEvents
                : (Array.isArray(resultObj?.toolEvents) ? resultObj.toolEvents : [])),
          warnings: hidden
            ? []
            : (Array.isArray(staticRun.warnings)
                ? staticRun.warnings
                : (Array.isArray(resultObj?.warnings) ? resultObj.warnings : [])),
          hidden,
          blindPending: staticRun.blindPending === true,
        };
      },
      matchResponse: (rawData) => normalizeRunDetailPayload(rawData, runId),
      onSuccess: ({ data, idx, curRow }) => {
        const listChangedAfterStart =
          state.latestAppliedSeq > reqAppliedSeq &&
          curRow !== null &&
          (curRow.updatedAt !== targetUpdatedAt ||
            curRow.status !== targetStatus ||
            worktreeObservationKey(curRow) !== targetObsKey ||
            curRow.canOpenScene !== reqCanOpenScene ||
            curRow.canStop !== reqCanStop);

        if (listChangedAfterStart) {
          state.detailError = null;
          return { refetchSilent: true };
        }

        const nextRun = data.run;
        const nextObsKey = worktreeObservationKey(nextRun);
        state.selectedDetail = data;
        state.detailError = null;
        state.failedDetailVersion = null;

        if (idx >= 0 && curRow) {
          const needBackfill =
            forceVerify ||
            state.slidOutVerified ||
            curRow.updatedAt !== nextRun.updatedAt ||
            curRow.status !== nextRun.status ||
            worktreeObservationKey(curRow) !== nextObsKey;
          if (needBackfill) {
            const unlockedByRecheck =
              typeof curRow.worktreeState === 'string' &&
              curRow.worktreeState !== 'available' &&
              nextRun.worktreeState === 'available';
            const tightenOpenScene =
              !unlockedByRecheck && curRow.canOpenScene === false ? false : nextRun.canOpenScene;
            const tightenCanStop =
              curRow.updatedAt === nextRun.updatedAt &&
              curRow.status === nextRun.status &&
              curRow.canStop === false
                ? false
                : nextRun.canStop;
            const mergedRun =
              tightenOpenScene !== nextRun.canOpenScene || tightenCanStop !== nextRun.canStop
                ? { ...nextRun, canOpenScene: tightenOpenScene, canStop: tightenCanStop }
                : nextRun;
            if (mergedRun !== nextRun) {
              state.selectedDetail = { ...data, run: mergedRun };
            }
            const updatedRuns = [...state.snapshot.runs];
            updatedRuns[idx] = mergedRun;
            state.snapshot = { ...state.snapshot, runs: updatedRuns };
            state.snapshotSignature = snapshotSignature(state.snapshot);
          }
        }

        const resolvedDetailWtState = state.selectedDetail?.run?.worktreeState;
        const nextCheckedVersion =
          listRun?.worktreeState === 'unchecked' &&
          typeof nextRun.worktreeState === 'string' &&
          nextRun.worktreeState !== 'unchecked' &&
          resolvedDetailWtState === nextRun.worktreeState
            ? {
                runId,
                updatedAt: targetUpdatedAt,
                status: targetStatus,
                worktreeObsKey: targetObsKey,
                canStop: reqCanStop,
                resolvedWorktreeState: resolvedDetailWtState,
              }
            : null;
        patchDetailCheckedListVersion(state, { nextVersion: nextCheckedVersion });
        return null;
      },
      onRefetchSilent: () => {
        void openRunDetail(runId, { silent: true });
      },
      readFailPrefix: '读取详情失败',
      readEntityFailPrefix: '读取运行详情失败',
      silentFailPrefix: '刷新最新详情失败',
      entityNoun: '运行',
    });
  }

  async function executeArtifactChunkFetch({
    selectedIdKey,
    selectedId,
    epochKey,
    targetRunId,
    artifactKind,
    existing,
    isLoading,
    onStart,
    isCurrentSeq,
    onBlind,
    onChunk,
    onError,
    onFinish = null,
    renderOnSelectionValid = false,
    blindErrorText,
    failPrefix,
    mismatchErrorText,
    exceptionErrorText,
  }) {
    if (
      state.disposed ||
      !state.hasServerTools ||
      state[selectedIdKey] !== selectedId ||
      !targetRunId ||
      isLoading
    ) {
      return;
    }
    const reqSelectionEpoch = state[epochKey];
    const hasExisting = existing && existing.nextOffset != null;
    const offset = hasExisting ? existing.nextOffset : 0;
    const baseContent = hasExisting ? (existing.content || '') : '';
    const token = onStart();
    render();

    const isSelectionValid = () =>
      !state.disposed &&
      reqSelectionEpoch === state[epochKey] &&
      state[selectedIdKey] === selectedId;
    const isFresh = () => isSelectionValid() && isCurrentSeq(token);

    try {
      // 首次读取 report/diff 全文统一从 offset=0 开始，避免 extractTextPreview 裁剪文本字节数与原文件偏移失配
      const res = await app.callServerTool({
        name: 'overseer_board_detail',
        arguments: { runId: targetRunId, artifactKind, offset, limit: 32 * 1024 },
      });
      if (!isFresh()) return;
      const sc = res?.structuredContent;
      if (
        sc?.ok === true &&
        sc.data &&
        (sc.data.runId === undefined || sc.data.runId === targetRunId) &&
        (sc.data.kind === undefined || sc.data.kind === artifactKind)
      ) {
        if (sc.data.blindPending === true || sc.data.hidden === true) {
          onBlind(token, blindErrorText);
        } else {
          onChunk(token, {
            content: baseContent + (sc.data.content || ''),
            nextOffset: sc.data.nextOffset ?? null,
            hasMore: Boolean(sc.data.hasMore),
          });
        }
      } else if (sc?.ok === false && sc.error) {
        onError(token, `${failPrefix} [${sc.error.code}]：${sc.error.message}`);
      } else {
        onError(token, mismatchErrorText);
      }
    } catch {
      if (isFresh()) {
        onError(token, exceptionErrorText);
      }
    } finally {
      if (isFresh()) {
        onFinish?.(token);
        render();
      } else if (renderOnSelectionValid && isSelectionValid()) {
        render();
      }
    }
  }

  async function loadArtifactChunk(runId, kind) {
    const rawExisting = kind === 'report' ? state.loadedReport : state.loadedDiff;
    const existing = rawExisting && rawExisting.runId === runId ? rawExisting : null;
    await executeArtifactChunkFetch({
      selectedIdKey: 'selectedRunId',
      selectedId: runId,
      epochKey: 'runSelectionEpoch',
      targetRunId: runId,
      artifactKind: kind,
      existing,
      isLoading: Boolean(state.loadingArtifactByKind[kind]),
      onStart: () => {
        const reqArtifactSeq = ++state.artifactReqSeqByKind[kind];
        state.loadingArtifactByKind = { ...state.loadingArtifactByKind, [kind]: true };
        state.artifactErrorByKind = { ...state.artifactErrorByKind, [kind]: null };
        return reqArtifactSeq;
      },
      isCurrentSeq: (reqArtifactSeq) => reqArtifactSeq === state.artifactReqSeqByKind[kind],
      onBlind: (_token, errorText) => {
        state.artifactErrorByKind = { ...state.artifactErrorByKind, [kind]: errorText };
      },
      onChunk: (_token, chunk) => {
        const nextState = { runId, ...chunk };
        if (kind === 'report') state.loadedReport = nextState;
        else state.loadedDiff = nextState;
        state.artifactErrorByKind = { ...state.artifactErrorByKind, [kind]: null };
      },
      onError: (_token, errorText) => {
        state.artifactErrorByKind = { ...state.artifactErrorByKind, [kind]: errorText };
      },
      onFinish: () => {
        state.loadingArtifactByKind = { ...state.loadingArtifactByKind, [kind]: false };
      },
      blindErrorText: '盲审尚未齐卷公开，暂不可读取产物正文。',
      failPrefix: '读取失败',
      mismatchErrorText: '读取产物失败：响应切片与当前选择不匹配。',
      exceptionErrorText: '读取产物切片失败，保留已加载内容，可重试。',
    });
  }

  async function openCaseDetail(caseId, { silent = false, preserveExisting = false } = {}) {
    return executeDetailOpen({
      entityId: caseId,
      silent,
      preserveExisting,
      idKey: 'caseId',
      readId: getCaseId,
      listKey: 'cases',
      selectedIdKey: 'selectedCaseId',
      selectedDetailKey: 'selectedCaseDetail',
      loadingKey: 'caseDetailLoading',
      errorKey: 'caseDetailError',
      inFlightKey: 'caseDetailInFlight',
      failedKey: 'failedCaseDetailVersion',
      reqSeqKey: 'caseDetailReqSeq',
      epochKey: 'caseSelectionEpoch',
      closeSelf: closeCaseDetailState,
      closeOther: closeRunDetailState,
      buildVersionDescriptor: (id, listCase) => ({
        caseId: id,
        updatedAt: listCase?.updatedAt ?? null,
        state: listCase?.state ?? null,
        revision: listCase?.revision ?? null,
        segment: listCase?.segment ?? null,
      }),
      onPrepareState: ({ isSwitching, shouldReset }) => {
        if (shouldReset) {
          state.selectedCaseDetail = null;
        }
        if (isSwitching) {
          state.casePostReports = new Map();
        }
      },
      buildStaticDetail: (listCase) => ({
        ...listCase,
        caseId: getCaseId(listCase),
        posts: Array.isArray(listCase.posts) ? listCase.posts : [],
        runs: Array.isArray(listCase.runs) ? listCase.runs : [],
        workspaces: Array.isArray(listCase.workspaces) ? listCase.workspaces : [],
        members: Array.isArray(listCase.members) ? listCase.members : [],
      }),
      matchResponse: (rawData) => {
        if (!rawData || typeof rawData !== 'object') return null;
        const matchedId = getCaseId(rawData);
        if (matchedId !== caseId) return null;
        return { ...rawData, caseId: matchedId };
      },
      onSuccess: ({ data, idx, curRow, listItem }) => {
        const curDetail = getCaseId(state.selectedCaseDetail) === caseId ? state.selectedCaseDetail : null;
        if (
          (curRow && compareCaseVersion(data, curRow) < 0) ||
          (curDetail && compareCaseVersion(data, curDetail) < 0)
        ) {
          state.failedCaseDetailVersion = {
            caseId,
            updatedAt: curRow?.updatedAt ?? listItem?.updatedAt ?? null,
            state: curRow?.state ?? listItem?.state ?? null,
            revision: curRow?.revision ?? listItem?.revision ?? null,
            segment: curRow?.segment ?? listItem?.segment ?? null,
          };
          state.caseDetailError = '刷新最新委托详情失败：响应版本较旧，已保留当前最新列表状态。';
          return null;
        }
        state.selectedCaseDetail = data;
        state.caseDetailError = null;
        state.failedCaseDetailVersion = null;
        const normalizedNext =
          data.state === 'running' && data.exit !== null && data.exit !== undefined
            ? { ...data, exit: null }
            : data;
        if (idx >= 0 && curRow && hasCaseSummaryChanged(curRow, normalizedNext)) {
          const updatedCases = [...state.snapshot.cases];
          updatedCases[idx] = {
            ...curRow,
            state: data.state,
            reason: data.reason ?? null,
            revision: data.revision,
            segment: data.segment,
            waitId: data.waitId ?? curRow.waitId,
            remainingRuns: data.remainingRuns,
            blindReviewPending: data.blindReviewPending === true,
            blockingBlind: data.blockingBlind ?? null,
            unresolvedRunIds: Array.isArray(data.unresolvedRunIds) ? [...data.unresolvedRunIds] : [],
            exit: data.state === 'running' ? null : (data.exit ?? null),
            activeRunCount: Number.isSafeInteger(data.activeRunCount)
              ? data.activeRunCount
              : (curRow.activeRunCount ?? 0),
            updatedAt: data.updatedAt,
            closedAt: data.closedAt ?? null,
            currentV: Object.hasOwn(data, 'currentV') ? (data.currentV ?? null) : (curRow.currentV ?? null),
            currentQ: Object.hasOwn(data, 'currentQ') ? (data.currentQ ?? null) : (curRow.currentQ ?? null),
          };
          state.snapshot = { ...state.snapshot, cases: updatedCases };
          state.snapshotSignature = snapshotSignature(state.snapshot);
        }
        return null;
      },
      readFailPrefix: '读取委托详情失败',
      readEntityFailPrefix: '读取委托详情失败',
      silentFailPrefix: '刷新最新委托详情失败',
      entityNoun: '委托',
    });
  }

  async function fetchPostReportChunk(caseId, childRunId) {
    const existing = state.casePostReports.get(childRunId) || {
      expanded: true,
      content: '',
      nextOffset: null,
      hasMore: false,
      loading: false,
      error: null,
      reqSeq: 0,
    };
    const updateEntry = (patch) => {
      const latest = state.casePostReports.get(childRunId);
      state.casePostReports.set(childRunId, {
        ...latest,
        loading: false,
        ...patch,
      });
    };
    await executeArtifactChunkFetch({
      selectedIdKey: 'selectedCaseId',
      selectedId: caseId,
      epochKey: 'caseSelectionEpoch',
      targetRunId: childRunId,
      artifactKind: 'report',
      existing,
      isLoading: Boolean(existing.loading),
      onStart: () => {
        const reqStepSeq = (existing.reqSeq || 0) + 1;
        state.casePostReports.set(childRunId, {
          ...existing,
          expanded: true,
          loading: true,
          error: null,
          reqSeq: reqStepSeq,
        });
        return reqStepSeq;
      },
      isCurrentSeq: (reqStepSeq) => {
        const latest = state.casePostReports.get(childRunId);
        return Boolean(latest && latest.reqSeq === reqStepSeq);
      },
      onBlind: (_token, errorText) => updateEntry({ error: errorText }),
      onChunk: (_token, chunk) => updateEntry({ ...chunk, error: null }),
      onError: (_token, errorText) => updateEntry({ error: errorText }),
      renderOnSelectionValid: true,
      blindErrorText: '盲审尚未齐卷公开，已屏蔽 report.md 正文。',
      failPrefix: '读取 report.md 失败',
      mismatchErrorText: '读取 report.md 失败：响应与当前运行不匹配。',
      exceptionErrorText: '读取 report.md 失败，保留已加载内容，可重试。',
    });
  }

  function togglePostReport(caseId, childRunId) {
    const existing = state.casePostReports.get(childRunId);
    if (existing && existing.expanded) {
      state.casePostReports.set(childRunId, { ...existing, expanded: false });
      render();
      return;
    }
    if (existing && !existing.expanded && (existing.loading || existing.content || existing.error)) {
      state.casePostReports.set(childRunId, { ...existing, expanded: true });
      render();
      return;
    }
    void fetchPostReportChunk(caseId, childRunId);
  }

  function formatBoundedErrorText(text) {
    if (typeof text !== 'string') return '';
    const singleLine = text.replace(/\s+/g, ' ').trim();
    if (!singleLine) return '';
    return singleLine.length > MAX_TOAST_ERROR_LEN
      ? `${singleLine.slice(0, MAX_TOAST_ERROR_LEN)}…`
      : singleLine;
  }

  function extractContentErrorText(res) {
    if (!Array.isArray(res?.content)) return '';
    for (const item of res.content) {
      if (item?.type !== 'text') continue;
      const bounded = formatBoundedErrorText(item.text);
      if (bounded) return bounded;
    }
    return '';
  }

  function generateStopRequestId(argKey, entityId) {
    const suffix =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const prefix = argKey === 'caseId' ? 'ui.stop.case' : 'ui.stop.run';
    const safeId = String(entityId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'target';
    return `${prefix}.${safeId}.${suffix}`;
  }

  function createStopTrigger({
    argKey,
    pendingSet,
    resolveLabel,
    formatSuccessToast,
    errorPrefix,
    catchToast,
  }) {
    return async function triggerStopEntity(entityId, expectedRevision = undefined) {
      if (!state.hasServerTools || state.filterSwitchInFlight || pendingSet.has(entityId)) return;
      const isCaseStop = argKey === 'caseId';
      if (isCaseStop && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
        state.toast = { text: '缺少委托版本号，正在刷新最新状态…', isError: true };
        render();
        await refreshList({ forceRender: true });
        if (!state.disposed && state.selectedCaseId === entityId) {
          void openCaseDetail(entityId, { silent: true });
        }
        return;
      }
      const label = resolveLabel(entityId);
      const requestId = generateStopRequestId(argKey, entityId);
      pendingSet.add(entityId);
      render();
      try {
        const stopArgs = isCaseStop
          ? { requestId, caseId: entityId, expectedRevision }
          : { requestId, [argKey]: entityId };
        const res = await app.callServerTool({
          name: 'overseer_stop',
          arguments: stopArgs,
        });
        if (state.disposed) return;
        const sc = res?.structuredContent;
        if (res?.isError !== true && sc?.ok === true) {
          state.toast = { text: formatSuccessToast(label), isError: false };
        } else if (sc?.ok === false && sc.error) {
          if (isCaseStop && sc.error.code === 'STALE_CONTROL') {
            state.toast = {
              text: '委托状态已更新，已刷新最新状态（未自动重发停止指令）。',
              isError: true,
            };
          } else {
            state.toast = { text: `${errorPrefix} [${sc.error.code}]：${sc.error.message}`, isError: true };
          }
        } else {
          const detail = extractContentErrorText(res);
          state.toast = { text: detail ? `${errorPrefix}：${detail}` : catchToast, isError: true };
        }
      } catch (err) {
        if (!state.disposed) {
          const detail = formatBoundedErrorText(err?.message);
          state.toast = { text: detail ? `${errorPrefix}：${detail}` : catchToast, isError: true };
        }
      } finally {
        pendingSet.delete(entityId);
        if (!state.disposed) {
          render();
          await refreshList({ forceRender: true });
        }
      }
    };
  }

  function createOpenSceneTrigger({ argKey, pendingSet, targetLabel, catchFallbackLabel }) {
    return async function triggerOpenEntityScene(entityId) {
      if (!state.hasServerTools || state.filterSwitchInFlight || pendingSet.has(entityId)) return;
      pendingSet.add(entityId);
      render();
      let shouldRefreshAfterFailure = false;
      try {
        const res = await app.callServerTool({
          name: 'overseer_open_scene',
          arguments: { [argKey]: entityId },
        });
        if (state.disposed) return;
        const sc = res?.structuredContent;
        if (res?.isError !== true && sc?.ok === true && sc.data?.scene) {
          const scene = sc.data.scene;
          if (!scene.opened) shouldRefreshAfterFailure = true;
          state.toast = {
            text: scene.opened
              ? `已打开${targetLabel}：${scene.label}`
              : `未能自动打开${targetLabel}，可复制 ${scene.copyId}${scene.fallback ? `（${scene.fallback}）` : ''}`,
            isError: !scene.opened,
          };
        } else if (sc?.ok === false && sc.error) {
          shouldRefreshAfterFailure = true;
          state.toast = {
            text: `打开${targetLabel}失败 [${sc.error.code}]：${sc.error.message}`,
            isError: true,
          };
        } else {
          shouldRefreshAfterFailure = true;
          const detail = extractContentErrorText(res);
          state.toast = {
            text: detail
              ? `打开${targetLabel}失败：${detail}（可手动复制${catchFallbackLabel}）`
              : `打开${targetLabel}失败（返回数据异常），请手动复制${catchFallbackLabel}。`,
            isError: true,
          };
        }
      } catch (err) {
        shouldRefreshAfterFailure = true;
        if (!state.disposed) {
          const detail = formatBoundedErrorText(err?.message);
          state.toast = {
            text: detail
              ? `打开${targetLabel}失败（${detail}），请手动复制${catchFallbackLabel}。`
              : `打开${targetLabel}失败，请手动复制${catchFallbackLabel}。`,
            isError: true,
          };
        }
      } finally {
        pendingSet.delete(entityId);
        if (!state.disposed) {
          if (shouldRefreshAfterFailure && argKey === 'runId') {
            patchDetailCheckedListVersion(state);
          }
          render();
          if (shouldRefreshAfterFailure && argKey === 'runId') {
            await refreshList({ forceRender: true });
          }
        }
      }
    };
  }

  const triggerStop = createStopTrigger({
    argKey: 'runId',
    pendingSet: state.pendingRuns,
    resolveLabel: (runId) => {
      const run =
        (state.snapshot?.runs ?? []).find((r) => getRunId(r) === runId) ??
        (getRunId(state.selectedDetail?.run) === runId ? state.selectedDetail.run : null);
      return runTaskLabel(run);
    },
    formatSuccessToast: (label) => `已发送停止指令，正在关闭 ${label} 进程…`,
    errorPrefix: '停止失败',
    catchToast: '停止请求调用失败。',
  });

  const triggerStopCase = createStopTrigger({
    argKey: 'caseId',
    pendingSet: state.pendingCases,
    resolveLabel: (caseId) => {
      const c =
        (state.snapshot?.cases ?? []).find((item) => getCaseId(item) === caseId) ??
        (getCaseId(state.selectedCaseDetail) === caseId ? state.selectedCaseDetail : null);
      return formatCaseLabel(c);
    },
    formatSuccessToast: (label) => `已发送停止指令，正在冻结并收尾 ${label}…`,
    errorPrefix: '停止委托失败',
    catchToast: '停止委托请求调用失败。',
  });

  const triggerOpenScene = createOpenSceneTrigger({
    argKey: 'runId',
    pendingSet: state.pendingRuns,
    targetLabel: '现场',
    catchFallbackLabel: '标识',
  });

  const triggerOpenCaseScene = createOpenSceneTrigger({
    argKey: 'caseId',
    pendingSet: state.pendingCases,
    targetLabel: '工作现场',
    catchFallbackLabel: '路径',
  });

  async function openEvidenceInAuxPane(locator, explicitUri = null) {
    const uri = (explicitUri ? toFileUri(explicitUri) : null) || toFileUri(locator);
    if (!uri) {
      await copyText(locator, `已复制定位：${locator}`);
      return;
    }
    try {
      const res = await app.request(
        { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } },
        AUX_PANE_RESULT_SCHEMA,
      );
      if (res?.isError) {
        await copyText(locator, `侧栏未能打开文件，已复制路径：${locator}`);
      } else if (!state.disposed) {
        state.toast = { text: `已在侧栏打开文件：${locator}`, isError: false };
        render();
      }
    } catch {
      await copyText(locator, `当前视图不支持侧栏打开文件，已复制路径：${locator}`);
    }
  }

  function handleToolResult(result) {
    const sc = result?.structuredContent;
    if (sc?.ok === true && sc.data && Array.isArray(sc.data.runs)) {
      if (state.filterSwitchInFlight) return;
      const isBootstrap = sc.data.bootstrapOnly === true;
      if (isBootstrap) {
        if (state.hasServerTools && state.hasFullList) return;
        applySnapshot(sc.data, null, { isFullReplace: true, markFullList: false });
        if (state.hasServerTools) void refreshList({ forceRender: true });
        return;
      }
      state.refreshSeq += 1;
      applySnapshot(sc.data, state.refreshSeq, { isFullReplace: false, markFullList: true });
      return;
    }
    if (sc?.ok === true && sc.data && getCaseId(sc.data) && Array.isArray(sc.data.posts)) {
      const cid = getCaseId(sc.data);
      if (state.selectedCaseId && cid === state.selectedCaseId && !state.caseDetailInFlight) {
        const curRow = (state.snapshot?.cases ?? []).find((c) => getCaseId(c) === cid) ?? null;
        const curDetail = getCaseId(state.selectedCaseDetail) === cid ? state.selectedCaseDetail : null;
        if (
          !(curRow && compareCaseVersion(sc.data, curRow) < 0) &&
          !(curDetail && compareCaseVersion(sc.data, curDetail) < 0)
        ) {
          state.selectedCaseDetail = { ...sc.data, caseId: cid };
          state.caseDetailError = null;
          render();
        }
      }
      return;
    }
    if (sc?.ok === true && sc.data) {
      const normalized = normalizeRunDetailPayload(sc.data, state.selectedRunId);
      if (normalized && state.selectedRunId && !state.detailInFlight) {
        const curRow =
          (state.snapshot?.runs ?? []).find((r) => getRunId(r) === state.selectedRunId) ?? null;
        const curState = curRow ? resolveWorktreeState(curRow) : null;
        const nextState = resolveWorktreeState(normalized.run);
        if (curState !== null && curState !== 'available' && nextState === 'available') {
          return;
        }
        state.selectedDetail = normalized;
        state.detailError = null;
        render();
      }
      return;
    }
    if (sc?.ok === false && sc.error) {
      state.toast = { text: `错误 [${sc.error.code}]：${sc.error.message}`, isError: true };
      render();
    }
  }

  return {
    closeRunDetail,
    closeCaseDetail,
    toggleRunDetail,
    toggleCaseDetail,
    onFilterChanged,
    toggleThreadFilter,
    clearThreadFilter,
    copyText,
    refreshList,
    loadMore,
    openRunDetail,
    loadArtifactChunk,
    openCaseDetail,
    fetchPostReportChunk,
    togglePostReport,
    triggerStop,
    triggerStopCase,
    triggerOpenScene,
    triggerOpenCaseScene,
    openEvidenceInAuxPane,
    handleToolResult,
  };
}
