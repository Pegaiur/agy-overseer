// packages/sidecar/src/case-prompt-required.ts — 必需工件 5 类集合识别、冻结跨案 sources[] 加载与 64/128 KiB 分级装配

import path from 'node:path';
import type {
  CaseTemplate,
  CompiledCasePlan,
  FrozenSourceArtifact,
  ProtocolTurnContext,
  ResolvedCaseSourceEntry,
  TurnHistoryVisibility,
  TurnStage,
  TurnVia,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, foldPathKey } from '@ovsr/platform';
import {
  assertRequiredArtifactsPrepared,
  type ReplyPostLike,
  type RequiredArtifactInput,
  type SourceRunRecordLike,
} from '@ovsr/drivers';
import type { CaseDetailView, PostView, StoreHandle } from '@ovsr/store';
import { asObj, collectReferencedPostsForAskReply, readStringArray } from './case-prompt-replies.ts';

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 从 Case config 安全解析受理期冻结的 resolvedSources[]（同号重放与运行期严禁重展上游 Case）。 */
export function readFrozenResolvedSources(
  config: Readonly<Record<string, unknown>>,
): readonly ResolvedCaseSourceEntry[] {
  const raw = config['resolvedSources'];
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.filter(
    (item): item is ResolvedCaseSourceEntry =>
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      Array.isArray((item as Record<string, unknown>)['artifacts']),
  );
}

/**
 * 判定当前回合是否具备消费跨案 sources[] 的资格（抗盲审锚定边界）：
 * - 深度 1 ask_reply 严禁继承跨案 sources[]；
 * - review_loop 固定仅生产席（implement / rework）消费，严禁注入代码盲审席；
 * - 非 review_loop（single / consult / salon）由参与席消费。
 */
export function shouldConsumeCrossCaseSources(params: {
  readonly template: CaseTemplate;
  readonly stage: TurnStage;
  readonly memberId: string;
  readonly plan?: CompiledCasePlan;
  readonly isFormalBlind: boolean;
  readonly isAskReplyTurn: boolean;
  readonly historyVisibility: TurnHistoryVisibility;
}): boolean {
  if (params.isAskReplyTurn) return false;
  if (params.template === 'review_loop') {
    if (params.isFormalBlind) return false;
    if (params.stage !== 'implement' && params.stage !== 'rework') return false;
    if (params.plan && !params.plan.producers.includes(params.memberId)) return false;
    return true;
  }
  return true;
}

function buildCrossCaseSourceRequiredItems(params: {
  readonly store: StoreHandle;
  readonly resolvedSources: readonly ResolvedCaseSourceEntry[];
  readonly deliveredSourceKeys?: ReadonlySet<string>;
  readonly runsDir?: string;
}): RequiredArtifactInput[] {
  const { store, resolvedSources, deliveredSourceKeys, runsDir } = params;
  const out: RequiredArtifactInput[] = [];
  const caseCache = new Map<string, CaseDetailView | null>();

  const loadSourceCase = (caseId: string): CaseDetailView | null => {
    if (!caseCache.has(caseId)) {
      caseCache.set(caseId, store.queryCaseDetailAllPosts(caseId, { viewer: 'internal_gather' }));
    }
    return caseCache.get(caseId) ?? null;
  };

  for (const entry of resolvedSources) {
    for (const artifact of entry.artifacts as readonly FrozenSourceArtifact[]) {
      if (deliveredSourceKeys?.has(artifact.sourceKey)) continue;
      const labelSuffix = artifact.label ? ` [${artifact.label}]` : '';

      if (artifact.artifactKind === 'post' && artifact.postId !== undefined) {
        const srcCase = loadSourceCase(artifact.sourceCaseId);
        const srcVis = store.getBlindVisibilityContext(artifact.sourceCaseId);
        if (!srcCase || !store.isPostVisibleToWorker(srcVis, artifact.postId)) {
          out.push({
            artifactId: `post:#${artifact.postId}`,
            dedupeKey: artifact.sourceKey,
            sourceKey: artifact.sourceKey,
            category: 'cross_case_source',
            label: `### 上游来源${labelSuffix} (post #${artifact.postId})`,
          });
          continue;
        }
        const post = srcCase.posts.find((p) => p.id === artifact.postId);
        const p = post?.payload ?? {};
        const isDeliverablePost = post?.kind === 'reply' || post?.kind === 'delivery';
        const directText = isDeliverablePost
          ? (nonEmpty(p['text']) ?? nonEmpty(p['body']))
          : (nonEmpty(p['text']) ??
              nonEmpty(p['body']) ??
              nonEmpty(p['question']) ??
              nonEmpty(p['nextStep']) ??
              nonEmpty(p['message']) ??
              nonEmpty(p['summary']));
        // 仅 reply / delivery 帖读取归档 report.md；question / note 即使携带 sourceRunId 也严禁误拉发问者报告
        const reportPath = isDeliverablePost
          ? (nonEmpty(p['reportPath']) ??
              nonEmpty(p['artifactPath']) ??
              (post?.sourceRunId && runsDir ? path.join(runsDir, post.sourceRunId, 'report.md') : undefined))
          : undefined;
        out.push({
          artifactId: `post:#${artifact.postId}`,
          dedupeKey: artifact.sourceKey,
          sourceKey: artifact.sourceKey,
          category: 'cross_case_source',
          label: `### 上游来源${labelSuffix} (post #${artifact.postId}${artifact.fromMember ? ` · ${artifact.fromMember}` : ''})`,
          ...(directText ? { text: directText } : {}),
          ...(!directText && reportPath ? { reportPath } : {}),
          ...(runsDir ? { runsDir } : {}),
        });
        continue;
      }

      if (artifact.artifactKind === 'run_changes' && artifact.sourceRunId) {
        out.push({
          artifactId: `run:${artifact.sourceRunId}:changes`,
          dedupeKey: artifact.sourceKey,
          sourceKey: artifact.sourceKey,
          category: 'cross_case_source',
          label: `### 上游代码变更${labelSuffix} (${artifact.sourceRunId})`,
          changesRunId: artifact.sourceRunId,
          ...(runsDir ? { runsDir } : {}),
        });
        continue;
      }

      if (artifact.artifactKind === 'run_report' && artifact.sourceRunId) {
        const rd = store.queryRunDetail(artifact.sourceRunId, 'internal_gather');
        const res = rd?.result ?? {};
        const reportPath =
          nonEmpty(res['artifactPath']) ??
          nonEmpty(res['reportPath']) ??
          (runsDir ? path.join(runsDir, artifact.sourceRunId, 'report.md') : undefined);
        out.push({
          artifactId: `run:${artifact.sourceRunId}:default`,
          dedupeKey: artifact.sourceKey,
          sourceKey: artifact.sourceKey,
          category: 'cross_case_source',
          label: `### 上游报告${labelSuffix} (${artifact.sourceRunId})`,
          ...(reportPath ? { reportPath } : {}),
          ...(runsDir ? { runsDir } : {}),
        });
      }
    }
  }

  return out;
}

/**
 * 识别历史旧库无独立 reply 帖、无 postId、无完整正文且无归档路径、仅在 gather.payload.replies 留有 preview 的遗留条目：
 * 此类历史条目绝不进入必需工件通道（严禁拿 preview 冒充完整必需工件或记账），仅分流至一般历史通道诚实披露缺口。
 */
function isLegacyEmbeddedPreviewOnlyReply(reply: ReplyPostLike): boolean {
  const hasPostId =
    typeof reply.id === 'number' && Number.isSafeInteger(reply.id) && reply.id > 0;
  if (hasPostId) return false;
  const p = reply.payload ?? {};
  const directText =
    nonEmpty(reply.text) ?? nonEmpty(reply.body) ?? nonEmpty(p['text']) ?? nonEmpty(p['body']);
  const reportPath =
    nonEmpty(reply.reportPath) ??
    nonEmpty(reply.artifactPath) ??
    nonEmpty(p['reportPath']) ??
    nonEmpty(p['artifactPath']);
  const preview =
    nonEmpty(reply.preview) ??
    nonEmpty(reply.reportPreview) ??
    nonEmpty(p['preview']) ??
    nonEmpty(p['reportPreview']);
  return directText === undefined && reportPath === undefined && preview !== undefined;
}

function replyLikeToRequiredInput(params: {
  readonly reply: ReplyPostLike;
  readonly category: RequiredArtifactInput['category'];
  readonly runsDir?: string;
  readonly idxFallback: number;
}): RequiredArtifactInput {
  const { reply, category, runsDir, idxFallback } = params;
  const p = reply.payload ?? {};
  const postId =
    typeof reply.id === 'number' && Number.isSafeInteger(reply.id) && reply.id > 0
      ? reply.id
      : undefined;
  const artifactId = postId !== undefined ? `post:#${postId}` : `${category}:${idxFallback}`;
  const dedupeKey = postId !== undefined ? `post:${postId}` : `${category}:${idxFallback}`;
  const directText =
    nonEmpty(reply.text) ?? nonEmpty(reply.body) ?? nonEmpty(p['text']) ?? nonEmpty(p['body']);
  const reportPath =
    nonEmpty(reply.reportPath) ??
    nonEmpty(reply.artifactPath) ??
    nonEmpty(p['reportPath']) ??
    nonEmpty(p['artifactPath']);
  const label = reply.fromMember
    ? `### ${reply.fromMember}${postId !== undefined ? ` (#${postId})` : ''}`
    : `### 参考材料${postId !== undefined ? ` #${postId}` : ''}`;

  // 必需工件严禁以 preview / reportPreview 冒充完整交付：缺完整 text/body 与真实 reportPath 时由下游 Fail-Closed 报 required_artifact_missing
  return {
    artifactId,
    dedupeKey,
    category,
    label,
    ...(postId !== undefined ? { postId } : {}),
    ...(directText !== undefined ? { text: directText } : {}),
    ...(directText === undefined && reportPath !== undefined ? { reportPath } : {}),
    ...(runsDir ? { runsDir } : {}),
  };
}

/** 收集同阶段前序未完整交付的 ask_gather 答疑回复（必需工件第 4 类）。 */
function collectPriorUndeliveredAskReturnReplies(params: {
  readonly caseDetail: CaseDetailView;
  readonly allVisibleReplies: readonly PostView[];
  readonly memberId: string;
  readonly stage: TurnStage;
  readonly currentAskPostId?: number;
  readonly cycle?: number;
  readonly round?: number;
  readonly seenReplyPostIds?: ReadonlySet<number>;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): ReplyPostLike[] {
  const {
    caseDetail,
    allVisibleReplies,
    memberId,
    stage,
    currentAskPostId,
    cycle,
    round,
    seenReplyPostIds,
    isWorkerHidden,
  } = params;
  const priorAskIds = new Set<number>();
  for (const post of caseDetail.posts) {
    if (post.kind !== 'question' || post.payload['kind'] !== 'ask') continue;
    if (post.id === currentAskPostId) continue;
    if (post.fromMember !== memberId) continue;
    if (post.payload['stage'] !== stage) continue;
    if (cycle !== undefined && post.payload['cycle'] !== undefined && post.payload['cycle'] !== cycle) continue;
    if (round !== undefined && post.payload['round'] !== undefined && post.payload['round'] !== round) continue;
    if (isWorkerHidden(post.id)) continue;
    priorAskIds.add(post.id);
  }
  if (priorAskIds.size === 0) return [];
  const out: ReplyPostLike[] = [];
  for (const r of allVisibleReplies) {
    if (r.refPostId === null || !priorAskIds.has(r.refPostId)) continue;
    if (r.hidden || r.blindPending || isWorkerHidden(r.id)) continue;
    if (seenReplyPostIds?.has(r.id)) continue;
    out.push({
      id: r.id,
      fromMember: r.fromMember ?? undefined,
      payload: r.payload,
      reportPath: nonEmpty(r.payload['reportPath']) ?? nonEmpty(r.payload['artifactPath']),
      preview: nonEmpty(r.payload['preview']),
    });
  }
  return out;
}

/** 收集 rework 锚定广播之后的同版关联公开续谈（如 advisor 续谈答复，必需工件第 3 类）。 */
function collectReworkFollowupPublicReplies(params: {
  readonly caseDetail: CaseDetailView;
  readonly allVisibleReplies: readonly PostView[];
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Readonly<Record<string, unknown>>;
  readonly seenReplyPostIds?: ReadonlySet<number>;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): ReplyPostLike[] {
  const { caseDetail, allVisibleReplies, turnContext, runInput, seenReplyPostIds, isWorkerHidden } =
    params;
  const broadcastId =
    turnContext?.broadcastPostId ??
    (typeof runInput['broadcastPostId'] === 'number' ? runInput['broadcastPostId'] : undefined);
  const gatherPost = broadcastId
    ? caseDetail.posts.find((p) => p.id === broadcastId && p.kind === 'gather')
    : [...caseDetail.posts]
        .reverse()
        .find((p) => p.kind === 'gather' && p.payload['kind'] !== 'ask_gather');
  if (!gatherPost) return [];

  const deliveryId =
    turnContext?.deliveryPostId ?? (caseDetail.currentV > 0 ? caseDetail.currentV : undefined);
  // 若存在更新的有效交付帖，只采集锚定广播之后、更新交付之前的同版公开续谈
  const nextDelivery = deliveryId
    ? caseDetail.posts.find(
        (p) => p.kind === 'delivery' && p.id > gatherPost.id && p.id !== deliveryId && p.payload['effective'] !== false,
      )
    : undefined;
  const upperBoundId = nextDelivery ? nextDelivery.id : Number.POSITIVE_INFINITY;

  const askPostIds = new Set<number>();
  for (const p of caseDetail.posts) {
    if (p.kind === 'question' && p.payload['kind'] === 'ask') {
      askPostIds.add(p.id);
    }
  }

  const out: ReplyPostLike[] = [];
  for (const r of allVisibleReplies) {
    if (r.id <= gatherPost.id || r.id >= upperBoundId) continue;
    if (r.hidden || r.blindPending || isWorkerHidden(r.id)) continue;
    if (seenReplyPostIds?.has(r.id)) continue;
    if (r.payload['via'] === 'ask_reply' || r.payload['inline'] === true) continue;
    if (r.refPostId !== null && askPostIds.has(r.refPostId)) continue;
    if (r.refPostId === gatherPost.refPostId) continue;
    out.push({
      id: r.id,
      fromMember: r.fromMember ?? undefined,
      payload: r.payload,
      reportPath: nonEmpty(r.payload['reportPath']) ?? nonEmpty(r.payload['artifactPath']),
      preview: nonEmpty(r.payload['preview']),
    });
  }
  return out;
}

export interface PreparedTurnRequiredBundle {
  readonly sections: readonly string[];
  readonly deliveredReplyPostIds: readonly number[];
  readonly deliveredSourceKeys: readonly string[];
  readonly promotedPostIds: ReadonlySet<number>;
  /** 仅限无 postId 历史内嵌 gather 仅预览条目分流至一般历史通道（绝不冒充必需工件完整交付或记账）。 */
  readonly legacyPreviewFallbackReplies?: readonly ReplyPostLike[];
}

/** 单席 dispatch 消费冻结跨案 sources[]（必需工件 64/128 KiB 通道）。 */
export function prepareSingleCaseRequiredSources(params: {
  readonly store: StoreHandle;
  readonly config: Readonly<Record<string, unknown>>;
  readonly runsDir?: string;
  readonly deliveredSourceKeys?: ReadonlySet<string>;
}): PreparedTurnRequiredBundle {
  const resolvedSources = readFrozenResolvedSources(params.config);
  if (resolvedSources.length === 0) {
    return {
      sections: [],
      deliveredReplyPostIds: [],
      deliveredSourceKeys: [],
      promotedPostIds: new Set<number>(),
    };
  }
  const items = buildCrossCaseSourceRequiredItems({
    store: params.store,
    resolvedSources,
    deliveredSourceKeys: params.deliveredSourceKeys,
    runsDir: params.runsDir,
  });
  const res = assertRequiredArtifactsPrepared(items, { runsDir: params.runsDir });
  return {
    sections: res.sections,
    deliveredReplyPostIds: res.deliveredReplyPostIds,
    deliveredSourceKeys: res.deliveredSourceKeys,
    promotedPostIds: res.deliveredPostIdsSet,
  };
}

/**
 * 多代理回合 5 类必需工件统一分级装配（单件 64 KiB / 去重合计 128 KiB，超限即抛 TOO_LARGE / required_artifact_too_large）：
 * ① 跨案 sources[]（遵循 review_loop 仅生产席消费与 ask_reply 不继承）；
 * ② salon_turn 直接前席有效公开发言；
 * ③ rework 锚定有效 gather 广播 + 同版后续关联公开续谈；
 * ④ ask_return 当次 ask_gather 及同阶段尚未完整交付的前序答疑；
 * ⑤ 显式数字 #postId 引用（ask_reply / handover 等）。
 */
export function prepareMultiTurnRequiredArtifacts(params: {
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView | null;
  readonly allVisibleReplies: readonly PostView[];
  readonly template: CaseTemplate;
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly memberId: string;
  readonly plan?: CompiledCasePlan;
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Readonly<Record<string, unknown>>;
  readonly isFormalBlind: boolean;
  readonly isAskReplyTurn: boolean;
  readonly historyVisibility: TurnHistoryVisibility;
  readonly candidateReplies: readonly ReplyPostLike[];
  /** ask_return 本次 askPostId 对应的已公开答疑回复（与原阶段 candidateReplies 分离收集）。 */
  readonly askReturnReplies?: readonly ReplyPostLike[];
  readonly seenReplyPostIds?: ReadonlySet<number>;
  readonly deliveredSourceKeys?: ReadonlySet<string>;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
  readonly runsDir?: string;
}): PreparedTurnRequiredBundle {
  const {
    store,
    caseDetail,
    allVisibleReplies,
    template,
    stage,
    via,
    memberId,
    plan,
    turnContext,
    runInput,
    isFormalBlind,
    isAskReplyTurn,
    historyVisibility,
    candidateReplies,
    askReturnReplies = [],
    seenReplyPostIds,
    deliveredSourceKeys,
    isWorkerHidden,
    runsDir,
  } = params;

  const items: RequiredArtifactInput[] = [];
  const legacyPreviewFallbackReplies: ReplyPostLike[] = [];

  // ① 跨案冻结 sources[]
  if (
    caseDetail &&
    shouldConsumeCrossCaseSources({
      template,
      stage,
      memberId,
      plan,
      isFormalBlind,
      isAskReplyTurn,
      historyVisibility,
    })
  ) {
    const resolvedSources = readFrozenResolvedSources(caseDetail.config);
    if (resolvedSources.length > 0) {
      items.push(
        ...buildCrossCaseSourceRequiredItems({
          store,
          resolvedSources,
          deliveredSourceKeys,
          runsDir,
        }),
      );
    }
  }

  // ② salon_turn 直接承接的上一份有效公开发言
  if (
    stage === 'salon_turn' &&
    !isFormalBlind &&
    !isAskReplyTurn &&
    candidateReplies.length > 0
  ) {
    const latestPrev = candidateReplies[candidateReplies.length - 1]!;
    const alreadySeen =
      typeof latestPrev.id === 'number' && seenReplyPostIds?.has(latestPrev.id) === true;
    if (!alreadySeen) {
      items.push(
        replyLikeToRequiredInput({
          reply: latestPrev,
          category: 'salon_prev_speech',
          runsDir,
          idxFallback: 0,
        }),
      );
    }
  }

  // ③ rework 锚定的当版有效 gather 广播 + 同版后续关联公开续谈
  if (stage === 'rework' && !isFormalBlind && !isAskReplyTurn) {
    for (let i = 0; i < candidateReplies.length; i += 1) {
      const r = candidateReplies[i]!;
      if (typeof r.id === 'number' && seenReplyPostIds?.has(r.id)) continue;
      if (isLegacyEmbeddedPreviewOnlyReply(r)) {
        legacyPreviewFallbackReplies.push(r);
        continue;
      }
      items.push(
        replyLikeToRequiredInput({
          reply: r,
          category: 'rework_gather',
          runsDir,
          idxFallback: i,
        }),
      );
    }
    if (caseDetail) {
      const followups = collectReworkFollowupPublicReplies({
        caseDetail,
        allVisibleReplies,
        turnContext,
        runInput,
        seenReplyPostIds,
        isWorkerHidden,
      });
      for (let i = 0; i < followups.length; i += 1) {
        items.push(
          replyLikeToRequiredInput({
            reply: followups[i]!,
            category: 'rework_followup',
            runsDir,
            idxFallback: i,
          }),
        );
      }
    }
  }

  // ④ ask_return 当次 ask_gather 及同阶段尚未完整交付的前序相关答疑（独立于原阶段必需工件，最终统一去重计量）
  if (via === 'ask_return' && !isFormalBlind) {
    for (let i = 0; i < askReturnReplies.length; i += 1) {
      const r = askReturnReplies[i]!;
      if (typeof r.id === 'number' && seenReplyPostIds?.has(r.id)) continue;
      items.push(
        replyLikeToRequiredInput({
          reply: r,
          category: 'ask_return_qa',
          runsDir,
          idxFallback: i,
        }),
      );
    }
    if (caseDetail) {
      const currentAskPostId =
        typeof runInput['askPostId'] === 'number'
          ? (runInput['askPostId'] as number)
          : turnContext?.solicitPostId;
      const priorQa = collectPriorUndeliveredAskReturnReplies({
        caseDetail,
        allVisibleReplies,
        memberId,
        stage,
        currentAskPostId,
        cycle: turnContext?.cycle,
        round: turnContext?.round,
        seenReplyPostIds,
        isWorkerHidden,
      });
      for (let i = 0; i < priorQa.length; i += 1) {
        items.push(
          replyLikeToRequiredInput({
            reply: priorQa[i]!,
            category: 'ask_return_qa',
            runsDir,
            idxFallback: 1000 + i,
          }),
        );
      }
    }
  }

  // ⑤ 显式数字 #postId 引用（ask_reply 等非盲回合）
  const rawRefs = readStringArray(asObj(runInput)['refs']);
  if (caseDetail && rawRefs && rawRefs.length > 0 && !isFormalBlind) {
    const refPosts = collectReferencedPostsForAskReply({
      caseDetail,
      allVisibleReplies,
      refs: rawRefs,
      isWorkerHidden,
    });
    for (let i = 0; i < refPosts.length; i += 1) {
      const rp = refPosts[i]!;
      if (typeof rp.id === 'number' && seenReplyPostIds?.has(rp.id)) continue;
      items.push(
        replyLikeToRequiredInput({
          reply: rp,
          category: 'explicit_ref',
          runsDir,
          idxFallback: 2000 + i,
        }),
      );
    }
  }

  if (items.length === 0) {
    return {
      sections: [],
      deliveredReplyPostIds: [],
      deliveredSourceKeys: [],
      promotedPostIds: new Set<number>(),
      ...(legacyPreviewFallbackReplies.length > 0 ? { legacyPreviewFallbackReplies } : {}),
    };
  }

  const res = assertRequiredArtifactsPrepared(items, { runsDir });
  return {
    sections: res.sections,
    deliveredReplyPostIds: res.deliveredReplyPostIds,
    deliveredSourceKeys: res.deliveredSourceKeys,
    promotedPostIds: res.deliveredPostIdsSet,
    ...(legacyPreviewFallbackReplies.length > 0 ? { legacyPreviewFallbackReplies } : {}),
  };
}

/** 将必需工件段落插入上下文段落（位于 [已公开答卷] 与 [材料缺口] 之前）。 */
export function injectRequiredSectionsIntoContext(
  sections: readonly string[],
  requiredSections: readonly string[],
): readonly string[] {
  if (requiredSections.length === 0) return sections;
  const out = [...sections];
  const insertBeforeIdx = out.findIndex(
    (s) => s.startsWith('[已公开答卷]') || s.startsWith('[材料缺口]') || s.startsWith('[不完整提醒]'),
  );
  if (insertBeforeIdx >= 0) {
    out.splice(insertBeforeIdx, 0, ...requiredSections);
    return out;
  }
  out.push(...requiredSections);
  return out;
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
  const reportPath =
    typeof result['artifactPath'] === 'string' && result['artifactPath'].length > 0
      ? result['artifactPath']
      : typeof result['reportPath'] === 'string' && result['reportPath'].length > 0
        ? result['reportPath']
        : undefined;

  const workspaceKind =
    detail.workspace?.kind === 'worktree' ? ('worktree' as const) : ('direct' as const);

  const rawFrozen = detail.input['expectedLockedCheckout'];
  const frozenObj =
    rawFrozen && typeof rawFrozen === 'object' && !Array.isArray(rawFrozen)
      ? (rawFrozen as Readonly<Record<string, unknown>>)
      : null;
  const frozenRoot = nonEmpty(frozenObj?.['checkoutRoot']);
  const frozenKey = nonEmpty(frozenObj?.['checkoutKey']);
  const frozenSourceRoot = nonEmpty(frozenObj?.['sourceCheckoutRoot']);

  // 优先消费该 Run 交付产生期冻结的 t0 物理检出身份，防止锁释后共享工作区 Junction 改指导致跨检出误归
  let effectiveCheckoutRoot = frozenRoot ?? detail.workspace?.checkoutRoot;
  let effectiveCheckoutKey = frozenKey ?? detail.workspace?.checkoutKey;
  if (workspaceKind === 'worktree' && detail.workspace) {
    const lcOrigin =
      typeof detail.workspace.lifecycle['sourceCheckoutRoot'] === 'string' &&
      detail.workspace.lifecycle['sourceCheckoutRoot'].trim().length > 0
        ? detail.workspace.lifecycle['sourceCheckoutRoot'].trim()
        : undefined;
    const caseProjectRoot = nonEmpty(store.queryCaseStatus(detail.caseId)?.projectRoot);
    const hasDistinctCaseProjectRoot =
      caseProjectRoot !== undefined &&
      foldPathKey(caseProjectRoot) !== foldPathKey(detail.workspace.checkoutRoot);
    const originRoot =
      frozenSourceRoot ??
      lcOrigin ??
      (hasDistinctCaseProjectRoot ? caseProjectRoot : undefined) ??
      frozenRoot ??
      caseProjectRoot ??
      detail.workspace.checkoutRoot;
    const baseKey = frozenKey ?? detail.workspace.checkoutKey;
    effectiveCheckoutRoot = originRoot;
    effectiveCheckoutKey = baseKey.startsWith('git:')
      ? `git:${foldFrozenCwdKey(originRoot)}`
      : baseKey;
  }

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
