// packages/ui/src/review-basis.ts — ReviewBasis 三态、Diff 空态三路分流与 Case 有效交付纯解析（零 DOM、零 React）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  ReviewBasis,
} from '@ovsr/protocol/ui';
import {
  computeBlindHiddenSets,
  isPostBlindHidden,
  isRunBlindHidden,
  isRunBlindHiddenWithDetail,
  type UiBlindHiddenSets,
} from './blind-visibility.ts';
import { extractManifestDisclosure, type ManifestDisclosure } from './diff-manifest.ts';

export type ReviewBasisTone = 'green' | 'amber' | 'red' | 'info' | 'neutral';

export interface ReviewBasisDisplay {
  readonly kind: 'live' | 'frozen' | 'unavailable';
  readonly badgeLabel: string;
  readonly tone: ReviewBasisTone;
  readonly summary: string;
  readonly access?: 'read' | 'write';
  readonly workspaceId?: string | null;
  readonly scope?: readonly string[];
  readonly note?: string | null;
  readonly filesPath?: string;
  readonly diffPath?: string;
  readonly hasChanges?: boolean;
  readonly changedCount?: number;
  readonly addedCount?: number;
  readonly deletedCount?: number;
  readonly baselineTotalCount?: number;
  readonly truncated?: boolean;
  readonly scopeGapsCount?: number;
  readonly outOfScopeCount?: number;
  readonly comparedToRunId?: string | null;
  readonly comparisonLabel?: string | null;
  readonly comparisonTone?: ReviewBasisTone | null;
  readonly reasonCode?: string;
  readonly reasonLabel?: string;
}

export type RunDiffEmptyReason =
  | 'rework_no_change'
  | 'untracked_added_only'
  | 'out_of_scope_or_gaps_only'
  | 'no_baseline_changes';

export type RunNoDiffArtifactReason = 'live_write' | 'live_read' | 'unavailable' | 'no_artifact';

export type RunDiffTabMode =
  | { readonly mode: 'diff_viewer' }
  | {
      readonly mode: 'frozen_empty_patch';
      readonly emptyReason: RunDiffEmptyReason;
      readonly title: string;
      readonly description: string;
      readonly tone: ReviewBasisTone;
    }
  | {
      readonly mode: 'no_diff_artifact';
      readonly reason: RunNoDiffArtifactReason;
      readonly title: string;
      readonly description: string;
      readonly tone: ReviewBasisTone;
    };

export interface RunDiffTabModeInput {
  readonly run: Pick<BoardRunProjection, 'hasDiff' | 'access'>;
  readonly runDetailLoaded: boolean;
  readonly reviewBasis: ReviewBasisDisplay | null;
  readonly diffTotalBytes: number | null;
  readonly diffBufferContent: string;
  readonly diffBufferLoaded: boolean;
  readonly disclosure: ManifestDisclosure | null;
}

export interface CaseDeliveryAttemptInfo {
  readonly postId: number;
  readonly segment: number;
  readonly fromMember: string | null;
  readonly sourceRunId: string | null;
  readonly stage: string | null;
  readonly cycle: number | null;
  readonly status: string | null;
  readonly reason: string | null;
  readonly blindHidden: boolean;
  readonly basis: ReviewBasisDisplay | null;
  readonly disclosure: ManifestDisclosure | null;
}

export interface CaseDeliverySummary {
  readonly hasAnyDelivery: boolean;
  readonly incompleteOrStale: boolean;
  readonly incompleteNotice: string | null;
  readonly currentDelivery: CaseDeliveryAttemptInfo | null;
  readonly currentDeliveryBlindHidden: boolean;
  readonly latestIneffectiveAttempt: CaseDeliveryAttemptInfo | null;
}

export interface DeriveCaseDeliverySummaryInput {
  readonly compact: Pick<
    BoardCompactCaseProjection,
    'caseId' | 'template' | 'blindReviewPending' | 'blockingBlind'
  >;
  readonly full: Pick<
    BoardCaseDetailProjection,
    'caseId' | 'template' | 'currentV' | 'posts' | 'runs' | 'blindReviewPending' | 'blockingBlind'
  > | null;
  readonly blindSets?: UiBlindHiddenSets | null;
  readonly postsIncomplete?: boolean;
  readonly detailStale?: boolean;
  readonly runDetails?: Readonly<Record<string, BoardRunDetailProjection>>;
  readonly runs?: readonly BoardRunProjection[];
}

const UNAVAILABLE_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  missing_baseline_commit: '缺少基准提交（baseline commit），无法生成冻结 Diff 快照',
  worktree_freeze_unavailable: '工作树冻结服务不可用，未能生成冻结 Diff 快照',
  freeze_delivery_failed: '工作树交付冻结失败，未能产出完整 Diff 快照',
  comparison_diff_truncated: '补丁超出大小上限被截断，无法可靠验证与上版交付是否一致',
  comparison_manifest_unreadable: '无法读取交付清单（files.json），无法与上版交付对比',
  comparison_diff_unreadable: '无法读取冻结补丁（diff.patch），无法与上版交付对比',
  comparison_added_file_missing: '新增文件归档缺失，无法与上版交付逐项核验',
  comparison_added_file_truncated: '新增文件归档被截断，无法与上版交付逐字节对比',
  comparison_added_file_unreadable: '新增文件归档不可读，无法与上版交付对比',
  comparison_unavailable: '与上一有效交付对比不可用',
});

const DELIVERY_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  rework_no_change: '返工未检出实质变化（rework_no_change）',
  rework_outcome_missing: '返工缺少显式变更声明（rework_outcome_missing）',
  rework_disputed: '返工存在争议（rework_disputed）',
  review_unverified: '评审依据不可用或待核实（review_unverified）',
  ask_human: '触发人工介入（ask_human）',
  invalid_action: '结束动作非法（invalid_action）',
  action_parse_incomplete: '报告解析不完整（action_parse_incomplete）',
});

function readNonEmptyStr(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return null;
}

function readStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const s = readNonEmptyStr(item);
    if (s) out.push(s);
  }
  return out;
}

/** 格式化 unavailable 规范 reason 为中文说明（未知 code 保留兜底描述）。 */
export function formatUnavailableReviewBasisReason(reason: string): string {
  const trimmed = reason.trim();
  return UNAVAILABLE_REASON_LABELS[trimmed] ?? '冻结评审依据不可用';
}

/** 格式化未生效交付尝试的原因说明。 */
export function formatDeliveryAttemptReason(reason: string | null): string | null {
  if (!reason) return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  return DELIVERY_REASON_LABELS[trimmed] ?? UNAVAILABLE_REASON_LABELS[trimmed] ?? trimmed;
}

/** 严格解析规范 ReviewBasis 三态；缺失或结构非法返回 null，绝不伪造推断。 */
export function parseReviewBasis(raw: unknown): ReviewBasis | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj['kind'];

  if (kind === 'live') {
    const workspaceId = readNonEmptyStr(obj['workspaceId']);
    const scope = readStringList(obj['scope']);
    const note = readNonEmptyStr(obj['note']);
    return {
      kind: 'live',
      ...(workspaceId ? { workspaceId } : {}),
      ...(scope.length > 0 ? { scope } : {}),
      ...(note ? { note } : {}),
    };
  }

  if (kind === 'frozen') {
    const changedCount = readNonNegativeInt(obj['changedCount']);
    const addedCount = readNonNegativeInt(obj['addedCount']);
    const deletedCount = readNonNegativeInt(obj['deletedCount']);
    if (
      changedCount === null ||
      addedCount === null ||
      deletedCount === null ||
      typeof obj['hasChanges'] !== 'boolean'
    ) {
      return null;
    }
    const filesPath = typeof obj['filesPath'] === 'string' ? obj['filesPath'] : '';
    const diffPath = typeof obj['diffPath'] === 'string' ? obj['diffPath'] : '';
    const truncated = obj['truncated'] === true;
    const scopeGapsCount = readNonNegativeInt(obj['scopeGapsCount']);
    const outOfScopeCount = readNonNegativeInt(obj['outOfScopeCount']);
    const comparedToRunId = readNonEmptyStr(obj['comparedToRunId']);
    return {
      kind: 'frozen',
      filesPath,
      diffPath,
      hasChanges: obj['hasChanges'],
      changedCount,
      addedCount,
      deletedCount,
      ...(truncated ? { truncated: true } : {}),
      ...(scopeGapsCount !== null && scopeGapsCount > 0 ? { scopeGapsCount } : {}),
      ...(outOfScopeCount !== null && outOfScopeCount > 0 ? { outOfScopeCount } : {}),
      ...(comparedToRunId ? { comparedToRunId } : {}),
    };
  }

  if (kind === 'unavailable') {
    const reason = readNonEmptyStr(obj['reason']) ?? 'unavailable';
    return {
      kind: 'unavailable',
      reason,
    };
  }

  return null;
}

/** 将规范 ReviewBasis 三态格式化为面向 UI 展示的结构化描述。 */
export function formatReviewBasisDisplay(
  basis: ReviewBasis,
  options?: { readonly access?: 'read' | 'write' | null },
): ReviewBasisDisplay {
  if (basis.kind === 'live') {
    const access: 'read' | 'write' = options?.access === 'read' ? 'read' : 'write';
    if (access === 'read') {
      return {
        kind: 'live',
        access: 'read',
        badgeLabel: '主工作区现场（direct 只读）',
        tone: 'info',
        summary: '只读运行未生成冻结 Diff 快照，直接基于主工作区现场执行。',
        workspaceId: basis.workspaceId ?? null,
        scope: basis.scope ?? [],
        note: basis.note ?? null,
      };
    }
    return {
      kind: 'live',
      access: 'write',
      badgeLabel: '现场未冻结（direct 写运行）',
      tone: 'amber',
      summary: '直接在主工作区修改，未生成冻结 Diff 快照，严禁按 0 变更解读。',
      workspaceId: basis.workspaceId ?? null,
      scope: basis.scope ?? [],
      note: basis.note ?? null,
    };
  }

  if (basis.kind === 'frozen') {
    const baselineTotalCount = basis.changedCount + basis.addedCount + basis.deletedCount;
    const truncated = basis.truncated === true;
    const scopeGapsCount = basis.scopeGapsCount ?? 0;
    const outOfScopeCount = basis.outOfScopeCount ?? 0;
    const comparedToRunId = basis.comparedToRunId ?? null;
    const hasComparison = comparedToRunId !== null;
    const comparisonLabel = hasComparison
      ? basis.hasChanges
        ? '相对上版存在实质变化'
        : '相对上版无实质变化'
      : null;
    const comparisonTone: ReviewBasisTone | null = hasComparison
      ? basis.hasChanges
        ? 'green'
        : 'amber'
      : null;
    const hasCaveat = truncated || scopeGapsCount > 0 || outOfScopeCount > 0;
    const tone: ReviewBasisTone =
      hasCaveat || (hasComparison && !basis.hasChanges) ? 'amber' : 'green';

    let summary: string;
    if (hasComparison) {
      if (!basis.hasChanges) {
        summary =
          baselineTotalCount > 0
            ? '相对基线存在文件变更，但与上版交付相比无实质变化（hasChanges = false）。'
            : '相对基线与上版交付均无文件变更。';
      } else {
        summary = '已冻结文件清单与补丁快照，相对上版交付检出实质变化。';
      }
    } else if (baselineTotalCount > 0) {
      summary = '已基于基准提交冻结文件清单与补丁快照。';
    } else {
      summary = '已基于基准提交冻结快照，范围内相对基线无文件变更。';
    }

    return {
      kind: 'frozen',
      badgeLabel: '已冻结快照（frozen）',
      tone,
      summary,
      filesPath: basis.filesPath,
      diffPath: basis.diffPath,
      hasChanges: basis.hasChanges,
      changedCount: basis.changedCount,
      addedCount: basis.addedCount,
      deletedCount: basis.deletedCount,
      baselineTotalCount,
      truncated,
      scopeGapsCount,
      outOfScopeCount,
      comparedToRunId,
      comparisonLabel,
      comparisonTone,
    };
  }

  const reasonCode = basis.reason;
  const reasonLabel = formatUnavailableReviewBasisReason(reasonCode);
  const tone: ReviewBasisTone = reasonCode.startsWith('comparison_') ? 'amber' : 'red';
  return {
    kind: 'unavailable',
    badgeLabel: '冻结不可用（unavailable）',
    tone,
    summary: `${reasonLabel}（${reasonCode}）`,
    reasonCode,
    reasonLabel,
  };
}

/**
 * 解析单条 Run 的 ReviewBasis 展示对象：
 * - blindHidden === true 严格短路返回 null（零计数/路径/reason/scopeGaps）；
 * - 缺失或非法 reviewBasis 返回 null，严禁伪造推断。
 */
export function deriveRunReviewBasis(
  run: Pick<BoardRunProjection, 'access' | 'result'> | null | undefined,
  blindHidden: boolean,
): ReviewBasisDisplay | null {
  if (blindHidden || !run) return null;
  const parsed = parseReviewBasis(run.result?.['reviewBasis']);
  if (!parsed) return null;
  return formatReviewBasisDisplay(parsed, { access: run.access });
}

/**
 * 计算 RunDetailView 变更 Diff Tab 的严格三路分流：
 * - 路 A（diff_viewer）：非空补丁或未证实 0 字节且 run.hasDiff（含 unavailable + 可读补丁共存）；
 * - 路 B（frozen_empty_patch）：已证实 0 字节 diff.patch 或 !run.hasDiff && frozen，按 4 类精细空态分流；
 * - 路 C（no_diff_artifact）：!run.hasDiff 且非 frozen，按 live（写/只读）/ unavailable / 无产物诚实渲染。
 */
export function deriveRunDiffTabMode(input: RunDiffTabModeInput): RunDiffTabMode {
  const {
    run,
    runDetailLoaded,
    reviewBasis,
    diffTotalBytes,
    diffBufferContent,
    diffBufferLoaded,
    disclosure,
  } = input;

  const hasNonEmptyContent = diffBufferContent.length > 0;
  const confirmedZeroBytePatch =
    run.hasDiff &&
    !hasNonEmptyContent &&
    diffTotalBytes === 0 &&
    (runDetailLoaded || diffBufferLoaded);

  if (confirmedZeroBytePatch || (!run.hasDiff && reviewBasis?.kind === 'frozen')) {
    const isReworkNoChange =
      reviewBasis?.kind === 'frozen' &&
      Boolean(reviewBasis.comparedToRunId) &&
      reviewBasis.hasChanges === false;
    const hasUntrackedAdded =
      (disclosure !== null && disclosure.addedFilesList.length > 0) ||
      (reviewBasis?.kind === 'frozen' &&
        (reviewBasis.addedCount ?? 0) > 0 &&
        (reviewBasis.changedCount ?? 0) === 0 &&
        (reviewBasis.deletedCount ?? 0) === 0);
    const hasOutOfScopeOrGaps =
      (disclosure !== null &&
        (disclosure.outOfScope.length > 0 || disclosure.scopeGaps.length > 0)) ||
      (reviewBasis?.kind === 'frozen' &&
        ((reviewBasis.outOfScopeCount ?? 0) > 0 || (reviewBasis.scopeGapsCount ?? 0) > 0));

    if (isReworkNoChange) {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'rework_no_change',
        title: `相对上版交付（${reviewBasis?.comparedToRunId ?? ''}）无实质变化`,
        description:
          '已证实补丁正文为 0 字节且相对上版交付未检出实质差异；下方保留相对基线的清单与证据缺口披露。',
        tone: 'amber',
      };
    }
    if (hasUntrackedAdded) {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'untracked_added_only',
        title: '补丁正文为 0 字节（仅存在未追踪新增文件）',
        description:
          '未追踪的新增文件不会进入 git diff.patch，因此补丁正文为空；请核查下方归档的新增文件清单。',
        tone: 'info',
      };
    }
    if (hasOutOfScopeOrGaps) {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'out_of_scope_or_gaps_only',
        title: '范围内补丁为 0 字节（变更位于范围外或命中裁剪缺口）',
        description:
          '当前范围内未生成补丁行，但存在范围外修改（outOfScope）或跨范围重命名/复制裁剪缺口（scopeGaps），请核查下方披露清单。',
        tone: 'amber',
      };
    }
    return {
      mode: 'frozen_empty_patch',
      emptyReason: 'no_baseline_changes',
      title: '相对基线确无文件变更（0 字节补丁）',
      description: '已核实冻结补丁为 0 字节，且清单中无修改、新增、删除、越界或裁剪缺口记录。',
      tone: 'neutral',
    };
  }

  if (run.hasDiff || hasNonEmptyContent || diffBufferLoaded) {
    return { mode: 'diff_viewer' };
  }

  if (reviewBasis?.kind === 'live') {
    if (reviewBasis.access === 'read' || run.access === 'read') {
      return {
        mode: 'no_diff_artifact',
        reason: 'live_read',
        title: '主工作区现场（direct 只读运行）',
        description: '本次运行以只读模式直接访问主工作区，未生成冻结 Diff 快照。',
        tone: 'info',
      };
    }
    return {
      mode: 'no_diff_artifact',
      reason: 'live_write',
      title: '现场未冻结（direct 写运行）',
      description:
        '本次写运行直接在主工作区修改文件，未生成冻结 Diff 快照，严禁按 0 变更解读；请通过工作区现场直接核实改动。',
      tone: 'amber',
    };
  }

  if (reviewBasis?.kind === 'unavailable') {
    return {
      mode: 'no_diff_artifact',
      reason: 'unavailable',
      title: '冻结 Diff 不可用（unavailable）',
      description: reviewBasis.summary,
      tone: reviewBasis.tone,
    };
  }

  return {
    mode: 'no_diff_artifact',
    reason: 'no_artifact',
    title: '当前运行无变更 Diff 产物',
    description: '未生成冻结补丁产物，且未记录评审依据（ReviewBasis）。',
    tone: 'neutral',
  };
}

function extractDeliverySourceRunIds(post: BoardPostProjection): readonly string[] {
  const ids: string[] = [];
  const primary = readNonEmptyStr(post.sourceRunId);
  if (primary) ids.push(primary);
  const fromPayload = readNonEmptyStr(post.payload['runId']);
  if (fromPayload && !ids.includes(fromPayload)) ids.push(fromPayload);
  return ids;
}

function isFailedDeliveryPost(
  post: BoardPostProjection,
  embeddedRunById: ReadonlyMap<string, BoardEmbeddedCaseRun>,
): boolean {
  const payloadStatus = readNonEmptyStr(post.payload['status']);
  if (payloadStatus && payloadStatus !== 'completed') return true;
  for (const rid of extractDeliverySourceRunIds(post)) {
    const embedded = embeddedRunById.get(rid);
    if (embedded && embedded.status !== 'completed') return true;
  }
  return false;
}

function isDeliveryPostBlindHidden(params: {
  readonly post: BoardPostProjection;
  readonly compact: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>;
  readonly full: Pick<
    BoardCaseDetailProjection,
    'blindReviewPending' | 'blockingBlind' | 'posts' | 'runs'
  >;
  readonly blindSets: UiBlindHiddenSets;
  readonly embeddedRunById: ReadonlyMap<string, BoardEmbeddedCaseRun>;
  readonly globalRunById: ReadonlyMap<string, BoardRunProjection>;
}): boolean {
  const { post, compact, full, blindSets, embeddedRunById, globalRunById } = params;
  if (
    isPostBlindHidden(
      post,
      compact,
      blindSets.unpublishedSolicitIds,
      blindSets.hiddenRunIds,
      blindSets.hiddenPostIds,
    )
  ) {
    return true;
  }
  for (const rid of extractDeliverySourceRunIds(post)) {
    if (blindSets.hiddenRunIds.has(rid)) return true;
    const embedded = embeddedRunById.get(rid);
    if (embedded && isRunBlindHidden(embedded, compact, blindSets.unpublishedSolicitIds)) {
      return true;
    }
    const globalRun = globalRunById.get(rid);
    if (globalRun && isRunBlindHiddenWithDetail(globalRun, compact, full, blindSets)) {
      return true;
    }
  }
  return false;
}

function buildDeliveryAttemptInfo(params: {
  readonly post: BoardPostProjection;
  readonly blindHidden: boolean;
  readonly embeddedRunById: ReadonlyMap<string, BoardEmbeddedCaseRun>;
  readonly globalRunById: ReadonlyMap<string, BoardRunProjection>;
}): CaseDeliveryAttemptInfo {
  const { post, blindHidden, embeddedRunById, globalRunById } = params;
  if (blindHidden) {
    return {
      postId: post.id,
      segment: post.segment,
      fromMember: null,
      sourceRunId: null,
      stage: null,
      cycle: null,
      status: null,
      reason: null,
      blindHidden: true,
      basis: null,
      disclosure: null,
    };
  }

  const candidateRunIds = extractDeliverySourceRunIds(post);
  const sourceRunId = candidateRunIds[0] ?? null;
  const embeddedRun = sourceRunId ? embeddedRunById.get(sourceRunId) : undefined;
  const globalRun = sourceRunId ? globalRunById.get(sourceRunId) : undefined;
  const access: 'read' | 'write' =
    globalRun?.access === 'read' || embeddedRun?.access === 'read' ? 'read' : 'write';

  const parsedBasis = parseReviewBasis(post.payload['reviewBasis']);
  const basis = parsedBasis ? formatReviewBasisDisplay(parsedBasis, { access }) : null;
  const disclosure = globalRun ? extractManifestDisclosure(globalRun) : null;

  const reason =
    readNonEmptyStr(post.payload['reason']) ??
    (basis?.kind === 'unavailable' ? (basis.reasonCode ?? null) : null);

  return {
    postId: post.id,
    segment: post.segment,
    fromMember: readNonEmptyStr(post.fromMember),
    sourceRunId,
    stage: readNonEmptyStr(post.payload['stage']),
    cycle: readNonNegativeInt(post.payload['cycle']),
    status: readNonEmptyStr(post.payload['status']) ?? embeddedRun?.status ?? null,
    reason,
    blindHidden: false,
    basis,
    disclosure,
  };
}

/**
 * 推导 Case 详情概览区的「交付摘要」：
 * - 对齐 writes-resume-context.ts#loadEffectiveDeliveryForCase 权威口径；
 * - 严格先盲审双保险（post + sourceRunId + payload.runId），绝不借全局 Run 缓存绕过遮罩；
 * - 绝不因整案 blindReviewPending 误遮已公开作者交付；
 * - 仅消费命中交付自身的 payload.reviewBasis，绝不借用更早版本依据；
 * - 若最新一条 delivery 为 effective === false，单独呈现「最近一次未生效交付尝试」。
 */
export function deriveCaseDeliverySummary(
  input: DeriveCaseDeliverySummaryInput,
): CaseDeliverySummary | null {
  const { compact, full, postsIncomplete = false, detailStale = false } = input;
  if (!full) return null;

  const deliveryPosts = full.posts
    .filter((p) => p.kind === 'delivery')
    .sort((a, b) => a.id - b.id);
  if (deliveryPosts.length === 0) return null;

  const blindSets =
    input.blindSets ?? computeBlindHiddenSets(full.posts, full.runs, compact);

  const embeddedRunById = new Map<string, BoardEmbeddedCaseRun>();
  for (const r of full.runs) {
    embeddedRunById.set(r.runId, r);
  }

  const globalRunById = new Map<string, BoardRunProjection>();
  if (input.runs) {
    for (const r of input.runs) {
      globalRunById.set(r.runId, r);
    }
  }
  if (input.runDetails) {
    for (const [rid, detail] of Object.entries(input.runDetails)) {
      globalRunById.set(rid, detail);
    }
  }

  const blindFlagByPostId = new Map<number, boolean>();
  for (const post of deliveryPosts) {
    blindFlagByPostId.set(
      post.id,
      isDeliveryPostBlindHidden({
        post,
        compact,
        full,
        blindSets,
        embeddedRunById,
        globalRunById,
      }),
    );
  }

  let currentDelivery: CaseDeliveryAttemptInfo | null = null;
  let currentDeliveryBlindHidden = false;

  if (full.currentV > 0) {
    const exactPost = deliveryPosts.find((p) => p.id === full.currentV);
    if (exactPost) {
      const exactBlind = blindFlagByPostId.get(exactPost.id) === true;
      if (exactBlind) {
        currentDeliveryBlindHidden = true;
      } else if (
        exactPost.payload['effective'] !== false &&
        !isFailedDeliveryPost(exactPost, embeddedRunById)
      ) {
        currentDelivery = buildDeliveryAttemptInfo({
          post: exactPost,
          blindHidden: false,
          embeddedRunById,
          globalRunById,
        });
      }
    } else {
      // 兼容 single 首轮 currentV=1 计数语义：选取最新一条可见有效完成态 delivery 帖
      let sawHiddenCandidate = false;
      for (let i = deliveryPosts.length - 1; i >= 0; i -= 1) {
        const candidate = deliveryPosts[i]!;
        if (candidate.payload['effective'] === false) continue;
        if (isFailedDeliveryPost(candidate, embeddedRunById)) continue;
        if (blindFlagByPostId.get(candidate.id) === true) {
          sawHiddenCandidate = true;
          continue;
        }
        currentDelivery = buildDeliveryAttemptInfo({
          post: candidate,
          blindHidden: false,
          embeddedRunById,
          globalRunById,
        });
        break;
      }
      if (!currentDelivery && sawHiddenCandidate) {
        currentDeliveryBlindHidden = true;
      }
    }
  }

  let latestIneffectiveAttempt: CaseDeliveryAttemptInfo | null = null;
  const latestPost = deliveryPosts[deliveryPosts.length - 1]!;
  if (latestPost.id !== currentDelivery?.postId) {
    const latestBlind = blindFlagByPostId.get(latestPost.id) === true;
    if (latestBlind) {
      if (!currentDeliveryBlindHidden || latestPost.id !== full.currentV) {
        latestIneffectiveAttempt = buildDeliveryAttemptInfo({
          post: latestPost,
          blindHidden: true,
          embeddedRunById,
          globalRunById,
        });
      }
    } else if (latestPost.payload['effective'] === false) {
      latestIneffectiveAttempt = buildDeliveryAttemptInfo({
        post: latestPost,
        blindHidden: false,
        embeddedRunById,
        globalRunById,
      });
    }
  }

  const incompleteOrStale = postsIncomplete || detailStale;
  const incompleteNotice = postsIncomplete
    ? '详情时间线未完整续页至末页，暂不宣称最新交付。'
    : detailStale
      ? '协作版本已更新、详情尚未同步至最新，暂不宣称最新交付。'
      : null;

  return {
    hasAnyDelivery: true,
    incompleteOrStale,
    incompleteNotice,
    currentDelivery,
    currentDeliveryBlindHidden,
    latestIneffectiveAttempt,
  };
}
