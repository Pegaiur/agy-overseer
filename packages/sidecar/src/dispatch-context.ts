// packages/sidecar/src/dispatch-context.ts — Sidecar 统一上下文装配、来源解析与 Worktree 冻结交付

import crypto from 'node:crypto';
import type {
  DriverRegistryPort,
  DriverRunOutcomePort,
  ImageAttachmentSpec,
  NormalizedSingleDispatch,
  ReviewBasis,
  RunAccess,
  RunStatusSnapshotPort,
  StoreStartCasePortInput,
  StoreStartCasePortResult,
  WorkspaceKind,
  WorkspaceProbeResult,
  WorktreeAttachment,
  WorktreeFreezeResult,
} from '@ovsr/protocol';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { foldPathKey } from '@ovsr/platform';
import {
  buildLiveReviewBasis,
  buildUnavailableReviewBasis,
  createWorktreeManager,
  prepareCaseContext,
  wrapSourceContextSections,
  type FrozenDeliveryRef,
  type SourceRunRecordLike,
  type WorkspaceCoordAnchor,
} from '@ovsr/drivers';
import type { StoreHandle } from '@ovsr/store';
import { compilePlanFromCaseDetail } from './case-advance.ts';
import { buildMultiMemberPromptBundle } from './case-prompt.ts';
import {
  injectBriefDirectivesIntoSections,
  resolveCoordinatorDirectivesForTurn,
} from './case-prompt-directives.ts';
import {
  writeFrozenReportArtifact,
  type RunArtifactWriter,
} from './engine-helpers.ts';
import { applyPreStartCapabilityGate } from './image-delivery-policy.ts';
import type { PeerInlineHub } from './peer-inline.ts';
import { isUnstartedBoundRun } from './settlement-diagnostics.ts';
import {
  applyLaunchTimeSessionPlan,
  computeHermesReservationMemoryKey,
} from './session-wiring.ts';
import { resolveReuseStartWorkspaceCoords } from './workspace-coords.ts';
import type {
  LaunchRunRequest,
  StartSingleCaseLaunchMeta,
} from './dispatch-parse.ts';

export { parseSingleDispatchPlan, type LaunchRunRequest, type StartSingleCaseLaunchMeta } from './dispatch-parse.ts';
import {
  collectRepoProjectIdAliases, deriveProjectId, normalizeRepoIdentity,
  resolveProjectIdForRepo, resolveReuseWorkspaceSourceRoot,
} from './project-id.ts';
export {
  collectRepoProjectIdAliases, deriveProjectId, normalizeRepoIdentity,
  resolveProjectIdForRepo, resolveReuseWorkspaceSourceRoot,
};

export type WorktreeManager = ReturnType<typeof createWorktreeManager>;

/** 根据 direct / worktree / reuse 模式准备目标工作区并启动单次 Case（worktree 入账失败时回滚清理新建工作树）。 */
export async function dispatchSingleByWorkspaceMode(params: {
  readonly requestId: string;
  readonly cwd: string;
  readonly hasCallerPath: boolean;
  readonly hasExplicitPath?: boolean;
  readonly explicitProjectId?: string;
  readonly plan: NormalizedSingleDispatch;
  readonly inputPayload: Record<string, unknown>;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
  readonly codexDefaultEphemeral?: boolean;
  readonly effectiveEphemeral?: boolean;
  readonly controlIntentMeta?: Readonly<Record<string, unknown>>;
  readonly commonLaunchMeta: Omit<StartSingleCaseLaunchMeta, 'cwd' | 'cwdRel' | 'worktree' | 'reuseWorktree'>;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly worktreeManager?: WorktreeManager;
  readonly probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly assertNotDraining: () => void;
  readonly startSingleCase: (
    storeInput: StoreStartCasePortInput,
    launchMeta: StartSingleCaseLaunchMeta,
  ) => StoreStartCasePortResult;
}): Promise<StoreStartCasePortResult> {
  const {
    requestId,
    cwd,
    hasCallerPath,
    explicitProjectId,
    plan,
    inputPayload,
    executionSnapshot,
    codexDefaultEphemeral,
    effectiveEphemeral,
    controlIntentMeta,
    commonLaunchMeta,
    instanceId,
    store,
    worktreeManager,
    probeWorkspaceFn,
    assertNotDraining,
    startSingleCase,
  } = params;

  const preallocatedCaseId = `case-${crypto.randomUUID()}`;
  const preallocatedRunId = `run-${crypto.randomUUID()}`;
  const finalInputPayload: Record<string, unknown> = effectiveEphemeral === true ? { ...inputPayload, ephemeral: true } : inputPayload;
  const presetMemScope = executionSnapshot && typeof executionSnapshot['memoryScope'] === 'string' ? (executionSnapshot['memoryScope'] as string) : null;
  const effectiveWorkerId = (executionSnapshot && typeof executionSnapshot['workerId'] === 'string' ? (executionSnapshot['workerId'] as string) : undefined) ?? plan.workerId;
  const resolveSingleMemoryKey = (checkoutKey: string, projectId: string): string | undefined => {
    if (plan.adapter !== 'hermes-acp') return plan.memoryKey;
    return computeHermesReservationMemoryKey({
      runId: preallocatedRunId, caseId: preallocatedCaseId, memberId: 'm1', adapter: plan.adapter,
      workerId: effectiveWorkerId, checkoutKey, projectId, cwd, independentBlind: false,
      explicitMemoryKey: plan.memoryKey, runMemoryScope: plan.memoryScope, presetMemoryScope: presetMemScope,
    }).memoryKey ?? undefined;
  };
  const resolvedMemScope = plan.memoryScope !== undefined ? plan.memoryScope : presetMemScope;

  const baseStoreFields = {
    requestId, caseId: preallocatedCaseId, runId: preallocatedRunId, instanceId,
    frozenCwd: foldPathKey(cwd), title: plan.title, brief: plan.brief,
    adapter: plan.adapter, purpose: plan.purpose, access: plan.access,
    canonicalIntent: plan.canonicalIntent, actorSubject: plan.actorSubject,
    conversationId: plan.conversationId, sessionKey: plan.sessionKey,
    ...(plan.memoryKey ? { explicitMemoryKey: plan.memoryKey } : {}),
    ...(effectiveWorkerId ? { workerId: effectiveWorkerId } : {}),
    ...(resolvedMemScope !== undefined && resolvedMemScope !== null ? { memoryScope: resolvedMemScope } : {}),
    ...(plan.hermesHome ? { hermesHome: plan.hermesHome } : {}),
    maxRuns: plan.maxRuns,
    entryPaths: plan.entryPaths,
    imagePaths: plan.imagePaths,
    scope: plan.scope,
    inputPayload: finalInputPayload,
    ...(executionSnapshot ? { executionSnapshot } : {}),
    ...(codexDefaultEphemeral === true ? { codexDefaultEphemeral: true } : {}),
    ...(plan.ephemeralTriState === 'ephemeral'
      ? { ephemeral: true }
      : plan.ephemeralTriState === 'persistent'
        ? { ephemeral: false }
        : {}),
    ...(plan.threadId ? { threadId: plan.threadId } : {}),
    ...(controlIntentMeta ? { controlIntentMeta } : {}),
  };

  if (plan.workspaceMode === 'reuse') {
    const existingWs = plan.workspaceId ? store.queryWorkspace(plan.workspaceId) : null;
    if (!existingWs) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到待重挂的工作区：${String(plan.workspaceId)}`,
        { reason: 'workspace_not_found', details: { workspaceId: plan.workspaceId } },
      );
    }

    const callerProbe = hasCallerPath ? await probeWorkspaceFn(cwd) : undefined;
    const reuseCoords = resolveReuseStartWorkspaceCoords({
      store,
      workspace: existingWs,
      hasCallerPath,
      hasExplicitPath: params.hasExplicitPath ?? hasCallerPath,
      callerCwd: cwd,
      callerProbe,
      explicitProjectId,
    });
    assertNotDraining();

    const { cwd: worktreeCwd, cwdRel, projectRoot, projectId, expectedCheckoutRoot } = reuseCoords;

    return startSingleCase(
      {
        ...baseStoreFields,
        memoryKey: resolveSingleMemoryKey(existingWs.checkoutKey, projectId),
        projectId,
        projectRoot,
        workspace: {
          cwd: worktreeCwd,
          checkoutRoot: existingWs.checkoutRoot,
          checkoutKey: existingWs.checkoutKey,
          repoKey: existingWs.repoKey,
          cwdRel,
          gitState: 'git',
        },
        workspaceKind: (existingWs.kind === 'worktree' ? 'worktree' : 'direct') as WorkspaceKind,
        baseCommit: existingWs.baseCommit,
      },
      {
        ...commonLaunchMeta,
        ...(effectiveEphemeral !== undefined ? { ephemeral: effectiveEphemeral } : {}),
        checkoutKey: existingWs.checkoutKey,
        cwd: worktreeCwd,
        cwdRel,
        reuseWorktree: {
          worktreePath: existingWs.checkoutRoot,
          ...(expectedCheckoutRoot ? { expectedCheckoutRoot } : {}),
          cwdRel,
          baselineCommit: existingWs.baseCommit,
          scope: plan.scope,
        },
        expectedLockedCheckout: {
          checkoutRoot: existingWs.checkoutRoot,
          checkoutKey: existingWs.checkoutKey,
          ...(existingWs.kind === 'worktree' && expectedCheckoutRoot
            ? { sourceCheckoutRoot: expectedCheckoutRoot }
            : {}),
        },
      },
    );
  }

  const workspace = await probeWorkspaceFn(cwd);
  assertNotDraining();
  const projectId = resolveProjectIdForRepo({
    store,
    repoKey: workspace.repoKey,
    projectRoot: workspace.checkoutRoot,
    explicitProjectId,
  });

  if (plan.workspaceMode === 'worktree') {
    if (plan.access !== 'write') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        "仅显式 worktree 写成员（purpose='implement'）允许新建独立工作树，只读成员请使用 direct 或 reuse。",
        { reason: 'worktree_requires_write_access' },
      );
    }
    if (!worktreeManager) {
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        'Sidecar 未配置 WorktreeManager，无法创建独立工作树。',
        { reason: 'worktree_manager_unavailable' },
      );
    }
    const createdWt = await worktreeManager.createWorktree({
      repoCwd: cwd,
      scope: plan.scope,
    });
    const cleanupCreatedWt = async (): Promise<void> => {
      await worktreeManager
        .removeWorktree({ repoCwd: cwd, worktreePath: createdWt.worktreePath, force: true })
        .catch(() => {});
    };
    try {
      assertNotDraining();
      const started = startSingleCase(
        {
          ...baseStoreFields,
          memoryKey: resolveSingleMemoryKey(createdWt.checkoutKey, projectId),
          projectId,
          projectRoot: workspace.checkoutRoot,
          workspace: {
            cwd: createdWt.worktreeCwd,
            checkoutRoot: createdWt.checkoutRoot,
            checkoutKey: createdWt.checkoutKey,
            repoKey: createdWt.repoKey,
            cwdRel: createdWt.cwdRel,
            gitState: 'git',
          },
          workspaceKind: 'worktree',
          baseCommit: createdWt.baseline.commitRef,
          workspaceLifecycleExtra: {
            worktreePath: createdWt.worktreePath,
            worktreeCwd: createdWt.worktreeCwd,
            cwdRel: createdWt.cwdRel,
            sourceCheckoutRoot: workspace.checkoutRoot,
            ...(plan.scope ? { scope: [...plan.scope] } : {}),
          },
        },
        {
          ...commonLaunchMeta,
          ...(effectiveEphemeral !== undefined ? { ephemeral: effectiveEphemeral } : {}),
          checkoutKey: createdWt.checkoutKey,
          cwd: createdWt.worktreeCwd,
          cwdRel: createdWt.cwdRel,
          worktree: {
            ...createdWt,
            sourceCheckoutRoot: workspace.checkoutRoot,
          },
        },
      );
      // 并发同 requestId 幂等重放竞争：事务命中已提交控制帖时必须回收本次多建的未入账工作树
      if (started.replayed) {
        await cleanupCreatedWt();
      }
      return started;
    } catch (err) {
      await cleanupCreatedWt();
      throw err;
    }
  }

  return startSingleCase(
    {
      ...baseStoreFields,
      memoryKey: resolveSingleMemoryKey(workspace.checkoutKey, projectId),
      projectId,
      projectRoot: workspace.checkoutRoot,
      workspace,
      workspaceKind: 'direct',
      workspaceLifecycleExtra: {
        cwdRel: workspace.cwdRel,
        worktreeCwd: workspace.cwd,
      },
    },
    {
      ...commonLaunchMeta,
      ...(effectiveEphemeral !== undefined ? { ephemeral: effectiveEphemeral } : {}),
      checkoutKey: workspace.checkoutKey,
      cwd: workspace.cwd,
      cwdRel: workspace.cwdRel,
    },
  );
}

/** 从 Store 读取上游运行记录与检出元数据，供 agy-acp / resolveUnifiedContext 校验同检出与加载归档。 */
export function resolveSourceRunFromStore(
  store: StoreHandle,
  runsDir: string | undefined,
  sourceRunId: string,
): SourceRunRecordLike | null {
  const detail = store.queryRunDetail(sourceRunId);
  if (!detail) return null;

  const result = detail.result ?? {};
  const binding = detail.binding ?? {};
  const reportPath =
    typeof result['artifactPath'] === 'string' && result['artifactPath'].length > 0
      ? result['artifactPath']
      : typeof result['reportPath'] === 'string' && result['reportPath'].length > 0
        ? result['reportPath']
        : undefined;

  const workspaceKind =
    detail.workspace?.kind === 'worktree' ? ('worktree' as const) : ('direct' as const);

  // 对 worktree 上游运行，以持久化的宿主 sourceCheckoutRoot（退化到 case.projectRoot）作为物理检出身份，贯通 worktree <-> direct/worktree 来源引用
  let effectiveCheckoutRoot = detail.workspace?.checkoutRoot;
  let effectiveCheckoutKey = detail.workspace?.checkoutKey;
  if (workspaceKind === 'worktree' && detail.workspace) {
    const lcOrigin =
      typeof detail.workspace.lifecycle['sourceCheckoutRoot'] === 'string' &&
      detail.workspace.lifecycle['sourceCheckoutRoot'].trim().length > 0
        ? detail.workspace.lifecycle['sourceCheckoutRoot'].trim()
        : undefined;
    const originRoot =
      lcOrigin ?? store.queryCaseStatus(detail.caseId)?.projectRoot ?? detail.workspace.checkoutRoot;
    effectiveCheckoutRoot = originRoot;
    effectiveCheckoutKey = detail.workspace.checkoutKey.startsWith('git:')
      ? `git:${foldPathKey(originRoot)}`
      : detail.workspace.checkoutKey;
  }

  // B1 单源 Worker 来源资格判定：基于来源 Case 的未广播盲审征询与 gather 广播事实隔离，不依赖外部 hidden 标志
  const eligibility = store.checkRunEligibleForWorkerSource(sourceRunId);
  const isBlockedBlind = !eligibility.eligible && eligibility.reason === 'source_blind_unpublished';

  return {
    runId: detail.runId,
    status: detail.status,
    access: detail.access,
    workspaceKind,
    checkoutRoot: effectiveCheckoutRoot,
    checkoutKey: effectiveCheckoutKey,
    ...(!isBlockedBlind && reportPath ? { reportPath } : {}),
    ...(!isBlockedBlind && runsDir ? { runsDir } : {}),
    ...(isBlockedBlind ? { blindPending: true, hidden: true, visible: false } : {}),
  };
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

export interface PreparedSinglePromptContext {
  readonly rawPrompt: string;
  readonly caseContextEmbeddedInRawPrompt: true;
  readonly pendingDeliveryMeta: ReturnType<typeof prepareCaseContext>['pendingDeliveryMeta'];
  readonly entryPaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly images?: readonly ImageAttachmentSpec[];
  readonly skipCaseSourceRun?: boolean;
}

/**
 * 生产唯一上下文装配入口：
 * - 优先从 caseRecord.config 读取持久化的 entryPaths / imagePaths / scope；
 * - 调用 @ovsr/drivers 真实 prepareCaseContext + wrapSourceContextSections 渲染 [必读契约与入口]；
 * - 返回 rawPrompt、caseContextEmbeddedInRawPrompt: true 与待投递候选 pendingDeliveryMeta。
 */
export function prepareSingleDispatchPromptContext(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly segment: number;
  readonly brief: string;
  readonly directivePostId?: number;
  readonly resumeMessage?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly access?: RunAccess;
  readonly workspaceAnchor?: WorkspaceCoordAnchor;
}): PreparedSinglePromptContext {
  const caseDetail = params.store.queryCaseDetailAllPosts(params.caseId, { viewer: 'external' });
  const config = caseDetail?.config ?? {};

  const configEntryPaths = readStringArray(config['entryPaths']);
  const effectiveEntryPaths = configEntryPaths ?? params.entryPaths;

  const configImagePaths = readStringArray(config['imagePaths']);
  const effectiveImagePaths = configImagePaths ?? params.imagePaths;

  const configScope = readStringArray(config['scope']);
  const effectiveScope = configScope ?? params.scope;

  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: params.caseId,
      template: caseDetail?.template ?? 'single',
      segment: params.segment,
      brief: caseDetail?.brief ?? params.brief,
      title: caseDetail?.title,
      config,
    },
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    ...(params.workspaceAnchor ? { workspaceAnchor: params.workspaceAnchor } : {}),
    runsDir: params.runsDir,
    ...(params.access ? { access: params.access } : {}),
  });

  const directiveRes = resolveCoordinatorDirectivesForTurn({
    posts: caseDetail?.posts ?? [],
    runDirectivePostId: params.directivePostId,
    legacyResumeMessage: params.resumeMessage,
    isBlindTurn: false,
    historyVisibility: 'required_only',
  });
  const sectionsWithBrief = injectBriefDirectivesIntoSections(
    prepared.sections,
    directiveRes.briefSection,
  );
  const wrappedCase = wrapSourceContextSections(sectionsWithBrief, prepared.mode);
  const tailInstruction =
    directiveRes.instructionSection ||
    (wrappedCase.length > 0 ? '请按以上委托简报与协作上下文完成本轮任务。' : params.brief);
  const rawPrompt = [wrappedCase, tailInstruction].filter((s) => s.length > 0).join('\n\n');
  const images: readonly ImageAttachmentSpec[] | undefined =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({ path: imgPath }))
      : undefined;

  return {
    rawPrompt,
    caseContextEmbeddedInRawPrompt: true,
    pendingDeliveryMeta: {
      ...prepared.pendingDeliveryMeta,
      ...(directiveRes.deliveredDirectivePostIds.length > 0
        ? { deliveredDirectivePostIds: directiveRes.deliveredDirectivePostIds }
        : {}),
    },
    ...(effectiveEntryPaths ? { entryPaths: effectiveEntryPaths } : {}),
    ...(effectiveScope ? { scope: effectiveScope } : {}),
    ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
    ...(images ? { images } : {}),
  };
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
      return {
        ok: false,
        reason: 'worktree_attach_failed',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (req.expectedLockedCheckout) {
      const sameRoot =
        foldPathKey(resolvedWorktree.checkoutRoot) ===
        foldPathKey(req.expectedLockedCheckout.checkoutRoot);
      const sameKey =
        normalizeRepoIdentity(resolvedWorktree.checkoutKey) ===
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
    const hasCandidateImages = Boolean(
      (configImgs && configImgs.length > 0) ||
        (effectiveReq.imagePaths && effectiveReq.imagePaths.length > 0),
    );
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

    const preparedPrompt = prepareSingleDispatchPromptContext({
      store,
      caseId: effectiveReq.caseId,
      segment: effectiveReq.segment,
      brief: effectiveReq.brief,
      directivePostId: effectiveReq.directivePostId,
      resumeMessage: effectiveReq.resumeMessage,
      entryPaths: effectiveReq.entryPaths,
      imagePaths: effectiveReq.imagePaths,
      scope: effectiveReq.scope,
      runsDir,
      access: effectiveReq.access,
      workspaceAnchor,
    });
    return { ok: true, effectiveReq, worktree: resolvedWorktree, preparedPrompt };
  } catch (err) {
    return {
      ok: false,
      reason: 'context_prepare_failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
