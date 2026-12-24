// packages/sidecar/src/service-case-multi.ts — 多模板 case(start/resume/close/release) 与 10 视图 query 路由

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
  isLegacyCompatibleCanonicalIntent,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type CaseTemplate,
  type DriverRegistryPort,
  type RawCaseMemberInput,
  type RawCasePlanInput,
  type ResumeNextAction,
  type StorePort,
  type WorkerExecutionSnapshot,
  type WorkspaceKind,
  type WorkspaceProbeResult,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import type { StartMultiCaseResult, StoreHandle } from '@ovsr/store';
import type { CaseEngine } from './case-engine.ts';
import {
  collectRepoProjectIdAliases,
  normalizeRepoIdentity,
  resolveProjectIdForRepo,
  resolveReuseWorkspaceSourceRoot,
  type WorktreeManager,
} from './dispatch-context.ts';
import { handleFullQueryView } from './service-query.ts';
import {
  computeHermesReservationMemoryKey,
  evaluateInitialCodexEphemeral,
} from './session-wiring.ts';
import {
  WorkersConfigLoader,
  computeAvailableWorkerAlternatives,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
} from './workers.ts';

export { handleFullQueryView } from './service-query.ts';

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
  readonly workersLoader?: WorkersConfigLoader;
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
    workersLoader,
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
  const cwd = resolvedWorkspace.cwd;
  const foldedCwd = foldPathKey(cwd);

  const buildPlanInput = (
    members: readonly RawCaseMemberInput[],
    codexDefaultEphemeralVal: boolean | undefined,
  ): RawCasePlanInput => ({
    template,
    brief: typeof input['brief'] === 'string' ? input['brief'] : '',
    title: asOptStr(input['title']),
    members,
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
    codexDefaultEphemeral: codexDefaultEphemeralVal,
    threadId: asOptStr(input['threadId']),
    actorSubject: asOptStr(input['actorSubject']) ?? asOptStr(actorObj['subject']),
    conversationId: asOptStr(input['conversationId']) ?? asOptStr(actorObj['conversationId']),
  });

  const rawConfigObj =
    input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? (input['config'] as Record<string, unknown>)
      : undefined;
  // 与 compileCasePlan#readConfigOrTop 对齐：config 优先于顶层字段
  const explicitCodexDefEph =
    asOptBool(rawConfigObj?.['codexDefaultEphemeral']) ?? asOptBool(input['codexDefaultEphemeral']);
  const effectiveIndependentReview =
    template === 'review_loop'
      ? true
      : (asOptBool(rawConfigObj?.['independentReview']) ?? asOptBool(input['independentReview']) ?? false);
  const computedCodexDefEph =
    explicitCodexDefEph !== undefined
      ? explicitCodexDefEph
      : shouldPersistCodexDefaultEphemeral({
          template,
          independentReview: effectiveIndependentReview,
          ephemeral: asOptBool(input['ephemeral']),
          threadId: asOptStr(input['threadId']),
        });

  // 先于最新 workers.json 校验、探测与建树检查既有 requestId 控制帖
  const existingReq = store.queryRequest(requestId, 'internal_gather');
  if (existingReq) {
    const storedIntent =
      typeof existingReq.payload['canonicalIntent'] === 'string'
        ? existingReq.payload['canonicalIntent']
        : '';
    const rawStoredCwd =
      typeof existingReq.payload['frozenCwd'] === 'string' ? existingReq.payload['frozenCwd'] : '';
    const storedCwd = rawStoredCwd
      ? foldPathKey(fs.existsSync(rawStoredCwd) ? realpathSafe(rawStoredCwd) : rawStoredCwd)
      : '';
    const origIntentObj =
      existingReq.payload['intent'] && typeof existingReq.payload['intent'] === 'object'
        ? (existingReq.payload['intent'] as Record<string, unknown>)
        : undefined;
    const origMembers = Array.isArray(origIntentObj?.['members'])
      ? (origIntentObj!['members'] as Array<Record<string, unknown>>)
      : undefined;
    const replayMembers: RawCaseMemberInput[] = rawMembers.map((m, idx) => {
      // 显式传了 m.id 时仅按 ID 精确匹配、绝不覆写 m.id 或回退位置匹配；仅当 !m.id 时按位置补齐默认 ID
      const orig = m.id
        ? origMembers?.find((om) => om['id'] === m.id)
        : origMembers?.[idx];
      const origAdapter = typeof orig?.['adapter'] === 'string' ? orig['adapter'] : undefined;
      const origId = !m.id && typeof orig?.['id'] === 'string' ? orig['id'] : m.id;
      const hasRecordedExplicitAdapter =
        orig !== undefined && Object.prototype.hasOwnProperty.call(orig, 'explicitAdapter');
      const recordedExplicitAdapter = hasRecordedExplicitAdapter
        ? (typeof orig!['explicitAdapter'] === 'string' ? orig!['explicitAdapter'] : undefined)
        : undefined;
      const canRestoreAdapter =
        Boolean(origAdapter) &&
        (hasRecordedExplicitAdapter
          ? m.adapter === recordedExplicitAdapter
          : !m.adapter);
      return {
        ...m,
        ...(origId ? { id: origId } : {}),
        ...(canRestoreAdapter ? { adapter: origAdapter } : {}),
      };
    });
    const replayCompiled = compileCasePlan(
      buildPlanInput(replayMembers, computedCodexDefEph),
      { defaultProtocolVersion: 1 },
    );
    if (
      existingReq.action === 'start' &&
      storedCwd === foldedCwd &&
      isLegacyCompatibleCanonicalIntent(storedIntent, replayCompiled.canonicalIntent)
    ) {
      const r = existingReq.receipt;
      return {
        accepted: true,
        requestId,
        caseId: String(r['caseId'] ?? existingReq.caseId),
        template: (r['template'] as CaseTemplate) ?? replayCompiled.template,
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

  // 单次 start 按需热读并固定同一 workers.json 快照，解析全部成员槽位并冻结执行快照
  const loader = workersLoader ?? new WorkersConfigLoader();
  const loadedWorkers = await loader.loadHot();
  const executionSnapshotsByMember: Record<string, Readonly<Record<string, unknown>>> = {};
  const rawWsSource = rawConfigObj?.['workspace'] !== undefined ? rawConfigObj['workspace'] : input['workspace'];
  const rawWsObj =
    rawWsSource && typeof rawWsSource === 'object' && !Array.isArray(rawWsSource)
      ? (rawWsSource as Record<string, unknown>)
      : null;
  const reuseWsEarly =
    rawWsObj?.['mode'] === 'reuse' && typeof rawWsObj['workspaceId'] === 'string'
      ? store.queryWorkspace(rawWsObj['workspaceId'])
      : null;
  const effectiveImgsEarly =
    rawConfigObj && Object.prototype.hasOwnProperty.call(rawConfigObj, 'imagePaths') && rawConfigObj['imagePaths'] !== undefined
      ? asOptStrArr(rawConfigObj['imagePaths'])
      : asOptStrArr(input['imagePaths']);
  const hasImgsEarly = Boolean(effectiveImgsEarly?.length);
  const effectiveIsoEarly = asOptStr(rawConfigObj?.['isolation']) ?? asOptStr(input['isolation']);
  const needsWtEarly =
    rawWsObj?.['mode'] === 'worktree' ||
    effectiveIsoEarly === 'worktree' ||
    (rawWsObj?.['mode'] === 'reuse' && reuseWsEarly?.kind === 'worktree');

  const probeCache = new Map<
    string,
    Awaited<ReturnType<NonNullable<DriverRegistryPort['probe']>>> | undefined
  >();
  const resolvedMembers: RawCaseMemberInput[] = [];
  const intentMembers: RawCaseMemberInput[] = [];
  const explicitAdapterByMember: Record<string, string | null> = {};
  for (let i = 0; i < rawMembers.length; i += 1) {
    const m = rawMembers[i]!;
    const memberId = m.id ?? `m${i + 1}`;
    explicitAdapterByMember[memberId] = m.adapter ?? null;
    const slotSelector = m.workerId ?? m.profile;
    if (slotSelector && isWorkerSlotSelector(slotSelector)) {
      const resolved = await resolveWorkerAndBuildSnapshot({
        loaded: loadedWorkers,
        workerId: slotSelector,
        drivers,
        probeCache,
        overrides: {
          ...(m.model ? { model: m.model } : {}),
          ...(m.thoughtLevel ? { thoughtLevel: m.thoughtLevel } : {}),
          ...(m.memoryScope !== undefined ? { memoryScope: m.memoryScope as WorkerExecutionSnapshot['memoryScope'] } : {}),
          // inlinePeer 取预设开启与成员未禁用的交集：成员仅允许进一步关闭，严禁覆盖预设关闭的 inlinePeer:false
          ...(m.inlinePeer === false ? { inlinePeer: false } : {}),
        },
        requiredCapabilities: {
          ...(hasImgsEarly ? { supportsImages: true } : {}),
          ...(needsWtEarly ? { supportsWorktree: true } : {}),
          ...(m.resumeSessionId || m.sessionId ? { resumeSession: true } : {}),
        },
      });
      const effectiveInlinePeer = resolved.slot.inlinePeer && m.inlinePeer !== false;
      executionSnapshotsByMember[memberId] = {
        ...(resolved.executionSnapshot as unknown as Record<string, unknown>),
        inlinePeer: effectiveInlinePeer,
      };
      intentMembers.push({
        ...m,
        id: memberId,
        adapter: resolved.slot.adapter,
      });
      resolvedMembers.push({
        ...m,
        id: memberId,
        adapter: resolved.slot.adapter,
        ...(m.model === undefined && resolved.slot.model ? { model: resolved.slot.model } : {}),
        ...(m.thoughtLevel === undefined && resolved.slot.effort
          ? { thoughtLevel: resolved.slot.effort }
          : {}),
        ...(m.mode === undefined && resolved.slot.mode ? { mode: resolved.slot.mode } : {}),
        ...(m.memoryScope === undefined && resolved.slot.memoryScope !== null
          ? { memoryScope: resolved.slot.memoryScope }
          : {}),
        inlinePeer: effectiveInlinePeer,
      });
    } else {
      intentMembers.push(m);
      resolvedMembers.push(m);
    }
  }

  const planInput = buildPlanInput(resolvedMembers, computedCodexDefEph);
  const compiled = compileCasePlan(planInput, { defaultProtocolVersion: 1 });
  // 规范意图仅纳入调用方显式入参 + 生效 adapter，绝不混入可变槽位默认值，确保同号幂等重放稳定命中
  const canonicalIntentOnly = compileCasePlan(
    buildPlanInput(intentMembers, computedCodexDefEph),
    { defaultProtocolVersion: 1 },
  ).canonicalIntent;

  const singleMemberEph =
    compiled.template === 'single' && compiled.members[0]
      ? compiled.members[0].ephemeralTriState === 'ephemeral'
        ? true
        : compiled.members[0].ephemeralTriState === 'persistent'
          ? false
          : undefined
      : undefined;
  validateExternalCodexEphemeralInput({
    template: compiled.template,
    ...(compiled.template === 'single' && compiled.members[0]
      ? { adapter: compiled.members[0].adapter }
      : { memberAdapters: compiled.members.map((m) => m.adapter) }),
    ephemeral: planInput.ephemeral ?? singleMemberEph,
    threadId:
      planInput.threadId ??
      (compiled.template === 'single' ? compiled.members[0]?.threadId : undefined),
  });

  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const reuseWs =
    compiled.workspaceMode === 'reuse' && compiled.workspaceId
      ? store.queryWorkspace(compiled.workspaceId)
      : null;

  // 校验所有未由槽位预检过的成员驱动已注册并执行 probe + 能力交集预检
  const hasImages = Boolean(compiled.imagePaths && compiled.imagePaths.length > 0);
  const needsWorktreeCap =
    compiled.workspaceMode === 'worktree' ||
    (compiled.workspaceMode === 'reuse' && reuseWs?.kind === 'worktree');
  for (const m of compiled.members) {
    if (executionSnapshotsByMember[m.id]) continue;
    if (!drivers.hasAdapter(m.adapter)) {
      const alternatives = await computeAvailableWorkerAlternatives(
        loadedWorkers.config,
        m.workerId,
        drivers,
      );
      throw new ContractError(ERROR_CODES.DRIVER_UNAVAILABLE, `成员 ${m.id} 驱动 ${m.adapter} 不可用。`, {
        reason: 'driver_unavailable',
        details: { adapter: m.adapter, memberId: m.id, ...(alternatives.length > 0 ? { alternatives } : {}) },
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
        const alternatives = await computeAvailableWorkerAlternatives(
          loadedWorkers.config,
          m.workerId,
          drivers,
        );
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
                ...(alternatives.length > 0 ? { alternatives } : {}),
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
              ...(alternatives.length > 0 ? { alternatives } : {}),
            },
          },
        );
      }
    } else if (probeResult && !probeResult.available) {
      const alternatives = await computeAvailableWorkerAlternatives(
        loadedWorkers.config,
        m.workerId,
        drivers,
      );
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `成员 ${m.id} 驱动 ${m.adapter} 实时探测不可用：${probeResult.reason ?? 'driver_unavailable'}`,
        {
          reason: probeResult.reason ?? 'driver_unavailable',
          details: {
            adapter: m.adapter,
            memberId: m.id,
            warnings: probeResult.warnings,
            ...(alternatives.length > 0 ? { alternatives } : {}),
          },
        },
      );
    }
  }

  // 计算初始成员 Codex 临时策略与 Hermes 零磁盘 memoryKey（独立盲审强制 run 域）
  const initialStage =
    compiled.template === 'single'
      ? 'single'
      : compiled.template === 'consult'
        ? 'consult'
        : compiled.template === 'review_loop'
          ? 'implement'
          : compiled.startMode === 'blind_parallel'
            ? 'salon_blind'
            : 'salon_turn';
  const initialBlind =
    initialStage === 'salon_blind' ||
    (initialStage === 'consult' && compiled.independentReview);
  const caseId = `case-${crypto.randomUUID()}`;
  const runIdsByMember: Record<string, string> = {};
  for (const m of compiled.members) {
    runIdsByMember[m.id] = `run-${crypto.randomUUID()}`;
  }
  const effectiveEphemeralByMember: Record<string, boolean> = {};
  for (const m of compiled.members) {
    const memberEph =
      m.ephemeralTriState === 'ephemeral'
        ? true
        : m.ephemeralTriState === 'persistent'
          ? false
          : undefined;
    effectiveEphemeralByMember[m.id] = evaluateInitialCodexEphemeral({
      adapter: m.adapter,
      template: compiled.template,
      stage: initialStage,
      independentReview: initialBlind,
      memberEphemeral: memberEph,
      memberThreadId: m.threadId,
      caseEphemeral: planInput.ephemeral,
      caseThreadId: compiled.threadId,
      codexDefaultEphemeral: compiled.codexDefaultEphemeral,
    });
  }
  const buildMemoryKeysByMember = (checkoutKey: string, projectId: string): Record<string, string | null> => {
    const map: Record<string, string | null> = {};
    for (const m of compiled.members) {
      if (m.adapter !== 'hermes-acp') continue;
      const hm = computeHermesReservationMemoryKey({
        runId: runIdsByMember[m.id]!,
        adapter: m.adapter,
        caseId,
        memberId: m.id,
        workerId: m.workerId,
        checkoutKey,
        projectId,
        cwd,
        independentBlind: initialBlind,
        explicitMemoryKey: initialBlind ? null : m.memoryKey,
        memberMemoryScope: m.memoryScope,
        presetMemoryScope:
          typeof executionSnapshotsByMember[m.id]?.['memoryScope'] === 'string'
            ? (executionSnapshotsByMember[m.id]!['memoryScope'] as string)
            : null,
      });
      map[m.id] = hm.memoryKey;
    }
    return map;
  };

  const controlIntentMeta = {
    members: compiled.members.map((m) => ({
      id: m.id,
      adapter: m.adapter,
      explicitAdapter: explicitAdapterByMember[m.id] ?? null,
      workerId: m.workerId,
      ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
    })),
  };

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
    const sourceRoot = resolveReuseWorkspaceSourceRoot({ store, workspace: ws });
    const wsProjectId = resolveProjectIdForRepo({
      store,
      repoKey: ws.repoKey,
      projectRoot: sourceRoot,
    });
    const allowedProjectIds = collectRepoProjectIdAliases({
      store,
      repoKey: ws.repoKey,
      projectRoot: sourceRoot,
    });
    if (
      resolvedWorkspace.explicitProjectId &&
      !allowedProjectIds.has(resolvedWorkspace.explicitProjectId)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `reuse 工作区 ${ws.id} 归属项目 ${wsProjectId}，与显式 projectId=${resolvedWorkspace.explicitProjectId} 不一致。`,
        { reason: 'source_checkout_mismatch' },
      );
    }
    let effectiveCwdRel =
      ws.kind === 'worktree' && typeof ws.lifecycle['cwdRel'] === 'string' && ws.lifecycle['cwdRel'].length > 0
        ? (ws.lifecycle['cwdRel'] as string)
        : '.';
    let effectiveCwd =
      ws.kind === 'worktree' &&
      typeof ws.lifecycle['worktreeCwd'] === 'string' &&
      ws.lifecycle['worktreeCwd'].length > 0
        ? (ws.lifecycle['worktreeCwd'] as string)
        : ws.checkoutRoot;
    if (resolvedWorkspace.hasCallerPath) {
      const callerProbe = await probeWorkspaceFn(cwd);
      const callerRoot = foldPathKey(callerProbe.checkoutRoot);
      const allowedRoots = new Set([foldPathKey(ws.checkoutRoot), foldPathKey(sourceRoot)]);
      if (
        normalizeRepoIdentity(callerProbe.repoKey) !== normalizeRepoIdentity(ws.repoKey) ||
        !allowedRoots.has(callerRoot)
      ) {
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
    }

    assertNotDraining();
    return engine.startMultiMemberCase({
      caseId,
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
      canonicalIntentOverride: canonicalIntentOnly,
      controlIntentMeta,
      runIdsByMember,
      executionSnapshotsByMember,
      memoryKeysByMember: buildMemoryKeysByMember(ws.checkoutKey, wsProjectId),
      effectiveEphemeralByMember,
      actorSubject: planInput.actorSubject,
      conversationId: planInput.conversationId,
    });
  }

  const probed = await probeWorkspaceFn(cwd);
  assertNotDraining();
  const projectId = resolveProjectIdForRepo({
    store,
    repoKey: probed.repoKey,
    projectRoot: probed.checkoutRoot,
    explicitProjectId: resolvedWorkspace.explicitProjectId,
  });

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
          caseId,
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
          canonicalIntentOverride: canonicalIntentOnly,
          controlIntentMeta,
          runIdsByMember,
          executionSnapshotsByMember,
          memoryKeysByMember: buildMemoryKeysByMember(createdWt.checkoutKey, projectId),
          effectiveEphemeralByMember,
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
    caseId,
    requestId,
    instanceId: engine.instanceId,
    projectId,
    projectRoot: probed.checkoutRoot,
    frozenCwd: foldedCwd,
    workspace: probed,
    workspaceKind: 'direct',
    planInput,
    compiledPlan: compiled,
    canonicalIntentOverride: canonicalIntentOnly,
    controlIntentMeta,
    runIdsByMember,
    executionSnapshotsByMember,
    memoryKeysByMember: buildMemoryKeysByMember(probed.checkoutKey, projectId),
    effectiveEphemeralByMember,
    actorSubject: planInput.actorSubject,
    conversationId: planInput.conversationId,
  });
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
