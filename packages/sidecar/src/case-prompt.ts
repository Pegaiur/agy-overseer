// packages/sidecar/src/case-prompt.ts — 统一多代理上下文与提示装配（严禁 fallbackPrepareCaseContext，严格盲审隔离）

import {
  REVIEW_OUTCOMES,
  REWORK_OUTCOMES,
  compileRunTurnSpec,
  parseV6RoomConfig,
  resolveRunResumeKind,
  type CompiledCasePlan,
  type CompiledTurnSpec,
  type DeliveredContextMetadata,
  type ImageAttachmentSpec,
  type ProtocolTurnContext,
  type ReviewOutcome,
  type ReworkOutcome,
  type RunAccess,
} from '@ovsr/protocol';
import {
  assembleStructuredPrompt,
  prepareCaseContext,
  wrapSourceContextSections,
  type ReplyPostLike,
  type WorkspaceCoordAnchor,
} from '@ovsr/drivers';
import type { PostView, StoreHandle } from '@ovsr/store';
import {
  injectBriefDirectivesIntoSections,
  readRunDirectivePostId,
  resolveCoordinatorDirectivesForTurn,
} from './case-prompt-directives.ts';
import {
  asObj,
  collectAskReturnRepliesForTurn,
  collectVisibleRepliesForTurn,
  findDeliveryForReview,
  readStringArray,
} from './case-prompt-replies.ts';
import {
  injectRequiredSectionsIntoContext,
  prepareMultiTurnRequiredArtifacts,
} from './case-prompt-required.ts';
import type { PreparedPromptBundle } from './driver-start-context.ts';
import { collectResumeDeltaChain, type ResumeDeltaChain } from './session-reuse.ts';
import { WORKER_CHECKOUT_VERIFY_HINT } from './worker-context.ts';

const ASK_HUMAN_ACTION_HINT =
  '如遇阻塞需人工拍板，可替代 complete 在末尾输出唯一顶层 ```ovsr-action``` JSON：`{"action":"ask_human","question":"...","options":["..."]}`（question 1–2000 字，options 可选 ≤5 项 × ≤200 字）。';

const ASK_REPLY_TITLE_MAX_CHARS = 120;
const MAX_ASK_REPLY_BRIEF_CHARS = 4_000;

function clipAskReplyBrief(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= MAX_ASK_REPLY_BRIEF_CHARS) return trimmed;
  let cut = MAX_ASK_REPLY_BRIEF_CHARS;
  if (cut > 0 && cut < trimmed.length) {
    const prev = trimmed.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  }
  return `${trimmed.slice(0, cut)}\n（简报已按答疑上下文有界裁剪）`;
}

function sanitizeSingleLineTitle(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > ASK_REPLY_TITLE_MAX_CHARS
    ? `${cleaned.slice(0, ASK_REPLY_TITLE_MAX_CHARS - 1)}…`
    : cleaned;
}

const REVIEW_OUTCOME_LABELS: Readonly<Record<ReviewOutcome, string>> = Object.freeze({
  approve: '通过',
  changes_requested: '退回修改',
  unverified: '证据不足无法验证',
});

const REWORK_OUTCOME_LABELS: Readonly<Record<ReworkOutcome, string>> = Object.freeze({
  changed: '已完成修改',
  disputed: '存在争议需裁决',
  no_change: '确认无需变更',
});

/** 唯一阶段动作行生成函数（full 与 delta 共享，复用协议 REVIEW_OUTCOMES / REWORK_OUTCOMES 单源）。 */
function buildStageActionLines(params: {
  readonly stage: ProtocolTurnContext['stage'];
  readonly isBlindTurn: boolean;
  readonly effectiveAccess?: RunAccess;
}): readonly string[] {
  const { stage, isBlindTurn, effectiveAccess } = params;
  if (stage === 'review') {
    const header = isBlindTurn
      ? '独立盲审完成后，报告末尾必须附带唯一顶层 ```ovsr-action``` JSON 围栏：'
      : '评审续谈完成后，报告末尾仍须附带唯一顶层 ```ovsr-action``` JSON 围栏：';
    return [
      header,
      ...REVIEW_OUTCOMES.map(
        (outcome) => `- ${REVIEW_OUTCOME_LABELS[outcome]}：\`{"action":"complete","outcome":"${outcome}"}\``,
      ),
    ];
  }
  if (stage === 'rework') {
    if (effectiveAccess === 'read') {
      const readOutcomes = REWORK_OUTCOMES.filter((outcome) => outcome !== 'changed');
      return [
        `当前为返工阶段只读续谈（不得修改代码或声称已提交补丁），报告末尾仍须附带唯一顶层 \`\`\`ovsr-action\`\`\` JSON 围栏以通过阶段校验（可选：${readOutcomes.map((o) => `\`${o}\``).join(' / ')}）：`,
        ...readOutcomes.map(
          (outcome) => `- ${REWORK_OUTCOME_LABELS[outcome]}：\`{"action":"complete","outcome":"${outcome}"}\``,
        ),
      ];
    }
    return [
      '返工完成后，报告末尾必须附带唯一顶层 ```ovsr-action``` JSON 围栏：',
      ...REWORK_OUTCOMES.map(
        (outcome) => `- ${REWORK_OUTCOME_LABELS[outcome]}：\`{"action":"complete","outcome":"${outcome}"}\``,
      ),
    ];
  }
  if (stage === 'implement') {
    if (effectiveAccess === 'read') {
      return [
        '当前为实现阶段只读续谈（不得修改代码或声称已提交补丁），报告末尾若需显式完成请附带唯一顶层 ```ovsr-action``` JSON 围栏，仅输出 `{"action":"complete"}`（切勿附带 outcome）。',
      ];
    }
    return [
      '初次实现完工时，报告末尾请附带唯一顶层 ```ovsr-action``` JSON 围栏，仅输出 `{"action":"complete"}`（切勿附带 outcome）。',
    ];
  }
  if (stage === 'salon_turn') {
    return [
      '公开轮发言结束时，若认为本议题已可收敛，必须在报告末尾附带唯一顶层 ```ovsr-action``` JSON 围栏：`{"action":"complete"}`（切勿附带 outcome；仅在正文以自然语言表示同意或裸 JSON 均不计票）；若继续讨论则省略该围栏或输出其他动作。',
    ];
  }
  return [];
}

function buildActionGuide(params: {
  readonly turnSpec: CompiledTurnSpec;
  readonly isInlineChild: boolean;
  readonly inlinePeerActive: boolean;
  readonly allowedAskTargets: readonly string[];
  readonly mode?: 'full' | 'delta';
  readonly hasDeliveredPeerGuide?: boolean;
  readonly effectiveAccess?: RunAccess;
}): { readonly label: string; readonly text: string; readonly deliveredPeerGuide: boolean } | null {
  const {
    turnSpec,
    isInlineChild,
    inlinePeerActive,
    allowedAskTargets,
    mode = 'full',
    hasDeliveredPeerGuide = false,
    effectiveAccess,
  } = params;
  const { stage, via, blindIsolated: isBlindTurn, allowedActions } = turnSpec;

  // 严格优先分流 1：轮内子 Run 仅保留只读答疑与深度 1 限制，绝不注入 ask_human 或任何阶段完成动作
  if (isInlineChild) {
    return {
      label: '协作动作规范',
      text: '当前为深度 1 轮内只读答疑回合，禁止继续发起 ask_peer 或 ask_human。',
      deliveredPeerGuide: false,
    };
  }

  // 严格优先分流 2：非轮内 ask_reply 不注入父阶段 complete/outcome，保留深度 1 禁嵌套与 ask_human
  if (via === 'ask_reply') {
    return {
      label: '协作动作规范',
      text: [
        '当前为深度 1 只读答疑回合，禁止继续发起 ask_peer。',
        ASK_HUMAN_ACTION_HINT,
      ].join('\n'),
      deliveredPeerGuide: false,
    };
  }

  // 严格优先分流 3：按 stage 与 effectiveAccess 装配阶段动作指引
  const lines: string[] = [...buildStageActionLines({ stage, isBlindTurn, effectiveAccess })];
  let deliveredPeerGuide = false;

  if (!isBlindTurn && (mode === 'full' || !hasDeliveredPeerGuide)) {
    // 盲审回合严格隔离协作者名册与直连指引；
    // full 或首次进入非盲 depth-0 delta（或调席递增 rosterRevision 失效后）补注最新白名单，已交付则省略防重复膨胀
    const endTurnAllTargets = allowedActions.allowedAskTargets;
    if (inlinePeerActive && allowedAskTargets.length > 0) {
      lines.push(
        `轮内直连已启用：可直接调用 MCP 工具 \`ovsr-peer/ask_peer\` 向白名单成员 [${allowedAskTargets.join(', ')}] 只读问询（问题应尽量自足，必要时通过 refs 附文件路径或 #postId）。`,
      );
      const inlineSet = new Set(allowedAskTargets);
      const endTurnOnlyTargets = endTurnAllTargets.filter((t) => !inlineSet.has(t));
      if (endTurnOnlyTargets.length > 0) {
        lines.push(
          `回合末可经 \`ovsr-action\` 向持久顾问席 [${endTurnOnlyTargets.join(', ')}] 发起只读问询（不走轮内直连，必要时在 refs 附文件路径或 #postId）：\`{"action":"ask_peer","to":"<memberId>","question":"..."}\``,
        );
      }
      deliveredPeerGuide = true;
    } else if (allowedActions.askPeer && endTurnAllTargets.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起只读问询（目标白名单：[${endTurnAllTargets.join(', ')}]；问题应尽量自足，必要时在 refs 附文件路径或 #postId）：\`{"action":"ask_peer","to":"<memberId>","question":"..."}\``,
      );
      deliveredPeerGuide = true;
    }
  }

  // 全部非轮内回合均受状态机支持 ask_human（含盲审回合，且不暴露协作者名册）
  lines.push(ASK_HUMAN_ACTION_HINT);

  if (lines.length === 0) return null;
  return { label: '协作动作规范', text: lines.join('\n'), deliveredPeerGuide };
}

/**
 * 唯一多代理上下文装配入口（零 fallbackPrepareCaseContext）：
 * 直接复用 @ovsr/drivers 的 prepareCaseContext + wrapSourceContextSections；
 * 当 contextMode === 'delta' 且存在 resumedFromRunId 时启用精确跨轮去重。
 */
export function buildMultiMemberPromptBundle(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly segment: number;
  readonly runId: string;
  readonly memberId: string;
  readonly brief: string;
  readonly plan?: CompiledCasePlan;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly inlinePeerActive: boolean;
  readonly allowedAskTargets: readonly string[];
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly access?: 'read' | 'write';
  readonly supportsImages?: boolean;
  readonly workspaceAnchor?: WorkspaceCoordAnchor;
}): PreparedPromptBundle & { readonly skipCaseSourceRun?: boolean } {
  const { store } = params;
  // B1 显式 Worker 盲审隔离上下文（不依赖外部视图 hidden 标志！）
  const workerVis = store.getBlindVisibilityContext(params.caseId);
  const isWorkerHidden = (postId: number | undefined | null): boolean =>
    typeof postId === 'number' && !store.isPostVisibleToWorker(workerVis, postId);
  const caseDetail = store.queryCaseDetailAllPosts(params.caseId, { viewer: 'external' });
  const runDetail = store.queryRunDetail(params.runId, 'internal_gather');

  // 定向查询全部 reply 帖（绕过默认 100 帖分页）
  const allVisibleReplies: readonly PostView[] = store.queryAllCaseReplies(params.caseId, 'external');

  const runInput = asObj(runDetail?.input);
  const turnContext = runInput['turnContext'] as ProtocolTurnContext | undefined;
  const isInlineChild = runInput['inlinePeerAsk'] === true;
  const config = caseDetail?.config ?? {};
  const v6Room = parseV6RoomConfig(config['v6']);
  const member = params.plan?.members.find((m) => m.id === params.memberId);
  const memberWorkerInstanceId =
    member?.workerInstanceId ??
    (typeof runDetail?.execution['workerInstanceId'] === 'string' &&
    runDetail.execution['workerInstanceId'].trim().length > 0
      ? (runDetail.execution['workerInstanceId'] as string).trim()
      : null);

  const isBorrowedPersistentSeat =
    member?.seatKind === 'borrowed' ||
    (memberWorkerInstanceId !== null && memberWorkerInstanceId !== params.caseId);

  const isDelta = params.contextMode === 'delta' && Boolean(params.resumedFromRunId);
  let deltaChain: ResumeDeltaChain | null = null;
  if (isDelta && params.resumedFromRunId) {
    deltaChain = collectResumeDeltaChain({
      store,
      caseId: params.caseId,
      memberId: params.memberId,
      resumedFromRunId: params.resumedFromRunId,
      allReplies: allVisibleReplies,
      caseDetail,
      workerInstanceId: memberWorkerInstanceId,
      ...(v6Room ? { currentRosterRevision: v6Room.rosterRevision } : {}),
    });
  }
  const effectiveAccess =
    params.access ??
    (runDetail?.access === 'read' || runDetail?.access === 'write' ? runDetail.access : undefined);

  const consultSolicitPost =
    turnContext?.solicitPostId && caseDetail
      ? caseDetail.posts.find((p) => p.id === turnContext.solicitPostId)
      : undefined;
  // 统一消费 @ovsr/protocol 单源 CompiledTurnSpec（盲审隔离、历史可见性与动作边界）
  const turnSpec = compileRunTurnSpec({
    plan: params.plan,
    template: caseDetail?.template ?? params.plan?.template ?? 'single',
    independentReview: params.plan?.independentReview ?? config['independentReview'] === true,
    member,
    memberId: params.memberId,
    access: effectiveAccess,
    turnContext,
    purpose: runDetail?.purpose,
    isInlineChild,
    resumeKind: resolveRunResumeKind(runInput),
    solicitIndependentReview:
      consultSolicitPost ? consultSolicitPost.payload['independentReview'] === true : undefined,
    runIndependentBlind:
      typeof runInput['independentBlind'] === 'boolean'
        ? (runInput['independentBlind'] as boolean)
        : undefined,
    explicitReviewRetry: runInput['explicitReviewRetry'] === true,
    ...(member?.seatKind === 'borrowed' ? { isBorrowedPersistentWorker: true } : {}),
  });
  const { stage, via, blindIsolated: isFormalBlind, historyVisibility } = turnSpec;
  const isAskReply = via === 'ask_reply';

  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  // ask_reply（含轮内子 Run）瘦身：严禁复制父图片或注入未附图片说明；非 ask_reply 按实探 supportsImages 决定透传或诚实披露
  const isAskReplyTurn = isAskReply || isInlineChild;
  const candidateImagePaths = isAskReplyTurn
    ? undefined
    : (readStringArray(config['imagePaths']) ?? params.imagePaths);
  const attachImages = params.supportsImages !== false;
  const effectiveImagePaths = attachImages ? candidateImagePaths : undefined;
  const omittedImagePaths =
    !isAskReplyTurn && !attachImages && candidateImagePaths && candidateImagePaths.length > 0
      ? candidateImagePaths
      : undefined;
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;

  const delivery =
    caseDetail && (stage === 'review' || stage === 'rework')
      ? findDeliveryForReview(caseDetail, turnContext, isWorkerHidden)
      : null;

  // 分别收集原阶段公开候选答卷与 ask_return 本次答疑回复，确保冷启返航不遗漏原阶段必需工件
  const candidateReplies = caseDetail
    ? collectVisibleRepliesForTurn({
        caseDetail,
        allVisibleReplies,
        stage,
        via,
        turnContext,
        runInput,
        isFormalBlind,
        historyVisibility,
        workerVis,
        isWorkerHidden,
      })
    : [];
  const askReturnReplies = collectAskReturnRepliesForTurn({
    allVisibleReplies,
    via,
    turnContext,
    runInput,
    isWorkerHidden,
  });

  // 5 类必需工件 64/128 KiB 分级交付（超限直接 Fail-Closed 抛 required_artifact_too_large，严禁以摘录冒充）
  const requiredBundle = prepareMultiTurnRequiredArtifacts({
    store,
    caseDetail,
    allVisibleReplies,
    template: caseDetail?.template ?? params.plan?.template ?? 'single',
    stage,
    via,
    memberId: params.memberId,
    plan: params.plan,
    turnContext,
    runInput,
    isFormalBlind,
    isAskReplyTurn,
    historyVisibility,
    candidateReplies,
    askReturnReplies,
    seenReplyPostIds: deltaChain?.seenReplyPostIds,
    deliveredSourceKeys: deltaChain?.deliveredSourceKeys,
    isWorkerHidden,
    runsDir: params.runsDir,
  });

  // 已被必需工件完整交付的回复帖不再重复进入一般历史 16 KiB/24K 通道（仅无 postId 历史内嵌 preview 回退项落一般历史通道并披露缺口，绝不记账）
  const allCandidatesPromoted =
    stage === 'rework' ||
    via === 'ask_reply' ||
    (via === 'ask_return' && stage !== 'salon_turn' && stage !== 'consult');
  const replies: readonly ReplyPostLike[] = allCandidatesPromoted
    ? (requiredBundle.legacyPreviewFallbackReplies ?? [])
    : candidateReplies.filter((r) => {
        if (typeof r.id === 'number' && Number.isSafeInteger(r.id) && r.id > 0) {
          if (requiredBundle.promotedPostIds.has(r.id)) return false;
          if (deltaChain?.seenReplyPostIds.has(r.id)) return false;
        }
        return true;
      });

  // 仅本连续链自产交付省略补丁与新增文件正文，保留交付依据、范围与缺口
  const omitDeliveryPatchBody = Boolean(
    deltaChain &&
      delivery?.sourceRunId &&
      deltaChain.chainRunIds.has(delivery.sourceRunId),
  );

  // Case 来源在 ask_reply 或 delta 链内已完整交付相同 sourceRunId:sourceMode 且无 Run 显式来源时省略
  const caseSourceRunId =
    typeof config['sourceRunId'] === 'string' && config['sourceRunId'].trim().length > 0
      ? config['sourceRunId'].trim()
      : undefined;
  const caseSourceMode = config['sourceMode'] === 'changes' ? 'changes' : 'default';
  const hasExplicitRunSource =
    typeof runInput['sourceRunId'] === 'string' && runInput['sourceRunId'].trim().length > 0;
  const skipCaseSourceRun = Boolean(
    !hasExplicitRunSource &&
      (isAskReply ||
        (deltaChain &&
          caseSourceRunId &&
          deltaChain.deliveredSourceKeys.has(`${caseSourceRunId}:${caseSourceMode}`))),
  );

  // 首轮动作指引迁出背景证据包裹，统一落入背景证据区末端之后的系统纪律区
  const fullActionGuide = !isDelta
    ? buildActionGuide({
        turnSpec,
        isInlineChild,
        inlinePeerActive: params.inlinePeerActive,
        allowedAskTargets: params.allowedAskTargets,
        mode: 'full',
        effectiveAccess,
      })
    : null;

  const priorityReplyPostId =
    (via === 'ask_return' || stage === 'salon_turn' || stage === 'consult') && replies.length > 0
      ? [...replies].reverse().find((r) => typeof r.id === 'number')?.id
      : undefined;

  const askReplyBoundedBrief = isAskReplyTurn
    ? clipAskReplyBrief(caseDetail?.brief ?? params.brief)
    : undefined;

  const isCrossRoomFirstEntry =
    isDelta && deltaChain !== null && !deltaChain.hasDeliveredBriefForCurrentCase;

  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: params.caseId,
      template: caseDetail?.template ?? params.plan?.template ?? 'single',
      segment: params.segment,
      brief: caseDetail?.brief ?? params.brief,
      title: caseDetail?.title,
      config,
    },
    ...(effectiveAccess ? { access: effectiveAccess } : {}),
    delivery,
    replies,
    ...(askReplyBoundedBrief ? { neutralBrief: askReplyBoundedBrief } : {}),
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    ...(omittedImagePaths ? { omittedImagePaths } : {}),
    ...(params.workspaceAnchor ? { workspaceAnchor: params.workspaceAnchor } : {}),
    runsDir: params.runsDir,
    ...(typeof priorityReplyPostId === 'number' ? { priorityReplyPostId } : {}),
    ...(isDelta
      ? {
          isDelta: true,
          deltaHeader: isCrossRoomFirstEntry
            ? '[跨房持久会话接续] 你已保留此前探索记忆；以下补充本协作房间的委托简报与公开背景。'
            : '[同一会话增量续聊] 以下仅补充上次发言后的新增材料与本轮指令。',
          omitBrief: !isCrossRoomFirstEntry,
          omitScope: !isCrossRoomFirstEntry,
          omitStaticGuides: true,
          omitDeliveryPatchBody,
          ...(deltaChain?.previouslyDeliveredEntryPaths
            ? { previouslyDeliveredEntryPaths: deltaChain.previouslyDeliveredEntryPaths }
            : {}),
          ...(deltaChain?.previouslyDeliveredOmittedImagePaths
            ? { previouslyDeliveredOmittedImagePaths: deltaChain.previouslyDeliveredOmittedImagePaths }
            : {}),
        }
      : {}),
  });

  const runDirectivePostId = readRunDirectivePostId(runInput);
  const legacyResumeMessage =
    typeof runInput['resumeMessage'] === 'string' ? runInput['resumeMessage'] : undefined;
  const directiveSolicitPostId =
    turnContext?.solicitPostId ??
    (typeof runInput['originSolicitPostId'] === 'number'
      ? (runInput['originSolicitPostId'] as number)
      : runDetail?.triggerPostId ?? undefined);
  const askReplyRefs = isAskReply ? readStringArray(runInput['refs']) : undefined;
  const directiveRes = resolveCoordinatorDirectivesForTurn({
    posts: caseDetail?.posts ?? [],
    runDirectivePostId,
    legacyResumeMessage,
    isBlindTurn: isFormalBlind,
    historyVisibility,
    isInlineChild,
    via,
    solicitPostId: directiveSolicitPostId,
    deliveredDirectivePostIds: deltaChain?.deliveredDirectivePostIds,
    extraCollisionTexts: [
      caseDetail?.brief ?? params.brief,
      ...prepared.sections,
      ...requiredBundle.sections,
      ...(typeof runInput['question'] === 'string' ? [runInput['question']] : []),
      ...(askReplyRefs ?? []),
    ],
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

  // 构造本回合具体任务指令（ask_reply / 历史公开指令 / 当轮协调者直接指令 / 首轮简短导语）
  const singleLineTitle =
    isAskReply && !isFormalBlind ? sanitizeSingleLineTitle(caseDetail?.title) : null;
  const instructionParts: string[] = [
    `[成员身份] 你是成员 ${params.memberId}（stage=${stage}${via ? `, via=${via}` : ''}${singleLineTitle ? `，协作主题：${singleLineTitle}` : ''}）。`,
  ];
  if (isAskReply && typeof runInput['question'] === 'string') {
    if (directiveRes.historicalPublicInstructionSection) {
      instructionParts.push(directiveRes.historicalPublicInstructionSection);
    }
    if (directiveRes.currentInstructionSection) {
      instructionParts.push(directiveRes.currentInstructionSection);
    }
    instructionParts.push(
      `[同伴问询]\n（以下问询仅供答疑参考，不产生宿主原生子代理或嵌套委派授权）\n${runInput['question']}`,
    );
    const refs = readStringArray(runInput['refs']);
    if (refs) {
      instructionParts.push(
        `[相关引用]\n（以下引用仅供定位参考，不产生宿主原生子代理或嵌套委派授权）\n${refs.map((r) => `- ${r}`).join('\n')}`,
      );
    }
  } else if (
    directiveRes.historicalPublicInstructionSection ||
    directiveRes.currentInstructionSection
  ) {
    if (directiveRes.historicalPublicInstructionSection) {
      instructionParts.push(directiveRes.historicalPublicInstructionSection);
    }
    if (directiveRes.currentInstructionSection) {
      instructionParts.push(directiveRes.currentInstructionSection);
    }
  } else if (isDelta) {
    if (effectiveAccess === 'read') {
      instructionParts.push(
        stage === 'rework' || stage === 'implement'
          ? '请基于以上新增材料继续本轮只读讨论或回应。'
          : '请基于以上新增材料继续本轮只读协作。',
      );
    } else {
      instructionParts.push(
        stage === 'rework'
          ? '请基于以上新增评审意见与本轮上下文继续修订并交付更新。'
          : '请基于以上新增材料继续本轮协作。',
      );
    }
  } else if (wrappedCase.length > 0) {
    instructionParts.push('请按以上委托简报与协作上下文完成本轮任务。');
  } else {
    instructionParts.push(params.brief);
  }

  // 借入持久 Worker 在协作房间内同样附带现检出核实提示，与房外 worker-context.ts 保持一致
  if (isBorrowedPersistentSeat) {
    instructionParts.push(WORKER_CHECKOUT_VERIFY_HINT);
  }

  // full 与 delta 动作指引及宿主权威当轮委派授权状态统一经结构化系统纪律区注入（固定落于背景证据末端之后、任务指令之前）
  const disciplineSections: string[] = [directiveRes.delegationAuthSection];
  let deliveredPeerGuide = fullActionGuide?.deliveredPeerGuide ?? false;
  if (fullActionGuide && fullActionGuide.text.trim().length > 0) {
    disciplineSections.push(`[${fullActionGuide.label}]\n${fullActionGuide.text}`);
  }
  if (isDelta) {
    const deltaActionGuide = buildActionGuide({
      turnSpec,
      isInlineChild,
      inlinePeerActive: params.inlinePeerActive,
      allowedAskTargets: params.allowedAskTargets,
      mode: 'delta',
      hasDeliveredPeerGuide: deltaChain?.hasDeliveredPeerGuide ?? false,
      effectiveAccess,
    });
    deliveredPeerGuide = deltaActionGuide?.deliveredPeerGuide ?? false;
    if (deltaActionGuide && deltaActionGuide.text.trim().length > 0) {
      disciplineSections.push(`[${deltaActionGuide.label}]\n${deltaActionGuide.text}`);
    }
  }

  const structuredPrompt = {
    ...(wrappedCase.length > 0 ? { wrappedContext: wrappedCase } : {}),
    ...(isFormalBlind ? { blindIsolated: true } : {}),
    ...(disciplineSections.length > 0 ? { disciplineSections } : {}),
    instructionBlocks: instructionParts,
  };
  const rawPrompt = assembleStructuredPrompt({
    contextBlocks: wrappedCase.length > 0 ? [wrappedCase] : [],
    access: effectiveAccess,
    blindIsolated: isFormalBlind,
    disciplineSections,
    instructionBlocks: instructionParts,
  });
  const images: readonly ImageAttachmentSpec[] | undefined =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({ path: imgPath }))
      : undefined;
  const mergedReplyPostIds = [
    ...new Set([
      ...(prepared.pendingDeliveryMeta.deliveredReplyPostIds ?? []),
      ...requiredBundle.deliveredReplyPostIds,
    ]),
  ].sort((a, b) => a - b);
  const pendingDeliveryMeta: DeliveredContextMetadata = {
    ...prepared.pendingDeliveryMeta,
    ...(mergedReplyPostIds.length > 0 ? { deliveredReplyPostIds: mergedReplyPostIds } : {}),
    ...(directiveRes.deliveredDirectivePostIds.length > 0
      ? { deliveredDirectivePostIds: directiveRes.deliveredDirectivePostIds }
      : {}),
    ...(requiredBundle.deliveredSourceKeys.length > 0
      ? { deliveredSourceKeys: requiredBundle.deliveredSourceKeys }
      : {}),
    deliveredPeerGuide,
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
    ...(skipCaseSourceRun ? { skipCaseSourceRun: true } : {}),
  };
}
