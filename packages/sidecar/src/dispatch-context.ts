// packages/sidecar/src/dispatch-context.ts — Sidecar 统一上下文装配、来源解析与 Worktree 冻结交付

import type {
  DriverRegistryPort,
  DriverRunOutcomePort,
  ReviewBasis,
  RunAccess,
  RunStatusSnapshotPort,
  WorktreeAttachment,
  WorktreeFreezeResult,
} from '@ovsr/protocol';
import { ContractError, isV6WorkerCaseConfig } from '@ovsr/protocol';
import {
  foldFrozenCwdKey,
  foldPathKey,
  isWithinRootWin,
  normalizeWinPath,
  realpathSafe,
} from '@ovsr/platform';
import {
  REQUIRED_ARTIFACT_TOO_LARGE_REASON,
  buildLiveReviewBasis,
  buildUnavailableReviewBasis,
  createWorktreeManager,
  type FrozenDeliveryRef,
  type WorkspaceCoordAnchor,
} from '@ovsr/drivers';
import type { StoreHandle } from '@ovsr/store';
import { compilePlanFromCaseDetail } from './case-advance.ts';
import { buildMultiMemberPromptBundle } from './case-prompt.ts';
import { resolveSourceRunFromStore } from './case-prompt-required.ts';

export { resolveSourceRunFromStore };
import {
  writeFrozenReportArtifact,
  type RunArtifactWriter,
} from './engine-helpers.ts';
import { applyPreStartCapabilityGate } from './image-delivery-policy.ts';
import type { PeerInlineHub } from './peer-inline.ts';
import { isUnstartedBoundRun } from './settlement-diagnostics.ts';
import { applyLaunchTimeSessionPlan } from './session-wiring.ts';
import {
  prepareSingleDispatchPromptContext,
  prepareV6WorkerPromptContext,
  resolvePendingV6WorkerImagePaths,
  type PreparedSinglePromptContext,
} from './worker-context.ts';
export {
  prepareSingleDispatchPromptContext,
  type PreparedSinglePromptContext,
};
import type {
  LaunchRunRequest,
  StartSingleCaseLaunchMeta,
} from './dispatch-parse.ts';

export type { LaunchRunRequest, StartSingleCaseLaunchMeta } from './dispatch-parse.ts';
import {
  collectRepoProjectIdAliases, deriveProjectId, normalizePhysicalRepoIdentity, normalizeRepoIdentity,
  resolveProjectIdForRepo, resolveReuseWorkspaceSourceRoot,
} from './project-id.ts';
export {
  collectRepoProjectIdAliases, deriveProjectId, normalizePhysicalRepoIdentity, normalizeRepoIdentity,
  resolveProjectIdForRepo, resolveReuseWorkspaceSourceRoot,
};

export type WorktreeManager = ReturnType<typeof createWorktreeManager>;

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

export interface FinalizeDeliveryArtifactsResult {
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg?: string;
  readonly freezeResult: WorktreeFreezeResult | null;
  readonly reviewBasis: ReviewBasis | null;
}

/**
 * 终态交付归档与 ReviewBasis 三态计算：
 * - worktree / reuse 写交付（access === 'write'）：调用 freezeDelivery 冻结 files.json/diff.patch/added/<rel>/report.md/图片并产出 'frozen' | 'unavailable'；
 * - worktree / reuse 只读 Run（access !== 'write'）：仅写 report.md，严禁冻结工作树内他人改动为自身 frozen 交付；
 * - direct：不建树，写 report.md 并附带 ReviewBasis { kind: 'live', workspaceId, scope }（严禁伪造 0/0/0）；
 * - cancelled_before_send / preStartBlocked：不产出交付物与 ReviewBasis。
 */
export async function finalizeRunDeliveryArtifacts(params: {
  readonly runId: string;
  readonly access: RunAccess;
  readonly store: StoreHandle;
  readonly current: RunStatusSnapshotPort | null;
  readonly outcome: DriverRunOutcomePort;
  readonly worktree?: WorktreeAttachment;
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly worktreeManager?: WorktreeManager;
  readonly artifactWriter?: RunArtifactWriter;
  readonly rawReport?: string;
  readonly previousDelivery?: FrozenDeliveryRef | null;
  readonly requirePreviousDelivery?: boolean;
}): Promise<FinalizeDeliveryArtifactsResult> {
  const {
    runId,
    access,
    store,
    current,
    outcome,
    worktree,
    scope,
    runsDir,
    worktreeManager,
    artifactWriter,
    rawReport,
    previousDelivery,
    requirePreviousDelivery,
  } = params;

  const isUnstartedBound = isUnstartedBoundRun(current);
  const isPreStartBlocked =
    outcome.preStartBlocked === true &&
    ((current?.sendState ?? 'none') === 'none' || isUnstartedBound);
  const isCancelledBeforeSend =
    outcome.status === 'cancelled' &&
    outcome.reason === 'cancelled_before_send' &&
    (current?.sendState ?? 'none') === 'none';

  if (isPreStartBlocked || isCancelledBeforeSend) {
    return {
      artifactPath: null,
      artifactWriteFailed: false,
      freezeResult: null,
      reviewBasis: null,
    };
  }

  // 仅写 Run（access === 'write'）对 worktree 执行变更冻结；只读重挂 Run 仅落盘 report.md，严禁把他人改动记为自身冻结交付
  if (worktree?.kind === 'worktree') {
    if (access !== 'write') {
      const reportOut = await writeFrozenReportArtifact(artifactWriter, runId, rawReport);
      return {
        artifactPath: reportOut.artifactPath,
        artifactWriteFailed: reportOut.failed,
        artifactErrorMsg: reportOut.errorMessage,
        freezeResult: null,
        reviewBasis: null,
      };
    }

    const baselineCommit = worktree.baseline?.commitRef;
    if (!baselineCommit || baselineCommit.trim().length === 0) {
      const reportOut = await writeFrozenReportArtifact(artifactWriter, runId, rawReport);
      return {
        artifactPath: reportOut.artifactPath,
        artifactWriteFailed: reportOut.failed,
        artifactErrorMsg: reportOut.errorMessage,
        freezeResult: null,
        reviewBasis: buildUnavailableReviewBasis('missing_baseline_commit'),
      };
    }

    if (!worktreeManager || !runsDir) {
      const reportOut = await writeFrozenReportArtifact(artifactWriter, runId, rawReport);
      return {
        artifactPath: reportOut.artifactPath,
        artifactWriteFailed: reportOut.failed,
        artifactErrorMsg: reportOut.errorMessage,
        freezeResult: null,
        reviewBasis: buildUnavailableReviewBasis('worktree_freeze_unavailable'),
      };
    }

    try {
      const freezeResult = await worktreeManager.freezeDelivery({
        runId,
        worktreePath: worktree.worktreePath,
        baselineCommit,
        cwdRel: worktree.cwdRel,
        scope,
        runsDir,
        reportText: rawReport,
        beforeImages: outcome.beforeImages,
        ...(previousDelivery ? { previousDelivery } : {}),
        ...(requirePreviousDelivery === true ? { requirePreviousDelivery: true } : {}),
      });
      return {
        artifactPath: freezeResult.reportPath ?? null,
        artifactWriteFailed: false,
        freezeResult,
        reviewBasis: freezeResult.reviewBasis,
      };
    } catch (err) {
      return {
        artifactPath: null,
        artifactWriteFailed: true,
        artifactErrorMsg: err instanceof Error ? err.message : String(err),
        freezeResult: null,
        reviewBasis: buildUnavailableReviewBasis('freeze_delivery_failed'),
      };
    }
  }

  // direct 模式：不建树，写 report.md 并计算 live ReviewBasis（已隔离的只读 worktree Run 不得回退误写 live ReviewBasis）
  const reportOut = await writeFrozenReportArtifact(artifactWriter, runId, rawReport);
  const runDetail = store.queryRunDetail(runId);
  const reviewBasis =
    access !== 'write' && runDetail?.workspace?.kind === 'worktree'
      ? null
      : buildLiveReviewBasis({
          workspaceId: runDetail?.workspaceId ?? undefined,
          scope,
        });
  return {
    artifactPath: reportOut.artifactPath,
    artifactWriteFailed: reportOut.failed,
    artifactErrorMsg: reportOut.errorMessage,
    freezeResult: null,
    reviewBasis,
  };
}

export type RunPreStartPreparationResult =
  | {
      readonly ok: true;
      readonly effectiveReq: LaunchRunRequest;
      readonly worktree?: WorktreeAttachment;
      readonly preparedPrompt: PreparedSinglePromptContext;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
    };

/**
 * 执行 Run 启动前准备：
 * - reuse 模式下异步只读校验 attachExistingWorktree，完成后经 onAfterReuseAttach 复核 Case running & segment；
 * - 最终 cwd 就绪后执行启动期会话规划（重算 6 字段指纹 + reserveKeys 原子更新锁键/绑定）；
 * - 统一调用 buildMultiMemberPromptBundle / prepareSingleDispatchPromptContext 装配上下文（含跨轮 delta 去重）。
 */
export async function prepareRunBeforeDriverStart(params: {
  readonly req: LaunchRunRequest;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly drivers?: DriverRegistryPort;
  readonly peerInline?: PeerInlineHub;
  readonly runsDir?: string;
  readonly worktreesDir?: string;
  readonly worktreeManager?: WorktreeManager;
  readonly onAfterReuseAttach: () => Promise<void>;
}): Promise<RunPreStartPreparationResult> {
  const { req, instanceId, store, drivers, peerInline, runsDir, worktreesDir, worktreeManager, onAfterReuseAttach } =
    params;
  let resolvedWorktree: WorktreeAttachment | undefined = req.worktree;

  if (!resolvedWorktree && req.reuseWorktree) {
    if (!worktreeManager) {
      return {
        ok: false,
        reason: 'worktree_manager_unavailable',
        message: 'Sidecar 未配置 WorktreeManager，无法重挂既有工作树。',
      };
    }
    try {
      resolvedWorktree = await worktreeManager.attachExistingWorktree(req.reuseWorktree);
    } catch (err) {
      const errReason =
        err instanceof ContractError && err.reason === 'worktree_identity_drift'
          ? 'worktree_identity_drift'
          : 'worktree_attach_failed';
      return {
        ok: false,
        reason: errReason,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (req.expectedLockedCheckout) {
      // 将 t1 实探结果与 t0 冻结物理快照做纯词法精确比对（绝不在 t1 重解析可变 Junction）；
      // 仅对升级前缺失 t0 快照的超旧在途行（legacyUnfrozen: true）回退只读物理兜底。
      const isLegacyUnfrozen = req.expectedLockedCheckout.legacyUnfrozen === true;
      const sameRoot = isLegacyUnfrozen
        ? foldPathKey(resolvedWorktree.checkoutRoot) ===
          foldFrozenCwdKey(req.expectedLockedCheckout.checkoutRoot)
        : foldPathKey(resolvedWorktree.checkoutRoot) ===
          foldPathKey(req.expectedLockedCheckout.checkoutRoot);
      const sameKey = isLegacyUnfrozen
        ? normalizeRepoIdentity(resolvedWorktree.checkoutKey) ===
          normalizePhysicalRepoIdentity(req.expectedLockedCheckout.checkoutKey)
        : normalizeRepoIdentity(resolvedWorktree.checkoutKey) ===
          normalizeRepoIdentity(req.expectedLockedCheckout.checkoutKey);
      if (!sameRoot || !sameKey) {
        return {
          ok: false,
          reason: 'worktree_identity_drift',
          message: `重挂工作树物理检出已漂移（locked=${req.expectedLockedCheckout.checkoutRoot}, actual=${resolvedWorktree.checkoutRoot}），拒绝绕过写锁启动。`,
        };
      }
      if (req.expectedLockedCheckout.sourceCheckoutRoot) {
        resolvedWorktree = {
          ...resolvedWorktree,
          sourceCheckoutRoot: req.expectedLockedCheckout.sourceCheckoutRoot,
        };
      }
    }
    await onAfterReuseAttach();
  }

  if (req.isolatedReadOnlyGuard) {
    // 隔离只读成员启动前核验实际物理 cwd 严格落于冻结来源检出内，且绝不落入作者工作树
    const { expectedSourceRoot, authorWorktreeRoot, legacyUnfrozen } = req.isolatedReadOnlyGuard;
    const candidateCwd = resolvedWorktree?.worktreeCwd ?? req.cwd;
    const realCwd = normalizeWinPath(realpathSafe(candidateCwd));
    const expectedRootAnchor = legacyUnfrozen
      ? normalizeWinPath(realpathSafe(expectedSourceRoot))
      : normalizeWinPath(expectedSourceRoot);
    const realAuthorWt = normalizeWinPath(realpathSafe(authorWorktreeRoot));
    if (!isWithinRootWin(realCwd, expectedRootAnchor) || isWithinRootWin(realCwd, realAuthorWt)) {
      return {
        ok: false,
        reason: 'worktree_identity_drift',
        message: `隔离只读成员工作目录物理检出发生漂移或越界（cwd=${realCwd}, expectedSource=${expectedRootAnchor}, authorWorktree=${realAuthorWt}），拒绝启动。`,
      };
    }
  }

  let effectiveReq = req;
  try {
    const planned = applyLaunchTimeSessionPlan({
      req,
      finalCwd: resolvedWorktree?.worktreeCwd ?? req.cwd,
      instanceId,
      store,
      worktreesDir,
    });
    effectiveReq = planned.effectiveReq;
  } catch (err) {
    const reason =
      err instanceof ContractError && err.reason ? err.reason : 'session_plan_failed';
    return {
      ok: false,
      reason,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const finalCwd = resolvedWorktree?.worktreeCwd ?? effectiveReq.cwd;
    const finalCwdRel = resolvedWorktree?.cwdRel ?? effectiveReq.cwdRel;
    const workspaceAnchor: WorkspaceCoordAnchor = { cwd: finalCwd, cwdRel: finalCwdRel };
    const caseDetail = store.queryCaseDetailView(effectiveReq.caseId, {
      viewer: 'internal_gather',
      limit: 1,
    });
    const configImgs = readStringArray(caseDetail?.config['imagePaths']);
    const rawCandidateImages =
      configImgs && configImgs.length > 0 ? configImgs : effectiveReq.imagePaths;
    const isV6Worker = isV6WorkerCaseConfig(caseDetail?.config);
    const isV6WorkerDelta =
      !effectiveReq.isMultiMember &&
      isV6Worker &&
      effectiveReq.contextMode === 'delta' &&
      Boolean(effectiveReq.resumedFromRunId);
    const pendingCandidateImages = isV6WorkerDelta
      ? resolvePendingV6WorkerImagePaths({
          store,
          workerId: effectiveReq.caseId,
          memberId: effectiveReq.memberId,
          candidateImagePaths: rawCandidateImages,
          contextMode: effectiveReq.contextMode,
          resumedFromRunId: effectiveReq.resumedFromRunId,
          workspaceDir: finalCwd,
        })
      : rawCandidateImages;
    if (isV6WorkerDelta && (!pendingCandidateImages || pendingCandidateImages.length === 0)) {
      effectiveReq = { ...effectiveReq, imagePaths: undefined };
    }
    const hasCandidateImages = Boolean(pendingCandidateImages && pendingCandidateImages.length > 0);
    const capGate = await applyPreStartCapabilityGate({
      req: effectiveReq,
      drivers,
      peerInline,
      hasCandidateImages,
    });
    if (!capGate.ok) {
      return capGate;
    }
    effectiveReq = capGate.effectiveReq;

    if (effectiveReq.isMultiMember) {
      const compiledPlan = caseDetail ? compilePlanFromCaseDetail(caseDetail) : undefined;
      const preparedPrompt = buildMultiMemberPromptBundle({
        store,
        caseId: effectiveReq.caseId,
        segment: effectiveReq.segment,
        runId: effectiveReq.runId,
        memberId: effectiveReq.memberId,
        brief: effectiveReq.brief,
        plan: compiledPlan,
        entryPaths: effectiveReq.entryPaths,
        imagePaths: effectiveReq.imagePaths,
        scope: effectiveReq.scope,
        runsDir,
        inlinePeerActive: effectiveReq.inlinePeerActive === true,
        allowedAskTargets: effectiveReq.allowedAskTargets ?? [],
        contextMode: effectiveReq.contextMode,
        resumedFromRunId: effectiveReq.resumedFromRunId,
        access: effectiveReq.access,
        supportsImages: capGate.supportsImages,
        workspaceAnchor,
      });
      return { ok: true, effectiveReq, worktree: resolvedWorktree, preparedPrompt };
    }

    if (isV6Worker) {
      const fullWorkerDetail = store.queryCaseDetailAllPosts(effectiveReq.caseId, {
        viewer: 'external',
      });
      if (fullWorkerDetail) {
        const preparedPrompt = prepareV6WorkerPromptContext({
          store,
          caseDetail: fullWorkerDetail,
          runId: effectiveReq.runId,
          memberId: effectiveReq.memberId,
          segment: effectiveReq.segment,
          brief: effectiveReq.brief,
          entryPaths: effectiveReq.entryPaths,
          imagePaths: effectiveReq.imagePaths,
          scope: effectiveReq.scope,
          runsDir,
          access: effectiveReq.access,
          supportsImages: capGate.supportsImages,
          workspaceAnchor,
          contextMode: effectiveReq.contextMode,
          resumedFromRunId: effectiveReq.resumedFromRunId,
          sessionResetReason: effectiveReq.sessionResetReason,
        });
        return { ok: true, effectiveReq, worktree: resolvedWorktree, preparedPrompt };
      }
    }

    const preparedPrompt = prepareSingleDispatchPromptContext({
      store,
      caseId: effectiveReq.caseId,
      runId: effectiveReq.runId,
      memberId: effectiveReq.memberId,
      segment: effectiveReq.segment,
      brief: effectiveReq.brief,
      directivePostId: effectiveReq.directivePostId,
      resumeMessage: effectiveReq.resumeMessage,
      entryPaths: effectiveReq.entryPaths,
      imagePaths: effectiveReq.imagePaths,
      scope: effectiveReq.scope,
      runsDir,
      access: effectiveReq.access,
      supportsImages: capGate.supportsImages,
      workspaceAnchor,
      contextMode: effectiveReq.contextMode,
      resumedFromRunId: effectiveReq.resumedFromRunId,
      sessionResetReason: effectiveReq.sessionResetReason,
    });
    return { ok: true, effectiveReq, worktree: resolvedWorktree, preparedPrompt };
  } catch (err) {
    // 保留运行期必需工件超限等精确故障归属（绝不笼统折成 context_prepare_failed）
    const preciseReason =
      err instanceof ContractError &&
      (err.reason === REQUIRED_ARTIFACT_TOO_LARGE_REASON ||
        (typeof err.reason === 'string' && err.reason.startsWith('required_artifact_')))
        ? err.reason
        : 'context_prepare_failed';
    return {
      ok: false,
      reason: preciseReason,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
