// packages/protocol/src/ui.ts — 浏览器安全只读白名单（零 node:*、零 DOM、零主持工具名）

import {
  PLUGIN_IDENTITY,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginIdentity,
  type PluginProfile,
} from './identity.ts';
import { OVERSEER_VERSION } from './version.ts';

export { PLUGIN_IDENTITY, OVERSEER_VERSION, isPluginProfile, resolvePluginIdentity };
export type { PluginIdentity, PluginProfile };
export { CANONICAL_DRIVER_IDS } from './drivers.ts';
export type { CanonicalDriverId, ReviewBasis, WorktreeScopeGap } from './drivers.ts';
export type { McpErrorResultBranch, PublicErrorCode } from './errors.ts';

export {
  formatReasonLabel,
  lookupCaseExitReasonLabel,
  lookupControlReasonLabel,
  lookupDeliveryReasonLabel,
  lookupReasonLabel,
  lookupReviewBasisUnavailableReasonLabel,
  lookupRunReasonLabel,
  type ReasonDisplayDomain,
} from './reasons.ts';

export {
  isMessageClearingControlPost,
  reconstructSalonRoundVotes,
  type ControlPostMessageCheckLike,
  type SalonRoundReplyRecord,
} from './salon-decisions.ts';

export {
  resolveExecutionSummary,
  type ExecutionSpec,
  type ExecutionSummary,
  type ExecutionSummaryInput,
} from './execution-summary.ts';

export {
  DEFAULT_DIFF_MAX_FILES,
  DEFAULT_DIFF_MAX_LINES,
  extractDiffSectionPaths,
  parseDiffGitHeaderPaths,
  parseUnifiedDiff,
  parseUnifiedMinusPlusPath,
  resolveUnifiedDiffSectionPaths,
  stripDiffPathPrefix,
  unquoteGitPath,
  type DiffSectionPathPair,
  type ParseUnifiedDiffOptions,
  type ParsedUnifiedDiff,
  type ResolvedDiffSectionPaths,
  type UnifiedDiffFile,
  type UnifiedDiffFileStatus,
  type UnifiedDiffHunk,
  type UnifiedDiffLine,
  type UnifiedDiffLineKind,
} from './diff-parser.ts';

/** 看板 UI 唯一允许调用的 4 个工具名。 */
export const BOARD_TOOL_NAMES = Object.freeze({
  list: 'overseer_board_list',
  detail: 'overseer_board_detail',
  stop: 'overseer_stop',
  openScene: 'overseer_open_scene',
} as const);

export type BoardToolName = (typeof BOARD_TOOL_NAMES)[keyof typeof BOARD_TOOL_NAMES];

export type EphemeralTriState = 'ephemeral' | 'persistent' | 'unspecified';

export interface EphemeralRunLike {
  readonly adapter?: string | null;
  readonly ephemeral?: boolean | null;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly binding?: {
    readonly ephemeral?: boolean | null;
    readonly sessionMode?: string | null;
  } | null;
  readonly input?: {
    readonly ephemeral?: boolean | null;
  } | null;
}

/**
 * 纯函数判定某次运行是否属于临时隔离运行（ephemeral）：
 * 非 codex-gpt 驱动（显式传入非空 adapter 且不等于 'codex-gpt'）恒返回 false，
 * 避免 AGY/Hermes 隔离轮被误标临时轮或阻断打开现场；
 * Codex 优先认 binding.ephemeral === false 为持久，
 * 其后依次检查 binding.ephemeral === true、binding.sessionMode === 'ephemeral'、
 * input.ephemeral === true、显式 ephemeralTriState、顶层 ephemeral === true。
 */
export function isEphemeralRun(run: EphemeralRunLike | null | undefined): boolean {
  if (!run) return false;
  if (
    typeof run.adapter === 'string' &&
    run.adapter.trim().length > 0 &&
    run.adapter.trim() !== 'codex-gpt'
  ) {
    return false;
  }
  if (run.binding && typeof run.binding === 'object') {
    if (run.binding.ephemeral === false) return false;
    if (run.binding.ephemeral === true) return true;
    if (run.binding.sessionMode === 'ephemeral') return true;
  }
  if (run.input && typeof run.input === 'object') {
    if (run.input.ephemeral === true) return true;
  }
  if (run.ephemeralTriState === 'ephemeral') return true;
  if (run.ephemeralTriState === 'persistent') return false;
  return run.ephemeral === true;
}

const BOARD_TERMINAL_RUN_STATUS_SET: ReadonlySet<string> = new Set([
  'completed',
  'blocked',
  'failed',
  'cancelled',
  'unknown',
]);

/** 浏览器安全纯函数：判断 Run 状态是否为终态（completed / blocked / failed / cancelled / unknown）。 */
export function isTerminalRunStatus(status: string): boolean {
  return BOARD_TERMINAL_RUN_STATUS_SET.has(status);
}

/** 看板 4 类规范出点分类。 */
export type BoardCaseExitClass = 'converged' | 'needs_ruling' | 'fault' | 'interrupted';

export interface BoardExitClassMeta {
  readonly exitClass: BoardCaseExitClass;
  readonly badge: string;
  readonly tone: 'green' | 'amber' | 'red' | 'neutral';
  readonly timePrefix: string;
  readonly waitingPanelTitle: string;
}

export const BOARD_EXIT_CLASS_META: Readonly<Record<BoardCaseExitClass, BoardExitClassMeta>> =
  Object.freeze({
    converged: Object.freeze({
      exitClass: 'converged',
      badge: '已收敛',
      tone: 'green',
      timePrefix: '收敛',
      waitingPanelTitle: '阶段已收敛，等待主对话决策',
    }),
    needs_ruling: Object.freeze({
      exitClass: 'needs_ruling',
      badge: '待裁决',
      tone: 'amber',
      timePrefix: '暂停',
      waitingPanelTitle: '暂停等待人工决策',
    }),
    fault: Object.freeze({
      exitClass: 'fault',
      badge: '异常阻断',
      tone: 'red',
      timePrefix: '阻断',
      waitingPanelTitle: '异常阻断，等待人工核实',
    }),
    interrupted: Object.freeze({
      exitClass: 'interrupted',
      badge: '已中断',
      tone: 'neutral',
      timePrefix: '中断',
      waitingPanelTitle: '协作已中断，等待人工决策',
    }),
  });

/** 7 项中文建议动作展示映射（仅由主对话执行，UI 只读渲染）。 */
export const SUGGESTED_ACTION_LABELS = Object.freeze({
  close: '结案（close）',
  step: '继续推进（step）',
  'step:retry': '重试当前写阶段',
  'step:rework': '原树返工（rework）',
  'step:review': '重新盲审（review）',
  'step:publish': '公开答卷（publish）',
  release: '释放占用（release）',
} as const);

export type BoardSuggestedAction = keyof typeof SUGGESTED_ACTION_LABELS;

const BOARD_SUGGESTED_ACTION_SET: ReadonlySet<string> = new Set(
  Object.keys(SUGGESTED_ACTION_LABELS),
);

const LEGACY_BOARD_SUGGESTED_ACTION_MAP: Readonly<Record<string, BoardSuggestedAction>> =
  Object.freeze({
    resume: 'step',
    'resume:retry': 'step:retry',
    'resume:rework': 'step:rework',
    'resume:review': 'step:review',
    'resume:publish': 'step:publish',
    retry: 'step',
  });

/**
 * 唯一看板建议动作归一化纯函数（由 Store 看板投影与 UI 渲染层共享）：
 * - 将历史 V5 出口的 'resume' / 'resume:*' / 'retry' 自动映射为对应 'step' / 'step:*'；
 * - 过滤 MCP 专用 'query_detail' 及其他不在 SUGGESTED_ACTION_LABELS 内的动作；
 * - 若 unresolvedRunIds 非空，确保 'release' 位于队首；
 * - 保序去重并截断为最多 3 项，返回冻结数组。
 */
export function normalizeBoardSuggestedActions(
  actions: readonly string[] | undefined,
  unresolvedRunIds?: readonly string[],
): readonly BoardSuggestedAction[] {
  const hasUnresolved =
    Array.isArray(unresolvedRunIds) &&
    unresolvedRunIds.some((id) => typeof id === 'string' && id.trim().length > 0);
  const source = Array.isArray(actions) ? actions : [];
  const combined = hasUnresolved ? ['release', ...source] : source;
  const out: BoardSuggestedAction[] = [];
  const seen = new Set<string>();
  for (const raw of combined) {
    if (out.length >= 3) break;
    if (typeof raw !== 'string') continue;
    const mapped = LEGACY_BOARD_SUGGESTED_ACTION_MAP[raw] ?? raw;
    if (!BOARD_SUGGESTED_ACTION_SET.has(mapped) || seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped as BoardSuggestedAction);
  }
  return Object.freeze(out);
}

export type WorktreeRetentionGroup = 'unknown' | 'active' | 'retained' | 'missing';
export type WorktreeRetentionState = 'unchecked' | 'available' | 'missing';

export interface WorktreeRetentionItem {
  readonly group: WorktreeRetentionGroup;
  readonly state: WorktreeRetentionState;
  readonly path: string | null;
  readonly verifiedWorktreePath: string | null;
}

export interface BoardBlockingBlindProjection {
  readonly blocked: boolean;
  readonly state: 'in_flight' | 'ready_to_publish' | 'failed_incomplete' | null;
  readonly solicitPostId: number | null;
}

export interface BoardCaseExitProjection {
  readonly class: BoardCaseExitClass;
  readonly reason: string;
  readonly anchor?: Readonly<Record<string, unknown>> | string;
  readonly segment?: number;
  readonly revision?: number;
  readonly activeRunCount?: number;
  readonly unresolvedRunIds?: readonly string[];
  readonly suggestedActions?: readonly string[];
  readonly triggerRunId?: string;
  readonly triggerRunStatus?: string;
  readonly triggerRunReason?: string | null;
}

export type BoardEntityKind = 'worker' | 'room' | 'legacy_v5';
export type BoardRoomPolicy = 'gather' | 'round_robin' | 'verify_loop';
export type BoardWorkerRuntimeState = 'idle' | 'busy' | 'unresolved' | 'retired';

export interface BoardWorkerMetaProjection {
  readonly keep: boolean;
  readonly runtimeState: BoardWorkerRuntimeState;
  readonly profile?: string;
  readonly adapter: string;
  readonly leasedCaseId: string | null;
  readonly leasedMemberId: string | null;
}

export interface BoardActiveWorkerSummary {
  readonly workerId: string;
  readonly title: string;
  readonly profile?: string;
  readonly adapter: string;
  readonly purpose?: string;
  readonly access?: 'read' | 'write';
  readonly keep: boolean;
  readonly runtimeState: BoardWorkerRuntimeState;
  readonly leasedCaseId: string | null;
  readonly leasedMemberId: string | null;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly conversationId: string | null;
  readonly updatedAt: string;
  readonly latestRunId: string | null;
  readonly latestRunStatus?: string | null;
}

export interface BoardCompactCaseProjection {
  readonly caseId: string;
  readonly template: 'single' | 'consult' | 'review_loop' | 'salon';
  readonly entityKind?: BoardEntityKind;
  readonly policy?: BoardRoomPolicy | null;
  readonly blind?: boolean;
  readonly workerMeta?: BoardWorkerMetaProjection;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly title: string;
  readonly state: 'running' | 'waiting' | 'closed';
  readonly reason: string | null;
  readonly revision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly remainingRuns: number;
  readonly blindReviewPending: boolean;
  readonly blockingBlind: BoardBlockingBlindProjection;
  readonly unresolvedRunIds: readonly string[];
  readonly exit: BoardCaseExitProjection | null;
  readonly activeRunCount: number;
  readonly conversationId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface BoardRunProjection {
  readonly id: string;
  readonly runId: string;
  readonly caseId: string;
  readonly caseTemplate?: 'single' | 'consult' | 'review_loop' | 'salon';
  readonly caseTitle?: string | null;
  readonly segment: number;
  readonly triggerPostId: number | null;
  readonly memberId: string;
  readonly workerInstanceId?: string | null;
  readonly workspaceId: string | null;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: 'read' | 'write';
  readonly instanceId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly turnId: string | null;
  readonly status: string;
  readonly reason: string | null;
  readonly sendState: string;
  readonly activityText: string | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly releasedAt: string | null;
  readonly projectId: string;
  readonly conversationId: string | null;
  readonly ephemeral?: boolean;
  readonly isolation?: 'direct' | 'worktree';
  readonly threadId?: string;
  readonly worktree?: string;
  readonly canStop: boolean;
  readonly hasScene: boolean;
  readonly canOpenScene: boolean;
  readonly preview: string | null;
  readonly reportPreview: string | null;
  readonly reportTruncated: boolean;
  readonly hasReport: boolean;
  readonly hasDiff: boolean;
  readonly reportBytes: number;
  readonly diffBytes: number;
  readonly reportPath: string | null;
  readonly diffPath: string | null;
  readonly beforeCount: number;
  readonly afterCount: number;
  readonly changedCount?: number;
  readonly addedCount?: number;
  readonly deletedCount?: number;
  readonly worktreeState?: WorktreeRetentionState;
  readonly worktreeRetentionItem?: WorktreeRetentionItem;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly visibilityReason?: string;
}

export interface BoardWorkspaceProjection {
  readonly id: string;
  readonly checkoutKey: string;
  readonly checkoutRoot: string;
  readonly repoKey: string;
  readonly kind: string;
  readonly baseCommit: string | null;
  readonly ownerCaseId: string | null;
  readonly writerRunId: string | null;
  readonly lifecycle: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BoardRunDetailProjection extends BoardRunProjection {
  readonly projectRoot: string;
  readonly caseState: 'running' | 'waiting' | 'closed';
  readonly workspace: BoardWorkspaceProjection | null;
}

export interface BoardPostProjection {
  readonly id: number;
  readonly caseId: string;
  readonly segment: number;
  readonly kind: string;
  readonly fromMember: string | null;
  readonly toMembers: readonly string[] | null;
  readonly refPostId: number | null;
  readonly sourceRunId: string | null;
  readonly requestId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
}

export interface BoardEmbeddedCaseRun {
  readonly id?: string;
  readonly runId: string;
  readonly caseId?: string;
  readonly segment?: number;
  readonly triggerPostId?: number | null;
  readonly memberId: string;
  readonly workerInstanceId?: string | null;
  readonly adapter: string;
  readonly purpose?: string;
  readonly access?: string;
  readonly status: string;
  readonly reason?: string | null;
  readonly sendState?: string;
  readonly activityText?: string | null;
  readonly isUnresolvedUnknown?: boolean;
  readonly canStop?: boolean;
  readonly ephemeral?: boolean;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly visibilityReason?: string;
  readonly createdAt?: string;
  readonly startedAt?: string | null;
  readonly updatedAt?: string;
  readonly endedAt?: string | null;
  readonly releasedAt?: string | null;
}

export interface BoardCaseDetailProjection extends BoardCompactCaseProjection {
  readonly id: string;
  readonly brief: string;
  readonly actorSubject: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly members: readonly Readonly<Record<string, unknown>>[];
  readonly returnHolds: Readonly<Record<string, number>>;
  readonly currentV: number;
  readonly currentQ: number;
  readonly posts: readonly BoardPostProjection[];
  readonly runs: readonly BoardEmbeddedCaseRun[];
  readonly workspaces: readonly BoardWorkspaceProjection[];
}

export interface BoardSceneResult {
  readonly kind: 'codex_thread' | 'worktree' | 'workspace';
  readonly opened: boolean;
  readonly label: string;
  readonly copyId: string;
  readonly fallback?: string;
}

export interface BoardArtifactSlice {
  readonly kind: 'report' | 'diff';
  readonly runId: string;
  readonly hidden: boolean;
  readonly blindPending: boolean;
  readonly offset: number | null;
  readonly nextOffset: number | null;
  readonly totalBytes: number | null;
  readonly hasMore: boolean;
  readonly content: string | null;
  readonly status?: string;
  readonly reason?: string | null;
}

export interface BoardListPayload {
  readonly instanceId?: string;
  readonly conversationId?: string | null;
  readonly asOf?: string;
  readonly runs?: readonly BoardRunProjection[];
  readonly cases?: readonly BoardCompactCaseProjection[];
  readonly nextCursor?: string | null;
  readonly casesNextCursor?: string | null;
  readonly workspaces?: readonly BoardWorkspaceProjection[];
  readonly workers?: readonly Readonly<Record<string, unknown>>[];
  readonly activeWorkers?: readonly BoardActiveWorkerSummary[];
  readonly workerWarnings?: readonly string[];
  readonly workersStatus?: string;
  readonly driverPriority?: readonly string[];
  readonly bootstrapOnly?: boolean;
  readonly activeCount?: number;
  readonly activeRunCount?: number;
  readonly activeCaseCount?: number;
  readonly waitingCaseCount?: number;
  readonly unresolvedUnknownCount?: number;
  readonly totalRunCount?: number;
  readonly totalCaseCount?: number;
  readonly hasConversationContext?: boolean;
  readonly blockedBy?: readonly string[];
}
