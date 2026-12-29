// packages/sidecar/src/case-engine-resume.ts — 历史冻结交付回溯与 resume 确认计划预留构造

import type {
  ProtocolTurnContext,
  ResolvedResumePlan,
  TurnStage,
} from '@ovsr/protocol';
import type { FrozenDeliveryRef } from '@ovsr/drivers';
import type {
  ReserveCaseRunsInput,
  ReserveRunSpec,
  StoreHandle,
} from '@ovsr/store';
import { compilePlanFromCaseDetail, extractRunTurnContext } from './case-advance.ts';
import { prepareReservationSessionAndKeys } from './session-wiring.ts';

/** 基于已落盘的权威 turnContext.stage 判断 Run 是否处于真实 rework 阶段（严禁按可自由指定的 member.purpose 误判）。 */
export function isStoredRunInReworkStage(
  store: StoreHandle,
  caseId: string,
  runId: string,
): boolean {
  const runDetail = store.queryRunDetail(runId, 'internal_gather');
  const caseStatus = store.queryCaseStatus(caseId);
  if (!runDetail || !caseStatus) return false;
  return extractRunTurnContext(runDetail, caseStatus.template).stage === 'rework';
}

/** 查找 review_loop 上一次有效冻结交付（用于 rework 对比判定 rework_no_change）。 */
export function findPreviousEffectiveFrozenDelivery(
  store: StoreHandle,
  caseId: string,
  excludeRunId: string,
): FrozenDeliveryRef | null {
  const detail = store.queryCaseDetailAllPosts(caseId, { viewer: 'internal_gather' });
  if (!detail) return null;

  const candidates = detail.posts
    .filter(
      (p) =>
        p.kind === 'delivery' &&
        p.sourceRunId !== excludeRunId &&
        p.payload['effective'] !== false,
    )
    .reverse();

  const preferred =
    detail.currentV > 0 ? candidates.find((p) => p.id === detail.currentV) ?? candidates[0] : candidates[0];
  if (!preferred) return null;

  const basis = preferred.payload['reviewBasis'] as Record<string, unknown> | undefined;
  const filesPath =
    (typeof basis?.['filesPath'] === 'string' ? basis['filesPath'] : undefined) ??
    (typeof preferred.payload['filesPath'] === 'string'
      ? (preferred.payload['filesPath'] as string)
      : undefined);
  const diffPath =
    (typeof basis?.['diffPath'] === 'string' ? basis['diffPath'] : undefined) ??
    (typeof preferred.payload['diffPath'] === 'string'
      ? (preferred.payload['diffPath'] as string)
      : undefined);
  if (!filesPath || !diffPath) return null;
  return {
    runId: preferred.sourceRunId ?? undefined,
    filesPath,
    diffPath,
  };
}

/** 消费 Store 确认的 ResolvedResumePlan 构造单事务后继预留入参（Run 仅存 directivePostId，不拷贝大段正文）。 */
export function buildReserveInputForResumePlan(params: {
  readonly store: StoreHandle;
  readonly instanceId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly plan: ResolvedResumePlan;
  readonly directivePostId?: number;
  readonly worktreesDir?: string;
}): ReserveCaseRunsInput {
  const { store, instanceId, caseId, segment, plan, directivePostId, worktreesDir } = params;
  const caseDetail = store.queryCaseDetailAllPosts(caseId, { viewer: 'internal_gather' })!;
  const compiled = compilePlanFromCaseDetail(caseDetail);
  const memberById = new Map(compiled.members.map((m) => [m.id, m]));

  // 解析默认复用工作区（优先交付工作区，其次 sourceRunId 原写工作区，最后最新非轮内子 Run 工作区）
  let defaultWsId: string | null = caseDetail.workspaces[0]?.id ?? null;
  let resolvedFromSource = false;
  if (plan.deliveryPostId) {
    const dPost = caseDetail.posts.find((p) => p.id === plan.deliveryPostId);
    if (dPost?.sourceRunId) {
      const dRun = store.queryRunDetail(dPost.sourceRunId, 'internal_gather');
      if (dRun?.workspaceId) {
        defaultWsId = dRun.workspaceId;
        resolvedFromSource = true;
      }
    }
  }
  if (!resolvedFromSource && plan.sourceRunId) {
    const sRun = store.queryRunDetail(plan.sourceRunId, 'internal_gather');
    if (sRun?.workspaceId) {
      defaultWsId = sRun.workspaceId;
      resolvedFromSource = true;
    }
  }
  if (!resolvedFromSource && caseDetail.runs.length > 0) {
    for (let i = caseDetail.runs.length - 1; i >= 0; i -= 1) {
      const candidate = store.queryRunDetail(caseDetail.runs[i]!.runId, 'internal_gather');
      if (!candidate || candidate.input['inlinePeerAsk'] === true) continue;
      if (candidate.workspaceId) {
        defaultWsId = candidate.workspaceId;
        break;
      }
    }
  }

  // 收集成员历史非轮内 Run 的 sessionKey/memoryKey 兜底，确保普通 single dispatch 恢复不丢失资源互斥键
  const priorKeysByMember = new Map<string, { readonly sessionKey: string | null; readonly memoryKey: string | null }>();
  for (let i = caseDetail.runs.length - 1; i >= 0; i -= 1) {
    const r = caseDetail.runs[i]!;
    if (priorKeysByMember.has(r.memberId)) continue;
    const rd = store.queryRunDetail(r.runId, 'internal_gather');
    if (!rd || rd.input['inlinePeerAsk'] === true) continue;
    if (rd.sessionKey || rd.memoryKey) {
      priorKeysByMember.set(r.memberId, { sessionKey: rd.sessionKey, memoryKey: rd.memoryKey });
    }
  }

  const isSelfOnly = plan.historyScope === 'self_only';
  const reuseSolicitPostId =
    typeof plan.reuseSolicitPostId === 'number' && plan.reuseSolicitPostId >= 1
      ? plan.reuseSolicitPostId
      : undefined;
  const isReuseSolicit = reuseSolicitPostId !== undefined;
  const isReviewSolicit = !isSelfOnly && (plan.kind === 'review' || isReuseSolicit);
  const isBlindSalonRetry =
    !isSelfOnly &&
    compiled.template === 'salon' &&
    (plan.stage === 'salon_blind' || plan.kind === 'review') &&
    (plan.kind === 'review' || plan.kind === 'retry' || isReuseSolicit);
  // 盲审原 Q 补卷（isReuseSolicit）或显式盲审重试均强制临时隔离（ephemeral）
  const isExplicitBlindRetry = isBlindSalonRetry || isReuseSolicit;
  // 盲咨恢复规划已由 resolveResumePlan 显式映射为 plan.kind === 'review'，普通 continue/answer_human/retry 及 self_only 绝不强建盲审帖
  const isBlindSolicit = isReviewSolicit || isBlindSalonRetry;
  const stage: TurnStage = plan.stage;
  // 非盲 consult 的 continue/answer_human/retry（非 ask_return、非 self_only）需建立新的非盲 solicit 帖并推进 current_q，避免继续指向旧盲审 Q
  const isConsultOpenSolicit =
    !isSelfOnly &&
    compiled.template === 'consult' &&
    stage === 'consult' &&
    !isBlindSolicit &&
    !plan.consumeReturnHoldAskPostId;
  // B3：原 Q1 补缺卷绝不新建 triggerPost，亦不改写 current_q
  const isNewSolicit = !isReuseSolicit && (isBlindSolicit || isConsultOpenSolicit);
  const isNonFormalReviewLoopReadOnly =
    !isSelfOnly &&
    compiled.template === 'review_loop' &&
    !plan.writesWorkspace &&
    plan.kind !== 'review' &&
    !isReuseSolicit;
  const triggerPayload: Record<string, unknown> = isBlindSolicit
    ? {
        kind: 'solicit',
        stage,
        independentReview: true,
        ...(isExplicitBlindRetry ? { explicitReviewRetry: true } : {}),
        ...(plan.deliveryPostId ? { deliveryPostId: plan.deliveryPostId } : {}),
        ...(plan.cycle !== undefined ? { cycle: plan.cycle } : {}),
        ...(plan.round !== undefined ? { round: plan.round } : {}),
      }
    : isConsultOpenSolicit
      ? {
          kind: 'solicit',
          resumeKind: plan.kind,
          stage,
          independentReview: false,
        }
      : {
          kind: 'resume_turn',
          resumeKind: plan.kind,
          stage,
          independentReview: false,
          ...(isSelfOnly ? { historyScope: 'self_only' } : {}),
          ...(plan.cycle !== undefined ? { cycle: plan.cycle } : {}),
          ...(plan.round !== undefined ? { round: plan.round } : {}),
        };

  const runs: ReserveRunSpec[] = plan.targetMembers.map((memberId) => {
    const member = memberById.get(memberId)!;
    const access = plan.writesWorkspace ? ('write' as const) : ('read' as const);
    const purpose = isNonFormalReviewLoopReadOnly
      ? member.purpose
      : stage === 'review'
        ? 'review'
        : stage === 'rework'
          ? 'rework'
          : stage === 'implement'
            ? 'implement'
            : member.purpose;
    const effectiveSolicitPostId = isReuseSolicit
      ? reuseSolicitPostId
      : plan.solicitPostId && !isNewSolicit && !isNonFormalReviewLoopReadOnly
        ? plan.solicitPostId
        : undefined;
    const turnContext: ProtocolTurnContext = {
      stage,
      ...(plan.consumeReturnHoldAskPostId ? { via: 'ask_return' as const } : {}),
      ...(plan.cycle !== undefined ? { cycle: plan.cycle } : {}),
      ...(plan.round !== undefined ? { round: plan.round } : {}),
      ...(plan.deliveryPostId ? { deliveryPostId: plan.deliveryPostId } : {}),
      ...(plan.broadcastPostId ? { broadcastPostId: plan.broadcastPostId } : {}),
      ...(effectiveSolicitPostId !== undefined ? { solicitPostId: effectiveSolicitPostId } : {}),
    };
    const priorKeys = priorKeysByMember.get(member.id);
    const prep = prepareReservationSessionAndKeys({
      store,
      caseDetail,
      plan: compiled,
      member,
      access,
      purpose,
      turnContext,
      independentBlind: isBlindSolicit,
      explicitReviewRetry: isExplicitBlindRetry,
      worktreesDir,
      triggerPostPayload: triggerPayload,
      baseInputPayload: {
        brief: compiled.brief,
        resumeKind: plan.kind,
        ...(isSelfOnly ? { historyScope: 'self_only' } : {}),
        ...(isExplicitBlindRetry ? { explicitReviewRetry: true } : {}),
        ...(directivePostId !== undefined ? { directivePostId } : {}),
        ...(plan.consumeReturnHoldAskPostId ? { askPostId: plan.consumeReturnHoldAskPostId } : {}),
      },
      priorFallbackSessionKey: priorKeys?.sessionKey,
      priorFallbackMemoryKey: priorKeys?.memoryKey,
    });
    return {
      runId: prep.runId,
      memberId: member.id,
      adapter: member.adapter,
      purpose,
      access,
      workspaceId: defaultWsId,
      sessionKey: prep.sessionKey,
      pendingThreadId: prep.pendingThreadId,
      memoryKey: prep.memoryKey,
      inputPayload: prep.inputPayload,
      initialBinding: prep.initialBinding,
      turnContext,
    };
  });

  if (isReuseSolicit) {
    return {
      caseId,
      segment,
      instanceId,
      kind: 'resume',
      stage,
      cycle: plan.cycle,
      existingTriggerPostId: reuseSolicitPostId,
      setCurrentQ: false,
      independentReview: true,
      consumeReturnHoldAskPostId: plan.consumeReturnHoldAskPostId,
      runs,
    };
  }

  const triggerPost: ReserveCaseRunsInput['triggerPost'] = isNewSolicit
    ? {
        kind: 'question',
        toMembers: [...plan.targetMembers],
        payload: triggerPayload,
      }
    : {
        kind: 'note',
        toMembers: [...plan.targetMembers],
        payload: triggerPayload,
      };

  return {
    caseId,
    segment,
    instanceId,
    kind: 'resume',
    stage,
    cycle: plan.cycle,
    triggerPost,
    setCurrentQ: isNewSolicit,
    independentReview: isBlindSolicit,
    consumeReturnHoldAskPostId: plan.consumeReturnHoldAskPostId,
    runs,
  };
}
