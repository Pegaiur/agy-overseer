// packages/store/src/source-freeze.ts — 跨案 sources[] 受理期确定性展开、同检出/盲审隔离核验与 64/128 KiB 预算预检（零写副作用）

import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  buildFrozenSourceKey,
  type FrozenSourceArtifact,
  type NormalizedCaseSourceInput,
  type ResolvedCaseSourceEntry,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import {
  FREEZE_MAX_SINGLE_SOURCE_BYTES,
  FREEZE_MAX_TOTAL_SOURCES_BYTES,
  assertSameCheckout,
  freezeSinglePostArtifact,
  loadCaseRow,
  loadRunWithWs,
  measureAnchoredReportFileBytes,
  measureChangesArchiveBytes,
  nonEmpty,
  resolveCaseCheckoutRoot,
  resolveOriginCheckoutForRun,
  resolveVerifiedSalonConvergence,
  type RawCaseRow,
  type RawPostRow,
} from './source-freeze-helpers.ts';
import {
  buildBlindVisibilityContext,
  checkRunEligibleForWorkerSource,
  isPostVisibleToWorker,
} from './visibility.ts';
import { queryUnresolvedUnknownRunIds } from './writes-primitives.ts';
import {
  loadEffectiveDeliveryForCase,
  loadLatestSegmentExitFact,
} from './writes-resume-context.ts';

export { FREEZE_MAX_SINGLE_SOURCE_BYTES, FREEZE_MAX_TOTAL_SOURCES_BYTES };

/**
 * 轻量只读提取圆桌参与席 ID（兼容含 canHandover 的历史 V5 存量名册与含 seatKind/slotIndex 的 V6 冻结名册，
 * 绝不送回严格输入校验 compileCasePlan）。
 */
function extractSalonParticipantsFromMembersJson(membersJson: string): readonly string[] {
  const rawMembers = parseJsonArray<Record<string, unknown>>(membersJson);
  const allIds: string[] = [];
  const nonAdvisors: string[] = [];
  for (let i = 0; i < rawMembers.length; i += 1) {
    const m = rawMembers[i];
    if (!m || typeof m !== 'object') continue;
    const id =
      typeof m['id'] === 'string' && m['id'].trim().length > 0 ? m['id'].trim() : `m${i + 1}`;
    allIds.push(id);
    const role = typeof m['role'] === 'string' ? m['role'] : 'peer';
    const access = typeof m['access'] === 'string' ? m['access'] : 'read';
    if (!(role === 'advisor' && access === 'read')) {
      nonAdvisors.push(id);
    }
  }
  return nonAdvisors.length > 0 ? nonAdvisors : allIds;
}

export interface FreezeCaseSourcesInput {
  readonly sources: readonly NormalizedCaseSourceInput[];
  readonly targetCheckoutRoot: string;
  readonly targetCheckoutKey?: string;
  readonly runsDir?: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * 受理期确定性冻结 sources[]（只读，在建树与占写锁前执行）：
 * - 校验同检出、未公开盲审隔离、上游状态确定性、完整归档存在性；
 * - 单件上限 64 KiB、全部必需工件去重合计上限 128 KiB，超限即刻抛 TOO_LARGE（零副作用）；
 * - 返回冻结后的 ResolvedCaseSourceEntry[] 写入新案 config_json，同号重放绝不重展。
 */
export function freezeCaseSourcesRead(
  db: SqliteDatabaseLike,
  input: FreezeCaseSourcesInput,
): readonly ResolvedCaseSourceEntry[] {
  const platform = input.platform ?? process.platform;
  const resolvedEntries: ResolvedCaseSourceEntry[] = [];
  const dedupedBytesByKey = new Map<string, { readonly artifactId: string; readonly bytes: number }>();

  const registerArtifactForBudget = (artifact: FrozenSourceArtifact): void => {
    if (dedupedBytesByKey.has(artifact.sourceKey)) return;
    const artifactId =
      artifact.artifactKind === 'post' && artifact.postId !== undefined
        ? `post:#${artifact.postId}`
        : `run:${artifact.sourceRunId ?? 'unknown'}:${artifact.mode ?? 'default'}`;
    dedupedBytesByKey.set(artifact.sourceKey, { artifactId, bytes: artifact.bytes });
  };

  /** 按实际产出帖子的 source_run_id 核验产生期物理检出归属（全缺运行行时才回退 Case 检出根）。 */
  const assertPostsOriginSameCheckout = (
    posts: readonly RawPostRow[],
    caseRow: RawCaseRow,
    sourceDesc: string,
  ): void => {
    const checkedRunIds = new Set<string>();
    let checkedAnyRun = false;
    for (const p of posts) {
      if (!p.source_run_id || checkedRunIds.has(p.source_run_id)) continue;
      checkedRunIds.add(p.source_run_id);
      try {
        const runRow = loadRunWithWs(db, p.source_run_id);
        const originCheckout = resolveOriginCheckoutForRun(runRow, caseRow.project_root, platform);
        assertSameCheckout({
          sourceDesc,
          sourceCheckoutRoot: originCheckout.checkoutRoot,
          sourceCheckoutKey: originCheckout.checkoutKey,
          targetCheckoutRoot: input.targetCheckoutRoot,
          targetCheckoutKey: input.targetCheckoutKey,
          platform,
        });
        checkedAnyRun = true;
      } catch (err) {
        if (err instanceof ContractError && err.reason === 'source_checkout_mismatch') {
          throw err;
        }
      }
    }
    if (!checkedAnyRun) {
      const srcCheckout = resolveCaseCheckoutRoot(db, caseRow, platform);
      assertSameCheckout({
        sourceDesc,
        sourceCheckoutRoot: srcCheckout.checkoutRoot,
        sourceCheckoutKey: srcCheckout.checkoutKey,
        targetCheckoutRoot: input.targetCheckoutRoot,
        targetCheckoutKey: input.targetCheckoutKey,
        platform,
      });
    }
  };

  for (const item of input.sources) {
    if (item.kind === 'post') {
      const post = db
        .prepare(
          `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
           FROM posts WHERE id = ?`,
        )
        .get(item.postId) as RawPostRow | undefined;
      if (!post) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到上游来源帖子 #${item.postId}。`, {
          reason: 'source_post_not_found',
          details: { postId: item.postId },
        });
      }
      if (post.kind === 'control') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `上游来源帖子 #${item.postId} 为控制帖，不支持作为交接材料。`,
          { reason: 'source_post_unsupported', details: { postId: item.postId } },
        );
      }
      const caseRow = loadCaseRow(db, post.case_id);
      const vis = buildBlindVisibilityContext(db, caseRow.id, caseRow.state);
      if (!isPostVisibleToWorker(vis, post.id)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游来源帖子 #${item.postId} 归属未公开盲审，禁止引用。`,
          { reason: 'blind_review_pending', details: { postId: item.postId, caseId: caseRow.id } },
        );
      }
      const artifacts: FrozenSourceArtifact[] = [];
      if (post.kind === 'gather') {
        const gp = parseJsonObject(post.payload_json);
        const rawIdsPrecheck = gp['replyPostIds'];
        const childPostsForOrigin: RawPostRow[] = [];
        if (Array.isArray(rawIdsPrecheck)) {
          for (const rid of rawIdsPrecheck) {
            if (typeof rid !== 'number' || !Number.isSafeInteger(rid) || rid < 1) continue;
            const child = db
              .prepare(
                `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
                 FROM posts WHERE id = ? AND case_id = ?`,
              )
              .get(rid, caseRow.id) as RawPostRow | undefined;
            if (child && isPostVisibleToWorker(vis, child.id)) {
              childPostsForOrigin.push(child);
            }
          }
        }
        assertPostsOriginSameCheckout(childPostsForOrigin, caseRow, `post:#${item.postId}`);

        if (gp['incomplete'] === true || (Array.isArray(gp['missingMembers']) && gp['missingMembers'].length > 0)) {
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `上游广播帖 #${item.postId} 为局部公开（incomplete），拒绝作为确定性交接来源。`,
            { reason: 'source_case_incomplete', details: { postId: item.postId } },
          );
        }
        const rawIds = gp['replyPostIds'];
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `上游广播帖 #${item.postId} 缺少有效 replyPostIds。`,
            { reason: 'source_case_no_output', details: { postId: item.postId } },
          );
        }
        for (const rid of rawIds) {
          if (typeof rid !== 'number' || !Number.isSafeInteger(rid) || rid < 1) continue;
          const child = db
            .prepare(
              `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
               FROM posts WHERE id = ? AND case_id = ?`,
            )
            .get(rid, caseRow.id) as RawPostRow | undefined;
          if (!child || !isPostVisibleToWorker(vis, child.id)) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `上游广播帖 #${item.postId} 引用的答卷 #${rid} 缺失或未公开。`,
              { reason: 'blind_review_pending', details: { postId: rid } },
            );
          }
          const frozen = freezeSinglePostArtifact({
            post: child,
            label: item.label,
            runsDir: input.runsDir,
            platform,
          });
          registerArtifactForBudget(frozen);
          artifacts.push(frozen);
        }
      } else {
        assertPostsOriginSameCheckout([post], caseRow, `post:#${item.postId}`);
        const frozen = freezeSinglePostArtifact({
          post,
          label: item.label,
          runsDir: input.runsDir,
          platform,
        });
        registerArtifactForBudget(frozen);
        artifacts.push(frozen);
      }

      resolvedEntries.push({
        kind: 'post',
        sourceCaseId: caseRow.id,
        sourceSegment: caseRow.segment,
        sourceRevision: caseRow.revision,
        requestedPostId: item.postId,
        ...(item.label ? { label: item.label } : {}),
        artifacts,
      });
      continue;
    }

    if (item.kind === 'run') {
      const runRow = loadRunWithWs(db, item.runId);
      const eligibility = checkRunEligibleForWorkerSource(db, runRow.id);
      if (!eligibility.eligible) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游来源运行 ${item.runId} 归属未公开盲审，禁止引用。`,
          { reason: 'blind_review_pending', details: { runId: item.runId } },
        );
      }
      if (runRow.status !== 'completed') {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游来源运行 ${item.runId} 状态为 ${runRow.status}（非 completed），拒绝交接。`,
          { reason: 'source_run_not_completed', details: { runId: item.runId, status: runRow.status } },
        );
      }
      const caseRow = loadCaseRow(db, runRow.case_id);
      const originCheckout = resolveOriginCheckoutForRun(runRow, caseRow.project_root, platform);
      assertSameCheckout({
        sourceDesc: `run:${item.runId}`,
        sourceCheckoutRoot: originCheckout.checkoutRoot,
        sourceCheckoutKey: originCheckout.checkoutKey,
        targetCheckoutRoot: input.targetCheckoutRoot,
        targetCheckoutKey: input.targetCheckoutKey,
        platform,
      });

      let artifact: FrozenSourceArtifact;
      if (item.mode === 'changes') {
        if (runRow.ws_kind !== 'worktree') {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `来源 ${item.runId} 的 mode="changes" 仅支持 worktree 运行。`,
            { reason: 'source_changes_requires_worktree', details: { runId: item.runId } },
          );
        }
        const bytes = measureChangesArchiveBytes({
          runId: runRow.id,
          runsDir: input.runsDir,
          artifactId: `run:${runRow.id}:changes`,
          platform,
        });
        artifact = {
          sourceKey: buildFrozenSourceKey({
            artifactKind: 'run_changes',
            sourceRunId: runRow.id,
            mode: 'changes',
          }),
          artifactKind: 'run_changes',
          sourceCaseId: caseRow.id,
          sourceRunId: runRow.id,
          mode: 'changes',
          fromMember: runRow.member_id,
          ...(item.label ? { label: item.label } : {}),
          bytes,
        };
      } else {
        const resObj = runRow.result_json ? parseJsonObject(runRow.result_json) : {};
        const reportPath =
          nonEmpty(resObj['artifactPath']) ??
          nonEmpty(resObj['reportPath']) ??
          (input.runsDir ? path.join(input.runsDir, runRow.id, 'report.md') : undefined);
        if (!reportPath) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `上游来源运行 ${runRow.id} 缺少可读归档报告 report.md。`,
            { reason: 'source_report_missing', details: { runId: runRow.id } },
          );
        }
        const bytes = measureAnchoredReportFileBytes({
          filePath: reportPath,
          runsDir: input.runsDir,
          artifactId: `run:${runRow.id}:default`,
          platform,
        });
        artifact = {
          sourceKey: buildFrozenSourceKey({
            artifactKind: 'run_report',
            sourceRunId: runRow.id,
            mode: 'default',
          }),
          artifactKind: 'run_report',
          sourceCaseId: caseRow.id,
          sourceRunId: runRow.id,
          mode: 'default',
          fromMember: runRow.member_id,
          ...(item.label ? { label: item.label } : {}),
          bytes,
        };
      }

      registerArtifactForBudget(artifact);
      resolvedEntries.push({
        kind: 'run',
        sourceCaseId: caseRow.id,
        sourceSegment: caseRow.segment,
        sourceRevision: caseRow.revision,
        requestedRunId: runRow.id,
        mode: item.mode,
        ...(item.label ? { label: item.label } : {}),
        artifacts: [artifact],
      });
      continue;
    }

    // item.kind === 'case'
    const caseRow = loadCaseRow(db, item.caseId);
    if (caseRow.state !== 'waiting' && caseRow.state !== 'closed') {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `上游 Case ${caseRow.id} 当前状态为 ${caseRow.state}（仅接受 waiting / closed 已停靠 Case）。`,
        { reason: 'source_case_running', details: { caseId: caseRow.id, state: caseRow.state } },
      );
    }
    const unresolved = queryUnresolvedUnknownRunIds(db, caseRow.id);
    if (unresolved.length > 0) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `上游 Case ${caseRow.id} 存在未释放的 unknown 运行占位，拒绝交接。`,
        { reason: 'unresolved_runs', details: { caseId: caseRow.id, unresolvedRunIds: unresolved } },
      );
    }
    let earlySrcCheckout = resolveCaseCheckoutRoot(db, caseRow, platform);
    if (caseRow.template !== 'salon' && caseRow.template !== 'consult' && caseRow.current_v > 0) {
      const currentVPost = db
        .prepare(`SELECT source_run_id FROM posts WHERE id = ? AND case_id = ?`)
        .get(caseRow.current_v, caseRow.id) as { source_run_id: string | null } | undefined;
      if (currentVPost?.source_run_id) {
        try {
          const currentVRun = loadRunWithWs(db, currentVPost.source_run_id);
          earlySrcCheckout = resolveOriginCheckoutForRun(currentVRun, caseRow.project_root, platform);
        } catch {
          // 孤立 source_run_id 时回退 resolveCaseCheckoutRoot
        }
      }
    }
    assertSameCheckout({
      sourceDesc: `case:${caseRow.id}`,
      sourceCheckoutRoot: earlySrcCheckout.checkoutRoot,
      sourceCheckoutKey: earlySrcCheckout.checkoutKey,
      targetCheckoutRoot: input.targetCheckoutRoot,
      targetCheckoutKey: input.targetCheckoutKey,
      platform,
    });

    const vis = buildBlindVisibilityContext(db, caseRow.id, caseRow.state);
    if (vis.blockingBlind.blocked || vis.blockingBlind.state === 'failed_incomplete') {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `上游 Case ${caseRow.id} 存在未公开盲审卷，拒绝交接。`,
        {
          reason: 'blind_review_pending',
          details: { caseId: caseRow.id, solicitPostId: vis.blockingBlind.solicitPostId },
        },
      );
    }

    const cfg = parseJsonObject(caseRow.config_json);
    const exitFact =
      caseRow.state === 'waiting'
        ? loadLatestSegmentExitFact(db, caseRow.id, caseRow.segment, caseRow.reason, caseRow.template, cfg)
        : null;
    if (caseRow.state === 'waiting') {
      const exitClass = exitFact?.class;
      const exitReason = exitFact?.reason ?? caseRow.reason ?? '';
      const isAmbiguousWaiting =
        exitClass === 'fault' ||
        exitClass === 'interrupted' ||
        exitReason === 'ask_human' ||
        exitReason === 'write_delivery_unverified' ||
        exitReason === 'review_incomplete' ||
        exitReason === 'blind_review_pending';
      if (isAmbiguousWaiting) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 当前处于未收敛/异常停靠状态（${exitReason || String(exitClass)}），拒绝确定性展开。`,
          { reason: 'source_case_ambiguous_state', details: { caseId: caseRow.id, reason: exitReason } },
        );
      }
    }

    const artifacts: FrozenSourceArtifact[] = [];

    if (caseRow.template === 'salon') {
      const salonConv = resolveVerifiedSalonConvergence(db, caseRow);
      if (!salonConv.converged || (caseRow.state === 'waiting' && exitFact?.class !== 'converged')) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游圆桌 Case ${caseRow.id} 尚未真实收敛（state=${caseRow.state}, reason=${salonConv.reason}），拒绝交接。`,
          {
            reason: 'source_case_not_converged',
            details: { caseId: caseRow.id, state: caseRow.state, reason: salonConv.reason },
          },
        );
      }
      const participantSet = new Set(extractSalonParticipantsFromMembersJson(caseRow.members_json));
      const replyRows = db
        .prepare(
          `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
           FROM posts WHERE case_id = ? AND kind = 'reply' ORDER BY id ASC`,
        )
        .all(caseRow.id) as RawPostRow[];

      const validSalonReplies: Array<{ readonly post: RawPostRow; readonly round: number }> = [];
      let maxRound = 0;
      let anchorRound: number | undefined;
      for (const r of replyRows) {
        if (salonConv.convergedControlPostId !== undefined && r.id > salonConv.convergedControlPostId) {
          continue;
        }
        if (!r.from_member || !participantSet.has(r.from_member)) continue;
        if (!isPostVisibleToWorker(vis, r.id)) continue;
        const rp = parseJsonObject(r.payload_json);
        if (rp['stage'] !== 'salon_turn') continue;
        if (rp['via'] === 'ask_reply' || rp['inline'] === true) continue;
        if (rp['supersededReply'] === true) continue;
        if (typeof rp['actionError'] === 'string' && rp['actionError'].length > 0) continue;
        const round =
          typeof rp['round'] === 'number' && Number.isSafeInteger(rp['round']) && rp['round'] >= 1
            ? rp['round']
            : 1;
        if (round > maxRound) maxRound = round;
        if (salonConv.anchorSourceRunId && r.source_run_id === salonConv.anchorSourceRunId) {
          anchorRound = round;
        }
        validSalonReplies.push({ post: r, round });
      }
      const targetRound = anchorRound ?? maxRound;
      const convergedRoundPosts = validSalonReplies
        .filter((entry) => entry.round === targetRound)
        .map((entry) => entry.post);
      if (convergedRoundPosts.length === 0) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游圆桌 Case ${caseRow.id} 无收敛公开轮参与席有效发言，拒绝交接。`,
          { reason: 'source_case_no_output', details: { caseId: caseRow.id } },
        );
      }
      assertPostsOriginSameCheckout(convergedRoundPosts, caseRow, `case:${caseRow.id}`);
      for (const post of convergedRoundPosts) {
        const frozen = freezeSinglePostArtifact({
          post,
          label: item.label,
          runsDir: input.runsDir,
          platform,
        });
        registerArtifactForBudget(frozen);
        artifacts.push(frozen);
      }
    } else if (caseRow.template === 'consult') {
      if (caseRow.current_q > 0 && vis.unpublishedSolicitIds.has(caseRow.current_q)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游盲审 Case ${caseRow.id} 当前征询 Q${caseRow.current_q} 尚未公开，拒绝交接。`,
          { reason: 'blind_review_pending', details: { caseId: caseRow.id, solicitPostId: caseRow.current_q } },
        );
      }
      const gatherRow = (
        caseRow.current_q > 0
          ? db
              .prepare(
                `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
                 FROM posts
                 WHERE case_id = ? AND kind = 'gather' AND ref_post_id = ?
                   AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
                 ORDER BY id DESC LIMIT 1`,
              )
              .get(caseRow.id, caseRow.current_q)
          : db
              .prepare(
                `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
                 FROM posts
                 WHERE case_id = ? AND kind = 'gather'
                   AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
                 ORDER BY id DESC LIMIT 1`,
              )
              .get(caseRow.id)
      ) as RawPostRow | undefined;

      if (!gatherRow) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 尚无有效已公开广播产出，拒绝交接。`,
          { reason: 'source_case_no_output', details: { caseId: caseRow.id } },
        );
      }
      const gp = parseJsonObject(gatherRow.payload_json);
      if (gp['incomplete'] === true || (Array.isArray(gp['missingMembers']) && gp['missingMembers'].length > 0)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 仅为局部公开盲审（incomplete），拒绝作为确定性交接来源。`,
          { reason: 'source_case_incomplete', details: { caseId: caseRow.id, gatherPostId: gatherRow.id } },
        );
      }
      const rawReplyIds = gp['replyPostIds'];
      if (!Array.isArray(rawReplyIds) || rawReplyIds.length === 0) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 广播帖 #${gatherRow.id} 缺少有效 replyPostIds。`,
          { reason: 'source_case_no_output', details: { caseId: caseRow.id, gatherPostId: gatherRow.id } },
        );
      }
      const expandedConsultReplies: RawPostRow[] = [];
      for (const rid of rawReplyIds) {
        if (typeof rid !== 'number' || !Number.isSafeInteger(rid) || rid < 1) continue;
        const replyPost = db
          .prepare(
            `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
             FROM posts WHERE id = ? AND case_id = ?`,
          )
          .get(rid, caseRow.id) as RawPostRow | undefined;
        if (!replyPost || !isPostVisibleToWorker(vis, replyPost.id)) {
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `上游 Case ${caseRow.id} 广播引用的答卷 #${rid} 缺失或未公开。`,
            { reason: 'blind_review_pending', details: { caseId: caseRow.id, postId: rid } },
          );
        }
        expandedConsultReplies.push(replyPost);
      }
      assertPostsOriginSameCheckout(expandedConsultReplies, caseRow, `case:${caseRow.id}`);
      for (const replyPost of expandedConsultReplies) {
        const frozen = freezeSinglePostArtifact({
          post: replyPost,
          label: item.label,
          runsDir: input.runsDir,
          platform,
        });
        registerArtifactForBudget(frozen);
        artifacts.push(frozen);
      }
    } else {
      if (caseRow.template === 'review_loop' && caseRow.current_q > 0 && vis.unpublishedSolicitIds.has(caseRow.current_q)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 存在未公开评审征询 Q${caseRow.current_q}，拒绝交接。`,
          { reason: 'blind_review_pending', details: { caseId: caseRow.id, solicitPostId: caseRow.current_q } },
        );
      }
      const effDelivery = loadEffectiveDeliveryForCase(db, caseRow.id, caseRow.current_v, vis);
      if (!effDelivery) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 无有效交付产出，拒绝交接。`,
          { reason: 'source_case_no_output', details: { caseId: caseRow.id } },
        );
      }
      const deliveryPost = db
        .prepare(
          `SELECT id, case_id, kind, from_member, ref_post_id, source_run_id, payload_json
           FROM posts WHERE id = ? AND case_id = ?`,
        )
        .get(effDelivery.postId, caseRow.id) as RawPostRow | undefined;
      if (!deliveryPost || !isPostVisibleToWorker(vis, deliveryPost.id)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `上游 Case ${caseRow.id} 有效交付帖 #${effDelivery.postId} 不可见或缺失。`,
          { reason: 'source_case_no_output', details: { caseId: caseRow.id } },
        );
      }
      assertPostsOriginSameCheckout([deliveryPost], caseRow, `case:${caseRow.id}`);
      const frozen = freezeSinglePostArtifact({
        post: deliveryPost,
        label: item.label,
        runsDir: input.runsDir,
        platform,
      });
      registerArtifactForBudget(frozen);
      artifacts.push(frozen);
    }

    resolvedEntries.push({
      kind: 'case',
      sourceCaseId: caseRow.id,
      sourceSegment: caseRow.segment,
      sourceRevision: caseRow.revision,
      requestedCaseId: caseRow.id,
      ...(item.label ? { label: item.label } : {}),
      artifacts,
    });
  }

  let totalBytes = 0;
  const allArtifactIds: string[] = [];
  for (const entry of dedupedBytesByKey.values()) {
    totalBytes += entry.bytes;
    allArtifactIds.push(entry.artifactId);
  }
  if (totalBytes > FREEZE_MAX_TOTAL_SOURCES_BYTES) {
    throw new ContractError(
      ERROR_CODES.TOO_LARGE,
      `跨案 sources[] 去重合计 ${totalBytes} UTF-8 字节（涉及 ${allArtifactIds.join('、')}），超过总上限 ${FREEZE_MAX_TOTAL_SOURCES_BYTES} 字节。`,
      {
        reason: 'source_too_large',
        details: {
          oversizedArtifactIds: allArtifactIds,
          totalRequiredBytes: totalBytes,
          totalLimitBytes: FREEZE_MAX_TOTAL_SOURCES_BYTES,
        },
      },
    );
  }

  return Object.freeze(resolvedEntries);
}
