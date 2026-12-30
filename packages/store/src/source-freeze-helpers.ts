// packages/store/src/source-freeze-helpers.ts — 跨案 sources[] 冻结辅助（同检出核验、归档精确字节测量与行查询）

import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  buildFrozenSourceKey,
  type CaseTemplate,
  type FrozenSourceArtifact,
} from '@ovsr/protocol';
import {
  foldFrozenCwdKey,
  foldPathKey,
  isSamePhysicalCheckout as isSamePhysicalCheckoutPlatform,
  isWithinRootWin,
  loadRequiredFrozenChangesArchive,
  realpathSafe,
} from '@ovsr/platform';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { extractRunExpectedLockedCheckout } from './workspace-lookup.ts';

export const FREEZE_MAX_SINGLE_SOURCE_BYTES = 65_536 as const;
export const FREEZE_MAX_TOTAL_SOURCES_BYTES = 131_072 as const;

export interface RawCaseRow {
  readonly id: string;
  readonly template: CaseTemplate;
  readonly state: string;
  readonly reason: string | null;
  readonly segment: number;
  readonly revision: number;
  readonly current_v: number;
  readonly current_q: number;
  readonly project_root: string;
  readonly brief: string;
  readonly title: string;
  readonly config_json: string;
  readonly members_json: string;
}

export interface RawPostRow {
  readonly id: number;
  readonly case_id: string;
  readonly kind: string;
  readonly from_member: string | null;
  readonly ref_post_id: number | null;
  readonly source_run_id: string | null;
  readonly payload_json: string;
}

export interface RawRunWithWsRow {
  readonly id: string;
  readonly case_id: string;
  readonly member_id: string;
  readonly status: string;
  readonly input_json?: string | null;
  readonly result_json: string | null;
  readonly ws_kind: string | null;
  readonly ws_checkout_root: string | null;
  readonly ws_checkout_key: string | null;
  readonly ws_lifecycle_json: string | null;
}

export function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isSamePhysicalCheckout(params: {
  readonly sourceCheckoutRoot?: string;
  readonly sourceCheckoutKey?: string;
  readonly targetCheckoutRoot: string;
  readonly targetCheckoutKey?: string;
  readonly platform: NodeJS.Platform;
}): boolean {
  return isSamePhysicalCheckoutPlatform(params);
}

export function assertSameCheckout(params: {
  readonly sourceDesc: string;
  readonly sourceCheckoutRoot?: string;
  readonly sourceCheckoutKey?: string;
  readonly targetCheckoutRoot: string;
  readonly targetCheckoutKey?: string;
  readonly platform: NodeJS.Platform;
}): void {
  if (!isSamePhysicalCheckout(params)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${params.sourceDesc} 与当前工作区物理检出不匹配，拒绝跨检出引用。`,
      { reason: 'source_checkout_mismatch', details: { source: params.sourceDesc } },
    );
  }
}

function resolveWorktreeOriginCheckout(params: {
  readonly frozen: ReturnType<typeof extractRunExpectedLockedCheckout>;
  readonly lifecycleJson: string | null;
  readonly wsCheckoutRoot: string | null;
  readonly wsCheckoutKey: string | null;
  readonly caseProjectRoot: string;
  readonly platform: NodeJS.Platform;
}): { readonly checkoutRoot: string; readonly checkoutKey?: string } {
  const { frozen, lifecycleJson, wsCheckoutRoot, wsCheckoutKey, caseProjectRoot, platform } = params;
  const lc = lifecycleJson ? parseJsonObject(lifecycleJson) : {};
  const lcSource = nonEmpty(lc['sourceCheckoutRoot']);
  const hasDistinctCaseProjectRoot =
    Boolean(nonEmpty(caseProjectRoot)) &&
    (!wsCheckoutRoot ||
      foldPathKey(caseProjectRoot, platform) !== foldPathKey(wsCheckoutRoot, platform));
  const originRoot =
    frozen?.sourceCheckoutRoot ??
    lcSource ??
    (hasDistinctCaseProjectRoot ? caseProjectRoot : undefined) ??
    frozen?.checkoutRoot ??
    caseProjectRoot;
  const baseKey = frozen?.checkoutKey ?? wsCheckoutKey ?? undefined;
  return {
    checkoutRoot: originRoot,
    checkoutKey: baseKey?.startsWith('git:')
      ? `git:${foldFrozenCwdKey(originRoot, platform)}`
      : baseKey,
  };
}

export function resolveOriginCheckoutForRun(
  runRow: RawRunWithWsRow,
  caseProjectRoot: string,
  platform: NodeJS.Platform,
): { readonly checkoutRoot: string; readonly checkoutKey?: string } {
  const frozen = extractRunExpectedLockedCheckout(runRow.input_json);
  if (runRow.ws_kind === 'worktree') {
    return resolveWorktreeOriginCheckout({
      frozen,
      lifecycleJson: runRow.ws_lifecycle_json,
      wsCheckoutRoot: runRow.ws_checkout_root,
      wsCheckoutKey: runRow.ws_checkout_key,
      caseProjectRoot,
      platform,
    });
  }
  if (frozen) {
    return {
      checkoutRoot: frozen.checkoutRoot,
      checkoutKey: frozen.checkoutKey,
    };
  }
  return {
    checkoutRoot: runRow.ws_checkout_root ?? caseProjectRoot,
    checkoutKey: runRow.ws_checkout_key ?? undefined,
  };
}

export function resolveCaseCheckoutRoot(
  db: SqliteDatabaseLike,
  caseRow: RawCaseRow,
  platform: NodeJS.Platform,
): { readonly checkoutRoot: string; readonly checkoutKey?: string } {
  const rows = db
    .prepare(
      `SELECT r.input_json, w.kind, w.checkout_root, w.checkout_key, w.lifecycle_json
       FROM runs r LEFT JOIN workspaces w ON w.id = r.workspace_id
       WHERE r.case_id = ? ORDER BY r.created_at DESC, r.id DESC`,
    )
    .all(caseRow.id) as Array<{
      input_json: string | null;
      kind: string | null;
      checkout_root: string | null;
      checkout_key: string | null;
      lifecycle_json: string | null;
    }>;
  if (rows.length === 0) return { checkoutRoot: caseRow.project_root };

  // 优先消费最新完整冻结 t0 物理快照的 Run，防止升级前首轮 R1 缺快照覆盖后续有效轮归属
  let selected = rows[0]!;
  let selectedFrozen = extractRunExpectedLockedCheckout(selected.input_json);
  const isFullyFrozen = (
    row: { readonly kind: string | null },
    frozen: ReturnType<typeof extractRunExpectedLockedCheckout>,
  ): boolean =>
    row.kind === 'worktree' ? Boolean(frozen?.sourceCheckoutRoot) : Boolean(frozen);

  if (!isFullyFrozen(selected, selectedFrozen)) {
    let partialMatch: {
      row: (typeof rows)[number];
      frozen: NonNullable<ReturnType<typeof extractRunExpectedLockedCheckout>>;
    } | null = selectedFrozen ? { row: selected, frozen: selectedFrozen } : null;
    let foundFull = false;
    for (let i = 1; i < rows.length; i += 1) {
      const candidate = rows[i]!;
      const frozen = extractRunExpectedLockedCheckout(candidate.input_json);
      if (isFullyFrozen(candidate, frozen)) {
        selected = candidate;
        selectedFrozen = frozen;
        foundFull = true;
        break;
      }
      if (!partialMatch && frozen) {
        partialMatch = { row: candidate, frozen };
      }
    }
    if (!foundFull && partialMatch) {
      selected = partialMatch.row;
      selectedFrozen = partialMatch.frozen;
    }
  }

  if (selected.kind === 'worktree') {
    return resolveWorktreeOriginCheckout({
      frozen: selectedFrozen,
      lifecycleJson: selected.lifecycle_json,
      wsCheckoutRoot: selected.checkout_root,
      wsCheckoutKey: selected.checkout_key,
      caseProjectRoot: caseRow.project_root,
      platform,
    });
  }
  if (selectedFrozen) {
    return {
      checkoutRoot: selectedFrozen.checkoutRoot,
      checkoutKey: selectedFrozen.checkoutKey,
    };
  }
  return {
    checkoutRoot: selected.checkout_root ?? caseRow.project_root,
    checkoutKey: selected.checkout_key ?? undefined,
  };
}

export function measureAnchoredReportFileBytes(params: {
  readonly filePath: string;
  readonly runsDir?: string;
  readonly artifactId: string;
  readonly platform: NodeJS.Platform;
}): number {
  const { filePath, runsDir, artifactId, platform } = params;
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `上游来源 ${artifactId} 缺少可读归档文件。`,
        { reason: 'source_artifact_missing', details: { artifactId } },
      );
    }
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无法读取上游来源 ${artifactId} 归档文件：${err instanceof Error ? err.message : String(err)}`,
      { reason: 'source_artifact_unreadable', details: { artifactId } },
    );
  }
  if (lstat.isSymbolicLink()) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${artifactId} 归档路径为符号链接，已拒绝读取。`,
      { reason: 'source_report_escape', details: { artifactId } },
    );
  }
  const realFile = realpathSafe(filePath);
  if (runsDir) {
    const realRuns = realpathSafe(runsDir);
    if (
      !isWithinRootWin(realFile, realRuns) ||
      foldPathKey(realFile, platform) === foldPathKey(realRuns, platform)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `上游来源 ${artifactId} 归档路径越界，已拒绝读取。`,
        { reason: 'source_report_escape', details: { artifactId } },
      );
    }
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${artifactId} 归档路径不是普通文件。`,
      { reason: 'source_artifact_unreadable', details: { artifactId } },
    );
  }
  if (stat.size > FREEZE_MAX_SINGLE_SOURCE_BYTES) {
    throw new ContractError(
      ERROR_CODES.TOO_LARGE,
      `上游来源 ${artifactId} 大小 ${stat.size} UTF-8 字节，超过单件上限 ${FREEZE_MAX_SINGLE_SOURCE_BYTES} 字节。`,
      {
        reason: 'source_too_large',
        details: {
          artifactId,
          requiredBytes: stat.size,
          limitBytes: FREEZE_MAX_SINGLE_SOURCE_BYTES,
        },
      },
    );
  }
  const text = fs.readFileSync(realFile, 'utf8').trim();
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${artifactId} 归档内容为空。`,
      { reason: 'source_artifact_missing', details: { artifactId } },
    );
  }
  if (bytes > FREEZE_MAX_SINGLE_SOURCE_BYTES) {
    throw new ContractError(
      ERROR_CODES.TOO_LARGE,
      `上游来源 ${artifactId} 大小 ${bytes} UTF-8 字节，超过单件上限 ${FREEZE_MAX_SINGLE_SOURCE_BYTES} 字节。`,
      {
        reason: 'source_too_large',
        details: {
          artifactId,
          requiredBytes: bytes,
          limitBytes: FREEZE_MAX_SINGLE_SOURCE_BYTES,
        },
      },
    );
  }
  return bytes;
}

export function measureChangesArchiveBytes(params: {
  readonly runId: string;
  readonly runsDir?: string;
  readonly artifactId: string;
  readonly platform: NodeJS.Platform;
}): number {
  const { runId, runsDir, artifactId, platform } = params;
  if (!runsDir) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${artifactId} 缺少 runsDir，无法校验冻结变更归档。`,
      { reason: 'source_runs_dir_missing', details: { artifactId } },
    );
  }
  const loaded = loadRequiredFrozenChangesArchive({
    runsDir,
    runId,
    maxBytes: FREEZE_MAX_SINGLE_SOURCE_BYTES,
    platform,
  });
  if (!loaded.ok) {
    if (loaded.code === 'too_large') {
      throw new ContractError(
        ERROR_CODES.TOO_LARGE,
        `上游来源 ${artifactId} 大小 ${loaded.actualBytes} UTF-8 字节，超过单件上限 ${FREEZE_MAX_SINGLE_SOURCE_BYTES} 字节。`,
        {
          reason: 'source_too_large',
          details: {
            artifactId,
            requiredBytes: loaded.actualBytes,
            limitBytes: FREEZE_MAX_SINGLE_SOURCE_BYTES,
          },
        },
      );
    }
    const reasonMap = {
      escape: 'changes_archive_escape',
      missing: 'changes_archive_missing',
      incomplete: 'changes_archive_incomplete',
      invalid: 'changes_archive_invalid',
      unreadable: 'changes_archive_unreadable',
    } as const;
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${artifactId} 冻结变更归档不可完整交付：${loaded.message}`,
      { reason: reasonMap[loaded.code], details: { artifactId } },
    );
  }
  return loaded.bytes;
}

export function measurePostBytes(params: {
  readonly post: RawPostRow;
  readonly runsDir?: string;
  readonly platform: NodeJS.Platform;
}): number {
  const { post, runsDir, platform } = params;
  const payload = parseJsonObject(post.payload_json);
  const artifactId = `post:#${post.id}`;

  const assertSingleLimit = (text: string): number => {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > FREEZE_MAX_SINGLE_SOURCE_BYTES) {
      throw new ContractError(
        ERROR_CODES.TOO_LARGE,
        `上游来源 ${artifactId} 大小 ${bytes} UTF-8 字节，超过单件上限 ${FREEZE_MAX_SINGLE_SOURCE_BYTES} 字节。`,
        {
          reason: 'source_too_large',
          details: { artifactId, requiredBytes: bytes, limitBytes: FREEZE_MAX_SINGLE_SOURCE_BYTES },
        },
      );
    }
    return bytes;
  };

  // 仅 reply / delivery 帖读取归档 report.md；question / note / control 即使带 source_run_id 也严禁误拉发问者报告
  if (post.kind === 'reply' || post.kind === 'delivery') {
    const direct = nonEmpty(payload['text']) ?? nonEmpty(payload['body']);
    if (direct !== undefined) {
      return assertSingleLimit(direct);
    }
    const reportPath =
      nonEmpty(payload['reportPath']) ??
      nonEmpty(payload['artifactPath']) ??
      (post.source_run_id && runsDir ? path.join(runsDir, post.source_run_id, 'report.md') : undefined);
    if (
      reportPath !== undefined &&
      (nonEmpty(payload['reportPath']) || nonEmpty(payload['artifactPath']) || fs.existsSync(reportPath))
    ) {
      return measureAnchoredReportFileBytes({ filePath: reportPath, runsDir, artifactId, platform });
    }
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `上游来源 ${artifactId} 缺少完整正文或归档报告（禁止以截断预览冒充完整交付）。`,
      { reason: 'source_artifact_missing', details: { artifactId } },
    );
  }

  const ownText =
    nonEmpty(payload['text']) ??
    nonEmpty(payload['body']) ??
    nonEmpty(payload['question']) ??
    nonEmpty(payload['nextStep']) ??
    nonEmpty(payload['message']) ??
    nonEmpty(payload['summary']);
  if (ownText !== undefined) {
    return assertSingleLimit(ownText);
  }

  throw new ContractError(
    ERROR_CODES.INVALID_INPUT,
    `上游来源 ${artifactId} 缺少完整自身正文（禁止以截断预览或发问者报告冒充）。`,
    { reason: 'source_artifact_missing', details: { artifactId } },
  );
}

const SALON_CONVERGED_REASONS: ReadonlySet<string> = new Set([
  'salon_converged',
  'salon_completed',
]);

/**
 * 核实上游 salon Case 是否存在真实收敛退出事实（无论当前 state 为 waiting 还是 closed）：
 * - 跳过单纯的 action='close' 闭案控制帖，审查其之前最近一条非 close 控制帖/退出事实；
 * - 若收敛后又发生过新的 resume 或新的公开 salon_turn 回复但未再次收敛，一律判定未收敛；
 * - 未收敛即经 close 闭案的 salon（如 max_rounds_reached / ask_human / manual_pause 后 close）严格 Fail-Closed 拒收。
 */
export function resolveVerifiedSalonConvergence(
  db: SqliteDatabaseLike,
  caseRow: RawCaseRow,
): {
  readonly converged: boolean;
  readonly reason: string;
  readonly convergedControlPostId?: number;
  readonly anchorSourceRunId?: string;
} {
  const controlRows = db
    .prepare(
      `SELECT id, payload_json, receipt_json
       FROM posts
       WHERE case_id = ? AND kind = 'control'
       ORDER BY id DESC`,
    )
    .all(caseRow.id) as Array<{ id: number; payload_json: string; receipt_json: string | null }>;

  let sawAnyNonCloseExitOrResume = false;
  let sawCloseControl = false;
  for (const row of controlRows) {
    const payload = parseJsonObject(row.payload_json);
    const receipt = row.receipt_json ? parseJsonObject(row.receipt_json) : {};
    const action = typeof payload['action'] === 'string' ? payload['action'] : '';
    if (action === 'close') {
      sawCloseControl = true;
      continue;
    }
    if (action === 'resume') {
      // 最近一条非 close 控制帖是 resume，说明恢复讨论后尚未产生新的收敛结算
      return { converged: false, reason: 'salon_not_converged_after_resume' };
    }
    const rawExit = (payload['exit'] ?? receipt['exit'] ?? payload['exitFact'] ?? receipt['exitFact']) as
      | Record<string, unknown>
      | undefined;
    if (!rawExit || typeof rawExit !== 'object') {
      if (action === 'start') break;
      continue;
    }
    sawAnyNonCloseExitOrResume = true;
    const exitReason = typeof rawExit['reason'] === 'string' ? rawExit['reason'] : '';
    const exitClass = typeof rawExit['class'] === 'string' ? rawExit['class'] : undefined;
    const isConvergedExit =
      SALON_CONVERGED_REASONS.has(exitReason) &&
      (exitClass === undefined || exitClass === 'converged');
    if (!isConvergedExit) {
      return { converged: false, reason: exitReason || String(exitClass ?? 'not_converged') };
    }
    // 核验该收敛控制帖之后无更新的 salon_turn 回复（防未记录控制的后续公开讨论绕过）
    const newerReply = db
      .prepare(
        `SELECT id FROM posts
         WHERE case_id = ? AND kind = 'reply' AND id > ?
           AND json_extract(payload_json, '$.stage') = 'salon_turn'
           AND COALESCE(json_extract(payload_json, '$.via'), '') != 'ask_reply'
           AND COALESCE(json_extract(payload_json, '$.inline'), 0) != 1
         LIMIT 1`,
      )
      .get(caseRow.id, row.id) as { id: number } | undefined;
    if (newerReply) {
      return { converged: false, reason: 'salon_replies_after_convergence' };
    }
    const anchorObj =
      rawExit['anchor'] && typeof rawExit['anchor'] === 'object' && !Array.isArray(rawExit['anchor'])
        ? (rawExit['anchor'] as Record<string, unknown>)
        : undefined;
    const anchorSourceRunId =
      typeof anchorObj?.['sourceRunId'] === 'string' && anchorObj['sourceRunId'].trim().length > 0
        ? anchorObj['sourceRunId'].trim()
        : undefined;
    return {
      converged: true,
      reason: exitReason,
      convergedControlPostId: row.id,
      ...(anchorSourceRunId ? { anchorSourceRunId } : {}),
    };
  }

  // 兼容极简历史库/无控制帖合成 waiting 记录；已闭案（含 close(reason='salon_converged')）绝不以 cases.reason 冒充真实收敛事实
  if (
    !sawAnyNonCloseExitOrResume &&
    !sawCloseControl &&
    caseRow.state === 'waiting' &&
    caseRow.reason &&
    SALON_CONVERGED_REASONS.has(caseRow.reason)
  ) {
    return { converged: true, reason: caseRow.reason };
  }
  return { converged: false, reason: sawCloseControl ? 'salon_closed_without_convergence' : (caseRow.reason ?? 'salon_not_converged') };
}

export function loadCaseRow(db: SqliteDatabaseLike, caseId: string): RawCaseRow {
  const row = db
    .prepare(
      `SELECT id, template, state, reason, segment, revision, current_v, current_q,
              project_root, brief, title, config_json, members_json
       FROM cases WHERE id = ?`,
    )
    .get(caseId) as RawCaseRow | undefined;
  if (!row) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到上游来源 Case：${caseId}`, {
      reason: 'source_case_not_found',
      details: { caseId },
    });
  }
  return row;
}

export function loadRunWithWs(db: SqliteDatabaseLike, runId: string): RawRunWithWsRow {
  const row = db
    .prepare(
      `SELECT r.id, r.case_id, r.member_id, r.status, r.input_json, r.result_json,
              w.kind AS ws_kind, w.checkout_root AS ws_checkout_root,
              w.checkout_key AS ws_checkout_key, w.lifecycle_json AS ws_lifecycle_json
       FROM runs r
       LEFT JOIN workspaces w ON w.id = r.workspace_id
       WHERE r.id = ?`,
    )
    .get(runId) as RawRunWithWsRow | undefined;
  if (!row) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到上游来源 Run：${runId}`, {
      reason: 'source_run_not_found',
      details: { runId },
    });
  }
  return row;
}

export function freezeSinglePostArtifact(params: {
  readonly post: RawPostRow;
  readonly label?: string;
  readonly runsDir?: string;
  readonly platform: NodeJS.Platform;
}): FrozenSourceArtifact {
  const bytes = measurePostBytes({
    post: params.post,
    runsDir: params.runsDir,
    platform: params.platform,
  });
  return {
    sourceKey: buildFrozenSourceKey({ artifactKind: 'post', postId: params.post.id }),
    artifactKind: 'post',
    sourceCaseId: params.post.case_id,
    ...(params.post.source_run_id ? { sourceRunId: params.post.source_run_id } : {}),
    postId: params.post.id,
    ...(params.post.from_member ? { fromMember: params.post.from_member } : {}),
    ...(params.label ? { label: params.label } : {}),
    bytes,
  };
}
