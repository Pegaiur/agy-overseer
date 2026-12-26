// packages/store/src/writes-case-control.ts — Case 级 pause / close 控制写路径（单事务 BEGIN IMMEDIATE）

import {
  ContractError,
  ERROR_CODES,
  buildExitFact,
  buildProtocolExitFact,
  canonicalIntent,
  classifyExitReason,
  normalizeExitReasonToken,
  type CaseState,
  type CaseTemplate,
  type StoreCaseControlPortResult,
  type TurnStage,
} from '@ovsr/protocol';
import {
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { isEffectiveDeliveryPayload } from './legacy-payloads.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import { resolveLatestCaseTurnStage } from './writes-resume-context.ts';
import { queryUnresolvedUnknownRunIds } from './writes-primitives.ts';

export interface PauseCaseInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly now?: string;
}

export interface CloseCaseInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly summary?: string;
  readonly acceptVersion?: number | string;
  readonly reviewId?: number | string;
  readonly now?: string;
}

function defaultStageForTemplate(template: CaseTemplate): TurnStage {
  if (template === 'consult') return 'consult';
  if (template === 'salon') return 'salon_turn';
  if (template === 'review_loop') return 'review';
  return 'single';
}

function replayCaseControlIfExists(
  db: SqliteDatabaseLike,
  requestId: string,
  expectedAction: 'pause' | 'close',
  expectedIntent: string,
): (StoreCaseControlPortResult & {
  readonly acceptedVersion?: number | string;
  readonly reviewId?: number | string;
  readonly currentV?: number;
}) | null {
  const existing = db
    .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
    .get(requestId) as
    | { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string }
    | undefined;
  if (!existing) return null;

  const payload = parseJsonObject(existing.payload_json);
  if (payload['action'] !== expectedAction || payload['canonicalIntent'] !== expectedIntent) {
    throw new ContractError(
      ERROR_CODES.REQUEST_CONFLICT,
      `request_id=${requestId} 已存在但 ${expectedAction} 意图不一致。`,
      { reason: 'idempotency_mismatch', details: { requestId, existingCaseId: existing.case_id } },
    );
  }
  const receipt = parseJsonObject(existing.receipt_json);
  const seg = Number(receipt['segment'] ?? existing.segment);
  const acceptedVersion =
    typeof receipt['acceptedVersion'] === 'number' || typeof receipt['acceptedVersion'] === 'string'
      ? receipt['acceptedVersion']
      : undefined;
  const reviewId =
    typeof receipt['reviewId'] === 'number' || typeof receipt['reviewId'] === 'string'
      ? receipt['reviewId']
      : undefined;
  const currentV = typeof receipt['currentV'] === 'number' ? receipt['currentV'] : undefined;
  return {
    accepted: true,
    requestId,
    caseId: String(receipt['caseId'] ?? existing.case_id),
    action: expectedAction,
    state: (receipt['state'] as CaseState | undefined) ?? (expectedAction === 'close' ? 'closed' : 'waiting'),
    revision: Number(receipt['revision'] ?? 1),
    segment: seg,
    waitId: String(receipt['waitId'] ?? `${existing.case_id}.s${seg}`),
    ...(acceptedVersion !== undefined ? { acceptedVersion } : {}),
    ...(reviewId !== undefined ? { reviewId } : {}),
    ...(currentV !== undefined ? { currentV } : {}),
    replayed: true,
  };
}

/** 单事务将 Case 暂停至 waiting（支持幂等重放与 expectedRevision 校验）。 */
export function pauseCaseTx(
  db: SqliteDatabaseLike,
  input: PauseCaseInput,
): StoreCaseControlPortResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const intentStr = canonicalIntent({ action: 'pause', caseId });

  return runImmediateTransaction(db, () => {
    const replayed = replayCaseControlIfExists(db, requestId, 'pause', intentStr);
    if (replayed) return replayed;

    const caseRow = db
      .prepare(`SELECT id, template, config_json, state, segment, revision FROM cases WHERE id = ?`)
      .get(caseId) as
      | { id: string; template: CaseTemplate; config_json: string; state: CaseState; segment: number; revision: number }
      | undefined;
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    }
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        { details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision } },
      );
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Case ${caseId} 已关闭，无法暂停。`, {
        reason: 'case_already_closed',
      });
    }

    // 保留 Wave 1 single 模板的在途 Run 护栏；多成员模板遵循 §4.1（非 closed 允许直接暂停，不主动杀进程）
    if (caseRow.template === 'single') {
      const activeRuns = db
        .prepare(
          `SELECT id FROM runs WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
        )
        .all(caseId) as Array<{ id: string }>;
      if (activeRuns.length > 0) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `Case ${caseId} 仍有活跃运行未结束，禁止直接暂停；请先执行 stop。`,
          {
            reason: 'case_has_active_runs',
            details: { conflictingRunIds: activeRuns.map((r) => r.id) },
          },
        );
      }
    }

    const reason =
      input.reason === undefined
        ? 'manual_pause'
        : normalizeExitReasonToken(input.reason, 'paused');
    const nextRevision = caseRow.revision + 1;
    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseId);
    const exitFact = buildExitFact({
      exitClass: 'interrupted',
      reason,
      unresolvedRunIds,
    });
    const realTurn = resolveLatestCaseTurnStage(
      db,
      caseId,
      caseRow.segment,
      caseRow.template,
      parseJsonObject(caseRow.config_json),
    );
    const protocolExit = buildProtocolExitFact({
      class: 'interrupted',
      reason,
      anchor: {
        stage: realTurn.stage,
        ...(realTurn.cycle !== undefined ? { cycle: realTurn.cycle } : {}),
      },
    });

    db.prepare(
      `UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`,
    ).run(reason, nextRevision, now, caseId);

    const waitId = `${caseId}.s${caseRow.segment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      action: 'pause' as const,
      state: 'waiting' as const,
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      reason,
      exit: protocolExit,
      exitFact,
    };
    const payload = {
      action: 'pause',
      canonicalIntent: intentStr,
      reason,
      exit: protocolExit,
      exitFact,
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(caseId, caseRow.segment, requestId, JSON.stringify(payload), JSON.stringify(receipt), now);

    return {
      accepted: true,
      requestId,
      caseId,
      action: 'pause',
      state: 'waiting',
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      replayed: false,
    };
  });
}

/** 单事务关闭 Case（需无活跃在途 Run 且无未释放 unknown 占位，关闭时释放空闲 owner_case_id）。 */
export function closeCaseTx(
  db: SqliteDatabaseLike,
  input: CloseCaseInput,
): StoreCaseControlPortResult & {
  readonly acceptedVersion?: number | string;
  readonly reviewId?: number | string;
  readonly currentV?: number;
} {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const intentStr = canonicalIntent({
    action: 'close',
    caseId,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.acceptVersion !== undefined ? { acceptVersion: input.acceptVersion } : {}),
    ...(input.reviewId !== undefined ? { reviewId: input.reviewId } : {}),
  });

  return runImmediateTransaction(db, () => {
    const replayed = replayCaseControlIfExists(db, requestId, 'close', intentStr);
    if (replayed) return replayed;

    const caseRow = db
      .prepare(`SELECT id, template, state, segment, revision, current_v FROM cases WHERE id = ?`)
      .get(caseId) as { id: string; template: CaseTemplate; state: CaseState; segment: number; revision: number; current_v: number } | undefined;
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    }
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        { details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision } },
      );
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Case ${caseId} 已处于关闭状态。`, {
        reason: 'case_already_closed',
      });
    }

    // 保留 Wave 1 single 模板的在途 Run 护栏；多成员模板遵循 §4.1（非 closed 允许直接关闭，不主动杀进程）
    if (caseRow.template === 'single') {
      const activeRuns = db
        .prepare(
          `SELECT id FROM runs WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
        )
        .all(caseId) as Array<{ id: string }>;
      if (activeRuns.length > 0) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `Case ${caseId} 仍有活跃运行未结束，禁止直接关闭；请先停止。`,
          {
            reason: 'case_has_active_runs',
            details: { conflictingRunIds: activeRuns.map((r) => r.id) },
          },
        );
      }
    }

    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseId);
    if (unresolvedRunIds.length > 0) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `Case ${caseId} 存在未释放的 unknown 运行占位，必须先显式 release。`,
        {
          reason: 'unresolved_unknown_runs',
          details: { unresolvedRunIds },
        },
      );
    }

    // 校验 acceptVersion 与 reviewId（绝不绕过盲审屏蔽；仅同案可见有效 delivery Post 更新 currentV，Run 引用不改 V）
    const vis = buildBlindVisibilityContext(db, caseId);
    let nextCurrentV = caseRow.current_v;
    let acceptedVersion: number | string | undefined;
    if (input.acceptVersion !== undefined) {
      if (typeof input.acceptVersion === 'number') {
        if (!Number.isSafeInteger(input.acceptVersion) || input.acceptVersion < 1) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'acceptVersion 若为数字必须为正安全整数。');
        }
        if (vis.hiddenPostIds.has(input.acceptVersion)) {
          throw new ContractError(ERROR_CODES.STALE_CONTROL, 'acceptVersion 指向未公开盲审屏蔽帖，禁止绕过盲审。', {
            reason: 'blind_review_pending',
          });
        }
        const postRow = db
          .prepare(
            `SELECT p.id, p.kind, p.payload_json, r.status AS run_status
             FROM posts p
             LEFT JOIN runs r ON r.id = p.source_run_id
             WHERE p.id = ? AND p.case_id = ?`,
          )
          .get(input.acceptVersion, caseId) as
          | { id: number; kind: string; payload_json: string; run_status: string | null }
          | undefined;
        const postPayload = postRow ? parseJsonObject(postRow.payload_json) : {};
        const isEffectiveDelivery =
          postRow != null &&
          postRow.kind === 'delivery' &&
          isEffectiveDeliveryPayload(postPayload) &&
          (postRow.run_status === null || postRow.run_status === 'completed');
        if (!isEffectiveDelivery) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `acceptVersion=${input.acceptVersion} 不是同案有效 completed delivery 帖（拒绝采纳无效或失败归档交付）。`,
            { reason: 'invalid_accept_version' },
          );
        }
        nextCurrentV = postRow.id;
        acceptedVersion = postRow.id;
      } else if (typeof input.acceptVersion === 'string' && input.acceptVersion.trim().length > 0) {
        const refRunId = input.acceptVersion.trim();
        if (vis.hiddenRunIds.has(refRunId)) {
          throw new ContractError(ERROR_CODES.STALE_CONTROL, 'acceptVersion 指向未公开盲审屏蔽运行，禁止绕过盲审。', {
            reason: 'blind_review_pending',
          });
        }
        const runRow = db
          .prepare(`SELECT id FROM runs WHERE id = ? AND case_id = ?`)
          .get(refRunId, caseId) as { id: string } | undefined;
        if (!runRow) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `acceptVersion=${refRunId} 不属于当前 Case。`, {
            reason: 'invalid_accept_version',
          });
        }
        // Run 引用不改 currentV
        acceptedVersion = refRunId;
      } else {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'acceptVersion 必须为正整数 Post ID 或非空 Run ID。');
      }
    }

    let reviewId: number | string | undefined;
    if (input.reviewId !== undefined) {
      if (typeof input.reviewId === 'number') {
        if (!Number.isSafeInteger(input.reviewId) || input.reviewId < 1) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 若为数字必须为正安全整数。');
        }
        if (vis.hiddenPostIds.has(input.reviewId) || vis.unpublishedSolicitIds.has(input.reviewId)) {
          throw new ContractError(ERROR_CODES.STALE_CONTROL, 'reviewId 指向未公开盲审屏蔽帖，禁止绕过盲审。', {
            reason: 'blind_review_pending',
          });
        }
        const revPost = db.prepare(`SELECT id FROM posts WHERE id = ? AND case_id = ?`).get(input.reviewId, caseId);
        if (!revPost) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `reviewId=${input.reviewId} 不属于当前 Case。`);
        }
        reviewId = input.reviewId;
      } else if (typeof input.reviewId === 'string' && input.reviewId.trim().length > 0) {
        const revRunId = input.reviewId.trim();
        if (vis.hiddenRunIds.has(revRunId)) {
          throw new ContractError(ERROR_CODES.STALE_CONTROL, 'reviewId 指向未公开盲审屏蔽运行，禁止绕过盲审。', {
            reason: 'blind_review_pending',
          });
        }
        const revRun = db.prepare(`SELECT id FROM runs WHERE id = ? AND case_id = ?`).get(revRunId, caseId);
        if (!revRun) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `reviewId=${revRunId} 不属于当前 Case。`);
        }
        reviewId = revRunId;
      } else {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 必须为正整数 Post ID 或非空 Run ID。');
      }
    }

    const reason = normalizeExitReasonToken(input.reason ?? 'manual_close', 'manual_close');
    const nextRevision = caseRow.revision + 1;
    const exitClass = classifyExitReason(reason, true);
    const exitFact = buildExitFact({
      exitClass,
      reason,
    });
    const protocolExit = buildProtocolExitFact({
      class: exitClass,
      reason,
      anchor: {
        stage: defaultStageForTemplate(caseRow.template),
        ...(typeof acceptedVersion === 'number' ? { deliveryPostId: acceptedVersion } : {}),
      },
    });

    db.prepare(
      `UPDATE cases
       SET state = 'closed', reason = ?, revision = ?, current_v = ?, updated_at = ?, closed_at = ?
       WHERE id = ?`,
    ).run(reason, nextRevision, nextCurrentV, now, now, caseId);

    db.prepare(
      `UPDATE workspaces
       SET owner_case_id = NULL, updated_at = ?
       WHERE owner_case_id = ? AND writer_run_id IS NULL`,
    ).run(now, caseId);

    const waitId = `${caseId}.s${caseRow.segment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      action: 'close' as const,
      state: 'closed' as const,
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      reason,
      exit: protocolExit,
      exitFact,
      currentV: nextCurrentV,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(acceptedVersion !== undefined ? { acceptedVersion } : {}),
      ...(reviewId !== undefined ? { reviewId } : {}),
    };
    const payload = {
      action: 'close',
      canonicalIntent: intentStr,
      reason,
      exit: protocolExit,
      exitFact,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(acceptedVersion !== undefined ? { acceptedVersion } : {}),
      ...(reviewId !== undefined ? { reviewId } : {}),
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(caseId, caseRow.segment, requestId, JSON.stringify(payload), JSON.stringify(receipt), now);

    return {
      accepted: true,
      requestId,
      caseId,
      action: 'close',
      state: 'closed',
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      ...(acceptedVersion !== undefined ? { acceptedVersion } : {}),
      ...(reviewId !== undefined ? { reviewId } : {}),
      currentV: nextCurrentV,
      replayed: false,
    };
  });
}
