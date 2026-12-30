// packages/sidecar/src/case-launch-context.ts — 已预留 Run 工作区隔离计算与父/子 deadlineAt 单源对齐

import {
  compileRunTurnSpec,
  parseV6WorkerConfig,
  resolveRunResumeKind,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type CompiledTurnSpec,
  type ProtocolTurnContext,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { CODEX_DEFAULT_HARD_TIMEOUT_MS, DEFAULT_ACP_DEADLINE_MS } from '@ovsr/drivers';
import { foldFrozenCwdKey } from '@ovsr/platform';
import type { CaseDetailView, RunDetailView } from '@ovsr/store';
import type { LaunchRunRequest } from './dispatch-parse.ts';
import { resolveStoredRunWorkspaceCoords } from './workspace-coords.ts';

export { DEFAULT_ACP_DEADLINE_MS };

/** 从历史案件建案 control(start) 帖的 canonicalIntent 恢复原始工作区创建模式（兼容旧版带 members 建案）。 */
function extractWorkspaceModeFromStartControlPost(caseDetail: CaseDetailView): string | undefined {
  const startPost = caseDetail.posts.find(
    (p) => p.kind === 'control' && p.payload['action'] === 'start',
  );
  if (!startPost) return undefined;
  const rawIntent = startPost.payload['canonicalIntent'];
  if (typeof rawIntent !== 'string' || rawIntent.length === 0) return undefined;
  try {
    const parsed = JSON.parse(rawIntent) as Record<string, unknown>;
    if (typeof parsed['workspaceMode'] === 'string' && parsed['workspaceMode'].length > 0) {
      return parsed['workspaceMode'];
    }
    const wsObj = parsed['workspace'];
    if (wsObj && typeof wsObj === 'object' && !Array.isArray(wsObj)) {
      const mode = (wsObj as Record<string, unknown>)['mode'];
      if (typeof mode === 'string' && mode.length > 0) return mode;
    }
    if (typeof parsed['isolation'] === 'string' && parsed['isolation'].length > 0) {
      return parsed['isolation'];
    }
  } catch {
    // 忽略损坏历史意图文本
  }
  return undefined;
}

export interface ResolvedStoredRunLaunchWorkspace {
  readonly cwd: string;
  readonly cwdRel: string;
  readonly checkoutKey?: string;
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: LaunchRunRequest['reuseWorktree'];
  readonly expectedLockedCheckout?: LaunchRunRequest['expectedLockedCheckout'];
  readonly isolatedReadOnlyGuard?: LaunchRunRequest['isolatedReadOnlyGuard'];
  readonly isolatedFromAuthorWorktree: boolean;
}

/**
 * 判定只读 Run 是否需要从工作树隔离回源仓检出：
 * - 写成员（access === 'write'）永不隔离；
 * - 本案作者工作树来源（review_loop / 本案 workspaceMode==='worktree' [含单发首轮] / 写席拉起的 ask_reply 或轮内答疑）下的只读 Run 触发隔离；
 * - 用户显式 workspace.mode='reuse' 发起的只读 consult/salon/single（含带 scope 的只读检查）保留原工作树挂载。
 */
export function shouldIsolateReadOnlyFromWorktree(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly firstRunInput?: Readonly<Record<string, unknown>>;
  readonly turnContext: ProtocolTurnContext;
  readonly isInlineChild: boolean;
}): boolean {
  const { caseDetail, runDetail, firstRunInput, turnContext, isInlineChild } = params;
  if (runDetail.workspace?.kind !== 'worktree') return false;
  if (runDetail.access === 'write') return false;

  if (caseDetail.template === 'review_loop') return true;

  const configWsMode =
    typeof caseDetail.config['workspaceMode'] === 'string'
      ? caseDetail.config['workspaceMode']
      : undefined;
  const firstRunWsMode =
    typeof firstRunInput?.['workspaceMode'] === 'string'
      ? (firstRunInput['workspaceMode'] as string)
      : undefined;
  const effectiveWorkspaceMode =
    configWsMode ?? firstRunWsMode ?? extractWorkspaceModeFromStartControlPost(caseDetail);
  if (effectiveWorkspaceMode === 'worktree') return true;

  if ((isInlineChild || turnContext.via === 'ask_reply') && runDetail.input['originAccess'] === 'write') {
    return true;
  }

  return false;
}

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 计算已预留 Run 启动时的工作目录、工作树挂载与期望检出标识（复挂优先消费 t0 冻结物理快照，绝不将可变 Junction 延迟到 t1 重解析）。 */
export function resolveStoredRunLaunchWorkspace(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly plan: CompiledCasePlan;
  readonly firstRunInput?: Readonly<Record<string, unknown>>;
  readonly turnContext: ProtocolTurnContext;
  readonly isInlineChild: boolean;
  readonly worktreeOverride?: WorktreeAttachment;
}): ResolvedStoredRunLaunchWorkspace {
  const { caseDetail, runDetail, plan, firstRunInput, turnContext, isInlineChild, worktreeOverride } = params;
  const ws = runDetail.workspace;
  const lc = ws?.lifecycle ?? {};

  const rawRunFrozen = runDetail.input['expectedLockedCheckout'];
  const runFrozen =
    rawRunFrozen && typeof rawRunFrozen === 'object' && !Array.isArray(rawRunFrozen)
      ? (rawRunFrozen as Readonly<Record<string, unknown>>)
      : null;
  const runFrozenRoot = nonEmptyStr(runFrozen?.['checkoutRoot']);
  const runFrozenKey = nonEmptyStr(runFrozen?.['checkoutKey']);
  const runFrozenSourceRoot = nonEmptyStr(runFrozen?.['sourceCheckoutRoot']);

  const isWsHeldByCase = ws?.ownerCaseId === caseDetail.caseId;
  const lcLockedRoot = isWsHeldByCase ? nonEmptyStr(lc['lockedPhysicalCheckoutRoot']) : undefined;
  const lcLockedKey = isWsHeldByCase ? nonEmptyStr(lc['lockedPhysicalCheckoutKey']) : undefined;
  const hasFrozenSnapshot = Boolean(
    (runFrozenRoot && runFrozenKey) || (lcLockedRoot && lcLockedKey),
  );
  const frozenCheckoutRoot =
    runFrozenRoot && runFrozenKey
      ? runFrozenRoot
      : lcLockedRoot && lcLockedKey
        ? lcLockedRoot
        : undefined;
  const frozenCheckoutKey =
    runFrozenRoot && runFrozenKey
      ? runFrozenKey
      : lcLockedRoot && lcLockedKey
        ? lcLockedKey
        : undefined;

  const isolateReadOnly = shouldIsolateReadOnlyFromWorktree({
    caseDetail,
    runDetail,
    firstRunInput,
    turnContext,
    isInlineChild,
  });

  const { cwd, cwdRel, sourceCheckoutRoot } = resolveStoredRunWorkspaceCoords({
    caseDetail,
    workspace: ws,
    isolateReadOnly,
    frozenSourceCheckoutRoot: runFrozenSourceRoot,
  });
  const effectiveSourceCheckoutRoot = runFrozenSourceRoot ?? sourceCheckoutRoot;

  if (isolateReadOnly && ws) {
    return {
      cwd,
      cwdRel,
      checkoutKey: `git:${foldFrozenCwdKey(effectiveSourceCheckoutRoot)}`,
      worktree: undefined,
      reuseWorktree: undefined,
      expectedLockedCheckout: undefined,
      isolatedReadOnlyGuard: {
        expectedSourceRoot: effectiveSourceCheckoutRoot,
        authorWorktreeRoot: frozenCheckoutRoot ?? ws.checkoutRoot,
        ...(!runFrozenSourceRoot ? { legacyUnfrozen: true as const } : {}),
      },
      isolatedFromAuthorWorktree: true,
    };
  }

  const configWsMode =
    typeof caseDetail.config['workspaceMode'] === 'string'
      ? caseDetail.config['workspaceMode']
      : undefined;
  const firstRunWsMode =
    typeof firstRunInput?.['workspaceMode'] === 'string'
      ? (firstRunInput['workspaceMode'] as string)
      : undefined;
  const effectiveWorkspaceMode =
    configWsMode ?? firstRunWsMode ?? extractWorkspaceModeFromStartControlPost(caseDetail);
  const isExplicitReuse = effectiveWorkspaceMode === 'reuse';
  const isExplicitDirect = effectiveWorkspaceMode === 'direct';

  let reuseWorktree: LaunchRunRequest['reuseWorktree'];
  let expectedLockedCheckout: LaunchRunRequest['expectedLockedCheckout'];
  // 显式 direct 派发即使命中历史已登记 worktree 行，也必须按目标目录自身直接执行，严禁继承其历史宿主 sourceCheckoutRoot
  if (!worktreeOverride && !isExplicitDirect && ws && (ws.kind === 'worktree' || isExplicitReuse)) {
    reuseWorktree = {
      worktreePath: ws.checkoutRoot,
      ...(ws.kind === 'worktree' ? { expectedCheckoutRoot: effectiveSourceCheckoutRoot } : {}),
      cwdRel,
      baselineCommit: ws.baseCommit,
      scope: plan.scope,
    };
    expectedLockedCheckout = {
      checkoutRoot: frozenCheckoutRoot ?? ws.checkoutRoot,
      checkoutKey: frozenCheckoutKey ?? ws.checkoutKey,
      ...(ws.kind === 'worktree' ? { sourceCheckoutRoot: effectiveSourceCheckoutRoot } : {}),
      ...(!hasFrozenSnapshot ? { legacyUnfrozen: true as const } : {}),
    };
  }

  const effectiveCheckoutKey = frozenCheckoutKey ?? ws?.checkoutKey;

  return {
    cwd,
    cwdRel,
    ...(effectiveCheckoutKey ? { checkoutKey: effectiveCheckoutKey } : {}),
    worktree: worktreeOverride,
    reuseWorktree,
    expectedLockedCheckout,
    isolatedFromAuthorWorktree: false,
  };
}

/** 为已预留 Run 编译单源 CompiledTurnSpec（消费关联征询帖盲审事实与 Run 输入）。 */
export function compileStoredRunTurnSpec(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly plan: CompiledCasePlan;
  readonly member: CompiledCaseMember;
  readonly turnContext: ProtocolTurnContext;
  readonly isInlineChild: boolean;
}): CompiledTurnSpec {
  const { caseDetail, runDetail, plan, member, turnContext, isInlineChild } = params;
  const triggerPost = runDetail.triggerPostId
    ? caseDetail.posts.find((p) => p.id === runDetail.triggerPostId)
    : undefined;
  const solicitPost = turnContext.solicitPostId
    ? caseDetail.posts.find((p) => p.id === turnContext.solicitPostId)
    : triggerPost;
  const v6Worker = parseV6WorkerConfig(caseDetail.config['v6']);
  const isV6WorkerPersistent = v6Worker !== null && (v6Worker.keep || runDetail.segment > 1);
  return compileRunTurnSpec({
    plan,
    member,
    memberId: runDetail.memberId,
    access: runDetail.access,
    turnContext,
    purpose: runDetail.purpose,
    isInlineChild,
    resumeKind: resolveRunResumeKind(runDetail.input),
    solicitIndependentReview:
      solicitPost && typeof solicitPost.payload['independentReview'] === 'boolean'
        ? solicitPost.payload['independentReview'] === true
        : undefined,
    runIndependentBlind:
      typeof runDetail.input['independentBlind'] === 'boolean'
        ? (runDetail.input['independentBlind'] as boolean)
        : undefined,
    explicitReviewRetry: runDetail.input['explicitReviewRetry'] === true,
    ...(member.seatKind === 'borrowed' ? { isBorrowedPersistentWorker: true } : {}),
    ...(isV6WorkerPersistent ? { v6Keep: true } : {}),
  });
}

/**
 * 在不修改 peer-inline.ts 的前提下构造轮内 peer-mcp 专用浅拷贝 TurnSpec：
 * 从 allowedAskTargets 过滤掉 seatKind === 'borrowed' 的借入持久顾问席；若过滤后为空则置 inlinePeer: false。
 */
export function buildInlinePeerFilteredTurnSpec(
  plan: CompiledCasePlan,
  turnSpec: CompiledTurnSpec,
): CompiledTurnSpec {
  const targets = turnSpec.allowedActions.allowedAskTargets;
  if (targets.length === 0) return turnSpec;
  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const filtered = targets.filter((id) => memberById.get(id)?.seatKind !== 'borrowed');
  if (filtered.length === targets.length) return turnSpec;
  return {
    ...turnSpec,
    allowedActions: {
      ...turnSpec.allowedActions,
      allowedAskTargets: filtered,
      inlinePeer: turnSpec.allowedActions.inlinePeer && filtered.length > 0,
    },
  };
}

/** 提取已预留 Run 的权威 V6 Worker 实例 ID 与内联槽位号。 */
export function resolveStoredRunV6Identity(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly member: CompiledCaseMember;
  readonly rawMemberObj: Readonly<Record<string, unknown>>;
}): { readonly workerInstanceId?: string; readonly memberSlot?: number; readonly isV6Worker: boolean } {
  const v6Worker = parseV6WorkerConfig(params.caseDetail.config['v6']);
  const execWid =
    typeof params.runDetail.execution['workerInstanceId'] === 'string' &&
    params.runDetail.execution['workerInstanceId'].trim().length > 0
      ? (params.runDetail.execution['workerInstanceId'] as string).trim()
      : undefined;
  const rawWid =
    typeof params.rawMemberObj['workerInstanceId'] === 'string' &&
    params.rawMemberObj['workerInstanceId'].trim().length > 0
      ? (params.rawMemberObj['workerInstanceId'] as string).trim()
      : undefined;
  const workerInstanceId =
    execWid ?? params.member.workerInstanceId ?? rawWid ?? (v6Worker ? params.caseDetail.caseId : undefined);
  const memberSlot =
    params.member.slotIndex ??
    (typeof params.rawMemberObj['slotIndex'] === 'number' &&
    Number.isSafeInteger(params.rawMemberObj['slotIndex']) &&
    (params.rawMemberObj['slotIndex'] as number) >= 1
      ? (params.rawMemberObj['slotIndex'] as number)
      : undefined);
  return {
    ...(workerInstanceId ? { workerInstanceId } : {}),
    ...(memberSlot !== undefined ? { memberSlot } : {}),
    isV6Worker: v6Worker !== null,
  };
}

/** 汇总已预留 Run 的元信息覆盖与 V6 Worker 身份（单轮显式覆盖优先于冻结成员配置，防历史初始 threadId 回流）。 */
export function resolveStoredRunLaunchOverrides(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly member: CompiledCaseMember;
  readonly rawMemberObj: Readonly<Record<string, unknown>>;
  readonly firstRunInput: Readonly<Record<string, unknown>>;
  readonly turnSpec: CompiledTurnSpec;
  readonly isInlineChild: boolean;
}): {
  readonly v6Identity: { readonly workerInstanceId?: string; readonly memberSlot?: number; readonly isV6Worker: boolean };
  readonly ephemeralTriState: LaunchRunRequest['ephemeralTriState'];
  readonly keepSessionDir?: boolean;
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly threadId?: string;
  readonly workerId?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly effectiveBrief: string;
  readonly effectiveMemberSlot?: number;
} {
  const { caseDetail, runDetail, member, rawMemberObj, firstRunInput, turnSpec, isInlineChild } = params;
  const firstInput = caseDetail.template === 'single' ? firstRunInput : {};
  const runOwnStr = (key: string): string | undefined => {
    const v = runDetail.input[key];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
  };
  const optMetaStr = (key: string): string | undefined => {
    const fromRun = runDetail.input[key];
    if (typeof fromRun === 'string' && fromRun.length > 0) return fromRun;
    const fromRaw = rawMemberObj[key];
    if (typeof fromRaw === 'string' && fromRaw.length > 0) return fromRaw;
    const fromFirst = firstInput[key];
    if (typeof fromFirst === 'string' && fromFirst.length > 0) return fromFirst;
    return undefined;
  };
  const optMetaMode = (): string | null | undefined => {
    // 严格三态：run.input > member > rawMemberObj > single firstInput；绝不从旧 execution_json.mode === null 回溯重解为 null
    if (Object.prototype.hasOwnProperty.call(runDetail.input, 'mode')) {
      const fromRun = runDetail.input['mode'];
      if (fromRun === null) return null;
      if (typeof fromRun === 'string' && fromRun.length > 0) return fromRun;
    }
    if (member.mode !== undefined) return member.mode;
    if (Object.prototype.hasOwnProperty.call(rawMemberObj, 'mode')) {
      const fromRaw = rawMemberObj['mode'];
      if (fromRaw === null) return null;
      if (typeof fromRaw === 'string' && fromRaw.length > 0) return fromRaw;
    }
    if (Object.prototype.hasOwnProperty.call(firstInput, 'mode')) {
      const fromFirst = firstInput['mode'];
      if (fromFirst === null) return null;
      if (typeof fromFirst === 'string' && fromFirst.length > 0) return fromFirst;
    }
    return undefined;
  };
  const v6Identity = resolveStoredRunV6Identity({ caseDetail, runDetail, member, rawMemberObj });
  const forceIndependentSession = turnSpec.forceIndependentSession;
  const isEphemeralTurn = turnSpec.sessionLifespan === 'ephemeral' || isInlineChild;

  const cfgSourceRunId =
    typeof caseDetail.config['sourceRunId'] === 'string' && caseDetail.config['sourceRunId'].length > 0
      ? (caseDetail.config['sourceRunId'] as string)
      : undefined;
  const cfgSourceMode =
    caseDetail.config['sourceMode'] === 'changes' || caseDetail.config['sourceMode'] === 'default'
      ? (caseDetail.config['sourceMode'] as 'default' | 'changes')
      : undefined;
  const rawSrcMode = optMetaStr('sourceMode');

  return {
    v6Identity,
    ephemeralTriState:
      turnSpec.sessionLifespan === 'ephemeral'
        ? 'ephemeral'
        : ((optMetaStr('ephemeralTriState') as LaunchRunRequest['ephemeralTriState'] | undefined) ??
            member.ephemeralTriState),
    keepSessionDir: isEphemeralTurn
      ? false
      : typeof rawMemberObj['keepSessionDir'] === 'boolean'
        ? (rawMemberObj['keepSessionDir'] as boolean)
        : typeof firstInput['keepSessionDir'] === 'boolean'
          ? (firstInput['keepSessionDir'] as boolean)
          : undefined,
    sourceRunId: cfgSourceRunId ?? optMetaStr('sourceRunId'),
    sourceMode:
      cfgSourceMode ?? (rawSrcMode === 'changes' || rawSrcMode === 'default' ? rawSrcMode : undefined),
    // V6 Worker 严禁将历史初始 threadId 重新当作本轮显式覆盖
    threadId:
      runOwnStr('threadId') ??
      (caseDetail.template === 'single' && !v6Identity.isV6Worker
        ? optMetaStr('threadId')
        : undefined),
    workerId:
      (typeof runDetail.execution['workerId'] === 'string' && runDetail.execution['workerId'].length > 0
        ? (runDetail.execution['workerId'] as string)
        : undefined) ??
      (typeof rawMemberObj['workerId'] === 'string' && rawMemberObj['workerId'].length > 0
        ? (rawMemberObj['workerId'] as string)
        : undefined) ??
      member.workerId,
    memoryScope:
      (typeof runDetail.input['memoryScope'] === 'string' ? (runDetail.input['memoryScope'] as string) : undefined) ??
      (typeof runDetail.execution['memoryScope'] === 'string'
        ? (runDetail.execution['memoryScope'] as string)
        : undefined) ??
      (typeof rawMemberObj['memoryScope'] === 'string' ? (rawMemberObj['memoryScope'] as string) : undefined) ??
      member.memoryScope,
    hermesHome: optMetaStr('hermesHome') ?? member.hermesHome,
    model: runOwnStr('model') ?? member.model ?? optMetaStr('model'),
    thoughtLevel: runOwnStr('thoughtLevel') ?? member.thoughtLevel ?? optMetaStr('thoughtLevel'),
    mode: optMetaMode(),
    resumeSessionId: forceIndependentSession ? undefined : (member.resumeSessionId ?? optMetaStr('resumeSessionId')),
    sessionId: forceIndependentSession ? undefined : (member.sessionId ?? optMetaStr('sessionId')),
    effectiveBrief:
      v6Identity.isV6Worker && typeof runDetail.input['brief'] === 'string' && runDetail.input['brief'].trim().length > 0
        ? (runDetail.input['brief'] as string)
        : caseDetail.brief,
    effectiveMemberSlot: !isEphemeralTurn ? v6Identity.memberSlot : undefined,
  };
}

/** 单源计算 Run 绝对执行截止时间：轮内子 Run 自动受父 Run deadlineAt 封顶（不受单次问询短 timeoutMs 截断）。 */
export function resolveRunDeadlineAt(params: {
  readonly adapter: string;
  readonly nowMs: number;
  readonly isInlineChild: boolean;
  readonly parentDeadlineAt?: number;
  readonly overrideDeadlineMs?: number;
}): number {
  const defaultMs =
    typeof params.overrideDeadlineMs === 'number' &&
    Number.isFinite(params.overrideDeadlineMs) &&
    params.overrideDeadlineMs > 0
      ? params.overrideDeadlineMs
      : params.adapter === 'codex-gpt'
        ? CODEX_DEFAULT_HARD_TIMEOUT_MS
        : DEFAULT_ACP_DEADLINE_MS;
  const baseDeadline = params.nowMs + defaultMs;
  if (
    params.isInlineChild &&
    typeof params.parentDeadlineAt === 'number' &&
    Number.isFinite(params.parentDeadlineAt)
  ) {
    return Math.min(baseDeadline, params.parentDeadlineAt);
  }
  return baseDeadline;
}
