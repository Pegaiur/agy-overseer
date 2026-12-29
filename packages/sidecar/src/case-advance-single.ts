// packages/sidecar/src/case-advance-single.ts — single 模板恢复回合（rework / single / implement）专用结算规划

import {
  buildProtocolExitFact,
  decideReworkSettlement,
  evaluateWriteDelivery,
  parseV6WorkerConfig,
  sanitizeInteractionSummary,
  type ProtocolTurnContext,
  type TerminalRunStatus,
} from '@ovsr/protocol';
import type { AdvancePlanOutcome } from '@ovsr/store';
import type { MultiSettlementPlanContext } from './case-advance-helpers.ts';

interface SingleTxPlanContext {
  readonly caseId: string;
  readonly segment: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly remainingRuns: number;
  readonly deliveryPostId: number | null;
  readonly replyPostId: number | null;
  readonly effectiveStatus: TerminalRunStatus;
}

/** 构造 single 模板经 resume 恢复后的交付与推进规划（严禁误落 salon_turn 仲裁）。 */
export function buildSingleTemplateSettlementPlan(
  ctx: MultiSettlementPlanContext,
  tc: ProtocolTurnContext,
  usedReturnHoldAskPostId: number | undefined,
): {
  readonly reply: null;
  readonly delivery: { readonly payload: Readonly<Record<string, unknown>>; readonly effective?: boolean } | null;
  readonly usedReturnHoldAskPostId?: number;
  readonly planAdvance: (txCtx: SingleTxPlanContext) => AdvancePlanOutcome | null;
} {
  const isRework = tc.stage === 'rework';
  const cycle = tc.cycle ?? (isRework ? 1 : 0);
  const deliveryPayload: Record<string, unknown> = {
    runId: ctx.runDetail.runId,
    stage: tc.stage,
    ...(isRework ? { cycle } : {}),
    status: ctx.effectiveStatus,
    ...(ctx.effectiveReason ? { reason: ctx.effectiveReason } : {}),
    ...(ctx.summary !== undefined ? { summary: ctx.summary } : {}),
    ...(ctx.preview !== undefined ? { preview: ctx.preview } : {}),
    ...(ctx.artifactPath !== null ? { artifactPath: ctx.artifactPath, reportPath: ctx.artifactPath } : {}),
    ...(ctx.reviewBasis ? { reviewBasis: ctx.reviewBasis } : {}),
    ...(ctx.deliveryAssessment ? { deliveryAssessment: ctx.deliveryAssessment } : {}),
    parsedAction: ctx.parsedAction,
  };

  const requestedEffective = ctx.deliveryAssessment ? ctx.deliveryAssessment.effective : true;
  return {
    reply: null,
    delivery:
      ctx.effectiveStatus === 'completed'
        ? { payload: deliveryPayload, effective: requestedEffective }
        : null,
    usedReturnHoldAskPostId,
    planAdvance: (txCtx) => {
      if (isRework) {
        const decision = decideReworkSettlement({
          runId: ctx.runDetail.runId,
          memberId: ctx.runDetail.memberId,
          runStatus: txCtx.effectiveStatus,
          runReason: ctx.effectiveReason,
          parsedAction: ctx.parsedAction,
          reviewBasis: ctx.reviewBasis,
          sameAsPreviousDelivery: ctx.sameAsPreviousDelivery,
          cycle,
          // wait 分支交付按归档处理（effective: false），仅下方有效交付分支写入 anchor.deliveryPostId
          broadcastPostId: tc.broadcastPostId,
        });
        if (decision.kind === 'peer_action') {
          return {
            transitionToWaiting: {
              exitFact: buildProtocolExitFact({
                class: 'needs_ruling',
                reason: 'invalid_action',
                anchor: { stage: 'rework', cycle, sourceRunId: ctx.runDetail.runId },
              }),
            },
          };
        }
        if (decision.kind === 'wait') {
          const act = ctx.parsedAction.ok ? ctx.parsedAction.action : undefined;
          return {
            ...(act?.action === 'ask_human'
              ? {
                  askHumanPost: {
                    fromMember: ctx.runDetail.memberId,
                    sourceRunId: ctx.runDetail.runId,
                    payload: { question: act.question, ...(act.options ? { options: act.options } : {}) },
                  },
                }
              : {}),
            transitionToWaiting: { exitFact: decision.exitFact },
          };
        }
        const reworkAssessment =
          ctx.deliveryAssessment ??
          (ctx.runDetail.access === 'write'
            ? evaluateWriteDelivery({
                access: ctx.runDetail.access,
                runStatus: txCtx.effectiveStatus,
                runReason: ctx.effectiveReason,
                reviewBasis: ctx.reviewBasis,
                interaction: sanitizeInteractionSummary(ctx.runDetail.result?.['interaction']) ?? null,
                hasReport:
                  typeof ctx.summary === 'string' ||
                  typeof ctx.preview === 'string' ||
                  ctx.artifactPath !== null,
                parsedAction: ctx.parsedAction,
                isRework: true,
              })
            : null);
        if (
          ctx.reviewBasis?.kind !== 'frozen' &&
          reworkAssessment?.effective === false &&
          reworkAssessment.reason === 'write_delivery_unverified'
        ) {
          return {
            transitionToWaiting: {
              exitFact: buildProtocolExitFact({
                class: 'needs_ruling',
                reason: 'write_delivery_unverified',
                anchor: { stage: 'rework', cycle, sourceRunId: ctx.runDetail.runId },
              }),
            },
          };
        }
        // single 模板无默认评审团：合法 rework 交付落 waiting / converged / single_completed（锚点 stage=rework），供调用方按需 close 或 resume(review)
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'converged',
              reason: 'single_completed',
              anchor: {
                stage: 'rework',
                cycle,
                sourceRunId: ctx.runDetail.runId,
                ...(txCtx.deliveryPostId ? { deliveryPostId: txCtx.deliveryPostId } : {}),
              },
            }),
          },
        };
      }

      if (txCtx.effectiveStatus !== 'completed') {
        const isCancelled = txCtx.effectiveStatus === 'cancelled';
        const reason =
          isCancelled && ctx.effectiveReason === 'cancelled_before_send'
            ? 'cancelled_before_send'
            : `run_${txCtx.effectiveStatus}`;
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: isCancelled ? 'interrupted' : 'fault',
              reason,
              anchor: { stage: tc.stage, sourceRunId: ctx.runDetail.runId },
            }),
          },
        };
      }

      const p = ctx.parsedAction;
      if (!p.ok) {
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'needs_ruling',
              reason: p.errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action',
              anchor: { stage: tc.stage, sourceRunId: ctx.runDetail.runId },
            }),
          },
        };
      }

      if (p.action?.action === 'ask_human') {
        return {
          askHumanPost: {
            fromMember: ctx.runDetail.memberId,
            sourceRunId: ctx.runDetail.runId,
            payload: {
              question: p.action.question,
              ...(p.action.options ? { options: p.action.options } : {}),
            },
          },
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'needs_ruling',
              reason: 'ask_human',
              anchor: {
                stage: tc.stage,
                sourceRunId: ctx.runDetail.runId,
                askerMemberIds: [ctx.runDetail.memberId],
              },
            }),
          },
        };
      }

      if (p.action?.action === 'ask_peer' || p.action?.action === 'handover') {
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'needs_ruling',
              reason: 'invalid_action',
              anchor: { stage: tc.stage, sourceRunId: ctx.runDetail.runId },
            }),
          },
        };
      }

      const singleAssessment =
        ctx.deliveryAssessment ??
        (ctx.runDetail.access === 'write'
          ? evaluateWriteDelivery({
              access: ctx.runDetail.access,
              runStatus: txCtx.effectiveStatus,
              runReason: ctx.effectiveReason,
              reviewBasis: ctx.reviewBasis,
              interaction: sanitizeInteractionSummary(ctx.runDetail.result?.['interaction']) ?? null,
              hasReport:
                typeof ctx.summary === 'string' ||
                typeof ctx.preview === 'string' ||
                ctx.artifactPath !== null,
              parsedAction: ctx.parsedAction,
              isRework: false,
            })
          : null);
      if (
        singleAssessment?.effective === false &&
        singleAssessment.reason === 'write_delivery_unverified'
      ) {
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'needs_ruling',
              reason: 'write_delivery_unverified',
              anchor: { stage: tc.stage, sourceRunId: ctx.runDetail.runId },
            }),
          },
        };
      }

      const v6Worker = parseV6WorkerConfig(ctx.caseDetail.config['v6']);
      const isStandbyRetention =
        v6Worker !== null
          ? !v6Worker.turnRetireOnClean
          : ctx.plan.retention === 'standby' || ctx.caseDetail.config['retention'] === 'standby';
      if (isStandbyRetention) {
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'converged',
              reason: 'standby_ready',
              anchor: {
                stage: tc.stage,
                sourceRunId: ctx.runDetail.runId,
                ...(txCtx.deliveryPostId ? { deliveryPostId: txCtx.deliveryPostId } : {}),
              },
            }),
          },
        };
      }

      return {
        transitionToClosed: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'single_completed',
            anchor: {
              stage: tc.stage,
              sourceRunId: ctx.runDetail.runId,
              ...(txCtx.deliveryPostId ? { deliveryPostId: txCtx.deliveryPostId } : {}),
            },
          }),
        },
      };
    },
  };
}
