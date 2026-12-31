// packages/sidecar/src/case-step-reserve.ts — V6 step launch 后继预留构造器（对接 resolveStepPlan 与 store.stepV6Room）

import {
  mapStepLaunchKindToResumeKind,
  type CompiledCasePlan,
  type ProtocolTurnContext,
  type StepLaunchPlan,
} from '@ovsr/protocol';
import type {
  ReserveRunSpec,
  StepV6RoomInput,
  StoreHandle,
} from '@ovsr/store';
import { prepareReservationSessionAndKeys } from './session-wiring.ts';

export type StepReserveCoreInput = NonNullable<
  ReturnType<NonNullable<StepV6RoomInput['buildReserveInput']>>
>;

/**
 * 消费 Store 事务内确认的 StepLaunchPlan 构造后继预留批次：
 * - 统一经 prepareReservationSessionAndKeys 完成会话复用规划（借入持久席跨房链、内联 slotIndex、Hermes 盲审 run 域 memoryKey）；
 * - 严格透传 rosterRevision 与 workerInstanceId；
 * - 完整覆盖缺卷原 Q 补跑（existingTriggerPostId + setCurrentQ:false）、答复 ask_human、写后直评 current_v、retry/rework 与公开推进。
 */
export function buildReserveInputForV6StepPlan(params: {
  readonly store: StoreHandle;
  readonly instanceId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly rosterRevision: number;
  readonly plan: CompiledCasePlan;
  readonly stepPlan: StepLaunchPlan;
  readonly directivePostId?: number;
  readonly publishedBroadcastPostId?: number;
  readonly worktreesDir?: string;
}): StepReserveCoreInput {
  const {
    store,
    instanceId,
    caseId,
    segment,
    rosterRevision,
    plan,
    stepPlan,
    directivePostId,
    publishedBroadcastPostId,
    worktreesDir,
  } = params;

  const caseDetail = store.queryCaseDetailAllPosts(caseId, { viewer: 'internal_gather' })!;
  const memberById = new Map(plan.members.map((m) => [m.id, m]));

  // 解析默认工作区（优先交付工作区，其次 sourceRunId 工作区，其次最新非轮内子 Run 工作区）
  let defaultWsId: string | null = caseDetail.workspaces[0]?.id ?? null;
  let resolvedFromSource = false;
  if (stepPlan.deliveryPostId) {
    const dPost = caseDetail.posts.find((p) => p.id === stepPlan.deliveryPostId);
    if (dPost?.sourceRunId) {
      const dRun = store.queryRunDetail(dPost.sourceRunId, 'internal_gather');
      if (dRun?.workspaceId) {
        defaultWsId = dRun.workspaceId;
        resolvedFromSource = true;
      }
    }
  }
  if (!resolvedFromSource && stepPlan.sourceRunId) {
    const sRun = store.queryRunDetail(stepPlan.sourceRunId, 'internal_gather');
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

  const isReuseSolicit =
    stepPlan.launchKind === 'reuse_blind_solicit' && stepPlan.reuseSolicitPostId !== undefined;
  const needsNewSolicit =
    !isReuseSolicit &&
    (stepPlan.launchKind === 'review' ||
      stepPlan.stage === 'salon_blind' ||
      (stepPlan.stage === 'consult' && stepPlan.launchKind === 'continue'));
  const effectiveBroadcastPostId = publishedBroadcastPostId ?? stepPlan.broadcastPostId;

  const triggerPayload: Record<string, unknown> = needsNewSolicit
    ? {
        kind: 'solicit',
        stage: stepPlan.stage,
        independentReview: stepPlan.blind,
        ...(stepPlan.deliveryPostId !== undefined ? { deliveryPostId: stepPlan.deliveryPostId } : {}),
        ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
        ...(stepPlan.round !== undefined ? { round: stepPlan.round } : {}),
      }
    : {
        kind: 'step_turn',
        launchKind: stepPlan.launchKind,
        stage: stepPlan.stage,
        independentReview: false,
        ...(directivePostId !== undefined ? { directivePostId } : {}),
        ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
        ...(stepPlan.round !== undefined ? { round: stepPlan.round } : {}),
      };

  const runs: ReserveRunSpec[] = stepPlan.targetMembers.map((memberId) => {
    const member = memberById.get(memberId)!;
    const isBorrowed = member.seatKind === 'borrowed';
    const access = stepPlan.writesWorkspace ? ('write' as const) : ('read' as const);
    const purpose =
      stepPlan.stage === 'rework'
        ? 'rework'
        : stepPlan.stage === 'review'
          ? 'review'
          : stepPlan.stage === 'implement'
            ? 'implement'
            : member.purpose;
    const effectiveSolicitPostId = isReuseSolicit
      ? stepPlan.reuseSolicitPostId
      : !needsNewSolicit
        ? stepPlan.solicitPostId
        : undefined;
    const turnContext: ProtocolTurnContext = {
      stage: stepPlan.stage,
      ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
      ...(stepPlan.round !== undefined ? { round: stepPlan.round } : {}),
      ...(stepPlan.deliveryPostId !== undefined ? { deliveryPostId: stepPlan.deliveryPostId } : {}),
      ...(effectiveSolicitPostId !== undefined ? { solicitPostId: effectiveSolicitPostId } : {}),
      ...(effectiveBroadcastPostId !== undefined ? { broadcastPostId: effectiveBroadcastPostId } : {}),
    };

    const prep = prepareReservationSessionAndKeys({
      store,
      caseDetail,
      plan,
      member,
      access,
      purpose,
      turnContext,
      independentBlind: stepPlan.blind,
      explicitReviewRetry: isReuseSolicit,
      triggerPostPayload: isReuseSolicit
        ? {
            kind: 'solicit',
            stage: stepPlan.stage,
            independentReview: true,
            explicitReviewRetry: true,
            ...(stepPlan.deliveryPostId !== undefined ? { deliveryPostId: stepPlan.deliveryPostId } : {}),
          }
        : triggerPayload,
      worktreesDir,
      baseInputPayload: {
        brief: plan.brief,
        rosterRevision,
        stepLaunchKind: stepPlan.launchKind,
        resumeKind: mapStepLaunchKindToResumeKind(stepPlan.launchKind),
        independentBlind: stepPlan.blind,
        ...(member.mode === null ? { mode: null } : {}),
        ...(isReuseSolicit ? { explicitReviewRetry: true } : {}),
        ...(isBorrowed ? { ephemeral: false } : {}),
        ...(directivePostId !== undefined ? { directivePostId } : {}),
      },
    });

    return {
      runId: prep.runId,
      memberId: member.id,
      adapter: member.adapter,
      purpose,
      access,
      workspaceId: defaultWsId,
      workerInstanceId: prep.workerInstanceId,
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
      stage: stepPlan.stage,
      ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
      existingTriggerPostId: stepPlan.reuseSolicitPostId,
      setCurrentQ: false,
      independentReview: true,
      runs,
    };
  }

  return {
    caseId,
    segment,
    instanceId,
    kind: stepPlan.launchKind === 'rework' ? 'rework' : needsNewSolicit ? 'solicit' : 'resume',
    stage: stepPlan.stage,
    ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
    ...(needsNewSolicit
      ? {
          setCurrentQ: true,
          independentReview: stepPlan.blind,
          triggerPost: {
            kind: 'question',
            toMembers: [...stepPlan.targetMembers],
            payload: triggerPayload,
          },
        }
      : {
          triggerPost: {
            kind: 'note',
            toMembers: [...stepPlan.targetMembers],
            payload: triggerPayload,
          },
        }),
    runBroadcastPostId: effectiveBroadcastPostId ?? null,
    ...(effectiveBroadcastPostId !== undefined ? { runTurnBroadcastKind: 'gather' as const } : {}),
    runs,
  };
}
