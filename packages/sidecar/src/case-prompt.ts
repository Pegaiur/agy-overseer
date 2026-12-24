// packages/sidecar/src/case-prompt.ts — 统一多代理上下文与提示装配（严禁 fallbackPrepareCaseContext，严格盲审隔离）

import type {
  CompiledCaseMember,
  CompiledCasePlan,
  ImageAttachmentSpec,
  ProtocolTurnContext,
  StorePort,
} from '@ovsr/protocol';
import {
  prepareCaseContext,
  wrapSourceContextSections,
  type DeliveryContextLike,
  type ReplyPostLike,
  type StaticGuideInput,
} from '@ovsr/drivers';
import type { CaseDetailView, PostView, StoreHandle } from '@ovsr/store';
import type { PreparedPromptBundle } from './engine-helpers.ts';
import { collectResumeDeltaChain, type ResumeDeltaChain } from './session-reuse.ts';

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toReplyPostLike(post: PostView): ReplyPostLike {
  const p = post.payload;
  return {
    id: post.id,
    fromMember: post.fromMember ?? undefined,
    hidden: post.hidden === true,
    blindPending: post.blindPending === true,
    payload: p,
    reportPath:
      typeof p['reportPath'] === 'string'
        ? p['reportPath']
        : typeof p['artifactPath'] === 'string'
          ? p['artifactPath']
          : undefined,
    preview: typeof p['preview'] === 'string' ? p['preview'] : undefined,
  };
}

function embeddedGatherReplyToLike(entry: unknown): ReplyPostLike | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const obj = entry as Record<string, unknown>;
  const payload = asObj(obj['payload']);
  if (
    obj['hidden'] === true || obj['blindPending'] === true || obj['masked'] === true ||
    payload['hidden'] === true || payload['blindPending'] === true || payload['masked'] === true
  ) {
    return null;
  }
  const rawId = obj['postId'] ?? obj['id'];
  const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? rawId : undefined;
  const fromMember =
    typeof obj['fromMember'] === 'string'
      ? obj['fromMember']
      : typeof obj['memberId'] === 'string'
        ? obj['memberId']
        : undefined;
  const reportPath =
    typeof obj['reportPath'] === 'string'
      ? obj['reportPath']
      : typeof payload['reportPath'] === 'string'
        ? payload['reportPath']
        : typeof obj['artifactPath'] === 'string'
          ? obj['artifactPath']
          : typeof payload['artifactPath'] === 'string'
            ? payload['artifactPath']
            : undefined;
  const preview =
    typeof obj['preview'] === 'string'
      ? obj['preview']
      : typeof payload['preview'] === 'string'
        ? payload['preview']
        : typeof obj['reportPreview'] === 'string'
          ? obj['reportPreview']
          : typeof payload['reportPreview'] === 'string'
            ? payload['reportPreview']
            : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(fromMember ? { fromMember } : {}),
    ...(typeof obj['text'] === 'string' ? { text: obj['text'] } : {}),
    ...(typeof obj['body'] === 'string' ? { body: obj['body'] } : {}),
    ...(reportPath ? { reportPath } : {}),
    ...(preview ? { preview } : {}),
    payload: Object.keys(payload).length > 0 ? payload : obj,
  };
}

function buildActionGuide(params: {
  readonly stage: ProtocolTurnContext['stage'];
  readonly via?: ProtocolTurnContext['via'];
  readonly member?: CompiledCaseMember;
  readonly isBlindTurn: boolean;
  readonly inlinePeerActive: boolean;
  readonly allowedAskTargets: readonly string[];
}): StaticGuideInput | null {
  const { stage, via, member, isBlindTurn, inlinePeerActive, allowedAskTargets } = params;
  const lines: string[] = [];

  if (stage === 'review' && isBlindTurn) {
    lines.push(
      '独立盲审完成后，报告末尾必须附带唯一顶层 ```ovsr-action``` JSON 围栏：',
      '- 通过：`{"action":"complete","outcome":"approve"}`',
      '- 退回修改：`{"action":"complete","outcome":"changes_requested"}`',
      '- 证据不足无法验证：`{"action":"complete","outcome":"unverified"}`',
    );
  } else if (stage === 'rework' && via !== 'ask_reply') {
    lines.push(
      '返工完成后，报告末尾附带唯一顶层 ```ovsr-action``` JSON 围栏：',
      '- 已完成修改：`{"action":"complete","outcome":"changed"}`',
      '- 存在争议需裁决：`{"action":"complete","outcome":"disputed"}`',
      '- 确认无需变更：`{"action":"complete","outcome":"no_change"}`',
    );
  } else if (stage === 'implement' && via !== 'ask_reply') {
    lines.push('初次实现完工时末尾仅输出 `{"action":"complete"}`（切勿附带 outcome）。');
  } else if (stage === 'salon_turn' && via !== 'ask_reply') {
    lines.push(
      '公开轮发言结束时，若认为本议题已可收敛请显式输出 `{"action":"complete"}`；若继续讨论则省略或输出其他动作。',
    );
  }

  const isDepth0 = via !== 'ask_reply' && via !== 'handover';
  if (isBlindTurn) {
    // 盲审回合（review / salon_blind / 盲 consult）严格隔离协作者名册与临时直连指引
  } else if (isDepth0) {
    if (inlinePeerActive && allowedAskTargets.length > 0) {
      lines.push(
        `轮内直连已启用：可直接调用 MCP 工具 \`ovsr-peer/ask_peer\` 向白名单成员 [${allowedAskTargets.join(', ')}] 只读问询。`,
      );
    } else if (member && member.canAsk.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起只读问询（目标白名单：[${member.canAsk.join(', ')}]）：\`{"action":"ask_peer","to":"<memberId>","question":"..."}\``,
      );
    }
    // handover 仅支持回合末 ovsr-action，即使启用轮内直连也必须向具备 canHandover 的成员暴露交接指引
    if (member && member.canHandover.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起单目标交接（目标白名单：[${member.canHandover.join(', ')}]）：\`{"action":"handover","to":"<memberId>","nextStep":"..."}\``,
      );
    }
  } else {
    lines.push('当前为深度 1 只读/接手回合，禁止继续发起 ask_peer 或 handover。');
  }

  if (lines.length === 0) return null;
  return { label: '协作动作规范', text: lines.join('\n') };
}

function findDeliveryForReview(
  caseDetail: CaseDetailView,
  turnContext: ProtocolTurnContext | undefined,
): DeliveryContextLike | null {
  const targetId = turnContext?.deliveryPostId ?? (caseDetail.currentV > 0 ? caseDetail.currentV : undefined);
  if (!targetId) return null;
  const post = caseDetail.posts.find((p) => p.id === targetId && p.kind === 'delivery');
  if (!post) return null;
  return {
    sourceRunId: post.sourceRunId ?? undefined,
    payload: post.payload,
  };
}

function collectVisibleRepliesForTurn(params: {
  readonly caseDetail: CaseDetailView;
  readonly allVisibleReplies: readonly PostView[];
  readonly stage: ProtocolTurnContext['stage'];
  readonly via?: ProtocolTurnContext['via'];
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Record<string, unknown>;
  readonly isFormalBlind: boolean;
}): readonly ReplyPostLike[] {
  const { caseDetail, allVisibleReplies, stage, via, turnContext, runInput, isFormalBlind } = params;

  // ask_return：优先透出对应 askPostId 的已公开 ask_gather 回复（合法发起 ask_peer 的回合绝非正式盲审）
  if (via === 'ask_return') {
    const askPostId =
      typeof runInput['askPostId'] === 'number'
        ? runInput['askPostId']
        : turnContext?.solicitPostId;
    if (askPostId) {
      return allVisibleReplies
        .filter((p) => p.refPostId === askPostId && !p.hidden && !p.blindPending)
        .map(toReplyPostLike);
    }
  }

  // 硬隔离：正式盲审（正式 review / salon_blind / 盲 consult）绝不透出其他成员回复或临时问询！
  if (isFormalBlind) {
    return [];
  }

  // ask_reply：不注入未公开盲审或无关历史，避免侧信道
  if (via === 'ask_reply') {
    return [];
  }

  // rework：透出对应广播（或最新有效评审 gather）的已公开答卷
  if (stage === 'rework') {
    const broadcastId =
      turnContext?.broadcastPostId ??
      (typeof runInput['broadcastPostId'] === 'number' ? runInput['broadcastPostId'] : undefined);
    const gatherPost = broadcastId
      ? caseDetail.posts.find((p) => p.id === broadcastId && p.kind === 'gather')
      : [...caseDetail.posts]
          .reverse()
          .find((p) => p.kind === 'gather' && p.payload['kind'] !== 'ask_gather');
    if (gatherPost) {
      const standalone = gatherPost.refPostId
        ? allVisibleReplies
            .filter(
              (p) =>
                p.refPostId === gatherPost.refPostId &&
                !p.hidden &&
                !p.blindPending,
            )
            .map(toReplyPostLike)
        : [];
      if (standalone.length > 0) {
        return standalone;
      }
      // 兼容样本 B 等仅在 gather.payload.replies 保存公开评审意见的历史案（保留无有效 postId 的答卷）
      const embeddedRaw = gatherPost.payload['replies'];
      if (Array.isArray(embeddedRaw) && embeddedRaw.length > 0) {
        return embeddedRaw
          .map((entry) => embeddedGatherReplyToLike(entry))
          .filter((item): item is ReplyPostLike => item !== null);
      }
    }
    return [];
  }

  // salon_turn / 持久非盲 consult 续聊：透出全部已公开（非隐藏）的回复（绕过 100 帖分页）
  if (stage === 'salon_turn' || stage === 'consult') {
    return allVisibleReplies
      .filter((p) => !p.hidden && !p.blindPending)
      .map(toReplyPostLike);
  }

  return [];
}

/**
 * 唯一多代理上下文装配入口（零 fallbackPrepareCaseContext）：
 * 直接复用 @ovsr/drivers 的 prepareCaseContext + wrapSourceContextSections；
 * 当 contextMode === 'delta' 且存在 resumedFromRunId 时启用精确跨轮去重。
 */
export function buildMultiMemberPromptBundle(params: {
  readonly store: StorePort;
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
}): PreparedPromptBundle & { readonly skipCaseSourceRun?: boolean } {
  const fullStore = params.store as Partial<StoreHandle>;
  // 永远以外部可见性视角（viewer='external'）读取案例详情，从存储层杜绝任何未公开盲审泄漏！
  const caseDetail = (
    fullStore.queryCaseDetailView
      ? fullStore.queryCaseDetailView(params.caseId, { viewer: 'external', limit: 500 })
      : params.store.queryCaseDetail(params.caseId)
  ) as CaseDetailView | null;

  const runDetail = fullStore.queryRunDetail
    ? fullStore.queryRunDetail(params.runId, 'internal_gather')
    : params.store.queryRunDetail(params.runId);

  // 定向查询全部 reply 帖（绕过默认 100 帖分页）
  const allVisibleReplies: readonly PostView[] =
    typeof fullStore.queryAllCaseReplies === 'function'
      ? fullStore.queryAllCaseReplies(params.caseId, 'external')
      : (caseDetail?.posts.filter((p) => p.kind === 'reply') ?? []);

  const isDelta = params.contextMode === 'delta' && Boolean(params.resumedFromRunId);
  let deltaChain: ResumeDeltaChain | null = null;
  if (isDelta && params.resumedFromRunId && typeof fullStore.queryRunDetail === 'function') {
    deltaChain = collectResumeDeltaChain({
      store: fullStore as StoreHandle,
      caseId: params.caseId,
      memberId: params.memberId,
      resumedFromRunId: params.resumedFromRunId,
      allReplies: allVisibleReplies,
    });
  }

  const runInput = asObj(runDetail?.input);
  const turnContext = runInput['turnContext'] as ProtocolTurnContext | undefined;
  const stage: ProtocolTurnContext['stage'] =
    turnContext?.stage ??
    (caseDetail?.template === 'consult'
      ? 'consult'
      : caseDetail?.template === 'review_loop'
        ? 'implement'
        : caseDetail?.template === 'salon'
          ? 'salon_turn'
          : 'single');
  const via = turnContext?.via;
  const config = caseDetail?.config ?? {};
  const independentReview =
    params.plan?.independentReview ?? config['independentReview'] === true;

  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  const effectiveImagePaths = readStringArray(config['imagePaths']) ?? params.imagePaths;
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;

  const member = params.plan?.members.find((m) => m.id === params.memberId);
  const delivery =
    caseDetail && (stage === 'review' || stage === 'rework')
      ? findDeliveryForReview(caseDetail, turnContext)
      : null;

  const consultSolicitPost =
    stage === 'consult' && turnContext?.solicitPostId && caseDetail
      ? caseDetail.posts.find((p) => p.id === turnContext.solicitPostId)
      : undefined;
  const isConsultBlind =
    stage === 'consult' &&
    runInput['resumeKind'] !== 'continue' &&
    runInput['resumeKind'] !== 'answer_human' &&
    (consultSolicitPost
      ? consultSolicitPost.payload['independentReview'] === true
      : runInput['independentBlind'] === true ||
        (runInput['independentBlind'] !== false && independentReview));
  const isFormalBlind =
    (stage === 'review' &&
      runInput['resumeKind'] !== 'continue' &&
      (params.plan?.template !== 'review_loop' || params.plan.reviewers.includes(params.memberId))) ||
    stage === 'salon_blind' ||
    isConsultBlind;

  // 先解析全部候选答卷，再对 delta 连续链已读集做精确差集（保留无有效 postId 的答卷，合法空差集保持为空）
  const candidateReplies = caseDetail
    ? collectVisibleRepliesForTurn({
        caseDetail,
        allVisibleReplies,
        stage,
        via,
        turnContext,
        runInput,
        isFormalBlind,
      })
    : [];

  const replies = deltaChain
    ? candidateReplies.filter(
        (r) =>
          !(
            typeof r.id === 'number' &&
            Number.isSafeInteger(r.id) &&
            r.id > 0 &&
            deltaChain!.seenReplyPostIds.has(r.id)
          ),
      )
    : candidateReplies;

  // 仅本连续链自产交付省略补丁与新增文件正文，保留交付依据、范围与缺口
  const omitDeliveryPatchBody = Boolean(
    deltaChain &&
      delivery?.sourceRunId &&
      deltaChain.chainRunIds.has(delivery.sourceRunId),
  );

  // Case 来源仅当链内已完整交付相同 sourceRunId:sourceMode 且无 Run 显式来源时省略
  const caseSourceRunId =
    typeof config['sourceRunId'] === 'string' && config['sourceRunId'].trim().length > 0
      ? config['sourceRunId'].trim()
      : undefined;
  const caseSourceMode = config['sourceMode'] === 'changes' ? 'changes' : 'default';
  const hasExplicitRunSource =
    typeof runInput['sourceRunId'] === 'string' && runInput['sourceRunId'].trim().length > 0;
  const skipCaseSourceRun = Boolean(
    deltaChain &&
      caseSourceRunId &&
      !hasExplicitRunSource &&
      deltaChain.deliveredSourceKeys.has(`${caseSourceRunId}:${caseSourceMode}`),
  );

  const staticGuides: StaticGuideInput[] = [];
  const actionGuide = buildActionGuide({
    stage,
    via,
    member,
    isBlindTurn: isFormalBlind,
    inlinePeerActive: params.inlinePeerActive,
    allowedAskTargets: params.allowedAskTargets,
  });
  if (actionGuide) staticGuides.push(actionGuide);

  const priorityReplyPostId =
    (via === 'ask_return' || stage === 'salon_turn') && replies.length > 0
      ? replies[replies.length - 1]?.id
      : undefined;

  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: params.caseId,
      template: caseDetail?.template ?? params.plan?.template ?? 'single',
      segment: params.segment,
      brief: caseDetail?.brief ?? params.brief,
      title: caseDetail?.title,
      config,
    },
    delivery,
    replies,
    staticGuides,
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    runsDir: params.runsDir,
    ...(typeof priorityReplyPostId === 'number' ? { priorityReplyPostId } : {}),
    ...(isDelta
      ? {
          isDelta: true,
          deltaHeader: '[同一会话增量续聊] 以下仅补充上次发言后的新增材料与本轮指令。',
          omitBrief: true,
          omitScope: true,
          omitStaticGuides: true,
          omitDeliveryPatchBody,
          ...(deltaChain?.previouslyDeliveredEntryPaths
            ? { previouslyDeliveredEntryPaths: deltaChain.previouslyDeliveredEntryPaths }
            : {}),
        }
      : {}),
  });

  const wrappedCase = wrapSourceContextSections(prepared.sections, prepared.mode);

  // 构造本回合具体任务指令（ask_reply / handover / resume message / 首轮简短导语，避免与 wrappedCase 重复注入整段简报）
  const instructionParts: string[] = [`[成员身份] 你是成员 ${params.memberId}（stage=${stage}${via ? `, via=${via}` : ''}）。`];
  if (via === 'ask_reply' && typeof runInput['question'] === 'string') {
    instructionParts.push(`[同伴问询]\n${runInput['question']}`);
    const refs = readStringArray(runInput['refs']);
    if (refs) instructionParts.push(`[相关引用]\n${refs.map((r) => `- ${r}`).join('\n')}`);
  } else if (via === 'handover' && typeof runInput['nextStep'] === 'string') {
    instructionParts.push(`[交接指令]\n${runInput['nextStep']}`);
    const refs = readStringArray(runInput['refs']);
    if (refs) instructionParts.push(`[交接引用]\n${refs.map((r) => `- ${r}`).join('\n')}`);
  } else if (typeof runInput['resumeMessage'] === 'string' && runInput['resumeMessage'].trim().length > 0) {
    instructionParts.push(`[协调者补充指令]\n${runInput['resumeMessage'].trim()}`);
  } else if (isDelta) {
    instructionParts.push(
      stage === 'rework'
        ? '请基于以上新增评审意见与本轮上下文继续修订并交付更新。'
        : '请基于以上新增材料继续本轮协作。',
    );
  } else if (wrappedCase.length > 0) {
    instructionParts.push('请按以上委托简报与协作上下文完成本轮任务。');
  } else {
    instructionParts.push(params.brief);
  }

  const instructionText = instructionParts.join('\n\n');
  const rawPrompt = wrappedCase.length > 0 ? `${wrappedCase}\n\n${instructionText}` : instructionText;
  const images: readonly ImageAttachmentSpec[] | undefined =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({ path: imgPath }))
      : undefined;

  return {
    rawPrompt,
    caseContextEmbeddedInRawPrompt: true,
    pendingDeliveryMeta: prepared.pendingDeliveryMeta,
    ...(effectiveEntryPaths ? { entryPaths: effectiveEntryPaths } : {}),
    ...(effectiveScope ? { scope: effectiveScope } : {}),
    ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
    ...(images ? { images } : {}),
    ...(skipCaseSourceRun ? { skipCaseSourceRun: true } : {}),
  };
}
