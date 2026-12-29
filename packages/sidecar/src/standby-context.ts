// packages/sidecar/src/standby-context.ts — 正交只读待命查询席（single + retention:'standby'）增量/冷启上下文装配（独立叶模块）

import {
  isVerifiedStandbyReadyExit,
  parseProtocolExitFact,
  type DeliveredContextMetadata,
  type ImageAttachmentSpec,
  type RunAccess,
} from '@ovsr/protocol';
import {
  prepareCaseContext,
  wrapSourceContextSections,
  type WorkspaceCoordAnchor,
} from '@ovsr/drivers';
import type { CaseDetailView, PostView, StoreHandle } from '@ovsr/store';
import {
  extractCoordinatorDirectives,
  injectBriefDirectivesIntoSections,
  resolveCoordinatorDirectivesForTurn,
  type CoordinatorDirectiveEntry,
} from './case-prompt-directives.ts';
import {
  injectRequiredSectionsIntoContext,
  prepareSingleCaseRequiredSources,
} from './case-prompt-required.ts';
import type { PreparedPromptBundle } from './driver-start-context.ts';
import { collectResumeDeltaChain, type ResumeDeltaChain } from './session-reuse.ts';

/** 只读待命席每轮固定附带的 1 行现检出核实提示（提醒基于当前工作树实态核实事实）。 */
export const STANDBY_CHECKOUT_VERIFY_HINT =
  '请始终依据当前工作树的实际文件状态核实事实后再作答，切勿仅凭历史对话记忆推断已变更代码。';

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

/** 定位当前段之前最近一次真实收敛待命（converged + standby_ready）控制帖 ID，防 pause(reason:'standby_ready') 冒充。 */
function findLastVerifiedStandbyBoundaryPostId(
  posts: readonly PostView[],
  currentSegment: number,
): number {
  let latestId = 0;
  for (const post of posts) {
    if (post.kind !== 'control') continue;
    if (post.segment >= currentSegment) continue;
    const rawExit = post.payload['exit'] ?? post.receipt?.['exit'];
    const parsedExit = parseProtocolExitFact(rawExit);
    if (isVerifiedStandbyReadyExit(parsedExit) && post.id > latestId) {
      latestId = post.id;
    }
  }
  return latestId;
}

interface UnfinishedAskHumanEntry {
  readonly postId: number;
  readonly question: string;
  readonly options?: readonly string[];
}

function collectUnfinishedAskHumanPosts(
  posts: readonly PostView[],
  afterPostId: number,
  currentSegment: number,
): readonly UnfinishedAskHumanEntry[] {
  const out: UnfinishedAskHumanEntry[] = [];
  for (const post of posts) {
    if (post.id <= afterPostId) continue;
    if (post.segment > currentSegment) continue;
    if (post.kind !== 'question' || post.payload['kind'] !== 'ask_human') continue;
    const rawQuestion = post.payload['question'];
    if (typeof rawQuestion !== 'string' || rawQuestion.trim().length === 0) continue;
    const rawOptions = Array.isArray(post.payload['options'])
      ? (post.payload['options'] as unknown[])
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : undefined;
    out.push({
      postId: post.id,
      question: rawQuestion.trim(),
      ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
    });
  }
  return out;
}

function buildColdFallbackDisclosureSection(
  resetReason: string,
  hasUnfinishedContext: boolean,
): string {
  return hasUnfinishedContext
    ? `[会话冷启动说明]\n前序持久会话未能续接（原因：${resetReason}），本轮已以全新会话启动；以下保留稳定任务简报与当前未完查询现场，未重放先前已完成的旧追问。`
    : `[会话冷启动说明]\n前序持久会话未能续接（原因：${resetReason}），本轮已以全新会话启动；以下仅提供稳定任务简报与本次新追问，未重放先前已完成的旧追问。`;
}

function buildUnfinishedQuerySection(
  directives: readonly CoordinatorDirectiveEntry[],
): string | null {
  if (directives.length === 0) return null;
  const blocks = directives.map((d) => `### 未完原题 #${d.postId}\n${d.message}`);
  return `[当前未完查询原题]\n${blocks.join('\n\n')}`;
}

function buildUnfinishedAskHumanSection(
  askPosts: readonly UnfinishedAskHumanEntry[],
): string | null {
  if (askPosts.length === 0) return null;
  const blocks = askPosts.map((a) => {
    const optLine =
      a.options && a.options.length > 0 ? `\n可选项：${a.options.join(' / ')}` : '';
    return `### 人工提问 #${a.postId}\n${a.question}${optLine}`;
  });
  return `[待回答的人工提问]\n${blocks.join('\n\n')}`;
}

export interface PrepareStandbySinglePromptInput {
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView;
  readonly runId: string;
  readonly memberId: string;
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
}

/** 单源筛选待命席本轮尚未在连续会话链内投递的图片路径（供发前能力门禁与提示装配共享）。 */
export function resolvePendingStandbyImagePaths(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly memberId: string;
  readonly candidateImagePaths?: readonly string[];
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly deltaChain?: ResumeDeltaChain | null;
}): readonly string[] | undefined {
  const candidates = params.candidateImagePaths;
  if (!candidates || candidates.length === 0) return undefined;
  const isDelta = params.contextMode === 'delta' && Boolean(params.resumedFromRunId);
  if (!isDelta || !params.resumedFromRunId) return candidates;
  const chain =
    params.deltaChain ??
    collectResumeDeltaChain({
      store: params.store,
      caseId: params.caseId,
      memberId: params.memberId,
      resumedFromRunId: params.resumedFromRunId,
      allReplies: [],
    });
  const undelivered = candidates.filter((p) => !chain.deliveredImagePaths.has(p.trim()));
  return undelivered.length > 0 ? undelivered : undefined;
}

/**
 * 正交只读待命查询席（single + retention:'standby'）专用提示装配：
 * - 正常连续续聊（delta）：省略委托简报与历史旧题，对已投递图片与入口执行增量去重，仅注入本次新指令 + 稳定工作范围 + 1 行现检出核实提示；
 * - 运行期冷回退（segment > 1 且 full）：先按最近一次真实 standby_ready 边界过滤全部已完旧题（含 public），如实披露重置原因；
 *   若处于回答 ask_human 或恢复中断未完查询，则完整保留当前未完原题、待答提问与本轮答复（且每条未完指令仅注入一次）。
 */
export function prepareStandbySinglePromptContext(
  params: PrepareStandbySinglePromptInput,
): PreparedPromptBundle {
  const { store, caseDetail } = params;
  const config = caseDetail.config;
  const posts = caseDetail.posts;
  const runDetail = store.queryRunDetail(params.runId, 'internal_gather');
  const resumeKind =
    typeof runDetail?.input['resumeKind'] === 'string'
      ? (runDetail.input['resumeKind'] as string)
      : undefined;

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
    });
  }

  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  const rawCandidateImagePaths = readStringArray(config['imagePaths']) ?? params.imagePaths;
  const pendingImagePaths = resolvePendingStandbyImagePaths({
    store,
    caseId: caseDetail.caseId,
    memberId: params.memberId,
    candidateImagePaths: rawCandidateImagePaths,
    contextMode: params.contextMode,
    resumedFromRunId: params.resumedFromRunId,
    deltaChain,
  });
  const attachImages = params.supportsImages !== false;
  const effectiveImagePaths = attachImages ? pendingImagePaths : undefined;
  const omittedImagePaths =
    !attachImages && pendingImagePaths && pendingImagePaths.length > 0
      ? pendingImagePaths
      : undefined;
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;

  const caseSourceRunId =
    typeof config['sourceRunId'] === 'string' && config['sourceRunId'].trim().length > 0
      ? config['sourceRunId'].trim()
      : undefined;
  const caseSourceMode = config['sourceMode'] === 'changes' ? 'changes' : 'default';
  const skipCaseSourceRun = Boolean(
    deltaChain &&
      caseSourceRunId &&
      deltaChain.deliveredSourceKeys.has(`${caseSourceRunId}:${caseSourceMode}`),
  );

  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: caseDetail.caseId,
      template: caseDetail.template,
      segment: params.segment,
      brief: caseDetail.brief || params.brief,
      title: caseDetail.title,
      config,
    },
    access: params.access ?? 'read',
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    ...(omittedImagePaths ? { omittedImagePaths } : {}),
    ...(params.workspaceAnchor ? { workspaceAnchor: params.workspaceAnchor } : {}),
    runsDir: params.runsDir,
    ...(isDelta
      ? {
          isDelta: true,
          deltaHeader: '[同一会话增量续聊] 以下仅补充本轮新追问与稳定工作范围。',
          omitBrief: true,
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

  // 在解析协调者指令前统一按最近一次真实 standby_ready 边界裁切：
  // 1) 无论冷回退还是冷回退后的 delta，最近一次已完 standby_ready 之前的非 brief 指令（含 public）绝不再重放；
  // 2) 冷回退时，边界之后的未完原题仅在专属 [当前未完查询原题] 段注入一次，不再重复进入通用指令段。
  const lastStandbyPostId =
    params.segment > 1 ? findLastVerifiedStandbyBoundaryPostId(posts, params.segment) : 0;
  const allDirectives = extractCoordinatorDirectives(posts);
  const unfinishedTurnDirectives =
    !isDelta && params.segment > 1
      ? allDirectives.filter(
          (d) =>
            d.postId > lastStandbyPostId &&
            d.postId !== params.directivePostId &&
            d.segment <= params.segment &&
            d.scope !== 'brief',
        )
      : [];

  const excludedDirectivePostIds = new Set<number>(deltaChain?.deliveredDirectivePostIds ?? []);
  if (lastStandbyPostId > 0) {
    for (const d of allDirectives) {
      if (d.scope !== 'brief' && d.postId <= lastStandbyPostId) {
        excludedDirectivePostIds.add(d.postId);
      }
    }
  }
  for (const d of unfinishedTurnDirectives) {
    excludedDirectivePostIds.add(d.postId);
  }

  const directiveRes = resolveCoordinatorDirectivesForTurn({
    posts,
    runDirectivePostId: params.directivePostId,
    legacyResumeMessage: params.resumeMessage,
    isBlindTurn: false,
    historyVisibility: 'required_only',
    deliveredDirectivePostIds: excludedDirectivePostIds,
  });

  let sections: readonly string[] = injectBriefDirectivesIntoSections(
    prepared.sections,
    directiveRes.briefSection,
  );
  sections = injectRequiredSectionsIntoContext(sections, requiredBundle.sections);

  let hasUnfinishedColdContext = false;
  if (!isDelta && params.segment > 1) {
    const unfinishedAskPosts = collectUnfinishedAskHumanPosts(
      posts,
      lastStandbyPostId,
      params.segment,
    );
    hasUnfinishedColdContext =
      unfinishedTurnDirectives.length > 0 ||
      unfinishedAskPosts.length > 0 ||
      resumeKind === 'answer_human' ||
      resumeKind === 'retry';

    const resetReason =
      params.sessionResetReason && params.sessionResetReason.trim().length > 0
        ? params.sessionResetReason.trim()
        : 'session_reset';
    const coldSection = buildColdFallbackDisclosureSection(resetReason, hasUnfinishedColdContext);
    const unfinishedQuerySection = buildUnfinishedQuerySection(unfinishedTurnDirectives);
    const unfinishedAskSection = buildUnfinishedAskHumanSection(unfinishedAskPosts);

    const out = [...sections];
    const metaIdx = out.findIndex((s) => s.startsWith('[协作上下文]'));
    out.splice(metaIdx >= 0 ? metaIdx + 1 : 0, 0, coldSection);
    if (unfinishedQuerySection) out.push(unfinishedQuerySection);
    if (unfinishedAskSection) out.push(unfinishedAskSection);
    sections = out;
  }

  const wrappedCase = wrapSourceContextSections(sections, prepared.mode);
  const tailBody =
    directiveRes.instructionSection ||
    (isDelta
      ? '请基于已有会话上下文与当前工作树实态完成本轮只读追问。'
      : hasUnfinishedColdContext
        ? '请结合以上稳定简报与当前未完查询现场继续完成本轮只读查询。'
        : wrappedCase.length > 0
          ? '请按以上委托简报与协作上下文完成本轮只读查询任务。'
          : params.brief);
  const tailInstruction = `${tailBody}\n\n${STANDBY_CHECKOUT_VERIFY_HINT}`;
  const rawPrompt = [wrappedCase, tailInstruction].filter((s) => s.length > 0).join('\n\n');

  const images: readonly ImageAttachmentSpec[] | undefined =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({ path: imgPath }))
      : undefined;

  const deliveredDirectivePostIds = Array.from(
    new Set([
      ...directiveRes.deliveredDirectivePostIds,
      ...unfinishedTurnDirectives.map((d) => d.postId),
    ]),
  ).sort((a, b) => a - b);

  const pendingDeliveryMeta: DeliveredContextMetadata = {
    ...prepared.pendingDeliveryMeta,
    ...(deliveredDirectivePostIds.length > 0 ? { deliveredDirectivePostIds } : {}),
    ...(requiredBundle.deliveredSourceKeys.length > 0
      ? { deliveredSourceKeys: requiredBundle.deliveredSourceKeys }
      : {}),
    ...(effectiveImagePaths && effectiveImagePaths.length > 0
      ? { deliveredImagePaths: effectiveImagePaths }
      : {}),
  };

  return {
    rawPrompt,
    caseContextEmbeddedInRawPrompt: true,
    pendingDeliveryMeta,
    ...(effectiveEntryPaths ? { entryPaths: effectiveEntryPaths } : {}),
    ...(effectiveScope ? { scope: effectiveScope } : {}),
    ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
    ...(images ? { images } : {}),
    ...(skipCaseSourceRun ? { skipCaseSourceRun: true } : {}),
  };
}

export type PreparedSinglePromptContext = PreparedPromptBundle;

/**
 * 生产唯一单席上下文装配入口：
 * - retention === 'standby' 时分流至 prepareStandbySinglePromptContext（增量 delta + 冷回退护栏 + 现检出核实提示）；
 * - 普通 single 优先从 caseRecord.config 读取 entryPaths / imagePaths / scope 并装配标准上下文与必需来源。
 */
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
  if (caseDetail && caseDetail.config['retention'] === 'standby' && params.runId) {
    return prepareStandbySinglePromptContext({
      ...params,
      caseDetail,
      runId: params.runId,
      memberId: params.memberId ?? 'm1',
    });
  }
  const config = caseDetail?.config ?? {};
  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  const effectiveImagePaths = readStringArray(config['imagePaths']) ?? params.imagePaths;
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;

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
