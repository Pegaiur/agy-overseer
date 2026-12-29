// packages/sidecar/src/case-advance-history.ts — 多代理帖子历史读取、圆桌席位/轮次推导与同伴失败锚点归并（纯函数）

import {
  isMessageClearingControlPost,
  type OvsrActionParseResult,
  type PeerActionFailureSample,
  type SalonRoundReplyRecord,
  type TurnVia,
} from '@ovsr/protocol';
import type { PostView } from '@ovsr/store';

export function parseReplyPostAction(post: PostView): OvsrActionParseResult {
  const pa = post.payload['parsedAction'];
  if (pa && typeof pa === 'object' && 'ok' in (pa as Record<string, unknown>)) {
    return pa as OvsrActionParseResult;
  }
  return { ok: true, implicit: true, action: { action: 'complete' } };
}

/**
 * 判断帖子是否构成 salon 新公共裁决清票屏障：
 * 优先复用协议单源 isMessageClearingControlPost（兼容 V6 control(step) 非空 message 与 V5 control(resume) public/brief）；
 * 并保留历史仅写入 payload.plan.messageScope 的旧控制帖兼容。
 */
export function isSalonVoteBarrierControlPost(post: PostView): boolean {
  if (isMessageClearingControlPost(post)) return true;
  if (post.kind !== 'control' || post.payload['action'] !== 'resume') return false;
  const msg = post.payload['message'];
  if (typeof msg !== 'string' || msg.trim().length === 0) return false;
  const planObj =
    post.payload['plan'] && typeof post.payload['plan'] === 'object' && !Array.isArray(post.payload['plan'])
      ? (post.payload['plan'] as Record<string, unknown>)
      : undefined;
  const planScope = planObj?.['messageScope'];
  return planScope === 'public' || planScope === 'brief';
}

/** 提取帖子列表中最新一条 salon 新公共裁决清票屏障的 postId 与 segment（无则返回 null）。 */
export function extractSalonVoteBarrier(
  posts: readonly PostView[],
): { readonly postId: number; readonly segment: number } | null {
  let latest: { readonly postId: number; readonly segment: number } | null = null;
  for (const p of posts) {
    if (isSalonVoteBarrierControlPost(p) && (latest === null || p.id > latest.postId)) {
      latest = { postId: p.id, segment: p.segment };
    }
  }
  return latest;
}

/** 提取帖子列表中最新一条 salon 新公共裁决清票屏障的 postId（无则返回 null）。 */
export function extractSalonVoteBarrierPostId(posts: readonly PostView[]): number | null {
  return extractSalonVoteBarrier(posts)?.postId ?? null;
}

export function extractSalonHistory(posts: readonly PostView[]): SalonRoundReplyRecord[] {
  const history: SalonRoundReplyRecord[] = [];
  for (const p of posts) {
    if (isSalonVoteBarrierControlPost(p)) {
      history.push({
        postId: p.id,
        segment: p.segment,
        memberId: '',
        stage: 'salon_turn',
        round: 0,
        explicitComplete: false,
        voteBarrier: true,
      });
      continue;
    }
    if (p.kind !== 'reply' || !p.fromMember) continue;
    if (p.payload['stage'] !== 'salon_turn') continue;
    // 跳过 ask_human 暂停回复，避免人类答复恢复后把同轮已投出的显式 complete 票清零
    const parsed = parseReplyPostAction(p);
    if (parsed.ok && parsed.action?.action === 'ask_human') continue;
    const round = typeof p.payload['round'] === 'number' ? p.payload['round'] : 1;
    const via = typeof p.payload['via'] === 'string' ? (p.payload['via'] as TurnVia) : undefined;
    const explicitComplete = p.payload['explicitComplete'] === true;
    history.push({
      postId: p.id,
      segment: p.segment,
      memberId: p.fromMember,
      stage: 'salon_turn',
      ...(via ? { via } : {}),
      round,
      explicitComplete,
    });
  }
  return history;
}

/** 按当前段/征询帖过滤延迟记录的直连失败条目（保留 askerMemberIds/questionPostIds/sourceRunId 完整锚点；solicitPostId 为 null/undefined 时严格按当前 segment 匹配防跨段复活）。 */
export function filterScopedPeerFailures(
  raw: unknown,
  segment: number,
  solicitPostId?: number | null,
): readonly PeerActionFailureSample[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PeerActionFailureSample[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const reason = typeof obj['reason'] === 'string' ? obj['reason'] : null;
      const seg = typeof obj['segment'] === 'number' ? obj['segment'] : null;
      const qId = typeof obj['solicitPostId'] === 'number' ? obj['solicitPostId'] : null;
      const matchesSolicit =
        typeof solicitPostId === 'number' && Number.isSafeInteger(solicitPostId) && qId !== null && qId === solicitPostId;
      if (reason && (seg === segment || matchesSolicit)) {
        const askers = Array.isArray(obj['askerMemberIds'])
          ? (obj['askerMemberIds'] as unknown[]).filter(
              (x): x is string => typeof x === 'string' && x.length > 0,
            )
          : undefined;
        const qIds = Array.isArray(obj['questionPostIds'])
          ? (obj['questionPostIds'] as unknown[]).filter(
              (x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 1,
            )
          : undefined;
        const srcRunId =
          typeof obj['sourceRunId'] === 'string' && obj['sourceRunId'].length > 0
            ? obj['sourceRunId']
            : undefined;
        out.push({
          reason,
          ...(askers && askers.length > 0 ? { askerMemberIds: askers } : {}),
          ...(qIds && qIds.length > 0 ? { questionPostIds: qIds } : {}),
          ...(srcRunId ? { sourceRunId: srcRunId } : {}),
        });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

/** 回溯当前公开轮之前最后一位参与席索引（同时覆盖普通 reply 与 handover 交棒帖），确保顾问席发言不把轮转重置回 participants[0]。 */
export function extractLastSalonSeatIndex(
  posts: readonly PostView[],
  participants: readonly string[],
): number | undefined {
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    if (!p.fromMember) continue;
    const isSalonReply =
      p.kind === 'reply' && p.payload['stage'] === 'salon_turn' && p.payload['via'] !== 'ask_reply';
    const isSalonHandover =
      p.kind === 'question' &&
      p.payload['kind'] === 'handover' &&
      p.payload['stage'] === 'salon_turn';
    if (!isSalonReply && !isSalonHandover) continue;
    const idx = participants.indexOf(p.fromMember);
    if (idx >= 0) return idx;
  }
  return undefined;
}

/** 计算圆桌已发生的最高真实公开轮次（含 ask_human 发言帖与 salon_turn 触发帖，绝不复用过滤 ask_human 的投票历史以防绕过 maxRounds）。 */
export function extractMaxSalonPublicRound(
  posts: readonly PostView[],
  defaultRound = 1,
): number {
  let maxRound = defaultRound;
  for (const p of posts) {
    if (p.payload['stage'] !== 'salon_turn' || p.payload['via'] === 'ask_reply') continue;
    if (p.kind !== 'reply' && p.kind !== 'note' && p.kind !== 'question') continue;
    const round = p.payload['round'];
    if (typeof round === 'number' && Number.isSafeInteger(round) && round > maxRound) {
      maxRound = round;
    }
  }
  return maxRound;
}

/** 汇总同 Q 下延迟记录的同伴失败锚点；当原因为 ask_human 时合并全部 ask_human 条目的提问者与问题帖 ID。 */
export function mergeScopedPeerFailureAnchor(
  failures: readonly PeerActionFailureSample[] | undefined,
  extraAskers: readonly string[] = [],
  extraQIds: readonly number[] = [],
): {
  readonly reason: string | null;
  readonly sourceRunId?: string;
  readonly askerMemberIds?: readonly string[];
  readonly questionPostIds?: readonly number[];
} {
  const first = failures && failures.length > 0 ? failures[0]! : null;
  const reason = first ? (typeof first === 'string' ? first : first.reason) : null;
  const askers: string[] = [];
  const qIds: number[] = [];
  let sourceRunId: string | undefined;
  const entries =
    reason === 'ask_human'
      ? (failures ?? []).filter((f) => typeof f !== 'string' && f.reason === 'ask_human')
      : first
        ? [first]
        : [];
  for (const e of entries) {
    if (typeof e === 'string') continue;
    if (!sourceRunId && e.sourceRunId) sourceRunId = e.sourceRunId;
    for (const m of e.askerMemberIds ?? []) {
      if (m && !askers.includes(m)) askers.push(m);
    }
    for (const q of e.questionPostIds ?? []) {
      if (!qIds.includes(q)) qIds.push(q);
    }
  }
  for (const m of extraAskers) {
    if (m && !askers.includes(m)) askers.push(m);
  }
  for (const q of extraQIds) {
    if (!qIds.includes(q)) qIds.push(q);
  }
  return {
    reason,
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(askers.length > 0 ? { askerMemberIds: askers } : {}),
    ...(qIds.length > 0 ? { questionPostIds: qIds } : {}),
  };
}

/** 收集同征询 Q 下已落账的普通成员直接 ask_human 答卷（用于与并行顾问延迟/当前 ask_human 合并，避免漏掉普通成员）。 */
export function collectDirectAskHumanReplies(
  posts: readonly PostView[],
  solicitPostId: number | undefined,
): { readonly askerMemberIds: readonly string[]; readonly questionPostIds: readonly number[] } {
  if (!solicitPostId) return { askerMemberIds: [], questionPostIds: [] };
  const askers: string[] = [];
  const qIds: number[] = [];
  for (const p of posts) {
    if (p.kind !== 'reply' || p.refPostId !== solicitPostId) continue;
    const parsed = parseReplyPostAction(p);
    if (!parsed.ok || parsed.action?.action !== 'ask_human') continue;
    if (p.fromMember && !askers.includes(p.fromMember)) askers.push(p.fromMember);
    if (!qIds.includes(p.id)) qIds.push(p.id);
  }
  return { askerMemberIds: askers, questionPostIds: qIds };
}
