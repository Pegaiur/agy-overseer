// packages/store/src/writes-inline-peer.ts — 轮内 peer-ask 单事务原子预留（从 writes-case-reserve 拆出）

import crypto from 'node:crypto';
import {
  ContractError, ERROR_CODES,
  type CaseTemplate, type ProtocolTurnContext,
  type RunAccess, type TurnStage, type WorkspaceKind,
} from '@ovsr/protocol';
import type { RealpathResolver } from '@ovsr/platform';
import { parseJsonArray, runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';
import { checkSessionAndMemoryConflicts, normalizeMemoryResourceKey, normalizeSessionResourceKey } from './session-keys.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import {
  extractRunExpectedLockedCheckout,
  preResolveWorkspaceAliasesRead,
  resolveExpectedLockedCheckoutInTx,
  type FrozenPhysicalCheckout,
  type MatchedWorkspaceRow,
} from './workspace-lookup.ts';
import {
  assertTargetMembersNotBusy,
  insertRunRow,
  queryUnresolvedUnknownRunIds,
  resolveFrozenMemberSnapshotJson,
} from './writes-primitives.ts';
import { assertWorkerInstancePhysicallyFreeInTx } from './writes-worker-lease.ts';

export interface ReserveInlinePeerAskInput {
  readonly childRunId?: string;
  readonly caseId: string;
  readonly segment: number;
  readonly parentRunId: string;
  readonly parentMemberId: string;
  readonly instanceId: string;
  readonly toMemberId: string;
  readonly toAdapter: string;
  readonly workspaceId: string | null;
  readonly question: string;
  readonly refs?: readonly string[];
  readonly inlineSeq: number;
  readonly parentStage: TurnStage;
  readonly parentCycle?: number;
  readonly sessionKey?: string | null;
  readonly memoryKey?: string | null;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

export interface ReserveInlinePeerAskResult {
  readonly askPostId: number;
  readonly childRunId: string;
  readonly remainingRuns: number;
}

/**
 * 轮内 peer-ask 原子预留：
 * - 校验 Case running / segment / 父 Run 活跃且未停止 / 无阻断盲审；
 * - 原子写 ask 帖（source_run_id = NULL，payload 携带 parentRunId 与 inlineSeq）及单个只读子 Run；
 * - 仅扣 1 次额度，无 returnHold（review_loop 生产期保留评审名册配对余额）。
 */
export function reserveInlinePeerAskTx(
  db: SqliteDatabaseLike,
  input: ReserveInlinePeerAskInput,
): ReserveInlinePeerAskResult {
  const now = input.now ?? new Date().toISOString();
  const preResolved = preResolveWorkspaceAliasesRead(db, {
    ...(input.workspaceId ? { workspaceIds: [input.workspaceId] } : {}),
    resolveReal: input.resolveReal,
  });

  return runImmediateTransaction(db, () => {
    const parent = db
      .prepare(`SELECT id, case_id, segment, instance_id, status, access, workspace_id, input_json FROM runs WHERE id = ?`)
      .get(input.parentRunId) as
      | {
          id: string;
          case_id: string;
          segment: number;
          instance_id: string;
          status: string;
          access: RunAccess;
          workspace_id: string | null;
          input_json: string;
        }
      | undefined;

    if (!parent || parent.case_id !== input.caseId) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到父运行：${input.parentRunId}`, {
        reason: 'parent_run_not_found',
      });
    }
    if (parent.instance_id !== input.instanceId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行归属实例不匹配。', {
        reason: 'instance_mismatch',
      });
    }
    if (parent.status !== 'starting' && parent.status !== 'running') {
      throw new ContractError(ERROR_CODES.CANCELLED, '父运行已停止或结束，拒绝轮内问询。', {
        reason: 'PARENT_STOPPED',
      });
    }
    if (parent.segment !== input.segment) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行段号已失效。', {
        reason: 'stale_segment',
      });
    }

    const caseRow = db
      .prepare(`SELECT id, template, state, segment, remaining_runs, config_json, members_json FROM cases WHERE id = ?`)
      .get(input.caseId) as
      | {
          id: string;
          template: CaseTemplate;
          state: string;
          segment: number;
          remaining_runs: number;
          config_json: string;
          members_json: string;
        }
      | undefined;
    if (!caseRow || caseRow.state !== 'running' || caseRow.segment !== input.segment) {
      throw new ContractError(ERROR_CODES.CANCELLED, 'Case 不处于当前运行段，拒绝轮内问询。', {
        reason: 'PARENT_STOPPED',
      });
    }

    const vis = buildBlindVisibilityContext(db, caseRow.id, caseRow.state);
    if (vis.blockingBlind.blocked) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '阻断盲审期间禁止轮内问询。', {
        reason: 'blind_review_pending',
      });
    }

    const unresolved = queryUnresolvedUnknownRunIds(db, caseRow.id);
    if (unresolved.length > 0) {
      const hasHidden = unresolved.some((rid) => vis.hiddenRunIds.has(rid));
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在未释放的 unknown 运行占位，拒绝轮内问询。', {
        reason: 'unresolved_runs',
        details: {
          reason: 'unresolved_runs',
          ...(!hasHidden ? { unresolvedRunIds: unresolved } : {}),
        },
      });
    }

    assertTargetMembersNotBusy(db, caseRow.id, [input.toMemberId], vis);
    const rosterMembers = parseJsonArray<Record<string, unknown>>(caseRow.members_json);
    const targetMemberRow = rosterMembers.find((m) => m['id'] === input.toMemberId);
    const targetMemberMode =
      targetMemberRow && Object.prototype.hasOwnProperty.call(targetMemberRow, 'mode')
        ? targetMemberRow['mode'] === null
          ? null
          : undefined
        : undefined;
    const targetWorkerInstanceId =
      typeof targetMemberRow?.['workerInstanceId'] === 'string' &&
      targetMemberRow['workerInstanceId'].trim().length > 0
        ? targetMemberRow['workerInstanceId'].trim()
        : null;
    if (targetWorkerInstanceId) {
      assertWorkerInstancePhysicallyFreeInTx(db, targetWorkerInstanceId, [caseRow.id]);
    }

    let reservedForReview = 0;
    if (
      caseRow.template === 'review_loop' &&
      (input.parentStage === 'implement' || input.parentStage === 'rework')
    ) {
      const members = parseJsonArray<{ role?: string; access?: string }>(caseRow.members_json);
      reservedForReview = members.filter((m) => m.role === 'reviewer' && m.access === 'read').length;
    }

    if (caseRow.remaining_runs < 1 + reservedForReview) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `剩余预算不足（需 1 + 保留评审 ${reservedForReview}，剩余 ${caseRow.remaining_runs}）。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }

    const sessionKey = normalizeSessionResourceKey(input.sessionKey, input.toAdapter);
    const memoryKey = normalizeMemoryResourceKey(input.memoryKey);
    checkSessionAndMemoryConflicts(
      db,
      [{ adapter: input.toAdapter, memberId: input.toMemberId, sessionKey, memoryKey }],
      { currentCaseId: caseRow.id },
    );

    const askPayload = {
      kind: 'ask',
      inline: true,
      parentRunId: input.parentRunId,
      inlineSeq: input.inlineSeq,
      originAccess: parent.access,
      question: input.question,
      ...(input.refs && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
      stage: input.parentStage,
      ...(input.parentCycle !== undefined ? { cycle: input.parentCycle } : {}),
    };
    const askRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'question', ?, ?, NULL, NULL, NULL, ?, NULL, ?)`,
      )
      .run(
        caseRow.id,
        caseRow.segment,
        input.parentMemberId,
        JSON.stringify([input.toMemberId]),
        JSON.stringify(askPayload),
        now,
      );
    const askPostId = Number(askRes.lastInsertRowid);

    const childRunId =
      typeof input.childRunId === 'string' && input.childRunId.trim().length > 0
        ? input.childRunId.trim()
        : `run-${crypto.randomUUID()}`;
    const turnContext: ProtocolTurnContext = {
      stage: input.parentStage,
      via: 'ask_reply',
      originRunId: input.parentRunId,
      ...(input.parentCycle !== undefined ? { cycle: input.parentCycle } : {}),
    };
    let expectedLockedCheckout: FrozenPhysicalCheckout | undefined;
    if (input.workspaceId) {
      const wsRow = db
        .prepare(
          `SELECT id, kind, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
           FROM workspaces WHERE id = ?`,
        )
        .get(input.workspaceId) as (MatchedWorkspaceRow & { readonly kind: WorkspaceKind }) | undefined;
      if (wsRow) {
        const parentFrozen =
          parent.workspace_id === input.workspaceId
            ? extractRunExpectedLockedCheckout(parent.input_json)
            : null;
        expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
          workspaceRow: wsRow,
          workspaceKind: wsRow.kind,
          currentCaseId: caseRow.id,
          preResolved,
          fallbackFrozen: parentFrozen,
        });
      }
    }

    const isCodexInline = input.toAdapter === 'codex-gpt';
    const childInput = {
      inlinePeerAsk: true,
      independentBlind: false,
      parentRunId: input.parentRunId,
      inlineSeq: input.inlineSeq,
      askPostId,
      question: input.question,
      ...(input.refs && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
      originMemberId: input.parentMemberId,
      originAccess: parent.access,
      ...(isCodexInline ? { ephemeral: true } : {}),
      ...(targetMemberMode === null ? { mode: null } : {}),
      turnContext,
      ...(expectedLockedCheckout ? { expectedLockedCheckout } : {}),
    };
    const inlineExecJson = resolveFrozenMemberSnapshotJson(caseRow.config_json, input.toMemberId, undefined, {
      membersJson: caseRow.members_json,
      workerInstanceId: targetWorkerInstanceId,
      caseId: caseRow.id,
    });
    const inlineBindingJson = isCodexInline ? JSON.stringify({ sessionMode: 'ephemeral' }) : '{}';
    insertRunRow(db, {
      id: childRunId,
      caseId: caseRow.id,
      segment: caseRow.segment,
      triggerPostId: askPostId,
      memberId: input.toMemberId,
      workspaceId: input.workspaceId,
      adapter: input.toAdapter,
      purpose: 'consult',
      access: 'read',
      instanceId: input.instanceId,
      inputJson: JSON.stringify(childInput),
      executionJson: inlineExecJson,
      bindingJson: inlineBindingJson,
      sessionKey,
      memoryKey,
      now,
    });

    const nextRemaining = caseRow.remaining_runs - 1;
    db.prepare(`UPDATE cases SET remaining_runs = ?, updated_at = ? WHERE id = ?`).run(
      nextRemaining,
      now,
      caseRow.id,
    );

    return {
      askPostId,
      childRunId,
      remainingRuns: nextRemaining,
    };
  });
}
