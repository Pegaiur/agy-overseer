// packages/sidecar/src/worker-context.ts — V6 Worker 上下文装配（持久续问 delta / 冷回退护栏 / 现检出核实 / 跨案 sources[]）

import {
  parseV6WorkerConfig,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type DeliveredContextMetadata,
  type ImageAttachmentSpec,
  type RunAccess,
  type V6WorkerConfig,
} from '@ovsr/protocol';
import {
  assembleStructuredPrompt,
  prepareCaseContext,
  wrapSourceContextSections,
  type WorkspaceCoordAnchor,
} from '@ovsr/drivers';
import type { RealpathResolver } from '@ovsr/platform';
import type { CaseDetailView, StoreHandle } from '@ovsr/store';
import {
  formatTurnBriefAuthBlock,
  injectBriefDirectivesIntoSections,
  resolveCoordinatorDirectivesForTurn,
} from './case-prompt-directives.ts';
import {
  injectRequiredSectionsIntoContext,
  prepareSingleCaseRequiredSources,
} from './case-prompt-required.ts';
import type { PreparedPromptBundle } from './driver-start-context.ts';
import { collectResumeDeltaChain, type ResumeDeltaChain } from './session-reuse.ts';
import {
  nonEmpty,
  normalizeDeliveredImageDedupKey,
  resolveDeliveredImageIdentity,
} from './session-reuse-helpers.ts';

/** 还原持久化 V6 Worker 单席的冻结 CompiledCasePlan（绝不回送严格 V5 compileCasePlan）。 */
export function reconstructPlanFromV6Worker(
  caseDetail: CaseDetailView,
  v6Worker: V6WorkerConfig,
): CompiledCasePlan {
  const cfg = caseDetail.config;
  const sole = (caseDetail.members[0] ?? {}) as Record<string, unknown>;
  const memberId = typeof sole['id'] === 'string' && sole['id'].length > 0 ? sole['id'] : 'm1';
  const access: RunAccess = sole['access'] === 'write' ? 'write' : 'read';
  const purpose =
    typeof sole['purpose'] === 'string' && sole['purpose'].length > 0 ? sole['purpose'] : 'consult';
  const adapter =
    typeof sole['adapter'] === 'string' && sole['adapter'].length > 0
      ? sole['adapter']
      : v6Worker.adapter;
  const profile =
    typeof sole['profile'] === 'string' && sole['profile'].length > 0
      ? sole['profile']
      : v6Worker.profile;
  const epTri =
    sole['ephemeralTriState'] === 'ephemeral' ||
    sole['ephemeralTriState'] === 'persistent' ||
    sole['ephemeralTriState'] === 'unspecified'
      ? sole['ephemeralTriState']
      : v6Worker.keep
        ? 'persistent'
        : 'unspecified';
  const member: CompiledCaseMember = {
    id: memberId,
    role: 'worker',
    profile,
    workerId: profile,
    adapter,
    purpose,
    access,
    inlinePeer: false,
    canAsk: Object.freeze([]),
    ephemeralTriState: epTri,
    seatKind: 'standalone',
    workerInstanceId: caseDetail.caseId,
    canAskSpec: false,
    ...(typeof sole['model'] === 'string' ? { model: sole['model'] } : {}),
    ...(typeof sole['thoughtLevel'] === 'string' ? { thoughtLevel: sole['thoughtLevel'] } : {}),
    ...(sole['mode'] === null || typeof sole['mode'] === 'string' ? { mode: sole['mode'] } : {}),
    ...(typeof sole['threadId'] === 'string' ? { threadId: sole['threadId'] } : {}),
    ...(typeof sole['sessionKey'] === 'string' ? { sessionKey: sole['sessionKey'] } : {}),
    ...(typeof sole['memoryKey'] === 'string' ? { memoryKey: sole['memoryKey'] } : {}),
    ...(sole['memoryScope'] === null || typeof sole['memoryScope'] === 'string'
      ? { memoryScope: sole['memoryScope'] as string | null }
      : {}),
    ...(typeof sole['hermesHome'] === 'string' ? { hermesHome: sole['hermesHome'] } : {}),
  };
  const rawWsMode = cfg['workspaceMode'];
  return {
    protocolVersion: 1,
    template: 'single',
    brief: caseDetail.brief,
    title: caseDetail.title,
    members: Object.freeze([member]),
    memberIds: Object.freeze([memberId]),
    maxRuns: 1,
    maxReworks: 0,
    startMode: 'sequential',
    independentReview: false,
    peerMode: 'end_turn',
    codexDefaultEphemeral: cfg['codexDefaultEphemeral'] === true,
    ephemeralTriState: epTri,
    workspaceMode: rawWsMode === 'worktree' || rawWsMode === 'reuse' ? rawWsMode : 'direct',
    producers: access === 'write' ? Object.freeze([memberId]) : Object.freeze([]),
    reviewers: Object.freeze([]),
    advisors: Object.freeze([]),
    participants: Object.freeze([memberId]),
    legacyPauseAfterRework: false,
    diagnostics: Object.freeze([]),
    canonicalIntent: JSON.stringify({ action: 'v6_worker_reconstructed', workerId: caseDetail.caseId }),
    ...(Array.isArray(cfg['scope']) ? { scope: cfg['scope'] as string[] } : {}),
    ...(Array.isArray(cfg['entryPaths']) ? { entryPaths: cfg['entryPaths'] as string[] } : {}),
    ...(Array.isArray(cfg['imagePaths']) ? { imagePaths: cfg['imagePaths'] as string[] } : {}),
  };
}

/** 持久探索 Worker 每轮固定附带的 1 行现检出核实提示（提醒基于当前工作树实态核实事实）。 */
export const WORKER_CHECKOUT_VERIFY_HINT =
  '请始终依据当前工作树的实际文件状态核实事实后再作答，切勿仅凭历史对话记忆推断已变更代码。';

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

/** 筛选 V6 Worker 连续会话链内尚未投递的图片路径（供发前能力门禁与提示装配共享）。 */
export function resolvePendingV6WorkerImagePaths(params: {
  readonly store: StoreHandle;
  readonly workerId: string;
  readonly memberId?: string;
  readonly candidateImagePaths?: readonly string[];
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly deltaChain?: ResumeDeltaChain | null;
  readonly workspaceDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly resolveReal?: RealpathResolver;
}): readonly string[] | undefined {
  const candidates = params.candidateImagePaths;
  if (!candidates || candidates.length === 0) return undefined;
  const isDelta = params.contextMode === 'delta' && Boolean(params.resumedFromRunId);
  let effectiveWorkspaceDir = nonEmpty(params.workspaceDir);
  let loadedCaseDetail: CaseDetailView | null = null;
  if (!effectiveWorkspaceDir && params.workerId) {
    loadedCaseDetail = params.store.queryCaseDetailView(params.workerId, {
      viewer: 'internal_gather',
      limit: 1,
    });
    effectiveWorkspaceDir =
      nonEmpty(loadedCaseDetail?.config['caseCwd']) ??
      nonEmpty(loadedCaseDetail?.projectRoot);
  }
  const deliveredKeys =
    isDelta && params.resumedFromRunId
      ? (
          params.deltaChain ??
          collectResumeDeltaChain({
            store: params.store,
            caseId: params.workerId,
            memberId: params.memberId ?? 'm1',
            resumedFromRunId: params.resumedFromRunId,
            allReplies: [],
            ...(loadedCaseDetail ? { caseDetail: loadedCaseDetail } : {}),
            workerInstanceId: params.workerId,
            workspaceDir: effectiveWorkspaceDir,
            platform: params.platform,
            resolveReal: params.resolveReal,
          })
        ).deliveredImagePaths
      : undefined;
  const seenThisTurn = new Set<string>();
  const undelivered = candidates.filter((p) => {
    const trimmed = p.trim();
    if (trimmed.length === 0) return false;
    const key = normalizeDeliveredImageDedupKey(trimmed, {
      workspaceDir: effectiveWorkspaceDir,
      platform: params.platform,
      resolveReal: params.resolveReal,
    });
    // 设备路径 / UNC / NTFS ADS / 驱动器相对路径严禁在去重预滤阶段静默吞掉，必须原样保留给加载器报 invalid_image
    if (key === null) return true;
    if (deliveredKeys?.has(key) || seenThisTurn.has(key)) {
      return false;
    }
    seenThisTurn.add(key);
    return true;
  });
  return undelivered.length > 0 ? undelivered : undefined;
}

export interface PrepareV6WorkerPromptInput {
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView;
  readonly runId: string;
  readonly memberId: string;
  readonly segment: number;
  readonly brief: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly access?: RunAccess;
  readonly supportsImages?: boolean;
  readonly workspaceAnchor?: WorkspaceCoordAnchor;
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly sessionResetReason?: string;
  readonly platform?: NodeJS.Platform;
  readonly resolveReal?: RealpathResolver;
}

/**
 * V6 Worker 专用提示词上下文装配：
 * - 首轮（segment === 1）：完整委托简报、跨案 sources[] 与工作区锚点；持久 Worker 附现检出核实提示；
 * - 房外续问 delta（含离房归还后跨房接续原链）：省略旧简报与已投递图片/入口，聚焦本轮新 brief + 新增 sources[] + 现检出核实提示；
 * - 房外续问冷回退（segment > 1 且 full）：如实披露冷启原因，严禁重放旧已完成题，仅提供本轮新 brief + 稳定范围与现检出核实提示。
 */
export function prepareV6WorkerPromptContext(
  params: PrepareV6WorkerPromptInput,
): PreparedPromptBundle {
  const { store, caseDetail } = params;
  const config = caseDetail.config;
  const v6Worker = parseV6WorkerConfig(config['v6']);
  const runDetail = store.queryRunDetail(params.runId, 'internal_gather');
  const runBrief =
    typeof runDetail?.input['brief'] === 'string' && runDetail.input['brief'].trim().length > 0
      ? runDetail.input['brief'].trim()
      : params.brief;
  const effectiveWorkspaceDir =
    nonEmpty(params.workspaceAnchor?.cwd) ??
    nonEmpty(config['caseCwd']) ??
    nonEmpty(caseDetail.projectRoot);

  const isDelta = params.contextMode === 'delta' && Boolean(params.resumedFromRunId);
  let deltaChain: ResumeDeltaChain | null = null;
  if (isDelta && params.resumedFromRunId) {
    deltaChain = collectResumeDeltaChain({
      store,
      caseId: caseDetail.caseId,
      memberId: params.memberId,
      resumedFromRunId: params.resumedFromRunId,
      allReplies: [],
      caseDetail,
      workerInstanceId: caseDetail.caseId,
      workspaceDir: effectiveWorkspaceDir,
      platform: params.platform,
      resolveReal: params.resolveReal,
    });
  }

  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  const rawCandidateImagePaths = readStringArray(config['imagePaths']) ?? params.imagePaths;
  const pendingImagePaths = resolvePendingV6WorkerImagePaths({
    store,
    workerId: caseDetail.caseId,
    memberId: params.memberId,
    candidateImagePaths: rawCandidateImagePaths,
    contextMode: params.contextMode,
    resumedFromRunId: params.resumedFromRunId,
    deltaChain,
    workspaceDir: effectiveWorkspaceDir,
    platform: params.platform,
    resolveReal: params.resolveReal,
  });
  const attachImages = params.supportsImages !== false;
  const effectiveImagePaths = attachImages ? pendingImagePaths : undefined;
  const omittedImagePaths =
    !attachImages && pendingImagePaths && pendingImagePaths.length > 0
      ? pendingImagePaths
      : undefined;
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;
  const effectiveAccess = params.access ?? runDetail?.access ?? 'read';

  const isColdContinuation = !isDelta && params.segment > 1;
  const effectiveBrief = (
    isDelta || isColdContinuation ? runBrief : caseDetail.brief || runBrief
  ).trim();
  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: caseDetail.caseId,
      template: caseDetail.template,
      segment: params.segment,
      // 当轮任务简报统一迁出背景证据包裹至指令区（与跨案 sources[] 严格隔离），冷回退绝不重放旧已完成题
      brief: '',
      title: caseDetail.title,
      config,
    },
    access: effectiveAccess,
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    omitBrief: true,
    ...(omittedImagePaths ? { omittedImagePaths } : {}),
    ...(params.workspaceAnchor ? { workspaceAnchor: params.workspaceAnchor } : {}),
    runsDir: params.runsDir,
    ...(isDelta
      ? {
          isDelta: true,
          deltaHeader: '[同一会话增量续聊] 以下仅补充本轮新任务与稳定工作范围。',
          omitScope: false,
          omitStaticGuides: true,
          ...(deltaChain?.previouslyDeliveredEntryPaths
            ? { previouslyDeliveredEntryPaths: deltaChain.previouslyDeliveredEntryPaths }
            : {}),
          ...(deltaChain?.previouslyDeliveredOmittedImagePaths
            ? { previouslyDeliveredOmittedImagePaths: deltaChain.previouslyDeliveredOmittedImagePaths }
            : {}),
        }
      : {}),
  });

  const requiredBundle = prepareSingleCaseRequiredSources({
    store,
    config,
    runsDir: params.runsDir,
    deliveredSourceKeys: deltaChain?.deliveredSourceKeys,
  });

  let sections: readonly string[] = injectRequiredSectionsIntoContext(
    prepared.sections,
    requiredBundle.sections,
  );
  if (isColdContinuation) {
    const resetReason =
      params.sessionResetReason && params.sessionResetReason.trim().length > 0
        ? params.sessionResetReason.trim()
        : 'session_reset';
    const coldSection =
      `[会话冷启动说明]\n前序持久会话未能续接（原因：${resetReason}），本轮已以全新会话启动；以下仅提供当前新任务与稳定工作范围，未重放先前已完成的旧追问。`;
    const out = [...sections];
    const metaIdx = out.findIndex((s) => s.startsWith('[协作上下文]'));
    out.splice(metaIdx >= 0 ? metaIdx + 1 : 0, 0, coldSection);
    sections = out;
  }

  const wrappedCase = wrapSourceContextSections(sections, prepared.mode);
  const needsVerifyHint = Boolean(v6Worker?.keep || params.segment > 1);
  const disciplineSections: string[] = [];
  let instructionBlocks: string[];
  if (effectiveBrief.length > 0) {
    const briefAuth = formatTurnBriefAuthBlock({
      header: isDelta || isColdContinuation ? '[本轮续问指令]' : '[本轮任务简报]',
      brief: effectiveBrief,
      collisionTexts: sections,
    });
    disciplineSections.push(briefAuth.delegationAuthSection);
    instructionBlocks = needsVerifyHint
      ? [briefAuth.instructionBlock, WORKER_CHECKOUT_VERIFY_HINT]
      : [briefAuth.instructionBlock];
  } else {
    disciplineSections.push(
      '[当轮委派授权状态] source=worker_turn_brief（仅以系统纪律区本条唯一声明为准：本轮无有效任务简报，不产生委派授权）',
    );
    const fallback = wrappedCase.length > 0 ? '请按以上协作上下文完成本轮任务。' : '';
    instructionBlocks = [
      ...(fallback.length > 0 ? [fallback] : []),
      ...(needsVerifyHint ? [WORKER_CHECKOUT_VERIFY_HINT] : []),
    ];
  }
  const structuredPrompt = {
    ...(wrappedCase.length > 0 ? { wrappedContext: wrappedCase } : {}),
    disciplineSections,
    instructionBlocks,
  };
  const rawPrompt = assembleStructuredPrompt({
    contextBlocks: wrappedCase.length > 0 ? [wrappedCase] : [],
    access: effectiveAccess,
    disciplineSections,
    instructionBlocks,
  });

  // 冻结投递期（t0）物理图片身份键并同步透传 physicalAbsPath 至 ImageAttachmentSpec.absPath：
  // 确保 ACP 实际读图发送与记入 deliveredImageKeys 的身份恒一致，关闭握手期 Junction 改指窗口（零改动冻结的 acp-lifecycle.ts）；
  // 不安全路径（identity === null）不设 absPath，保留原始 path 由 agy-acp-images.ts 正常拒收。
  const resolvedImages =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({
          imgPath,
          identity: resolveDeliveredImageIdentity(imgPath, {
            workspaceDir: effectiveWorkspaceDir,
            platform: params.platform,
            resolveReal: params.resolveReal,
          }),
        }))
      : [];

  const images: readonly ImageAttachmentSpec[] | undefined =
    resolvedImages.length > 0
      ? resolvedImages.map(({ imgPath, identity }) => ({
          path: imgPath,
          ...(identity?.physicalAbsPath ? { absPath: identity.physicalAbsPath } : {}),
        }))
      : undefined;

  const deliveredImageKeys = resolvedImages
    .map(({ identity }) => identity?.dedupKey)
    .filter((key): key is string => typeof key === 'string' && key.length > 0);

  const pendingDeliveryMeta: DeliveredContextMetadata = {
    ...prepared.pendingDeliveryMeta,
    ...(requiredBundle.deliveredSourceKeys.length > 0
      ? { deliveredSourceKeys: requiredBundle.deliveredSourceKeys }
      : {}),
    ...(effectiveImagePaths && effectiveImagePaths.length > 0
      ? { deliveredImagePaths: effectiveImagePaths }
      : {}),
    ...(deliveredImageKeys.length > 0 ? { deliveredImageKeys } : {}),
  };

  return {
    rawPrompt,
    structuredPrompt,
    caseContextEmbeddedInRawPrompt: true,
    pendingDeliveryMeta,
    ...(effectiveEntryPaths ? { entryPaths: effectiveEntryPaths } : {}),
    ...(effectiveScope ? { scope: effectiveScope } : {}),
    ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
    ...(images ? { images } : {}),
  };
}

export type PreparedSinglePromptContext = PreparedPromptBundle;

/** 标准单席上下文装配入口（供内部单发与集成测试共用，无 V5 standby 逻辑）。 */
export function prepareSingleDispatchPromptContext(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly runId?: string;
  readonly memberId?: string;
  readonly segment: number;
  readonly brief: string;
  readonly directivePostId?: number;
  readonly resumeMessage?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly access?: RunAccess;
  readonly supportsImages?: boolean;
  readonly workspaceAnchor?: WorkspaceCoordAnchor;
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly sessionResetReason?: string;
}): PreparedSinglePromptContext {
  const caseDetail = params.store.queryCaseDetailAllPosts(params.caseId, { viewer: 'external' });
  const config = caseDetail?.config ?? {};
  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  const effectiveImagePaths = readStringArray(config['imagePaths']) ?? params.imagePaths;
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;

  const effectiveBrief = (caseDetail?.brief ?? params.brief).trim();
  const requiredBundle = prepareSingleCaseRequiredSources({
    store: params.store,
    config,
    runsDir: params.runsDir,
  });
  const directiveRes = resolveCoordinatorDirectivesForTurn({
    posts: caseDetail?.posts ?? [],
    runDirectivePostId: params.directivePostId,
    legacyResumeMessage: params.resumeMessage,
    isBlindTurn: false,
    historyVisibility: 'required_only',
    extraCollisionTexts: [effectiveBrief, ...requiredBundle.sections],
  });
  // 无当轮直达协调者指令时，单发入口当轮简报迁出背景证据包裹至指令区（与跨案 sources[] 严格隔离）
  const useBriefAsTurnAuth = !directiveRes.currentInstructionSection && effectiveBrief.length > 0;
  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: params.caseId,
      template: caseDetail?.template ?? 'single',
      segment: params.segment,
      brief: useBriefAsTurnAuth ? '' : caseDetail?.brief ?? params.brief,
      title: caseDetail?.title,
      config,
    },
    ...(useBriefAsTurnAuth ? { omitBrief: true } : {}),
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    ...(params.workspaceAnchor ? { workspaceAnchor: params.workspaceAnchor } : {}),
    runsDir: params.runsDir,
    ...(params.access ? { access: params.access } : {}),
  });

  const sectionsWithBrief = injectBriefDirectivesIntoSections(
    prepared.sections,
    directiveRes.briefSection,
  );
  const sectionsWithRequired = injectRequiredSectionsIntoContext(
    sectionsWithBrief,
    requiredBundle.sections,
  );
  const wrappedCase = wrapSourceContextSections(sectionsWithRequired, prepared.mode);
  const instructionBlocks: string[] = [];
  if (directiveRes.historicalPublicInstructionSection) {
    instructionBlocks.push(directiveRes.historicalPublicInstructionSection);
  }
  const disciplineSections: string[] = [];
  if (useBriefAsTurnAuth) {
    const briefAuth = formatTurnBriefAuthBlock({
      header: '[本轮任务简报]',
      brief: effectiveBrief,
      collisionTexts: [
        ...sectionsWithRequired,
        ...(directiveRes.historicalPublicInstructionSection
          ? [directiveRes.historicalPublicInstructionSection]
          : []),
      ],
    });
    disciplineSections.push(briefAuth.delegationAuthSection);
    instructionBlocks.push(briefAuth.instructionBlock);
  } else {
    disciplineSections.push(directiveRes.delegationAuthSection);
    if (directiveRes.currentInstructionSection) {
      instructionBlocks.push(directiveRes.currentInstructionSection);
    }
  }
  if (instructionBlocks.length === 0) {
    instructionBlocks.push(
      wrappedCase.length > 0 ? '请按以上委托简报与协作上下文完成本轮任务。' : params.brief,
    );
  }
  const structuredPrompt = {
    ...(wrappedCase.length > 0 ? { wrappedContext: wrappedCase } : {}),
    disciplineSections,
    instructionBlocks,
  };
  const rawPrompt = assembleStructuredPrompt({
    contextBlocks: wrappedCase.length > 0 ? [wrappedCase] : [],
    access: params.access,
    disciplineSections,
    instructionBlocks,
  });
  const images: readonly ImageAttachmentSpec[] | undefined =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({ path: imgPath }))
      : undefined;

  return {
    rawPrompt,
    structuredPrompt,
    caseContextEmbeddedInRawPrompt: true,
    pendingDeliveryMeta: {
      ...prepared.pendingDeliveryMeta,
      ...(directiveRes.deliveredDirectivePostIds.length > 0
        ? { deliveredDirectivePostIds: directiveRes.deliveredDirectivePostIds }
        : {}),
      ...(requiredBundle.deliveredSourceKeys.length > 0
        ? { deliveredSourceKeys: requiredBundle.deliveredSourceKeys }
        : {}),
    },
    ...(effectiveEntryPaths ? { entryPaths: effectiveEntryPaths } : {}),
    ...(effectiveScope ? { scope: effectiveScope } : {}),
    ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
    ...(images ? { images } : {}),
  };
}
