// packages/store/src/writes-case-isolation.ts — 盲审与临时会话入库初始隔离态单源纯计算辅助

import {
  CODEX_ADAPTER_ID,
  isEphemeralRun,
  resolveCodexEphemeralPolicy,
  type CaseTemplate,
  type CodexEphemeralPolicyResult,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export interface ResolveInitialRunIsolationInput {
  readonly adapter: string;
  readonly template: CaseTemplate;
  readonly stage: string;
  readonly via?: string | null;
  readonly blindIsolated: boolean;
  readonly isBorrowedPersistentWorker?: boolean;
  readonly explicitReviewRetry?: boolean;
  readonly hasPriorPersistentHistory?: boolean;
  readonly runEphemeral?: boolean | null;
  readonly runThreadId?: string | null;
  readonly caseEphemeral?: boolean | null;
  readonly caseThreadId?: string | null;
  readonly codexDefaultEphemeral?: boolean | null;
  readonly caseIndependentReview?: boolean;
  readonly v6Keep?: boolean;
}

export interface InitialRunIsolationResult {
  readonly isFormalBlind: boolean;
  readonly codexPolicy: CodexEphemeralPolicyResult;
  /** 仅 Codex 临时轮固化 input.ephemeral = true；非 Codex 恒为 false。 */
  readonly forceEphemeralInput: boolean;
  readonly clearSessionKey: boolean;
  readonly clearPendingThreadId: boolean;
  readonly initialBinding: Record<string, unknown>;
}

/**
 * 统一计算建房/建案/默认后继预留入库（starting）的隔离态：
 * - Codex 正式独立盲审（review / 盲 consult）：input.ephemeral=true、pendingThreadId=null、sessionKey=null、
 *   binding={ sessionMode:'ephemeral', ephemeralReason, isolatedBlind:true }（保留内部 input.threadId 供审计）；
 * - Codex 非盲临时轮（codexDefaultEphemeral / 显式 ephemeral:true）：input.ephemeral=true、pendingThreadId=null、
 *   binding={ sessionMode:'ephemeral', ephemeralReason }（不写 isolatedBlind）；
 * - 非 Codex 正式独立盲审（agy-acp / hermes-acp 等）：sessionKey=null、
 *   binding={ ...(adapter==='agy-acp' ? { sessionMode:'ephemeral' } : {}), isolatedBlind:true }，不写 input.ephemeral=true；
 * - 公开续谈、借入持久席非盲回合与 salon_blind 正常首轮维持持久语义。
 */
export function resolveInitialRunIsolation(
  input: ResolveInitialRunIsolationInput,
): InitialRunIsolationResult {
  const isFormalBlind =
    input.blindIsolated && (input.stage === 'review' || input.stage === 'consult');
  const codexPolicy = resolveCodexEphemeralPolicy({
    adapter: input.adapter,
    template: input.template,
    stage: input.stage,
    via: input.via ?? undefined,
    independentReview: isFormalBlind ? true : input.blindIsolated,
    explicitReviewRetry: input.explicitReviewRetry === true,
    hasPriorPersistentHistory: input.hasPriorPersistentHistory === true,
    ...(input.isBorrowedPersistentWorker ? { isBorrowedPersistentWorker: true } : {}),
    runInput: {
      ephemeral: input.runEphemeral,
      threadId: input.runThreadId,
      explicitReviewRetry: input.explicitReviewRetry === true,
    },
    caseConfig: {
      ephemeral: input.caseEphemeral,
      threadId: input.caseThreadId,
      codexDefaultEphemeral: input.codexDefaultEphemeral,
      independentReview: input.caseIndependentReview,
      ...(input.v6Keep ? { v6Keep: true } : {}),
    },
  });

  if (codexPolicy.isCodex) {
    if (codexPolicy.ephemeral) {
      return {
        isFormalBlind,
        codexPolicy,
        forceEphemeralInput: true,
        clearSessionKey:
          isFormalBlind ||
          codexPolicy.forcedIsolated ||
          (codexPolicy.isBlindSeed && codexPolicy.ephemeral),
        clearPendingThreadId: true,
        initialBinding: {
          sessionMode: 'ephemeral',
          ephemeralReason: codexPolicy.reason,
          ...(isFormalBlind ? { isolatedBlind: true } : {}),
        },
      };
    }
    const preserveSalonBlindRunThread =
      codexPolicy.isBlindSeed && !codexPolicy.ephemeral && !codexPolicy.suppressRunThread;
    return {
      isFormalBlind,
      codexPolicy,
      forceEphemeralInput: false,
      clearSessionKey: isFormalBlind,
      clearPendingThreadId:
        isFormalBlind || (input.blindIsolated && !preserveSalonBlindRunThread),
      initialBinding: {},
    };
  }

  if (isFormalBlind) {
    return {
      isFormalBlind: true,
      codexPolicy,
      forceEphemeralInput: false,
      clearSessionKey: true,
      clearPendingThreadId: true,
      initialBinding: {
        ...(input.adapter === 'agy-acp' ? { sessionMode: 'ephemeral' } : {}),
        isolatedBlind: true,
      },
    };
  }

  return {
    isFormalBlind: false,
    codexPolicy,
    forceEphemeralInput: false,
    clearSessionKey: false,
    clearPendingThreadId: input.blindIsolated,
    initialBinding: {},
  };
}

/** 仅当入库策略未判临时、但调用方显式传 effectiveEphemeralByMember[id]=true 且为 Codex 非借入席时补标临时。 */
export function isExplicitEffectiveCodexEphemeralOverride(params: {
  readonly adapter: string;
  readonly isBorrowedPersistentWorker: boolean;
  readonly memberEphemeralTriState: string;
  readonly overrideFlag: boolean;
  readonly isolation: InitialRunIsolationResult;
}): boolean {
  return (
    params.adapter === CODEX_ADAPTER_ID &&
    !params.isBorrowedPersistentWorker &&
    params.memberEphemeralTriState === 'unspecified' &&
    params.overrideFlag &&
    !params.isolation.forceEphemeralInput
  );
}

/** 按同案同席排查是否已有非临时、非轮内、非 ask_reply 持久历史（供默认后继 salon_blind 判定）。 */
export function hasPriorPersistentHistoryForMemberInCase(
  db: SqliteDatabaseLike,
  caseId: string,
  memberId: string,
): boolean {
  const rows = db
    .prepare(
      `SELECT adapter, input_json, binding_json FROM runs
       WHERE case_id = ? AND member_id = ?`,
    )
    .all(caseId, memberId) as Array<{
      adapter: string;
      input_json: string;
      binding_json: string;
    }>;
  for (const r of rows) {
    const inp = parseJsonObject(r.input_json);
    if (inp['inlinePeerAsk'] === true) continue;
    const tc =
      inp['turnContext'] && typeof inp['turnContext'] === 'object' && !Array.isArray(inp['turnContext'])
        ? (inp['turnContext'] as Record<string, unknown>)
        : undefined;
    if (tc?.['via'] === 'ask_reply' || tc?.['stage'] === 'ask_reply') continue;
    const binding = parseJsonObject(r.binding_json);
    if (isEphemeralRun({ adapter: r.adapter, input: inp, binding })) continue;
    return true;
  }
  return false;
}
