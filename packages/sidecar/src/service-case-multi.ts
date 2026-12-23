// packages/sidecar/src/service-case-multi.ts — 多模板 case(start/resume/close/release) 与 10 视图 query 路由

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
  isLegacyCompatibleCanonicalIntent,
  type CaseState,
  type CaseTemplate,
  type DriverRegistryPort,
  type RawCaseMemberInput,
  type RawCasePlanInput,
  type ResumeNextAction,
  type RunStatus,
  type StorePort,
  type WorkspaceKind,
  type WorkspaceProbeResult,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { foldPathKey } from '@ovsr/platform';
import type { StartMultiCaseResult, StoreHandle } from '@ovsr/store';
import type { CaseEngine } from './case-engine.ts';
import { deriveProjectId, type WorktreeManager } from './dispatch-context.ts';

function asOptStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptNum(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function asOptBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptStrArr(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/** 处理 consult / review_loop / salon 多成员模板 start（支持 direct / worktree / reuse）。 */
export async function handleMultiTemplateCaseStart(params: {
  readonly input: Record<string, unknown>;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly resolvedWorkspace: {
    readonly cwd: string;
    readonly explicitProjectId?: string;
    readonly hasCallerPath: boolean;
  };
  readonly store: StorePort;
  readonly engine: CaseEngine;
  readonly drivers: DriverRegistryPort;
  readonly worktreeManager?: WorktreeManager;
  readonly probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly assertNotDraining: () => void;
}): Promise<StartMultiCaseResult> {
  const {
    input,
    actor,
    resolvedWorkspace,
    store,
    engine,
    drivers,
    worktreeManager,
    probeWorkspaceFn,
    assertNotDraining,
  } = params;

  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const template = (asOptStr(input['template']) ?? 'single') as CaseTemplate;
  const actorObj = (actor ?? {}) as Record<string, unknown>;
  const rawMembers = Array.isArray(input['members'])
    ? (input['members'] as readonly RawCaseMemberInput[])
    : [];

  const planInput: RawCasePlanInput = {
    template,
    brief: typeof input['brief'] === 'string' ? input['brief'] : '',
    title: asOptStr(input['title']),
    members: rawMembers,
    config:
      input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
        ? (input['config'] as Record<string, unknown>)
        : undefined,
    protocolVersion:
      input['protocolVersion'] === null
        ? null
        : asOptNum(input['protocolVersion']),
    maxRuns: asOptNum(input['maxRuns']),
    maxReworks: asOptNum(input['maxReworks']),
    startMode: asOptStr(input['startMode']) as RawCasePlanInput['startMode'],
    independentReview: asOptBool(input['independentReview']),
    peerMode: asOptStr(input['peerMode']) as RawCasePlanInput['peerMode'],
    salonEnd: asOptStr(input['salonEnd']) as RawCasePlanInput['salonEnd'],
    maxRounds: input['maxRounds'] === null ? null : asOptNum(input['maxRounds']),
    workspace:
      input['workspace'] && typeof input['workspace'] === 'object' && !Array.isArray(input['workspace'])
        ? (input['workspace'] as RawCasePlanInput['workspace'])
        : undefined,
    isolation: asOptStr(input['isolation']) as 'direct' | 'worktree' | undefined,
    scope: asOptStrArr(input['scope']),
    entryPaths: asOptStrArr(input['entryPaths']),
    imagePaths: asOptStrArr(input['imagePaths']),
    sourceRunId: asOptStr(input['sourceRunId']),
    sourceMode: asOptStr(input['sourceMode']) as 'default' | 'changes' | undefined,
    ephemeral: asOptBool(input['ephemeral']),
    codexDefaultEphemeral: asOptBool(input['codexDefaultEphemeral']),
    threadId: asOptStr(input['threadId']),
    actorSubject: asOptStr(input['actorSubject']) ?? asOptStr(actorObj['subject']),
    conversationId: asOptStr(input['conversationId']) ?? asOptStr(actorObj['conversationId']),
  };

  const compiled = compileCasePlan(planInput, { defaultProtocolVersion: 1 });
  const cwd = resolvedWorkspace.cwd;
  const foldedCwd = foldPathKey(cwd);

  // 先查幂等控制帖，同意图同 cwd 直接重放原回执
  const existingReq = store.queryRequest(requestId, 'internal_gather');
  if (existingReq) {
    const storedIntent =
      typeof existingReq.payload['canonicalIntent'] === 'string'
        ? existingReq.payload['canonicalIntent']
        : '';
    const storedCwd =
      typeof existingReq.payload['frozenCwd'] === 'string'
        ? foldPathKey(existingReq.payload['frozenCwd'])
        : '';
    if (
      existingReq.action === 'start' &&
      storedCwd === foldedCwd &&
      isLegacyCompatibleCanonicalIntent(storedIntent, compiled.canonicalIntent)
    ) {
      const r = existingReq.receipt;
      return {
        accepted: true,
        requestId,
        caseId: String(r['caseId'] ?? existingReq.caseId),
        template: (r['template'] as CaseTemplate) ?? compiled.template,
        revision: Number(r['revision'] ?? 1),
        segment: Number(r['segment'] ?? 1),
        waitId: String(r['waitId'] ?? `${existingReq.caseId}.s1`),
        ...(typeof r['runId'] === 'string' ? { runId: r['runId'] } : {}),
        runIds: Array.isArray(r['runIds']) ? (r['runIds'] as string[]) : [],
        solicitPostId: typeof r['solicitPostId'] === 'number' ? r['solicitPostId'] : null,
        replayed: true,
      };
    }
    throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但意图不一致。`, {
      reason: 'idempotency_mismatch',
    });
  }

  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const reuseWs =
    compiled.workspaceMode === 'reuse' && compiled.workspaceId
      ? store.queryWorkspace(compiled.workspaceId)
      : null;

  // 校验所有成员驱动已注册，并执行实时 probe + 能力交集预检（避免缺失 CLI 或能力不符先建树/入账再异步失败）
  const hasImages = Boolean(compiled.imagePaths && compiled.imagePaths.length > 0);
  const needsWorktreeCap =
    compiled.workspaceMode === 'worktree' ||
    (compiled.workspaceMode === 'reuse' && reuseWs?.kind === 'worktree');
  const probeCache = new Map<string, Awaited<ReturnType<NonNullable<DriverRegistryPort['probe']>>>>();
  for (const m of compiled.members) {
    if (!drivers.hasAdapter(m.adapter)) {
      throw new ContractError(ERROR_CODES.DRIVER_UNAVAILABLE, `成员 ${m.id} 驱动 ${m.adapter} 不可用。`, {
        reason: 'driver_unavailable',
        details: { adapter: m.adapter, memberId: m.id },
      });
    }
    let probeResult = probeCache.get(m.adapter);
    if (!probeCache.has(m.adapter) && drivers.probe) {
      probeResult = await drivers.probe(m.adapter);
      probeCache.set(m.adapter, probeResult);
    }
    const needsResumeCap = Boolean(m.resumeSessionId || m.sessionId);
    if (drivers.resolveEffectiveCapabilities) {
      const required = {
        ...(hasImages ? { supportsImages: true } : {}),
        ...(needsWorktreeCap ? { supportsWorktree: true } : {}),
        ...(needsResumeCap ? { resumeSession: true } : {}),
      };
      const eff = drivers.resolveEffectiveCapabilities(m.adapter, {
        ...(probeResult ? { probeResult } : {}),
        ...(Object.keys(required).length > 0 ? { required } : {}),
      });
      if (!eff.ok) {
        if (eff.reason === 'driver_unavailable') {
          throw new ContractError(
            ERROR_CODES.DRIVER_UNAVAILABLE,
            `成员 ${m.id} 驱动 ${m.adapter} 实时探测不可用：${probeResult?.reason ?? eff.unsatisfied.join(', ')}`,
            {
              reason: probeResult?.reason ?? 'driver_unavailable',
              details: {
                adapter: m.adapter,
                memberId: m.id,
                unsatisfied: eff.unsatisfied,
                warnings: eff.warnings,
                ...(eff.candidates ? { candidates: eff.candidates } : {}),
              },
            },
          );
        }
        throw new ContractError(
          ERROR_CODES.UNSUPPORTED,
          `成员 ${m.id} 驱动 ${m.adapter} 不满足能力要求：${eff.unsatisfied.join(', ')}`,
          {
            reason: eff.reason ?? 'capability_unsupported',
            details: {
              adapter: m.adapter,
              memberId: m.id,
              unsatisfied: eff.unsatisfied,
              warnings: eff.warnings,
              ...(eff.candidates ? { candidates: eff.candidates } : {}),
            },
          },
        );
      }
    } else if (probeResult && !probeResult.available) {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `成员 ${m.id} 驱动 ${m.adapter} 实时探测不可用：${probeResult.reason ?? 'driver_unavailable'}`,
        {
          reason: probeResult.reason ?? 'driver_unavailable',
          details: { adapter: m.adapter, memberId: m.id, warnings: probeResult.warnings },
        },
      );
    }
  }

  // 若指定了 sourceRunId，启动前严格校验来源存在且未受盲审屏蔽（Fail-Closed）
  if (compiled.sourceRunId) {
    const fullStore = store as Partial<StoreHandle>;
    const srcRun = fullStore.queryRunDetailView
      ? fullStore.queryRunDetailView(compiled.sourceRunId, 'external')
      : store.queryRunDetail(compiled.sourceRunId);
    if (!srcRun) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到指定的 sourceRunId：${compiled.sourceRunId}`,
        { reason: 'source_run_not_found', details: { sourceRunId: compiled.sourceRunId } },
      );
    }
    if (srcRun.hidden || srcRun.blindPending) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `来源运行 ${compiled.sourceRunId} 处于未公开盲审保护期，禁止引用。`,
        { reason: 'blind_review_pending', details: { sourceRunId: compiled.sourceRunId } },
      );
    }
  }

  if (compiled.workspaceMode === 'reuse') {
    const ws = compiled.workspaceId ? store.queryWorkspace(compiled.workspaceId) : null;
    if (!ws) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到待重挂的工作区：${String(compiled.workspaceId)}`, {
        reason: 'workspace_not_found',
      });
    }
    const sourceRoot =
      typeof ws.lifecycle['sourceCheckoutRoot'] === 'string' && ws.lifecycle['sourceCheckoutRoot'].length > 0
        ? ws.lifecycle['sourceCheckoutRoot']
        : ws.checkoutRoot;
    const wsProjectId = deriveProjectId(ws.repoKey);
    if (resolvedWorkspace.explicitProjectId && resolvedWorkspace.explicitProjectId !== wsProjectId) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `reuse 工作区 ${ws.id} 归属项目 ${wsProjectId}，与显式 projectId=${resolvedWorkspace.explicitProjectId} 不一致。`,
        { reason: 'source_checkout_mismatch' },
      );
    }
    let effectiveCwd = ws.checkoutRoot;
    let effectiveCwdRel =
      ws.kind === 'worktree' && typeof ws.lifecycle['cwdRel'] === 'string' && ws.lifecycle['cwdRel'].length > 0
        ? (ws.lifecycle['cwdRel'] as string)
        : '.';
    if (resolvedWorkspace.hasCallerPath) {
      const callerProbe = await probeWorkspaceFn(cwd);
      const callerRoot = foldPathKey(callerProbe.checkoutRoot);
      const allowedRoots = new Set([foldPathKey(ws.checkoutRoot), foldPathKey(sourceRoot)]);
      if (callerProbe.repoKey !== ws.repoKey || !allowedRoots.has(callerRoot)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `reuse 工作区 ${ws.id} 与调用方路径 ${cwd} 不属于同一仓库检出。`,
          { reason: 'source_checkout_mismatch' },
        );
      }
      if (ws.kind === 'direct') {
        effectiveCwd = callerProbe.cwd;
        effectiveCwdRel = callerProbe.cwdRel;
      }
    } else if (
      ws.kind === 'worktree' &&
      typeof ws.lifecycle['worktreeCwd'] === 'string' &&
      ws.lifecycle['worktreeCwd'].length > 0
    ) {
      effectiveCwd = ws.lifecycle['worktreeCwd'] as string;
    }

    assertNotDraining();
    return engine.startMultiMemberCase({
      requestId,
      instanceId: engine.instanceId,
      projectId: wsProjectId,
      projectRoot: sourceRoot,
      frozenCwd: foldedCwd,
      workspace: {
        cwd: effectiveCwd,
        checkoutRoot: ws.checkoutRoot,
        checkoutKey: ws.checkoutKey,
        repoKey: ws.repoKey,
        cwdRel: effectiveCwdRel,
        gitState: 'git',
      },
      workspaceKind: (ws.kind === 'worktree' ? 'worktree' : 'direct') as WorkspaceKind,
      baseCommit: ws.baseCommit,
      planInput,
      compiledPlan: compiled,
      actorSubject: planInput.actorSubject,
      conversationId: planInput.conversationId,
    });
  }

  const probed = await probeWorkspaceFn(cwd);
  assertNotDraining();
  const projectId = resolvedWorkspace.explicitProjectId ?? deriveProjectId(probed.repoKey);

  if (compiled.workspaceMode === 'worktree') {
    if (!worktreeManager) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, 'Sidecar 未配置 WorktreeManager，无法创建工作树。', {
        reason: 'worktree_manager_unavailable',
      });
    }
    const createdWt = await worktreeManager.createWorktree({
      repoCwd: cwd,
      scope: compiled.scope,
    });
    const cleanup = async () => {
      await worktreeManager
        .removeWorktree({ repoCwd: cwd, worktreePath: createdWt.worktreePath, force: true })
        .catch(() => {});
    };
    try {
      assertNotDraining();
      const wtAttach: WorktreeAttachment = {
        ...createdWt,
        sourceCheckoutRoot: probed.checkoutRoot,
      };
      const started = engine.startMultiMemberCase(
        {
          requestId,
          instanceId: engine.instanceId,
          projectId,
          projectRoot: probed.checkoutRoot,
          frozenCwd: foldedCwd,
          workspace: {
            cwd: createdWt.worktreeCwd,
            checkoutRoot: createdWt.checkoutRoot,
            checkoutKey: createdWt.checkoutKey,
            repoKey: createdWt.repoKey,
            cwdRel: createdWt.cwdRel,
            gitState: 'git',
          },
          workspaceKind: 'worktree',
          baseCommit: createdWt.baseline.commitRef,
          workspaceLifecycleExtra: {
            worktreePath: createdWt.worktreePath,
            worktreeCwd: createdWt.worktreeCwd,
            cwdRel: createdWt.cwdRel,
            sourceCheckoutRoot: probed.checkoutRoot,
            ...(compiled.scope ? { scope: [...compiled.scope] } : {}),
          },
          planInput,
          compiledPlan: compiled,
          actorSubject: planInput.actorSubject,
          conversationId: planInput.conversationId,
        },
        wtAttach,
      );
      if (started.replayed) await cleanup();
      return started;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  return engine.startMultiMemberCase({
    requestId,
    instanceId: engine.instanceId,
    projectId,
    projectRoot: probed.checkoutRoot,
    frozenCwd: foldedCwd,
    workspace: probed,
    workspaceKind: 'direct',
    planInput,
    compiledPlan: compiled,
    actorSubject: planInput.actorSubject,
    conversationId: planInput.conversationId,
  });
}

/** 统一处理全部 10 个 overseer_query 视图（全出口经单一盲审过滤器输出）。 */
export function handleFullQueryView(params: {
  readonly input: Record<string, unknown>;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
}): unknown {
  const { input, store, drivers } = params;
  const fullStore = store as Partial<StoreHandle>;
  const view = asOptStr(input['view']) ?? 'projects';

  switch (view) {
    case 'request': {
      const requestId = asOptStr(input['requestId']);
      if (!requestId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(request) 必须指定 requestId。');
      }
      const found = fullStore.queryRequestView
        ? fullStore.queryRequestView(requestId, 'external')
        : store.queryRequest(requestId, 'external');
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到请求记录：${requestId}`, {
          reason: 'request_not_found',
          details: { requestId },
        });
      }
      return found;
    }

    case 'status': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(status) 必须指定 runId。');
      }
      const found = fullStore.queryRunStatusView
        ? fullStore.queryRunStatusView(runId, 'external')
        : store.queryRunStatus(runId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`, {
          reason: 'run_not_found',
        });
      }
      return found;
    }

    case 'detail': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(detail) 必须指定 runId。');
      }
      const found = fullStore.queryRunDetailView
        ? fullStore.queryRunDetailView(runId, 'external')
        : store.queryRunDetail(runId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`, {
          reason: 'run_not_found',
        });
      }
      return found;
    }

    case 'case_status': {
      const caseId = asOptStr(input['caseId']);
      if (!caseId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(case_status) 必须指定 caseId。');
      }
      const found = fullStore.queryCaseStatusView
        ? fullStore.queryCaseStatusView(caseId)
        : store.queryCaseStatus(caseId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`, {
          reason: 'case_not_found',
        });
      }
      return found;
    }

    case 'case_detail': {
      const caseId = asOptStr(input['caseId']);
      if (!caseId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(case_detail) 必须指定 caseId。');
      }
      const detailMode = asOptStr(input['detail']) as 'compact' | 'full' | undefined;
      const found = fullStore.queryCaseDetailView
        ? fullStore.queryCaseDetailView(caseId, {
            afterPostId: asOptNum(input['afterPostId']),
            limit: asOptNum(input['limit']),
            detail: detailMode,
            viewer: 'external',
          })
        : store.queryCaseDetail(caseId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`, {
          reason: 'case_not_found',
        });
      }
      return found;
    }

    case 'list': {
      if (fullStore.queryListRunsView) {
        return fullStore.queryListRunsView({
          projectId: asOptStr(input['projectId']),
          conversationId: asOptStr(input['conversationId']),
          adapter: asOptStr(input['adapter']),
          status: asOptStr(input['status']) as RunStatus | undefined,
          threadId: asOptStr(input['threadId']),
          detail: asOptStr(input['detail']) as 'compact' | 'full' | undefined,
          limit: asOptNum(input['limit']),
          cursor: asOptStr(input['cursor']),
          viewer: 'external',
        });
      }
      return store.listRuns({
        caseId: asOptStr(input['caseId']),
        status: asOptStr(input['status']) as RunStatus | undefined,
        limit: asOptNum(input['limit']),
        cursor: asOptStr(input['cursor']),
      });
    }

    case 'case_list': {
      if (fullStore.queryCaseListView) {
        return fullStore.queryCaseListView({
          projectId: asOptStr(input['projectId']),
          conversationId: asOptStr(input['conversationId']),
          state: asOptStr(input['state']) as CaseState | undefined,
          template: asOptStr(input['template']) as CaseTemplate | undefined,
          detail: asOptStr(input['detail']) as 'compact' | 'full' | undefined,
          limit: asOptNum(input['limit']),
          cursor: asOptStr(input['cursor']),
        });
      }
      return store.listCases({
        projectId: asOptStr(input['projectId']),
        state: asOptStr(input['state']) as CaseState | undefined,
        limit: asOptNum(input['limit']),
        cursor: asOptStr(input['cursor']),
      });
    }

    case 'artifact': {
      if (!fullStore.queryArtifactView) {
        throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持 artifact 视图。');
      }
      return fullStore.queryArtifactView({
        runId: asOptStr(input['runId']),
        postId: asOptNum(input['postId']),
        kind: (asOptStr(input['kind']) as 'report' | 'diff' | undefined) ?? 'report',
        offset: asOptNum(input['offset']),
        limit: asOptNum(input['limit']),
        viewer: 'external',
      });
    }

    case 'projects': {
      if (fullStore.queryProjectsView) {
        const includeWorkers = asOptBool(input['includeWorkers']) === true;
        const workersSnapshot = includeWorkers
          ? {
              workersRevision: 0,
              workersSource: 'default',
              workersStatus: 'ok',
              driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
              workers: [],
              driversAvailable: ['agy-acp', 'codex-gpt', 'hermes-acp'].filter((id) =>
                drivers.hasAdapter(id),
              ),
            }
          : undefined;
        return fullStore.queryProjectsView({
          includeActivity: asOptBool(input['includeActivity']),
          includeWorkers,
          workersSnapshot,
        });
      }
      const projects = store.listProjects();
      return { projects, workspaces: [] };
    }

    case 'reconcile': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(reconcile) 必须指定 runId。');
      }
      if (!fullStore.queryReconcileTarget) {
        throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持 reconcile 视图。');
      }
      const target = fullStore.queryReconcileTarget(runId, 'external');
      return {
        runId: target.runId,
        threadId: target.threadId,
        turnId: target.turnId,
        observedStatus: target.status,
        hasFinalReply: target.status === 'completed',
        preview: null,
        replyExcerpt: null,
        replyTruncated: false,
        message: 'codex-gpt 实时外部对账将在 Wave 4 接入驱动后启用，当前返回账本已确认观测状态。',
      };
    }

    default:
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `不支持的 query view=${view}。`, {
        reason: 'unsupported_query_view',
        details: { view },
      });
  }
}

export function parseResumeCaseInput(input: Record<string, unknown>): {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision: number;
  readonly next?: ResumeNextAction;
  readonly message?: string;
  readonly extraRuns?: number;
  readonly targetMembers?: readonly string[];
} {
  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const caseId = asOptStr(input['caseId']);
  if (!caseId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case resume 必须指定 caseId。');
  }
  const expectedRevision = asOptNum(input['expectedRevision']);
  if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case resume 必须提供 expectedRevision >= 1。');
  }
  return {
    requestId,
    caseId,
    expectedRevision,
    next: asOptStr(input['next']) as ResumeNextAction | undefined,
    message: typeof input['message'] === 'string' ? input['message'] : undefined,
    extraRuns: asOptNum(input['extraRuns']),
    targetMembers: asOptStrArr(input['targetMembers']),
  };
}
