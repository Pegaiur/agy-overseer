// v4 Sidecar 核心协调服务：统一挂载 Case 编排器引擎、v4 4 表 Store、工作区引擎、热读 Worker 与回环 peer-ask。
import { projectCompactCase } from '../shared/case.mjs';
import {
  ContractError,
  DEFAULT_WORKTREE_CAPACITY,
  ERROR_CODES,
  OPS,
  WRITE_OPS,
  buildCanonicalIntentForIdempotency,
  canonicalJson,
  extractContractErrorDetails,
  isEphemeralRun,
  parseInput,
  resolveRunIsolation,
  sanitizeEchoRequestId,
  sanitizePublicErrorCode,
  sanitizePublicErrorType,
} from '../shared/contract.mjs';
import { isWithinRootWin, normalizeWinPath } from '../shared/paths.mjs';
import { foldPathForCompare } from '../shared/workspace.mjs';
import {
  buildEffectiveWorkerRegistry,
  projectPublicWorkersCatalog,
} from '../shared/workers.mjs';
import { makeUnknownWorktreeRetentionItem } from '../shared/worktree-retention.mjs';
import { prepareControlReplayIntent } from './case-dispatch.mjs';
import { createWorkspaceEngine } from './projects.mjs';
import { createWorktreeRetentionObserver } from './worktree-retention.mjs';
import {
  createCodexProbeCache,
  createHermesProbeCache,
  createWorkersHotLoader,
  createWorkersStateView,
} from './workers.mjs';

const WRITE_OP_SET = new Set(WRITE_OPS);
const KNOWN_SERVICE_OPS = new Set(OPS);

function sanitizeServiceOp(op) {
  return typeof op === 'string' && KNOWN_SERVICE_OPS.has(op) ? op : 'unknown';
}

function normalizeActorContext(actor) {
  if (actor && typeof actor === 'object' && !Array.isArray(actor)) {
    return {
      ...actor,
      subject: typeof actor.subject === 'string' && actor.subject.trim() ? actor.subject : 'desktop',
      conversationId: typeof actor.conversationId === 'string' ? actor.conversationId : null,
      projectIds: Array.isArray(actor.projectIds) ? actor.projectIds : [],
    };
  }
  return {
    subject: 'desktop',
    conversationId: null,
    projectIds: [],
  };
}

function toFailureResult(err, requestId, op = 'unknown') {
  const effectiveReqId =
    sanitizeEchoRequestId(requestId, op) ?? sanitizeEchoRequestId(err?.details?.requestId, op);
  if (err instanceof ContractError) {
    let next = 'none';
    if (err.details?.next === 'lookup' || err.code === ERROR_CODES.SIDECAR_OFFLINE) {
      next = 'lookup';
    } else if (err.code === ERROR_CODES.STALE_CONTROL || err.code === ERROR_CODES.BUSY) {
      next = 'refresh';
    }
    return {
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        ...(effectiveReqId ? { requestId: effectiveReqId } : {}),
        ...extractContractErrorDetails(err.details),
        next,
      },
    };
  }
  process.stderr.write(
    `[overseer-sidecar] error stage=service_call op=${sanitizeServiceOp(op)} errType=${sanitizePublicErrorType(err?.name)} code=${sanitizePublicErrorCode(err?.code)}\n`,
  );
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Sidecar 执行操作时发生内部错误，请稍后刷新或回查状态。',
      ...(effectiveReqId ? { requestId: effectiveReqId } : {}),
      next: 'lookup',
    },
  };
}

function normalizeReconcileResult(raw, { runId, threadId, turnId }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reconcileRun 未返回合法的结果对象。');
  }
  return {
    runId: typeof raw.runId === 'string' && raw.runId.length > 0 ? raw.runId : runId,
    threadId: typeof raw.threadId === 'string' && raw.threadId.length > 0 ? raw.threadId : threadId,
    turnId: raw.turnId !== undefined ? (raw.turnId ?? null) : (turnId ?? null),
    observedStatus:
      typeof raw.observedStatus === 'string' && raw.observedStatus.length > 0
        ? raw.observedStatus
        : 'unknown',
    hasFinalReply: Boolean(raw.hasFinalReply),
    preview: typeof raw.preview === 'string' ? raw.preview : '',
    replyExcerpt: typeof raw.replyExcerpt === 'string' ? raw.replyExcerpt : null,
    replyTruncated: Boolean(raw.replyTruncated),
    message: typeof raw.message === 'string' ? raw.message : '',
  };
}

function projectRunStatus(run) {
  const exposeThreadId =
    run.adapter === 'codex-gpt' &&
    !run.hidden &&
    !run.blindPending &&
    !isEphemeralRun(run) &&
    typeof run.binding?.threadId === 'string' &&
    run.binding.threadId.trim().length > 0;
  return {
    runId: run.runId ?? run.id,
    caseId: run.caseId,
    segment: run.segment,
    memberId: run.memberId,
    adapter: run.adapter,
    purpose: run.purpose,
    access: run.access,
    status: run.status,
    reason: run.reason ?? null,
    activityText: run.activityText ?? null,
    blindPending: run.blindPending === true,
    hidden: run.hidden === true,
    ...(exposeThreadId ? { threadId: run.binding.threadId.trim() } : {}),
    updatedAt: run.updatedAt,
    endedAt: run.endedAt ?? null,
  };
}

function projectCaseStatus(caseRecord) {
  return {
    caseId: caseRecord.caseId,
    template: caseRecord.template,
    title: caseRecord.title,
    state: caseRecord.state,
    reason: caseRecord.reason,
    revision: caseRecord.revision,
    segment: caseRecord.segment,
    waitId: caseRecord.waitId,
    remainingRuns: caseRecord.remainingRuns,
    currentV: caseRecord.currentV,
    currentQ: caseRecord.currentQ,
    blindReviewPending: caseRecord.blindReviewPending,
    blockingBlind: caseRecord.blockingBlind,
    unresolvedRunIds: caseRecord.unresolvedRunIds,
    activeRunCount: caseRecord.activeRunCount,
    exit: caseRecord.exit,
    updatedAt: caseRecord.updatedAt,
    closedAt: caseRecord.closedAt,
  };
}

/**
 * 创建 v4 Sidecar 服务编排器。
 */
export function createService({
  store,
  caseEngine = null,
  driverRegistry = null,
  adapters = null,
  projects = null,
  workspaceEngine = null,
  worktreeRetention = null,
  openScene,
  instanceId,
  dataDir = null,
  workersState = null,
  codexAvailable = undefined,
  codexProbeIndeterminate = false,
  hermesAvailable = undefined,
  probeCodex = null,
  probeHermes = null,
  codexEnv = null,
  clock = () => Date.now(),
}) {
  const effectiveWorkspaceEngine =
    workspaceEngine ??
    createWorkspaceEngine({
      store,
      legacyRegistry: projects ?? null,
      clock,
    });

  const dynamicWorkersEnabled = typeof dataDir === 'string' && dataDir.trim().length > 0;
  let currentWorkersState = workersState ?? buildEffectiveWorkerRegistry(null, { source: 'default' });
  const workersLoader = dynamicWorkersEnabled
    ? createWorkersHotLoader({
        dataDir,
        initialState: currentWorkersState,
        onStateChange: (nextState) => {
          currentWorkersState = nextState;
        },
      })
    : null;
  const liveWorkersStateView = createWorkersStateView(() => currentWorkersState);

  const dynamicCodexEnabled = Boolean(dynamicWorkersEnabled || typeof probeCodex === 'function');
  const codexProbeCache = dynamicCodexEnabled
    ? createCodexProbeCache({
        env: codexEnv ?? process.env,
        ...(typeof probeCodex === 'function' ? { probeCodex } : {}),
        now: clock,
      })
    : null;
  const hasExplicitCodexAvailability = typeof codexAvailable === 'boolean';
  let lastCodexStatus = Object.freeze({
    codexAvailable: hasExplicitCodexAvailability ? codexAvailable : false,
    codexProbeIndeterminate: hasExplicitCodexAvailability
      ? (codexAvailable === false && codexProbeIndeterminate === true)
      : true,
    codexProbeError: null,
  });
  let codexStatusEpoch = 0;

  const dynamicHermesEnabled = Boolean(dynamicWorkersEnabled || typeof probeHermes === 'function');
  const hermesProbeCache = dynamicHermesEnabled
    ? createHermesProbeCache({
        env: codexEnv ?? process.env,
        ...(typeof probeHermes === 'function' ? { probeHermes } : {}),
        now: clock,
      })
    : null;
  const hasExplicitHermesAvailability = typeof hermesAvailable === 'boolean';
  let lastHermesStatus = Object.freeze({
    hermesAvailable: hasExplicitHermesAvailability ? hermesAvailable : false,
    hermesReason: hasExplicitHermesAvailability
      ? (hermesAvailable ? null : 'executable_not_found')
      : 'not_probed',
    hermesWarnings: Object.freeze(
      hasExplicitHermesAvailability && !hermesAvailable ? ['hermes_not_installed'] : [],
    ),
  });

  function refreshWorkersState() {
    if (workersLoader) return workersLoader.refresh();
    return Promise.resolve(currentWorkersState);
  }

  async function getCodexAvailability() {
    if (!codexProbeCache) return lastCodexStatus;
    const startEpoch = codexStatusEpoch;
    const status = await codexProbeCache.probe();
    if (codexStatusEpoch === startEpoch) {
      lastCodexStatus = status;
    }
    return status;
  }

  function invalidateCodexProbe() {
    if (!codexProbeCache) return;
    codexStatusEpoch += 1;
    lastCodexStatus = Object.freeze({
      codexAvailable: false,
      codexProbeIndeterminate: true,
      codexProbeError: null,
    });
    codexProbeCache.invalidate();
  }

  async function getHermesAvailability() {
    if (!hermesProbeCache) return lastHermesStatus;
    const status = await hermesProbeCache.probe();
    lastHermesStatus = status;
    return status;
  }

  function hasEnabledAdapter(state, adapter) {
    const activeWorkers = Array.isArray(state?.workers) ? state.workers : [];
    return activeWorkers.some((w) => w.adapter === adapter && w.enabled !== false);
  }

  const publicWorkersCatalog = (
    stateOverride = null,
    codexStatusOverride = null,
    hermesStatusOverride = null,
  ) => {
    const state = stateOverride ?? currentWorkersState;
    const codexStatus = codexStatusOverride ?? lastCodexStatus;
    const hermesStatus = hermesStatusOverride ?? lastHermesStatus;
    const base = projectPublicWorkersCatalog(state, {
      codexAvailable: codexStatus.codexAvailable === true,
      hermesAvailable: hermesStatus.hermesAvailable === true,
    });
    const warnings = Array.isArray(state.warnings) ? [...state.warnings] : [];
    if (
      dynamicCodexEnabled &&
      codexStatus.codexAvailable !== true &&
      codexStatus.codexProbeIndeterminate === true &&
      hasEnabledAdapter(state, 'codex-gpt')
    ) {
      warnings.push(
        `Codex 探测未能确认（${codexStatus.codexProbeError || 'PROBE_INDETERMINATE'}），当前暂按不可用处理；请确认本机安装或稍后刷新。`,
      );
    }
    if (
      dynamicHermesEnabled &&
      hermesStatus.hermesAvailable !== true &&
      Array.isArray(hermesStatus.hermesWarnings) &&
      hermesStatus.hermesWarnings.includes('hermes_probe_failed') &&
      hasEnabledAdapter(state, 'hermes-acp')
    ) {
      warnings.push(
        `Hermes CLI 探测失败（${hermesStatus.hermesReason || 'probe_error'}），当前暂按不可用处理；请确认本机安装或稍后刷新。`,
      );
    }
    return warnings.length > 0 ? { ...base, workerWarnings: warnings } : base;
  };

  async function loadPublicWorkersCatalog() {
    const activeWorkersState = await refreshWorkersState();
    const shouldProbeHermes = hasEnabledAdapter(activeWorkersState, 'hermes-acp');
    const [codexStatus, hermesStatus] = await Promise.all([
      getCodexAvailability(),
      shouldProbeHermes ? getHermesAvailability() : lastHermesStatus,
    ]);
    return publicWorkersCatalog(activeWorkersState, codexStatus, hermesStatus);
  }

  const inFlightReconciles = new Map();
  const inFlightStops = new Map(); // requestId -> { canonicalIntent, promise }
  let inFlightCalls = 0;
  let draining = false;
  let disposingCount = 0;

  const retention =
    worktreeRetention ??
    (typeof store?.listWorkspacesForRetention === 'function'
      ? createWorktreeRetentionObserver({
          store,
          hasActiveHandle: (runId) => Boolean(runId && caseEngine?.hasActiveHandle?.(runId)),
          isDraining: () => draining || disposingCount > 0,
          clock,
        })
      : null);

  function projectBoardRunWorktree(run, { workspace = null } = {}) {
    if (!run || run.hidden === true || run.blindPending === true) return run;
    const isExplicitDirect =
      run.isolation === 'direct' ||
      run.input?.isolation === 'direct' ||
      run.binding?.workspace?.effectiveIsolation === 'direct';
    const isWorktree =
      !isExplicitDirect &&
      (run.isolation === 'worktree' ||
        workspace?.kind === 'worktree' ||
        Boolean(run.worktree) ||
        Boolean(run.binding?.worktree));
    if (!isWorktree) return run;
    const obs = retention?.observeWorktree?.({
      runId: run.runId ?? run.id ?? null,
      workspaceId: run.workspaceId ?? workspace?.id ?? null,
    }) ?? null;
    if (!obs) {
      return {
        ...run,
        worktreeState: 'unchecked',
        worktreeRetentionItem: makeUnknownWorktreeRetentionItem('unchecked'),
      };
    }
    return {
      ...run,
      worktreeState: obs.worktreeState,
      worktreeRetentionItem: obs.worktreeRetentionItem ?? null,
    };
  }

  function enrichWorkspacesWithBuffer(workspaces, { includeBuffer = false } = {}) {
    if (!includeBuffer || !retention || typeof retention.getProjectWorktreeBuffer !== 'function') {
      return workspaces;
    }
    return workspaces.map((ws) => {
      const worktreeBuffer =
        ws.repoKey || ws.checkoutRoot || ws.projectId
          ? retention.getProjectWorktreeBuffer({
              repoKey: ws.repoKey ?? null,
              checkoutRoot: ws.checkoutRoot ?? null,
              projectId: ws.projectId ?? null,
            })
          : { state: 'room', capacity: DEFAULT_WORKTREE_CAPACITY, present: 0 };
      return {
        ...ws,
        worktreeBuffer,
      };
    });
  }

  function buildWorkspaceMatchPaths(...sources) {
    const seen = new Set();
    const out = [];
    const add = (raw) => {
      if (typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const folded = foldPathForCompare(trimmed);
      if (seen.has(folded)) return;
      seen.add(folded);
      out.push(trimmed);
    };
    for (const src of sources) {
      if (!src) continue;
      if (typeof src === 'string') add(src);
      else if (Array.isArray(src) || src instanceof Set) for (const item of src) add(item);
      else if (src instanceof Map) for (const item of src.values()) add(item);
    }
    return out;
  }

  async function resolveFilterWorkspacePaths(filter) {
    if (!filter || filter.projectPath !== undefined) {
      if (filter?.projectPath !== undefined) {
        const res = await effectiveWorkspaceEngine.resolveWorkspace({
          projectPath: filter.projectPath,
          requireTarget: false,
          useCache: true,
        });
        return {
          ...filter,
          workspaceMatchPaths: buildWorkspaceMatchPaths(res?.checkoutRoot, res?.cwd, filter.projectPath),
        };
      }
      return filter;
    }
    if (typeof filter.projectId !== 'string' || !filter.projectId.trim()) {
      return filter;
    }
    const targetProjectId = filter.projectId.trim();
    try {
      const resolvedWs = await effectiveWorkspaceEngine.resolveWorkspace({
        projectId: targetProjectId,
        requireTarget: false,
        useCache: true,
      });
      if (resolvedWs?.checkoutRoot) {
        return {
          ...filter,
          workspaceMatchPaths: buildWorkspaceMatchPaths(resolvedWs.checkoutRoot, resolvedWs.cwd),
        };
      }
      return filter;
    } catch (err) {
      if (err instanceof ContractError && err.code === ERROR_CODES.WORKSPACE_AMBIGUOUS) {
        throw err;
      }
      return filter;
    }
  }

  async function resolveWriteWorkspace({ normalized, sessionRoot, lookupReplay }) {
    const hasExplicitTarget =
      normalized.projectPath !== undefined || normalized.projectId !== undefined;

    if (normalized.projectPath !== undefined) {
      // P1-4：显式传入无法解析的 projectPath 时直接返回解析错误，绝不跳过目录比对进入重放
      const probed = await effectiveWorkspaceEngine.probe(normalized.projectPath, { useCache: false });
      if (!probed.ok) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          probed.message || `工作区目录不可用：${String(normalized.projectPath)}`,
        );
      }
      const replay = lookupReplay({
        workspace: probed,
        hasExplicitTarget: true,
      });
      if (replay) return { replay };
      return {
        replay: null,
        resolvedWs: probed,
        project: {
          projectId: '',
          root: probed.checkoutRoot,
          workspace: probed,
          autoAllocate: true,
        },
        hasExplicitTarget: true,
      };
    }

    if (normalized.projectId !== undefined) {
      // P1-4：显式传入无法解析/歧义的 projectId 时直接返回解析错误，绝不带着 workspace: null 跳过目录比对
      const resolvedWs = await effectiveWorkspaceEngine.resolveWorkspace({
        projectId: normalized.projectId,
        requireTarget: true,
        useCache: false,
      });
      const replay = lookupReplay({ workspace: resolvedWs, hasExplicitTarget: true });
      if (replay) return { replay };
      return {
        replay: null,
        resolvedWs,
        project: {
          projectId: resolvedWs.resolvedProjectId || normalized.projectId,
          root: resolvedWs.checkoutRoot,
          workspace: resolvedWs,
        },
        hasExplicitTarget: true,
      };
    }

    const replay = lookupReplay({ workspace: null, hasExplicitTarget: false });
    if (replay) return { replay };
    const resolvedWs = await effectiveWorkspaceEngine.resolveWorkspace({
      sessionRoot,
      requireTarget: true,
      useCache: false,
    });
    return {
      replay: null,
      resolvedWs,
      project: {
        projectId: '',
        root: resolvedWs.checkoutRoot,
        workspace: resolvedWs,
        autoAllocate: true,
      },
      hasExplicitTarget,
    };
  }

  function collectOverlappingActiveCaseProjectIds({ project, excludeCaseId = null }) {
    if (!project?.root || typeof store?.listCases !== 'function') return [];
    let targetRoot;
    try {
      targetRoot = normalizeWinPath(project.root).toLowerCase();
    } catch {
      return [];
    }
    const hitIds = new Set();
    const running = store.listCases({ state: 'running', limit: 50 }).cases || [];
    for (const c of running) {
      const candidateRootRaw = c?.config?.workspace?.checkoutRoot || c?.projectRoot;
      if (!candidateRootRaw) continue;
      if (excludeCaseId && (c.id === excludeCaseId || c.caseId === excludeCaseId)) continue;
      let caseRoot;
      try {
        caseRoot = normalizeWinPath(candidateRootRaw).toLowerCase();
      } catch {
        continue;
      }
      if (isWithinRootWin(targetRoot, caseRoot) || isWithinRootWin(caseRoot, targetRoot)) {
        if (typeof c.projectId === 'string' && c.projectId.trim()) hitIds.add(c.projectId);
      }
    }
    return [...hitIds].sort();
  }

  function getGptDriver() {
    if (driverRegistry && typeof driverRegistry.get === 'function') {
      const drv = driverRegistry.get('codex-gpt');
      if (drv) return drv;
    }
    return adapters?.['codex-gpt'] ?? null;
  }

  return {
    getWorkersState() {
      return liveWorkersStateView;
    },

    getActiveHandleCount() {
      return store.getHealthCounts?.().activeRuns ?? 0;
    },

    getHealthCounts() {
      if (typeof store?.getHealthCounts === 'function') {
        return store.getHealthCounts();
      }
      return { activeRuns: 0, activeCases: 0, waitingCases: 0 };
    },

    probeCodexAvailability: getCodexAvailability,
    probeHermesAvailability: getHermesAvailability,

    getWorktreeRetentionHealth() {
      return retention ? retention.getHealthSummary() : null;
    },

    scheduleInitialWorktreeRetentionScan() {
      return retention ? retention.triggerScan({ reason: 'startup' }) : null;
    },

    disposeWorktreeRetention() {
      retention?.dispose();
    },

    handlePeerAsk(payload) {
      if (!caseEngine || typeof caseEngine.handlePeerAsk !== 'function') {
        return {
          ok: false,
          error: {
            code: 'INLINE_PEER_UNSUPPORTED',
            reason: 'engine_missing',
            message: '当前 Sidecar 未挂载 Case 编排器，无法处理轮内 ask_peer。',
          },
        };
      }
      return caseEngine.handlePeerAsk(payload);
    },

    async call({ actor: rawActor, op, input, sessionRoot = null }) {
      const actor = normalizeActorContext(rawActor);
      const maybeReqId = sanitizeEchoRequestId(
        input && typeof input === 'object' ? input.requestId : undefined,
        op,
      );
      inFlightCalls += 1;
      try {
        if (typeof op !== 'string' || !OPS.includes(op)) {
          throw new ContractError(ERROR_CODES.UNSUPPORTED, `不支持的操作名：${String(op)}`);
        }
        if ((draining || disposingCount > 0) && WRITE_OP_SET.has(op)) {
          throw new ContractError(
            ERROR_CODES.BUSY,
            draining
              ? 'Sidecar 正在排空重载，暂不接收写入操作。'
              : 'Sidecar 正在释放运行句柄，暂不接收写入操作。',
          );
        }

        let normalized = op === 'dispatch'
          ? parseInput(op, input, { deferSlotAdapterValidation: true })
          : parseInput(op, input);

        if (op === 'open_board') {
          const counts = store.getHealthCounts();
          const [rawWorkspaces, workersCatalog] = await Promise.all([
            effectiveWorkspaceEngine.listWorkspaces({
              focusPath: sessionRoot ?? null,
              useCache: true,
            }),
            loadPublicWorkersCatalog(),
          ]);
          const workspaces = enrichWorkspacesWithBuffer(rawWorkspaces, { includeBuffer: true });
          const board = store.listBoard({ scope: 'all', limit: 3 });
          return {
            ok: true,
            data: {
              instanceId,
              asOf: board.asOf,
              workspaces,
              activeCount: counts.activeRuns + counts.activeCases,
              activeRunCount: counts.activeRuns,
              activeCaseCount: counts.activeCases,
              waitingCaseCount: counts.waitingCases,
              runs: board.runs.map((r) => projectBoardRunWorktree(r)),
              cases: board.cases.map(projectCompactCase),
              ...workersCatalog,
              bootstrapOnly: true,
              nextCursor: null,
              blockedBy: board.blockedBy,
            },
          };
        }

        if (op === 'board_list') {
          const resolvedFilter = await resolveFilterWorkspacePaths(normalized);
          const [rawWorkspaces, workersCatalog] = await Promise.all([
            effectiveWorkspaceEngine.listWorkspaces({
              focusPath: sessionRoot ?? null,
              useCache: true,
            }),
            loadPublicWorkersCatalog(),
          ]);
          const workspaces = enrichWorkspacesWithBuffer(rawWorkspaces, { includeBuffer: true });
          const board = store.listBoard({
            scope: resolvedFilter.scope ?? 'all',
            conversationId: actor.conversationId,
            projectId: resolvedFilter.projectId ?? null,
            workspaceMatchPaths: resolvedFilter.workspaceMatchPaths ?? null,
            adapter: resolvedFilter.adapter ?? null,
            threadId: resolvedFilter.threadId ?? null,
            status: resolvedFilter.status ?? null,
            cursor: resolvedFilter.cursor ?? null,
            casesCursor: resolvedFilter.casesCursor ?? null,
            limit: resolvedFilter.limit ?? 30,
          });
          return {
            ok: true,
            data: {
              ...board,
              runs: board.runs.map((r) => projectBoardRunWorktree(r)),
              cases: board.cases.map(projectCompactCase),
              workspaces,
              ...workersCatalog,
            },
          };
        }

        if (op === 'board_detail') {
          const detail = store.getBoardDetail({
            runId: normalized.runId ?? null,
            caseId: normalized.caseId ?? null,
            artifactKind: normalized.artifactKind ?? null,
            offset: normalized.offset ?? 0,
            limit: normalized.limit ?? 24576,
            afterPostId: normalized.afterPostId ?? 0,
            postLimit: normalized.limit ?? 100,
          });
          if (normalized.artifactKind) {
            return { ok: true, data: detail };
          }
          if (normalized.caseId) {
            const wsById = new Map(
              (Array.isArray(detail?.workspaces) ? detail.workspaces : [])
                .filter((w) => w && w.id)
                .map((w) => [w.id, w]),
            );
            return {
              ok: true,
              data: Array.isArray(detail?.runs)
                ? {
                    ...detail,
                    runs: detail.runs.map((r) =>
                      projectBoardRunWorktree(r, { workspace: r?.workspaceId ? wsById.get(r.workspaceId) ?? null : null }),
                    ),
                  }
                : detail,
            };
          }
          let projected = projectBoardRunWorktree(detail, { workspace: detail?.workspace ?? null });
          if (
            projected?.worktreeState === 'unchecked' &&
            projected.hidden !== true &&
            projected.blindPending !== true &&
            typeof retention?.revalidateRun === 'function'
          ) {
            const targetRunId = projected.runId ?? projected.id;
            const recheck = await retention.revalidateRun(targetRunId).catch(() => null);
            if (recheck?.applies && recheck.worktreeState) {
              const refreshedObs = retention.observeWorktree?.({
                runId: targetRunId,
                workspaceId: projected.workspaceId ?? projected.workspace?.id ?? null,
              }) ?? null;
              projected = {
                ...projected,
                worktreeState: recheck.worktreeState,
                worktreeRetentionItem:
                  refreshedObs?.worktreeRetentionItem ??
                  makeUnknownWorktreeRetentionItem(recheck.worktreeState),
              };
            }
          }
          return { ok: true, data: projected };
        }

        if (op === 'query') {
          if (normalized.view === 'list') {
            const resolvedFilter = await resolveFilterWorkspacePaths(normalized);
            const filterArgs = {
              projectId: resolvedFilter.projectId ?? null,
              workspaceMatchPaths: resolvedFilter.workspaceMatchPaths ?? null,
              conversationId: resolvedFilter.conversationId ?? null,
              threadId: resolvedFilter.threadId ?? null,
              status: resolvedFilter.status ?? null,
              adapter: resolvedFilter.adapter ?? null,
            };
            const res = store.listRuns({
              ...filterArgs,
              cursor: resolvedFilter.cursor ?? null,
              limit: resolvedFilter.limit,
              projection: normalized.projection,
            });
            if (normalized.projection === 'compact') {
              return { ok: true, data: res };
            }
            return { ok: true, data: { asOf: clock(), runs: res.runs, nextCursor: res.nextCursor, blockedBy: [] } };
          }
          if (normalized.view === 'detail') {
            const run = store.getRun(normalized.runId);
            if (!run) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `运行记录不存在：${normalized.runId}`);
            }
            const caseRecord = store.getCase(run.caseId);
            const ws = run.workspaceId && caseRecord?.workspaces
              ? caseRecord.workspaces.find((w) => w.id === run.workspaceId) ?? null
              : null;
            const obs = retention?.observeWorktree?.({ runId: run.id, workspaceId: run.workspaceId }) ?? null;
            return {
              ok: true,
              data: {
                ...run,
                projectId: caseRecord?.projectId ?? null,
                projectRoot: caseRecord?.projectRoot ?? null,
                workspace: ws,
                worktreeState: obs?.worktreeState ?? null,
                worktreeRetentionItem: obs?.worktreeRetentionItem ?? (ws?.kind === 'worktree' ? makeUnknownWorktreeRetentionItem('unchecked') : null),
              },
            };
          }
          if (normalized.view === 'status') {
            const run = store.getRun(normalized.runId);
            if (!run) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `运行记录不存在：${normalized.runId}`);
            }
            return { ok: true, data: projectRunStatus(run) };
          }
          if (normalized.view === 'artifact') {
            const data = store.readArtifact({
              runId: normalized.runId ?? null,
              postId: normalized.postId ?? null,
              kind: normalized.kind,
              offset: normalized.offset,
              limit: normalized.limit,
            });
            return { ok: true, data };
          }
          if (normalized.view === 'request') {
            const reqRec = store.getRequest(normalized.requestId);
            if (!reqRec) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到请求记录：${normalized.requestId}`);
            }
            return { ok: true, data: reqRec.receipt };
          }
          if (normalized.view === 'projects') {
            const includeActivity = normalized.includeActivity === true;
            const includeWorkers = normalized.includeWorkers === true;
            const rawWorkspaces = await effectiveWorkspaceEngine.listWorkspaces({
              focusPath: normalized.projectPath ?? sessionRoot ?? null,
              useCache: true,
            });
            const workspaces = enrichWorkspacesWithBuffer(rawWorkspaces, {
              includeBuffer: includeActivity,
            });
            const storeProjects = store.listProjects({ projectPath: normalized.projectPath ?? null }).projects || [];
            const wtStatsByRoot = new Map();
            for (const sp of storeProjects) {
              wtStatsByRoot.set(foldPathForCompare(sp.projectRoot), sp);
            }
            const projectsView = workspaces.map((ws) => {
              const sp = wtStatsByRoot.get(foldPathForCompare(ws.checkoutRoot));
              return {
                projectId: ws.projectId,
                root: ws.checkoutRoot,
                displayName: ws.displayName,
                available: ws.available,
                ...(includeActivity
                  ? {
                      activeRunCount: ws.activeRuns,
                      activeCaseCount: ws.activeCases,
                      waitingCaseCount: ws.waitingCases,
                      worktreeCount: sp?.worktreeCount ?? 0,
                      activeWorktreeCount: sp?.activeWorktreeCount ?? 0,
                      occupiedWorktreeCount: sp?.occupiedWorktreeCount ?? 0,
                      worktreeBuffer: ws.worktreeBuffer ?? {
                        state: 'unknown',
                        capacity: DEFAULT_WORKTREE_CAPACITY,
                        present: null,
                      },
                    }
                  : {}),
              };
            });
            const workersPayload = includeWorkers ? await loadPublicWorkersCatalog() : {};
            if (includeActivity) {
              return { ok: true, data: { asOf: clock(), projects: projectsView, workspaces, ...workersPayload } };
            }
            return { ok: true, data: { projects: projectsView, workspaces, ...workersPayload } };
          }
          if (normalized.view === 'reconcile') {
            const storedRun = store.getRun(normalized.runId);
            if (!storedRun) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `运行记录不存在：${normalized.runId}`);
            }
            if (storedRun.adapter !== 'codex-gpt') {
              throw new ContractError(ERROR_CODES.UNSUPPORTED, '仅支持对 GPT（codex-gpt）运行执行只读线程核实（reconcile）。');
            }
            if (isEphemeralRun(storedRun)) {
              throw new ContractError(ERROR_CODES.UNSUPPORTED, '临时模式（ephemeral）GPT 运行不持久化线程，不支持事后只读核实。');
            }
            const threadId = typeof storedRun.binding?.threadId === 'string' && storedRun.binding.threadId.trim()
              ? storedRun.binding.threadId.trim()
              : null;
            if (!threadId) {
              throw new ContractError(ERROR_CODES.UNSUPPORTED, '该 GPT 运行尚未绑定有效 threadId，无法执行只读线程核实。');
            }
            const turnId =
              (typeof storedRun.binding?.turnId === 'string' && storedRun.binding.turnId.trim()
                ? storedRun.binding.turnId.trim()
                : null) ??
              (typeof storedRun.turnId === 'string' && storedRun.turnId.trim()
                ? storedRun.turnId.trim()
                : null);
            const gptDriver = getGptDriver();
            if (!gptDriver || typeof gptDriver.reconcileRun !== 'function') {
              throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 codex-gpt 驱动未提供 reconcileRun 能力。');
            }
            const caseRecord = store.getCase(storedRun.caseId);
            const project = { projectId: caseRecord?.projectId ?? '', root: caseRecord?.projectRoot ?? '' };
            let task = inFlightReconciles.get(storedRun.id);
            if (!task) {
              task = Promise.resolve()
                .then(() => gptDriver.reconcileRun({ runId: storedRun.id, project, threadId, turnId, timeoutMs: 15_000 }))
                .then(
                  (raw) => {
                    const norm = normalizeReconcileResult(raw, { runId: storedRun.id, threadId, turnId });
                    if (norm.observedStatus === 'unreachable') invalidateCodexProbe();
                    return norm;
                  },
                  (err) => {
                    invalidateCodexProbe();
                    throw err;
                  },
                )
                .finally(() => {
                  if (inFlightReconciles.get(storedRun.id) === task) inFlightReconciles.delete(storedRun.id);
                });
              inFlightReconciles.set(storedRun.id, task);
            }
            return { ok: true, data: await task };
          }
          if (normalized.view === 'case_status') {
            const c = store.getCaseStatus(normalized.caseId);
            if (!c) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `委托记录不存在：${normalized.caseId}`);
            }
            return { ok: true, data: projectCaseStatus(c) };
          }
          if (normalized.view === 'case_detail') {
            const c = store.getCase(normalized.caseId, {
              afterPostId: normalized.afterPostId ?? 0,
              limit: normalized.limit ?? 100,
            });
            if (!c) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `委托记录不存在：${normalized.caseId}`);
            }
            if (normalized.projection === 'compact') {
              return {
                ok: true,
                data: {
                  ...projectCompactCase(c),
                  posts: c.posts.slice(-12),
                  runs: c.runs.map(projectRunStatus),
                  workspaces: c.workspaces,
                },
              };
            }
            return { ok: true, data: c };
          }
          if (normalized.view === 'case_list') {
            const resolvedFilter = await resolveFilterWorkspacePaths(normalized);
            const filterArgs = {
              projectId: resolvedFilter.projectId ?? null,
              workspaceMatchPaths: resolvedFilter.workspaceMatchPaths ?? null,
              state: resolvedFilter.state ?? null,
              template: resolvedFilter.template ?? null,
              conversationId: resolvedFilter.conversationId ?? null,
            };
            const res = store.listCases({
              ...filterArgs,
              cursor: resolvedFilter.cursor ?? null,
              limit: resolvedFilter.limit,
              projection: normalized.projection,
            });
            if (normalized.projection === 'compact') {
              return { ok: true, data: res };
            }
            return { ok: true, data: { asOf: clock(), cases: res.cases, nextCursor: res.nextCursor, blockedBy: [] } };
          }
          throw new ContractError(ERROR_CODES.UNSUPPORTED, `不支持的查询视图：${String(normalized.view)}`);
        }

        if (op === 'dispatch' || (op === 'case' && normalized.action === 'start')) {
          if (!caseEngine || typeof caseEngine.startCase !== 'function') {
            throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Sidecar 未挂载 Case 编排器。');
          }
          const activeWorkersState = await refreshWorkersState();
          const kind = op === 'dispatch' ? 'dispatch' : 'case';
          if (op === 'dispatch') {
            // 幂等重放判定先于新注册表严格校验：还原原控制帖生效驱动，避免热改绑后同参重放误拒或默认 purpose/access 漂移
            const replay = prepareControlReplayIntent({
              store,
              input,
              kind: 'dispatch',
              requestId: normalized.requestId,
              fallbackRegistry: activeWorkersState,
            });
            if (replay) {
              const replayTarget = await resolveWriteWorkspace({
                normalized: replay.replayIntent.normalized,
                sessionRoot,
                lookupReplay: ({ workspace, hasExplicitTarget }) =>
                  store.verifyControlReplayRequest({
                    input,
                    kind: 'dispatch',
                    workspace,
                    hasExplicitTarget,
                    precomputedIntent: replay.replayIntent,
                  }),
              });
              if (replayTarget.replay !== null) {
                return { ok: true, data: replayTarget.replay };
              }
            }
            // 仅对真正的新请求按最新冻结 workers.json 注册表对生效槽位实际 adapter 执行严格参数与 purpose 校验
            normalized = parseInput('dispatch', input, { registry: activeWorkersState });
          }
          const precomputedIntent = buildCanonicalIntentForIdempotency(normalized, {
            kind,
            ...(op === 'dispatch' ? { registry: activeWorkersState } : {}),
          });
          const target = await resolveWriteWorkspace({
            normalized,
            sessionRoot,
            lookupReplay: ({ workspace, hasExplicitTarget }) =>
              store.verifyControlReplayRequest({
                input: normalized,
                kind,
                workspace,
                hasExplicitTarget,
                precomputedIntent,
              }),
          });
          if (target.replay !== null) {
            return { ok: true, data: target.replay };
          }

          const res = await caseEngine.startCase({
            actor,
            input: normalized,
            kind,
            project: target.project,
            workspace: target.resolvedWs,
            hasExplicitTarget: target.hasExplicitTarget,
            precomputedIntent,
            workersState: activeWorkersState,
          });
          let worktreeBufferBefore = null;
          if (!res.replayed && op === 'dispatch' && normalized.isolation === 'worktree' && retention) {
            try {
              const wtQuery = {
                repoKey: target.resolvedWs?.repoKey ?? null,
                checkoutRoot: target.project?.root ?? null,
                projectId: res.case?.projectId ?? (target.project?.projectId || null),
              };
              if (typeof retention.getProjectWorktreeBuffer === 'function') {
                worktreeBufferBefore = retention.getProjectWorktreeBuffer(wtQuery);
              }
              if (
                (!worktreeBufferBefore || worktreeBufferBefore.state === 'unknown') &&
                typeof retention.inspectTargetWorktree === 'function'
              ) {
                const inspected = await retention.inspectTargetWorktree({
                  projectId: wtQuery.projectId,
                  repoKey: wtQuery.repoKey,
                  projectRoot: wtQuery.checkoutRoot,
                }).catch(() => null);
                if (inspected?.worktreeBuffer) {
                  worktreeBufferBefore = inspected.worktreeBuffer;
                }
              }
            } catch {
              worktreeBufferBefore = null;
            }
          }
          retention?.invalidate();
          let receipt = res.receipt;
          if (!res.replayed && op === 'dispatch') {
            const advisories = [];
            if (normalized.isolation !== 'worktree') {
              const overlapIds = collectOverlappingActiveCaseProjectIds({
                project: target.project,
                excludeCaseId: res.case?.id ?? res.receipt?.caseId ?? null,
              });
              if (overlapIds.length > 0) {
                advisories.push({ code: 'active_case_overlap', projectIds: overlapIds });
              }
            } else if (worktreeBufferBefore?.state === 'full') {
              const targetPid = res.case?.projectId ?? (target.project?.projectId || null);
              if (typeof targetPid === 'string' && targetPid.trim()) {
                advisories.push({ code: 'worktree_buffer_full', projectIds: [targetPid.trim()] });
              }
            }
            if (advisories.length > 0) {
              receipt = {
                ...receipt,
                advisories,
              };
            }
          }
          return { ok: true, data: receipt };
        }

        if (op === 'case') {
          if (!caseEngine || typeof caseEngine.controlCase !== 'function') {
            throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Sidecar 未挂载 Case 编排器。');
          }
          await refreshWorkersState();
          const precomputedIntent = buildCanonicalIntentForIdempotency(normalized, { kind: 'case' });
          const res = await caseEngine.controlCase({ actor, input: normalized, precomputedIntent });
          retention?.invalidate();
          return { ok: true, data: res.receipt };
        }

        if (op === 'stop') {
          if (!caseEngine) {
            throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Sidecar 未挂载 Case 编排器。');
          }
          const stopCanonicalIntent = canonicalJson(
            normalized.caseId
              ? {
                  action: 'stop',
                  target: 'case',
                  caseId: normalized.caseId,
                  ...(normalized.expectedRevision !== undefined ? { expectedRevision: normalized.expectedRevision } : {}),
                }
              : {
                  action: 'stop',
                  target: 'run',
                  runId: normalized.runId,
                },
          );
          const inflight = inFlightStops.get(normalized.requestId);
          if (inflight) {
            if (inflight.canonicalIntent !== stopCanonicalIntent) {
              throw new ContractError(
                ERROR_CODES.REQUEST_CONFLICT,
                `requestId=${normalized.requestId} 已被不同停止意图占用，拒绝重放。`,
              );
            }
            return { ok: true, data: await inflight.promise };
          }

          // P1-10：在第一次停止副作用之前原子预占 requestId（校验目标并写 pending 控制帖，阻止并发 dispatch/case 抢号）
          const reservedStop = store.reserveStopControl({ actor, input: normalized });
          if (reservedStop.replayed) {
            return { ok: true, data: reservedStop.receipt };
          }

          const stopTask = (async () => {
            try {
              if (normalized.caseId) {
                const rawData = await caseEngine.stopCase({
                  actor,
                  caseId: normalized.caseId,
                  expectedRevision: normalized.expectedRevision ?? null,
                });
                const receipt = { requestId: normalized.requestId, ...rawData };
                const saved = store.finalizeStopControl({ requestId: normalized.requestId, receipt });
                retention?.invalidate();
                return saved.receipt;
              }
              const runMeta = store.getRun(normalized.runId, { viewer: 'internal_gather' });
              if (!runMeta) {
                throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${normalized.runId}`);
              }
              const rawData = await caseEngine.stopRun({ runId: normalized.runId });
              const receipt = { requestId: normalized.requestId, ...rawData };
              const saved = store.finalizeStopControl({ requestId: normalized.requestId, receipt });
              retention?.invalidate();
              return saved.receipt;
            } catch (err) {
              try {
                store.finalizeStopControl({
                  requestId: normalized.requestId,
                  receipt: {
                    requestId: normalized.requestId,
                    accepted: false,
                    status: 'failed',
                    reason: err instanceof ContractError ? err.code : 'INTERNAL_ERROR',
                    message: err instanceof ContractError ? err.message : '停止执行失败。',
                  },
                });
              } catch {}
              throw err;
            }
          })();

          inFlightStops.set(normalized.requestId, { canonicalIntent: stopCanonicalIntent, promise: stopTask });
          try {
            const data = await stopTask;
            return { ok: true, data };
          } finally {
            if (inFlightStops.get(normalized.requestId)?.promise === stopTask) {
              inFlightStops.delete(normalized.requestId);
            }
          }
        }

        if (op === 'open_scene') {
          if (normalized.caseId) {
            const caseRecord = store.getCase(normalized.caseId);
            if (!caseRecord) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `委托记录不存在：${normalized.caseId}`);
            }
            const project = { projectId: caseRecord.projectId, root: caseRecord.projectRoot };
            const scene = await openScene({ caseRecord, project });
            return { ok: true, data: { caseId: caseRecord.id, scene } };
          }
          const storedRun = store.getRun(normalized.runId);
          if (!storedRun) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `运行记录不存在：${normalized.runId}`);
          }
          const caseRecord = store.getCase(storedRun.caseId);
          const project = { projectId: caseRecord?.projectId ?? '', root: caseRecord?.projectRoot ?? '' };
          const runIsolation = resolveRunIsolation(storedRun);
          let scene;
          if (storedRun.adapter === 'agy-acp' && runIsolation === 'worktree' && retention) {
            const recheck = await retention.revalidateRun(storedRun.id).catch(() => ({
              applies: true,
              worktreeState: 'unverified',
              verifiedWorktreePath: null,
            }));
            if (recheck.applies && recheck.worktreeState === 'available' && recheck.verifiedWorktreePath) {
              scene = await openScene({
                run: { ...storedRun, binding: { ...(storedRun.binding || {}), worktree: recheck.verifiedWorktreePath } },
                project,
              });
            } else {
              scene = {
                kind: 'worktree',
                opened: false,
                label: `${storedRun.runId}（工作树待核实）`.slice(0, 120),
                copyId: storedRun.binding?.worktree || storedRun.id,
                fallback: '工作树现场不可访问或尚未核验，不会回退到项目根目录。',
              };
            }
          } else {
            scene = await openScene({ run: storedRun, project });
          }
          return { ok: true, data: { runId: storedRun.id, scene } };
        }

        throw new ContractError(ERROR_CODES.UNSUPPORTED, `不支持的操作名：${op}`);
      } catch (err) {
        return toFailureResult(err, maybeReqId, op);
      } finally {
        inFlightCalls -= 1;
      }
    },

    async drain({ ifInstanceId }) {
      if (ifInstanceId !== instanceId) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '重载请求的实例标识不匹配。');
      }
      if (draining) {
        throw new ContractError(ERROR_CODES.BUSY, 'Sidecar 已进入排空重载流程，请勿重复请求。');
      }
      if (disposingCount > 0) {
        throw new ContractError(ERROR_CODES.BUSY, 'Sidecar 正在释放运行句柄，暂不可重载。');
      }
      const counts = this.getHealthCounts();
      if (
        inFlightCalls > 0 ||
        inFlightReconciles.size > 0 ||
        Boolean(workersLoader?.isRefreshing?.()) ||
        Boolean(caseEngine?.hasInFlightWork?.()) ||
        Boolean(retention?.getActiveScanPromise?.()) ||
        store.hasActiveRuns?.()
      ) {
        throw new ContractError(ERROR_CODES.BUSY, '存在在途运行、委托推演或后台扫描任务，暂不可重载。');
      }
      draining = true;
      retention?.invalidate();
      return {
        draining: true,
        instanceId,
        waitingCases: counts.waitingCases,
      };
    },

    async disposeAll({ timeoutMs = 10_000 } = {}) {
      disposingCount += 1;
      retention?.invalidate();
      try {
        if (caseEngine && typeof caseEngine.disposeAll === 'function') {
          await caseEngine.disposeAll({ timeoutMs });
        }
      } finally {
        disposingCount -= 1;
      }
    },
  };
}
