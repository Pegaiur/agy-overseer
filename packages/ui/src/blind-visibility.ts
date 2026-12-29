// packages/ui/src/blind-visibility.ts — 盲审状态切换检测与 ask_human 问题/选项提取（已拆除敌手防泄二次遮罩墙）

import type { BoardCompactCaseProjection, BoardPostProjection } from '@ovsr/protocol/ui';

/** 比较两次 Case 投影的盲审进度边界是否发生变化（用于自动刷新详情缓存）。 */
export function hasCaseBlindVisibilityChanged(
  a: {
    readonly blindReviewPending: boolean;
    readonly blockingBlind: {
      readonly blocked: boolean;
      readonly state: string | null;
      readonly solicitPostId: number | null;
    };
  },
  b: {
    readonly blindReviewPending: boolean;
    readonly blockingBlind: {
      readonly blocked: boolean;
      readonly state: string | null;
      readonly solicitPostId: number | null;
    };
  },
): boolean {
  return (
    a.blindReviewPending !== b.blindReviewPending ||
    a.blockingBlind.blocked !== b.blockingBlind.blocked ||
    a.blockingBlind.state !== b.blockingBlind.state ||
    a.blockingBlind.solicitPostId !== b.blockingBlind.solicitPostId
  );
}

export interface AskHumanOption {
  readonly label: string;
  readonly description: string | null;
}

export interface VisibleAskHumanInfo {
  readonly postId: number;
  readonly question: string;
  readonly options: readonly AskHumanOption[];
}

function normalizeAskHumanOptions(raw: unknown): readonly AskHumanOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AskHumanOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const label = item.trim();
      if (label.length > 0 && !seen.has(label)) {
        seen.add(label);
        out.push({ label, description: null });
      }
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const rawLabel = typeof obj['label'] === 'string' ? obj['label'].trim() : '';
      if (rawLabel.length > 0 && !seen.has(rawLabel)) {
        seen.add(rawLabel);
        const rawDesc = typeof obj['description'] === 'string' ? obj['description'].trim() : '';
        out.push({ label: rawLabel, description: rawDesc.length > 0 ? rawDesc : null });
      }
    }
  }
  return out;
}

function readAskHumanOptionsFromPayload(
  payload: Readonly<Record<string, unknown>>,
): readonly AskHumanOption[] {
  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object'
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  if (parsedAction && parsedAction['ok'] !== false) {
    const inner =
      parsedAction['action'] && typeof parsedAction['action'] === 'object'
        ? (parsedAction['action'] as Record<string, unknown>)
        : null;
    if (inner?.['action'] === 'ask_human') {
      const opts = normalizeAskHumanOptions(inner['options']);
      if (opts.length > 0) return opts;
    }
  }

  const topOpts = normalizeAskHumanOptions(payload['options']);
  if (topOpts.length > 0) return topOpts;

  const action =
    payload['action'] && typeof payload['action'] === 'object'
      ? (payload['action'] as Record<string, unknown>)
      : null;
  if (action?.['action'] === 'ask_human') {
    const opts = normalizeAskHumanOptions(action['options']);
    if (opts.length > 0) return opts;
  }

  const askHuman =
    payload['ask_human'] && typeof payload['ask_human'] === 'object'
      ? (payload['ask_human'] as Record<string, unknown>)
      : null;
  if (askHuman) {
    return normalizeAskHumanOptions(askHuman['options']);
  }
  return [];
}

function readAskHumanQuestionFromPayload(
  payload: Readonly<Record<string, unknown>>,
): string | null {
  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object'
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  if (parsedAction && parsedAction['ok'] !== false) {
    const inner =
      parsedAction['action'] && typeof parsedAction['action'] === 'object'
        ? (parsedAction['action'] as Record<string, unknown>)
        : null;
    if (inner?.['action'] === 'ask_human' && typeof inner['question'] === 'string') {
      const q = inner['question'].trim();
      if (q.length > 0) return q;
    }
  }

  if (payload['kind'] === 'ask_human' && typeof payload['question'] === 'string') {
    const q = payload['question'].trim();
    if (q.length > 0) return q;
  }

  const action =
    payload['action'] && typeof payload['action'] === 'object'
      ? (payload['action'] as Record<string, unknown>)
      : null;
  if (action?.['action'] === 'ask_human' && typeof action['question'] === 'string') {
    const q = action['question'].trim();
    if (q.length > 0) return q;
  }

  const askHuman =
    payload['ask_human'] && typeof payload['ask_human'] === 'object'
      ? (payload['ask_human'] as Record<string, unknown>)
      : null;
  if (typeof askHuman?.['question'] === 'string' && askHuman['question'].trim().length > 0) {
    return askHuman['question'].trim();
  }
  return null;
}

/** 从单条协作帖中提取 ask_human 提问与只读选项列表（自动排除已被后续重跑替代的 supersededReply）。 */
export function extractVisibleAskHumanFromPost(
  post: BoardPostProjection,
): VisibleAskHumanInfo | null {
  if (post.payload['supersededReply'] === true) return null;
  const question = readAskHumanQuestionFromPayload(post.payload);
  if (!question) return null;
  return {
    postId: post.id,
    question,
    options: readAskHumanOptionsFromPayload(post.payload),
  };
}

function readAnchorQuestionPostIds(
  exit: BoardCompactCaseProjection['exit'] | null | undefined,
): ReadonlySet<number> | null {
  const anchor = exit?.anchor;
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
  const raw = (anchor as Readonly<Record<string, unknown>>)['questionPostIds'];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ids = new Set<number>();
  for (const item of raw) {
    if (typeof item === 'number' && Number.isSafeInteger(item) && item >= 1) {
      ids.add(item);
    }
  }
  return ids.size > 0 ? ids : null;
}

/**
 * 从协作帖列表末尾向前提取最新一条有效的 ask_human 提问与只读选项列表。
 * 传入 caseItem 时仅在当前确实处于 ask_human 等待态且匹配 exit.anchor.questionPostIds（若存在）时返回，
 * 防止历史旧 Q 的 ask_human 残留污染后续 review_approved / max_reworks_reached 等等待面板。
 */
export function extractLatestVisibleAskHuman(
  posts: readonly BoardPostProjection[],
  caseItem?: Pick<BoardCompactCaseProjection, 'state' | 'reason' | 'exit'> | null,
): VisibleAskHumanInfo | null {
  let anchorIds: ReadonlySet<number> | null = null;
  if (caseItem) {
    if (caseItem.state !== 'waiting') return null;
    const exitClass = caseItem.exit?.class;
    if (exitClass === 'interrupted' || exitClass === 'fault') return null;
    const reason = caseItem.exit?.reason ?? caseItem.reason;
    // 仅识别现行 ask_human 与历史只读 awaiting_human，严禁将 standby / standby_ready 纳入提问提取
    if (reason !== 'ask_human' && reason !== 'awaiting_human') return null;
    anchorIds = readAnchorQuestionPostIds(caseItem.exit);
  }
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const post = posts[i]!;
    if (anchorIds && !anchorIds.has(post.id)) continue;
    const info = extractVisibleAskHumanFromPost(post);
    if (info) return info;
  }
  return null;
}

/** 从协作帖列表末尾向前提取最新一条有效的 ask_human.question。 */
export function extractLatestVisibleAskHumanQuestion(
  posts: readonly BoardPostProjection[],
  caseItem?: Pick<BoardCompactCaseProjection, 'state' | 'reason' | 'exit'> | null,
): string | null {
  return extractLatestVisibleAskHuman(posts, caseItem)?.question ?? null;
}
