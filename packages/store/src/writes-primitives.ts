// packages/store/src/writes-primitives.ts — 无环写路径基础原语（工作区登记、Run 写入、终态结算核心、unknown 查询与延迟同伴失败记账）

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  mergeRunLiveness,
  resolveUnsettledStopReason,
  type RunAccess,
  type SendState,
  type StopEvidence,
  type TerminalRunStatus,
  type WorkspaceKind,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';
import {
  mergePatchObject,
  parseJsonArray,
  parseJsonObject,
  type SqliteDatabaseLike,
} from './db-types.ts';
import type { BlindVisibilityContext } from './visibility.ts';
import {
  LOCKED_PHYSICAL_LIFECYCLE_KEYS,
  findExistingWorkspaceRow,
  type PreResolvedWorkspaceAliases,
} from './workspace-lookup.ts';
import { clearLockedPhysicalSnapshotIfUnheldInTx } from './workspace-locks.ts';
import { cleanPendingThreadOnRealBind, syncRunBindingColumns } from './binding-sync.ts';

const LOCKED_PHYSICAL_KEY_SET: ReadonlySet<string> = new Set(LOCKED_PHYSICAL_LIFECYCLE_KEYS);

export interface WorkspaceLockRow {
  readonly id: string;
  readonly checkout_key: string;
  readonly checkout_root: string;
  readonly owner_case_id: string | null;
  readonly writer_run_id: string | null;
  readonly lifecycle_json: string;
  readonly kind?: WorkspaceKind;
}

export const DELIVERED_BINDING_KEYS: ReadonlySet<string> = new Set([
  'deliveredReplyPostIds',
  'deliveredDirectivePostIds',
  'deliveredSourceKeys',
  'deliveredSourceRunId',
  'deliveredSourceMode',
  'deliveredEntryPaths',
  'deliveredPeerGuide',
  'deliveredImagePaths',
  'deliveredImageKeys',
  'deliveredOmittedImagePaths',
]);

/** 剥离仅允许在 prompt 实际投递确认后落账的 delivered* 元数据键（纵深防早写泄漏）。 */
export function stripDeliveredBindingKeys(
  patch: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!patch) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (DELIVERED_BINDING_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/** 登记或复用工作区行（事务内零 fs.* I/O）：direct 仅补齐缺失键与探针锚点严禁覆写既有坐标，worktree 允许合并最新工作树生命周期元数据，且严禁经 lifecycleExtra 覆写 lockedPhysical*。 */
export function ensureWorkspaceRow(
  db: SqliteDatabaseLike,
  params: {
    readonly workspace: WorkspaceProbeResult;
    readonly workspaceKind?: WorkspaceKind;
    readonly baseCommit?: string | null;
    readonly lifecycleExtra?: Readonly<Record<string, unknown>>;
    readonly preResolved?: PreResolvedWorkspaceAliases;
    readonly now: string;
  },
): WorkspaceLockRow {
  const kind: WorkspaceKind = params.workspaceKind ?? 'direct';
  const existing = findExistingWorkspaceRow(db, params.workspace, kind, params.preResolved);

  if (existing) {
    const currentLifecycle = parseJsonObject(existing.lifecycle_json);
    const needAnchorUpdate =
      Boolean(params.workspace.gitProbeAnchor) &&
      currentLifecycle['gitProbeAnchor'] !== params.workspace.gitProbeAnchor;

    let extraUpdates: Record<string, unknown> = {};
    if (params.lifecycleExtra && Object.keys(params.lifecycleExtra).length > 0) {
      if (kind === 'worktree') {
        for (const [k, v] of Object.entries(params.lifecycleExtra)) {
          if (LOCKED_PHYSICAL_KEY_SET.has(k)) continue;
          extraUpdates[k] = v;
        }
      } else {
        for (const [k, v] of Object.entries(params.lifecycleExtra)) {
          if (LOCKED_PHYSICAL_KEY_SET.has(k)) continue;
          if (v !== undefined && currentLifecycle[k] === undefined) {
            extraUpdates[k] = v;
          }
        }
      }
    }

    if (needAnchorUpdate || Object.keys(extraUpdates).length > 0) {
      const mergedLifecycle = {
        ...currentLifecycle,
        ...extraUpdates,
        ...(needAnchorUpdate
          ? {
              gitState: params.workspace.gitState,
              gitProbeAnchor: params.workspace.gitProbeAnchor,
            }
          : {}),
      };
      const mergedStr = JSON.stringify(mergedLifecycle);
      db.prepare(`UPDATE workspaces SET lifecycle_json = ?, updated_at = ? WHERE id = ?`).run(
        mergedStr,
        params.now,
        existing.id,
      );
      return { ...existing, kind, lifecycle_json: mergedStr };
    }
    return { ...existing, kind };
  }

  const wsId = `ws-${crypto.randomUUID()}`;
  const sanitizedExtra: Record<string, unknown> = {};
  if (params.lifecycleExtra) {
    for (const [k, v] of Object.entries(params.lifecycleExtra)) {
      if (LOCKED_PHYSICAL_KEY_SET.has(k)) continue;
      sanitizedExtra[k] = v;
    }
  }
  const lifecycle = {
    ...sanitizedExtra,
    gitState: params.workspace.gitState,
    ...(params.workspace.gitProbeAnchor
      ? { gitProbeAnchor: params.workspace.gitProbeAnchor }
      : {}),
  };
  const lifecycleJson = JSON.stringify(lifecycle);

  db.prepare(
    `INSERT INTO workspaces (
       id, checkout_key, checkout_root, repo_key, kind, base_commit,
       owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
  ).run(
    wsId,
    params.workspace.checkoutKey,
    params.workspace.checkoutRoot,
    params.workspace.repoKey,
    kind,
    params.baseCommit ?? null,
    lifecycleJson,
    params.now,
    params.now,
  );

  return {
    id: wsId,
    checkout_key: params.workspace.checkoutKey,
    checkout_root: params.workspace.checkoutRoot,
    owner_case_id: null,
    writer_run_id: null,
    lifecycle_json: lifecycleJson,
    kind,
  };
}

export interface InsertRunRowParams {
  readonly id: string;
  readonly caseId: string;
  readonly segment: number;
  readonly triggerPostId: number | null;
  readonly memberId: string;
  readonly workspaceId: string | null;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly instanceId: string;
  readonly inputJson: string;
  readonly executionJson: string;
  readonly bindingJson: string;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly now: string;
}

/** 原子写入一条初始状态为 starting / send_state='none' 的 Run 记录。 */
export function insertRunRow(db: SqliteDatabaseLike, params: InsertRunRowParams): void {
  db.prepare(
    `INSERT INTO runs (
       id, case_id, segment, trigger_post_id, member_id, workspace_id,
       adapter, purpose, access, instance_id,
       input_json, execution_json, binding_json,
       session_key, memory_key, turn_id,
       status, reason, send_state, activity_text, result_json,
       created_at, started_at, updated_at, ended_at, released_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'starting', NULL, 'none', NULL, NULL, ?, NULL, ?, NULL, NULL)`,
  ).run(
    params.id,
    params.caseId,
    params.segment,
    params.triggerPostId,
    params.memberId,
    params.workspaceId,
    params.adapter,
    params.purpose,
    params.access,
    params.instanceId,
    params.inputJson,
    params.executionJson,
    params.bindingJson,
    params.sessionKey,
    params.memoryKey,
    params.now,
    params.now,
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Store 独立强降 unknown 时保留既有 result_json，仅在尚未记录 originalStatus 且存在明确前序状态/原因时补记
 * （绝不覆写驱动或 Sidecar 已落盘的最早诊断，也绝不推造无证据的历史）。
 */
export function mergeResultWithForcedUnknownDiagnostics(
  baseResult: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
  prior: {
    readonly status?: string | null;
    readonly reason?: string | null;
  },
): Record<string, unknown> {
  const merged = mergePatchObject(baseResult, patch);
  const existingOrigStatus = nonEmptyString(merged['originalStatus']);
  if (!existingOrigStatus) {
    const priorStatus = nonEmptyString(prior.status);
    const priorReason = nonEmptyString(prior.reason);
    const existingOrigReason = nonEmptyString(merged['originalReason']);
    if (priorStatus) {
      merged['originalStatus'] = priorStatus;
    }
    if (!existingOrigReason && priorReason) {
      merged['originalReason'] = priorReason;
    }
  }
  return merged;
}

/** 将 Run 终态收口为可读中文终态文案（外部视图不再因盲审覆盖 activityText）。 */
export function formatTerminalRunActivityText(
  status: TerminalRunStatus,
  adapter: string,
): string {
  switch (status) {
    case 'completed':
      return adapter === 'codex-gpt' ? 'GPT 回复已完成' : '执行完成';
    case 'failed':
      return '执行失败';
    case 'cancelled':
      return '已取消';
    case 'blocked':
      return '已阻塞';
    case 'unknown':
      return '状态待核实';
  }
}

export function queryUnresolvedUnknownRunIds(
  db: SqliteDatabaseLike,
  caseId: string,
): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM runs
       WHERE case_id = ? AND status = 'unknown' AND released_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

export interface DeferredPeerFailureEntry {
  readonly segment: number;
  readonly solicitPostId: number;
  readonly reason: string;
  readonly askerMemberIds?: readonly string[];
  readonly questionPostIds?: readonly number[];
  readonly sourceRunId?: string;
}

export function recordDeferredPeerFailure(
  db: SqliteDatabaseLike,
  caseId: string,
  configJson: string,
  reason: string,
  now: string,
  scope?: Omit<DeferredPeerFailureEntry, 'reason'>,
): void {
  const cfg = parseJsonObject(configJson);
  const existing = Array.isArray(cfg['peerActionFailures'])
    ? [...(cfg['peerActionFailures'] as unknown[])]
    : [];
  existing.push(
    scope
      ? {
          segment: scope.segment,
          solicitPostId: scope.solicitPostId,
          reason,
          ...(scope.askerMemberIds?.length ? { askerMemberIds: [...scope.askerMemberIds] } : {}),
          ...(scope.questionPostIds?.length ? { questionPostIds: [...scope.questionPostIds] } : {}),
          ...(scope.sourceRunId ? { sourceRunId: scope.sourceRunId } : {}),
        }
      : reason,
  );
  db.prepare(`UPDATE cases SET config_json = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify({ ...cfg, peerActionFailures: existing }),
    now,
    caseId,
  );
}

export interface ResolvedRunSettlement {
  readonly effectiveStatus: TerminalRunStatus;
  readonly effectiveReason: string | null;
  readonly isUnknown: boolean;
  readonly isCancelledBeforeSend: boolean;
  readonly isPreStartBlocked: boolean;
  readonly hasUnsettledEvidence: boolean;
  readonly preReason: string | null;
  readonly requestedStatus: TerminalRunStatus;
}

/**
 * 纯函数推导 Run 结算后的有效终态与原因：
 * - cancelled_before_send 仅限 send_state === 'none'；
 * - preStartBlocked 覆盖未发送（none）及已 bound 但未启动（started_at IS NULL && turn_id IS NULL）；
 * - 任何非空且未停稳的 stopEvidence 均强制降 unknown 保留占位，绝不对 cancelled_before_send 豁免。
 */
export function resolveEffectiveRunSettlement(params: {
  readonly runSendState: SendState;
  readonly runStartedAt: string | null;
  readonly runTurnId: string | null;
  readonly requestedStatus: TerminalRunStatus;
  readonly requestedReason?: string | null;
  readonly preStartBlocked?: boolean;
  readonly stopEvidence?: StopEvidence | null;
}): ResolvedRunSettlement {
  const requestedCancelledBeforeSend =
    params.requestedStatus === 'cancelled' && params.requestedReason === 'cancelled_before_send';
  const isCancelledBeforeSend =
    requestedCancelledBeforeSend && params.runSendState === 'none';
  const isUnstartedBound =
    params.runSendState === 'bound' &&
    params.runStartedAt === null &&
    params.runTurnId === null;
  const isPreStartBlocked =
    params.preStartBlocked === true &&
    (params.runSendState === 'none' || isUnstartedBound);
  const hasUnsettledEvidence =
    params.stopEvidence != null && !isStopEvidenceSettled(params.stopEvidence);

  const preReason: string | null =
    requestedCancelledBeforeSend && !isCancelledBeforeSend
      ? 'cancelled_after_send'
      : (params.requestedReason ?? null);
  let effectiveStatus: TerminalRunStatus = params.requestedStatus;
  let effectiveReason: string | null = preReason;
  if (hasUnsettledEvidence) {
    effectiveStatus = 'unknown';
    const residualRisk =
      typeof params.stopEvidence?.residualRisk === 'string' &&
      params.stopEvidence.residualRisk.trim().length > 0
        ? params.stopEvidence.residualRisk.trim()
        : null;
    const upperReason =
      params.requestedStatus === 'unknown' &&
      typeof preReason === 'string' &&
      preReason.trim().length > 0
        ? preReason.trim()
        : null;
    effectiveReason =
      residualRisk !== null
        ? resolveUnsettledStopReason({ residualRisk })
        : (upperReason ?? resolveUnsettledStopReason({ residualRisk: null }));
  }

  return {
    effectiveStatus,
    effectiveReason,
    isUnknown: effectiveStatus === 'unknown',
    isCancelledBeforeSend,
    isPreStartBlocked,
    hasUnsettledEvidence,
    preReason,
    requestedStatus: params.requestedStatus,
  };
}

export interface SettledRunRowSnapshot {
  readonly id: string;
  readonly case_id: string;
  readonly workspace_id: string | null;
  readonly member_id: string;
  readonly adapter: string;
  readonly send_state: SendState;
  readonly started_at: string | null;
  readonly turn_id: string | null;
  readonly session_key: string | null;
  readonly input_json: string;
  readonly execution_json: string;
  readonly binding_json: string;
  readonly result_json: string | null;
}

/**
 * 事务内写入已结算 Run 行并按停稳证据释放工作区写锁：
 * - unknown 严禁释放 writer_run_id / session_key / memory_key 且保留 released_at = NULL；
 * - 正常停稳清除 writer_run_id；若所属 Case 已闭案，同步清除空闲 owner_case_id。
 */
export function applySettledRunRowInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly run: SettledRunRowSnapshot;
    readonly settlement: ResolvedRunSettlement;
    readonly bindingPatch?: Readonly<Record<string, unknown>>;
    readonly resultPatch: Readonly<Record<string, unknown>>;
    readonly caseState: string;
    readonly now: string;
  },
): void {
  const { run, settlement, now } = params;
  // 严格仅成功经 markStartedTx 落账（started_at 非空）的运行才允许在终态补丁中保留 delivered* 键
  const effectiveBindingPatch =
    run.started_at === null || run.send_state === 'none' || settlement.isPreStartBlocked
      ? stripDeliveredBindingKeys(params.bindingPatch)
      : params.bindingPatch;
  const mergedBinding = cleanPendingThreadOnRealBind(
    mergePatchObject(parseJsonObject(run.binding_json), effectiveBindingPatch),
    effectiveBindingPatch,
  );
  const synced = syncRunBindingColumns(db, run, mergedBinding, {
    enforceConflictCheck: settlement.isUnknown,
    skipSessionKeyDerivation:
      settlement.isPreStartBlocked || (!settlement.isUnknown && settlement.isCancelledBeforeSend),
  });
  const existingResult = parseJsonObject(run.result_json);
  const mergedResult =
    settlement.hasUnsettledEvidence &&
    (settlement.requestedStatus !== 'unknown' ||
      (settlement.preReason !== null && settlement.effectiveReason !== settlement.preReason))
      ? mergeResultWithForcedUnknownDiagnostics(
          existingResult,
          params.resultPatch,
          {
            status: settlement.requestedStatus !== 'unknown' ? settlement.requestedStatus : null,
            reason: settlement.preReason,
          },
        )
      : mergePatchObject(existingResult, params.resultPatch);
  const mergedLiveness = mergeRunLiveness(existingResult['liveness'], params.resultPatch['liveness']);
  if (mergedLiveness !== undefined) {
    mergedResult['liveness'] = mergedLiveness;
  } else {
    delete mergedResult['liveness'];
  }

  db.prepare(
    `UPDATE runs
     SET status = ?,
         reason = ?,
         activity_text = ?,
         execution_json = ?,
         binding_json = ?,
         session_key = ?,
         turn_id = ?,
         result_json = ?,
         updated_at = ?,
         ended_at = ?,
         released_at = ?
     WHERE id = ?`,
  ).run(
    settlement.effectiveStatus,
    settlement.effectiveReason,
    formatTerminalRunActivityText(settlement.effectiveStatus, run.adapter),
    synced.executionJson,
    JSON.stringify(mergedBinding),
    synced.sessionKey,
    synced.turnId,
    JSON.stringify(mergedResult),
    now,
    now,
    settlement.isUnknown ? null : now,
    run.id,
  );

  if (!settlement.isUnknown && run.workspace_id) {
    db.prepare(
      `UPDATE workspaces
       SET writer_run_id = NULL, updated_at = ?
       WHERE id = ? AND writer_run_id = ?`,
    ).run(now, run.workspace_id, run.id);
    if (params.caseState === 'closed') {
      db.prepare(
        `UPDATE workspaces
         SET owner_case_id = NULL, updated_at = ?
         WHERE id = ? AND owner_case_id = ? AND writer_run_id IS NULL`,
      ).run(now, run.workspace_id, run.case_id);
    }
    clearLockedPhysicalSnapshotIfUnheldInTx(db, run.workspace_id, now);
  }
}

/**
 * 校验同案目标成员不存在活跃运行（starting/running/stopping），防止并发重入：
 * - 轮内 reserveInlinePeerAskTx：拦截目标成员任何活跃运行（主轮或轮内子 Run）；
 * - 后继预留（reserveCaseRunsInCurrentTx / writes-advance）：传 onlyInlineChildren=true 仅拦截活跃轮内子 Run（保留非盲并行 consult 兄弟在途问询语义）。
 */
export function assertTargetMembersNotBusy(
  db: SqliteDatabaseLike,
  caseId: string,
  memberIds: readonly string[],
  _vis: BlindVisibilityContext,
  options: { readonly excludeRunId?: string; readonly onlyInlineChildren?: boolean } = {},
): void {
  const uniqueMembers = [...new Set(memberIds.filter((m) => m.length > 0))];
  if (uniqueMembers.length === 0) return;
  const placeholders = uniqueMembers.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, member_id, input_json FROM runs
       WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')
         AND member_id IN (${placeholders})
         ${options.excludeRunId ? 'AND id != ?' : ''}
       ORDER BY id ASC`,
    )
    .all(
      ...(options.excludeRunId
        ? [caseId, ...uniqueMembers, options.excludeRunId]
        : [caseId, ...uniqueMembers]),
    ) as Array<{ id: string; member_id: string; input_json: string }>;
  const conflicts = options.onlyInlineChildren
    ? rows.filter((r) => parseJsonObject(r.input_json)['inlinePeerAsk'] === true)
    : rows;
  if (conflicts.length === 0) return;
  const conflictingRunIds = conflicts.map((r) => r.id);
  const busyMembers = [...new Set(conflicts.map((r) => r.member_id))];
  throw new ContractError(
    ERROR_CODES.BUSY,
    `目标成员 [${busyMembers.join(', ')}] 当前已有进行中的同案运行，拒绝并发重入。`,
    {
      reason: 'target_busy',
      details: {
        reason: 'target_busy',
        next: 'wait',
        conflictingRunIds,
      },
    },
  );
}

/**
 * 解析建案冻结的成员执行快照 JSON：
 * - 优先使用显式快照，其次查 config_json.memberExecutionSnapshots；
 * - 若成员或 Case 绑定 V6 workerInstanceId，则无条件写入 execution_json.workerInstanceId（严禁退落 {}）。
 */
export function resolveFrozenMemberSnapshotJson(
  configJson: string | undefined,
  memberId: string,
  explicit?: Readonly<Record<string, unknown>>,
  options?: {
    readonly membersJson?: string;
    readonly workerInstanceId?: string | null;
    readonly caseId?: string;
  },
): string {
  const cfg = parseJsonObject(configJson);
  let base: Record<string, unknown> | undefined;
  if (explicit) {
    base = { ...explicit };
  } else {
    const snaps = cfg['memberExecutionSnapshots'];
    if (snaps && typeof snaps === 'object' && !Array.isArray(snaps)) {
      const found = (snaps as Record<string, unknown>)[memberId];
      if (found && typeof found === 'object' && !Array.isArray(found)) {
        base = { ...(found as Record<string, unknown>) };
      }
    }
  }

  let workerInstanceId =
    nonEmptyString(options?.workerInstanceId) ?? nonEmptyString(base?.['workerInstanceId']);
  if (!workerInstanceId && options?.membersJson) {
    const members = parseJsonArray<Record<string, unknown>>(options.membersJson);
    const matched = members.find((m) => m['id'] === memberId);
    workerInstanceId = nonEmptyString(matched?.['workerInstanceId']);
  }
  if (!workerInstanceId && options?.caseId) {
    const rawV6 = cfg['v6'];
    if (rawV6 && typeof rawV6 === 'object' && !Array.isArray(rawV6) && (rawV6 as Record<string, unknown>)['kind'] === 'worker') {
      workerInstanceId = options.caseId;
    }
  }

  if (workerInstanceId) {
    return JSON.stringify({ ...(base ?? {}), workerInstanceId });
  }
  return base ? JSON.stringify(base) : '{}';
}
