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
  } else if (isDepth0 && inlinePeerActive && allowedAskTargets.length > 0) {
    lines.push(
      `轮内直连已启用：可直接调用 MCP 工具 \`ovsr-peer/ask_peer\` 向白名单成员 [${allowedAskTargets.join(', ')}] 只读问询。`,
    );
  } else if (isDepth0 && member) {
    if (member.canAsk.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起只读问询（目标白名单：[${member.canAsk.join(', ')}]）：\`{"action":"ask_peer","to":"<memberId>","question":"..."}\``,
      );
    }
    if (member.canHandover.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起单目标交接（目标白名单：[${member.canHandover.join(', ')}]）：\`{"action":"handover","to":"<memberId>","nextStep":"..."}\``,
      );
    }
  } else if (!isDepth0) {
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
  readonly stage: ProtocolTurnContext['stage'];
  readonly via?: ProtocolTurnContext['via'];
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Record<string, unknown>;
  readonly isFormalBlind: boolean;
}): readonly ReplyPostLike[] {
  const { caseDetail, stage, via, turnContext, runInput, isFormalBlind } = params;

  // ask_return：优先透出对应 askPostId 的已公开 ask_gather 回复（合法发起 ask_peer 的回合绝非正式盲审）
  if (via === 'ask_return') {
    const askPostId =
      typeof runInput['askPostId'] === 'number'
        ? runInput['askPostId']
        : turnContext?.solicitPostId;
    if (askPostId) {
      return caseDetail.posts
        .filter((p) => p.kind === 'reply' && p.refPostId === askPostId && !p.hidden && !p.blindPending)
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
    if (gatherPost && gatherPost.refPostId) {
      return caseDetail.posts
        .filter(
          (p) =>
            p.kind === 'reply' &&
            p.refPostId === gatherPost.refPostId &&
            !p.hidden &&
            !p.blindPending,
        )
        .map(toReplyPostLike);
    }
    return [];
  }

  // salon_turn：透出全部已公开（非隐藏）的回复（含已公开的 salon_blind 广播回复与前序公开轮回复）
  if (stage === 'salon_turn') {
    return caseDetail.posts
      .filter((p) => p.kind === 'reply' && !p.hidden && !p.blindPending)
      .map(toReplyPostLike);
  }

  return [];
}

/**
 * 唯一多代理上下文装配入口（零 fallbackPrepareCaseContext）：
 * 直接复用 @ovsr/drivers 的 prepareCaseContext + wrapSourceContextSections。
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
}): PreparedPromptBundle {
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

  const isFormalBlind =
    (stage === 'review' &&
      runInput['resumeKind'] !== 'continue' &&
      (params.plan?.template !== 'review_loop' || params.plan.reviewers.includes(params.memberId))) ||
    stage === 'salon_blind' ||
    (stage === 'consult' && independentReview);

  const replies = caseDetail
    ? collectVisibleRepliesForTurn({
        caseDetail,
        stage,
        via,
        turnContext,
        runInput,
        isFormalBlind,
      })
    : [];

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
  });

  const wrappedCase = wrapSourceContextSections(prepared.sections, prepared.mode);

  // 构造本回合具体任务指令（ask_reply / handover / resume message / 默认 brief）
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
  };
}
