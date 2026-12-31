// packages/store/src/writes-case-step-reserve.ts — stepV6RoomTx 内置默认后继 Run 预留构造器

import {
  mapStepLaunchKindToResumeKind,
  type CompiledCasePlan,
  type ProtocolTurnContext,
  type StepLaunchPlan,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import type { ReserveCaseRunsCoreInput, ReserveRunSpec } from './writes-case-reserve.ts';
import {
  hasPriorPersistentHistoryForMemberInCase,
  resolveInitialRunIsolation,
} from './writes-case-isolation.ts';

/** 当调用方未注入 Sidecar 自定义 buildReserveInput 时，按 StepLaunchPlan 构造标准后继预留批次（冻结 rosterRevision 与 workerInstanceId）。 */
export function buildDefaultStepReserveInput(params: {
  readonly db: SqliteDatabaseLike;
  readonly caseId: string;
  readonly segment: number;
  readonly instanceId: string;
  readonly rosterRevision: number;
  readonly plan: CompiledCasePlan;
  readonly stepPlan: StepLaunchPlan;
  readonly directivePostId?: number;
  readonly publishedBroadcastPostId?: number;
}): ReserveCaseRunsCoreInput {
  const { db, caseId, segment, instanceId, rosterRevision, plan, stepPlan } = params;
  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const lastWsRow = db
    .prepare(
      `SELECT workspace_id FROM runs WHERE case_id = ? AND workspace_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    )
    .get(caseId) as { workspace_id: string | null } | undefined;
  const defaultWsId = lastWsRow?.workspace_id ?? null;

  const caseRow = db
    .prepare(`SELECT config_json FROM cases WHERE id = ?`)
    .get(caseId) as { config_json: string } | undefined;
  const caseCfg = parseJsonObject(caseRow?.config_json);
  const caseEphemeral = typeof caseCfg['ephemeral'] === 'boolean' ? caseCfg['ephemeral'] : undefined;
  const caseThreadId =
    typeof caseCfg['threadId'] === 'string' && caseCfg['threadId'].trim().length > 0
      ? caseCfg['threadId'].trim()
      : undefined;
  const codexDefaultEphemeral = caseCfg['codexDefaultEphemeral'] === true;
  const caseIndependentReview = caseCfg['independentReview'] === true;

  const isReuseSolicit =
    stepPlan.launchKind === 'reuse_blind_solicit' && stepPlan.reuseSolicitPostId !== undefined;
  const explicitReviewRetry = isReuseSolicit;
  const needsNewSolicit =
    !isReuseSolicit &&
    (stepPlan.launchKind === 'review' ||
      stepPlan.stage === 'salon_blind' ||
      (stepPlan.stage === 'consult' && stepPlan.launchKind === 'continue'));

  const effectiveBroadcastPostId = params.publishedBroadcastPostId ?? stepPlan.broadcastPostId;
  const runs: ReserveRunSpec[] = stepPlan.targetMembers.map((memberId) => {
    const m = memberById.get(memberId)!;
    const isBorrowed = m.seatKind === 'borrowed';
    const hasPriorPersistentHistory =
      stepPlan.stage === 'salon_blind' && !isReuseSolicit && m.adapter === 'codex-gpt'
        ? hasPriorPersistentHistoryForMemberInCase(db, caseId, m.id)
        : false;
    const runEphemeral = isBorrowed
      ? false
      : m.ephemeralTriState === 'ephemeral'
        ? true
        : m.ephemeralTriState === 'persistent'
          ? false
          : undefined;
    const isolation = resolveInitialRunIsolation({
      adapter: m.adapter,
      template: plan.template,
      stage: stepPlan.stage,
      blindIsolated: stepPlan.blind,
      isBorrowedPersistentWorker: isBorrowed,
      explicitReviewRetry,
      hasPriorPersistentHistory,
      runEphemeral,
      runThreadId: hasPriorPersistentHistory ? null : (m.threadId ?? null),
      caseEphemeral,
      caseThreadId,
      codexDefaultEphemeral,
      caseIndependentReview,
    });
    const effectiveSolicitPostId = stepPlan.reuseSolicitPostId ?? stepPlan.solicitPostId;
    const turnContext: ProtocolTurnContext = {
      stage: stepPlan.stage,
      ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
      ...(stepPlan.round !== undefined ? { round: stepPlan.round } : {}),
      ...(stepPlan.deliveryPostId !== undefined ? { deliveryPostId: stepPlan.deliveryPostId } : {}),
      ...(effectiveSolicitPostId !== undefined ? { solicitPostId: effectiveSolicitPostId } : {}),
      ...(effectiveBroadcastPostId !== undefined ? { broadcastPostId: effectiveBroadcastPostId } : {}),
    };
    return {
      memberId: m.id,
      adapter: m.adapter,
      purpose: stepPlan.stage === 'rework' ? 'rework' : stepPlan.stage === 'review' ? 'review' : m.purpose,
      access: stepPlan.writesWorkspace ? 'write' : 'read',
      workspaceId: defaultWsId,
      workerInstanceId: m.workerInstanceId ?? null,
      sessionKey: stepPlan.blind || isolation.clearSessionKey ? null : (m.sessionKey ?? null),
      pendingThreadId:
        !isolation.clearPendingThreadId &&
        !isolation.forceEphemeralInput &&
        !hasPriorPersistentHistory &&
        m.adapter === 'codex-gpt' &&
        m.threadId
          ? m.threadId
          : null,
      // 凡盲审隔离批次绝不继承席位旧 memoryKey（仅接受外部按 runId 显式提供的隔离键，未提供则置 null）
      memoryKey: stepPlan.blind ? null : (m.memoryKey ?? null),
      inputPayload: {
        rosterRevision,
        stepLaunchKind: stepPlan.launchKind,
        resumeKind: mapStepLaunchKindToResumeKind(stepPlan.launchKind),
        independentBlind: stepPlan.blind,
        ...(m.mode === null ? { mode: null } : {}),
        ...(isBorrowed ? { ephemeral: false } : {}),
        ...(isolation.forceEphemeralInput ? { ephemeral: true } : {}),
        // 仅正式独立盲审保留 Codex 席位声明供内部审计，普通后继续谈绝不将历史初始 threadId 重新解释为本轮显式覆盖
        ...(isolation.isFormalBlind &&
        m.adapter === 'codex-gpt' &&
        m.ephemeralTriState !== 'unspecified'
          ? { ephemeralTriState: m.ephemeralTriState }
          : {}),
        ...(isolation.isFormalBlind && m.adapter === 'codex-gpt' && m.threadId
          ? { threadId: m.threadId }
          : {}),
        ...(explicitReviewRetry ? { explicitReviewRetry: true } : {}),
        ...(params.directivePostId !== undefined ? { directivePostId: params.directivePostId } : {}),
      },
      ...(Object.keys(isolation.initialBinding).length > 0
        ? { initialBinding: isolation.initialBinding }
        : {}),
      turnContext,
    };
  });

  return {
    caseId,
    segment,
    instanceId,
    kind: stepPlan.launchKind === 'rework' ? 'rework' : needsNewSolicit ? 'solicit' : 'resume',
    stage: stepPlan.stage,
    ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
    ...(isReuseSolicit ? { existingTriggerPostId: stepPlan.reuseSolicitPostId } : {}),
    ...(needsNewSolicit
      ? {
          setCurrentQ: true,
          independentReview: stepPlan.blind,
          triggerPost: {
            kind: 'question',
            toMembers: stepPlan.targetMembers,
            payload: {
              kind: 'solicit',
              stage: stepPlan.stage,
              independentReview: stepPlan.blind,
              ...(stepPlan.deliveryPostId !== undefined ? { deliveryPostId: stepPlan.deliveryPostId } : {}),
              ...(stepPlan.cycle !== undefined ? { cycle: stepPlan.cycle } : {}),
              ...(stepPlan.round !== undefined ? { round: stepPlan.round } : {}),
            },
          },
        }
      : !isReuseSolicit
        ? {
            triggerPost: {
              kind: 'note',
              toMembers: stepPlan.targetMembers,
              payload: {
                kind: 'step_turn',
                launchKind: stepPlan.launchKind,
                stage: stepPlan.stage,
                ...(params.directivePostId !== undefined ? { directivePostId: params.directivePostId } : {}),
              },
            },
          }
        : {}),
    runBroadcastPostId: effectiveBroadcastPostId ?? null,
    ...(effectiveBroadcastPostId !== undefined ? { runTurnBroadcastKind: 'gather' as const } : {}),
    runs,
  };
}
