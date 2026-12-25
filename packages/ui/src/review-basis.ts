// packages/ui/src/review-basis.ts — ReviewBasis 三态、Diff 空态三路分流与 Case 有效交付纯解析（零 DOM、零 React）

import type {
  BoardRunProjection,
  ReviewBasis,
} from '@ovsr/protocol/ui';
import type { ManifestDisclosure } from './diff-manifest.ts';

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
  | 'patch_missing_or_empty'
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
  readonly diffBufferError?: string | null;
  readonly disclosure: ManifestDisclosure | null;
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
  const hasDiffError = typeof input.diffBufferError === 'string' && input.diffBufferError.length > 0;
  // 仅在存在 ReviewBasis 时接管已证实 0B 补丁；无 ReviewBasis 的历史 Run 沿用 DiffViewer（保留 loaded-empty / untracked-added 兼容）
  const confirmedZeroBytePatch =
    reviewBasis !== null &&
    run.hasDiff &&
    !hasNonEmptyContent &&
    !hasDiffError &&
    diffTotalBytes === 0 &&
    (runDetailLoaded || diffBufferLoaded);

  if (confirmedZeroBytePatch || (!run.hasDiff && reviewBasis?.kind === 'frozen')) {
    if (reviewBasis?.kind !== 'frozen') {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'patch_missing_or_empty',
        title: '补丁正文为空或不可读（证据不足）',
        description:
          reviewBasis?.kind === 'unavailable'
            ? `${reviewBasis.summary}；补丁文件为空或暂不可读，请重试加载或核查原始产物。`
            : '当前未读到补丁正文且缺少冻结评审依据，严禁按相对基线无文件变更解读。',
        tone: 'amber',
      };
    }

    const changedCount = reviewBasis.changedCount ?? 0;
    const addedCount = reviewBasis.addedCount ?? 0;
    const deletedCount = reviewBasis.deletedCount ?? 0;
    if (changedCount > 0 || deletedCount > 0) {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'patch_missing_or_empty',
        title: '冻结补丁缺失或不可读（与清单计数不一致）',
        description: `冻结清单仍记录 ${changedCount} 处修改、${deletedCount} 处删除（另新增 ${addedCount} 项），但当前未读到补丁正文；严禁按相对基线无变更解读，可重试加载或核查原始产物。`,
        tone: 'amber',
      };
    }

    const isReworkNoChange = Boolean(reviewBasis.comparedToRunId) && reviewBasis.hasChanges === false;
    const hasUntrackedAdded =
      (disclosure !== null && disclosure.addedFilesList.length > 0) || addedCount > 0;
    const hasOutOfScopeOrGaps =
      (disclosure !== null &&
        (disclosure.outOfScope.length > 0 || disclosure.scopeGaps.length > 0)) ||
      (reviewBasis.outOfScopeCount ?? 0) > 0 ||
      (reviewBasis.scopeGapsCount ?? 0) > 0;

    if (isReworkNoChange) {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'rework_no_change',
        title: `相对上版交付（${reviewBasis.comparedToRunId ?? ''}）无实质变化`,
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
    if (reviewBasis.truncated === true) {
      return {
        mode: 'frozen_empty_patch',
        emptyReason: 'patch_missing_or_empty',
        title: '冻结补丁为空但标记截断（证据不足）',
        description: '评审依据标记补丁已截断，但当前未读到补丁正文，严禁按相对基线无变更解读。',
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
