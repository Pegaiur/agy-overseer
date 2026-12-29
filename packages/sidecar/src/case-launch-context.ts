// packages/sidecar/src/case-launch-context.ts — 已预留 Run 工作区隔离计算与父/子 deadlineAt 单源对齐

import {
  compileRunTurnSpec,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type CompiledTurnSpec,
  type ProtocolTurnContext,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { CODEX_DEFAULT_HARD_TIMEOUT_MS, DEFAULT_ACP_DEADLINE_MS } from '@ovsr/drivers';
import { foldPathKey } from '@ovsr/platform';
import type { CaseDetailView, RunDetailView } from '@ovsr/store';
import type { LaunchRunRequest } from './dispatch-parse.ts';
import { resolveStoredRunWorkspaceCoords } from './workspace-coords.ts';

export { DEFAULT_ACP_DEADLINE_MS };

/** 从历史案件建案 control(start) 帖的 canonicalIntent 恢复原始工作区创建模式（兼容旧版带 members 建案）。 */
function extractWorkspaceModeFromStartControlPost(caseDetail: CaseDetailView): string | undefined {
  const startPost = caseDetail.posts.find(
    (p) => p.kind === 'control' && p.payload['action'] === 'start',
  );
  if (!startPost) return undefined;
  const rawIntent = startPost.payload['canonicalIntent'];
  if (typeof rawIntent !== 'string' || rawIntent.length === 0) return undefined;
  try {
    const parsed = JSON.parse(rawIntent) as Record<string, unknown>;
    if (typeof parsed['workspaceMode'] === 'string' && parsed['workspaceMode'].length > 0) {
      return parsed['workspaceMode'];
    }
    const wsObj = parsed['workspace'];
    if (wsObj && typeof wsObj === 'object' && !Array.isArray(wsObj)) {
      const mode = (wsObj as Record<string, unknown>)['mode'];
      if (typeof mode === 'string' && mode.length > 0) return mode;
    }
    if (typeof parsed['isolation'] === 'string' && parsed['isolation'].length > 0) {
      return parsed['isolation'];
    }
  } catch {
    // 忽略损坏历史意图文本
  }
  return undefined;
}

export interface ResolvedStoredRunLaunchWorkspace {
  readonly cwd: string;
  readonly cwdRel: string;
  readonly checkoutKey?: string;
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: LaunchRunRequest['reuseWorktree'];
  readonly expectedLockedCheckout?: LaunchRunRequest['expectedLockedCheckout'];
  readonly isolatedFromAuthorWorktree: boolean;
}

/**
 * 判定只读 Run 是否需要从工作树隔离回源仓检出：
 * - 写成员（access === 'write'）永不隔离；
 * - 本案作者工作树来源（review_loop / 本案 workspaceMode==='worktree' [含单发首轮] / 写席拉起的 ask_reply 或轮内答疑）下的只读 Run 触发隔离；
 * - 用户显式 workspace.mode='reuse' 发起的只读 consult/salon/single（含带 scope 的只读检查）保留原工作树挂载。
 */
export function shouldIsolateReadOnlyFromWorktree(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly firstRunInput?: Readonly<Record<string, unknown>>;
  readonly turnContext: ProtocolTurnContext;
  readonly isInlineChild: boolean;
}): boolean {
  const { caseDetail, runDetail, firstRunInput, turnContext, isInlineChild } = params;
  if (runDetail.workspace?.kind !== 'worktree') return false;
  if (runDetail.access === 'write') return false;

  if (caseDetail.template === 'review_loop') return true;

  const configWsMode =
    typeof caseDetail.config['workspaceMode'] === 'string'
      ? caseDetail.config['workspaceMode']
      : undefined;
  const firstRunWsMode =
    typeof firstRunInput?.['workspaceMode'] === 'string'
      ? (firstRunInput['workspaceMode'] as string)
      : undefined;
  const effectiveWorkspaceMode =
    configWsMode ?? firstRunWsMode ?? extractWorkspaceModeFromStartControlPost(caseDetail);
  if (effectiveWorkspaceMode === 'worktree') return true;

  if ((isInlineChild || turnContext.via === 'ask_reply') && runDetail.input['originAccess'] === 'write') {
    return true;
  }

  return false;
}

/** 计算已预留 Run 启动时的工作目录、工作树挂载与期望检出标识。 */
export function resolveStoredRunLaunchWorkspace(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly plan: CompiledCasePlan;
  readonly firstRunInput?: Readonly<Record<string, unknown>>;
  readonly turnContext: ProtocolTurnContext;
  readonly isInlineChild: boolean;
  readonly worktreeOverride?: WorktreeAttachment;
}): ResolvedStoredRunLaunchWorkspace {
  const { caseDetail, runDetail, plan, firstRunInput, turnContext, isInlineChild, worktreeOverride } = params;
  const ws = runDetail.workspace;
  const lc = ws?.lifecycle ?? {};

  const isolateReadOnly = shouldIsolateReadOnlyFromWorktree({
    caseDetail,
    runDetail,
    firstRunInput,
    turnContext,
    isInlineChild,
  });

  const { cwd, cwdRel, sourceCheckoutRoot } = resolveStoredRunWorkspaceCoords({
    caseDetail,
    workspace: ws,
    isolateReadOnly,
  });

  if (isolateReadOnly && ws) {
    return {
      cwd,
      cwdRel,
      checkoutKey: `git:${foldPathKey(sourceCheckoutRoot)}`,
      worktree: undefined,
      reuseWorktree: undefined,
      expectedLockedCheckout: undefined,
      isolatedFromAuthorWorktree: true,
    };
  }

  let reuseWorktree: LaunchRunRequest['reuseWorktree'];
  let expectedLockedCheckout: LaunchRunRequest['expectedLockedCheckout'];
  if (!worktreeOverride && ws && ws.kind === 'worktree') {
    reuseWorktree = {
      worktreePath: ws.checkoutRoot,
      expectedCheckoutRoot: sourceCheckoutRoot,
      cwdRel,
      baselineCommit: ws.baseCommit,
      scope: plan.scope,
    };
    expectedLockedCheckout = {
      checkoutRoot: ws.checkoutRoot,
      checkoutKey: ws.checkoutKey,
      sourceCheckoutRoot,
    };
  }

  return {
    cwd,
    cwdRel,
    ...(ws?.checkoutKey ? { checkoutKey: ws.checkoutKey } : {}),
    worktree: worktreeOverride,
    reuseWorktree,
    expectedLockedCheckout,
    isolatedFromAuthorWorktree: false,
  };
}

/** 为已预留 Run 编译单源 CompiledTurnSpec（消费关联征询帖盲审事实与 Run 输入）。 */
export function compileStoredRunTurnSpec(params: {
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly plan: CompiledCasePlan;
  readonly member: CompiledCaseMember;
  readonly turnContext: ProtocolTurnContext;
  readonly isInlineChild: boolean;
}): CompiledTurnSpec {
  const { caseDetail, runDetail, plan, member, turnContext, isInlineChild } = params;
  const triggerPost = runDetail.triggerPostId
    ? caseDetail.posts.find((p) => p.id === runDetail.triggerPostId)
    : undefined;
  const solicitPost = turnContext.solicitPostId
    ? caseDetail.posts.find((p) => p.id === turnContext.solicitPostId)
    : triggerPost;
  return compileRunTurnSpec({
    plan,
    member,
    memberId: runDetail.memberId,
    access: runDetail.access,
    turnContext,
    purpose: runDetail.purpose,
    isInlineChild,
    resumeKind: typeof runDetail.input['resumeKind'] === 'string' ? runDetail.input['resumeKind'] : null,
    solicitIndependentReview:
      solicitPost && typeof solicitPost.payload['independentReview'] === 'boolean'
        ? solicitPost.payload['independentReview'] === true
        : undefined,
    runIndependentBlind:
      typeof runDetail.input['independentBlind'] === 'boolean'
        ? (runDetail.input['independentBlind'] as boolean)
        : undefined,
    explicitReviewRetry: runDetail.input['explicitReviewRetry'] === true,
    retention: caseDetail.config['retention'] === 'standby' ? 'standby' : 'close',
    ...(runDetail.input['historyScope'] === 'self_only'
      ? { historyScope: 'self_only' as const }
      : {}),
  });
}

/** 单源计算 Run 绝对执行截止时间：轮内子 Run 自动受父 Run deadlineAt 封顶（不受单次问询短 timeoutMs 截断）。 */
export function resolveRunDeadlineAt(params: {
  readonly adapter: string;
  readonly nowMs: number;
  readonly isInlineChild: boolean;
  readonly parentDeadlineAt?: number;
  readonly overrideDeadlineMs?: number;
}): number {
  const defaultMs =
    typeof params.overrideDeadlineMs === 'number' &&
    Number.isFinite(params.overrideDeadlineMs) &&
    params.overrideDeadlineMs > 0
      ? params.overrideDeadlineMs
      : params.adapter === 'codex-gpt'
        ? CODEX_DEFAULT_HARD_TIMEOUT_MS
        : DEFAULT_ACP_DEADLINE_MS;
  const baseDeadline = params.nowMs + defaultMs;
  if (
    params.isInlineChild &&
    typeof params.parentDeadlineAt === 'number' &&
    Number.isFinite(params.parentDeadlineAt)
  ) {
    return Math.min(baseDeadline, params.parentDeadlineAt);
  }
  return baseDeadline;
}
