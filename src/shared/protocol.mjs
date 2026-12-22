// 多 Worker 纯状态协议薄门面（barrel）：零 node:*、零 process.env、零上层导入、零工具名。
// 拆分自原 1,920L 单体，按单向无环子域重导出：protocol-plan -> protocol-boundary -> protocol-decisions。
export {
  EXIT_CONVERGED_REASONS,
  EXIT_FAULT_REASONS,
  EXIT_INTERRUPTED_REASONS,
  PROTOCOL_VERSION,
  REVIEW_BASIS_KINDS,
  REVIEW_OUTCOMES,
  SUGGESTED_ACTIONS,
  TURN_CONTEXT_VIAS,
  canMemberConsumeCaseThreadId,
  compileCasePlan,
  inferExitClass,
  inferStageForExit,
  inheritTurnContext,
  mapActionErrorCodeToReason,
  normalizeTurnContext,
  resolveCaseThreadOwnerFirstTurnMap,
} from './protocol-plan.mjs';

export {
  createExitFact,
  createReviewBasis,
  normalizeReviewBasis,
  projectExitEnvelope,
  projectLegacyExitEnvelope,
  sanitizeBlockingBlind,
  sanitizeCompactExit,
  sanitizeSafeRunIdList,
} from './protocol-boundary.mjs';

export {
  computeRequiredReworkRuns,
  evaluateReviewGather,
  evaluateReworkSettlement,
  isValidGatherBroadcastForDelivery,
  resolveResumePlan,
} from './protocol-decisions.mjs';
