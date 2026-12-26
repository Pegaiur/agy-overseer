// packages/ui/src/conversation-lane-labels.ts — 根会话 ID 规范化、DOM 键、标题候选派生、标签元信息与排序辅助

import type { BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import { parseTimestampMs, resolveUnresolvedRunIds } from './formatters.ts';

export interface TitleCandidate {
  readonly title: string;
  readonly updatedAt: string;
  readonly kindRank: 0 | 1;
  readonly id: string;
}

export interface ConversationLabelMeta {
  readonly shortId: string | null;
  readonly tagLabel: '本会话' | 'OVSR' | null;
  readonly displayTitle: string;
  readonly tooltip: string;
}

export function normalizeConversationId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function toConversationDomKey(convId: string | null): string {
  return convId === null ? 'unknown' : `conv:${convId}`;
}

export function compareDescTimestamp(
  aIso: string,
  aId: string,
  bIso: string,
  bId: string,
): number {
  const tsA = parseTimestampMs(aIso);
  const tsB = parseTimestampMs(bIso);
  if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) {
    return tsB - tsA;
  }
  const strCmp = bIso.localeCompare(aIso);
  if (strCmp !== 0) return strCmp;
  return aId.localeCompare(bId);
}

export function pickBestCandidate(candidates: readonly TitleCandidate[]): string | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const timeCmp = compareDescTimestamp(a.updatedAt, a.id, b.updatedAt, b.id);
    if (timeCmp !== 0) return timeCmp;
    if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank;
    return a.id.localeCompare(b.id);
  });
  return sorted[0]?.title ?? null;
}

export function buildConversationLabelMeta(
  convId: string | null,
  isCurrentConv: boolean,
  derivedTitle: string | null,
): ConversationLabelMeta {
  if (convId === null) {
    return {
      shortId: null,
      tagLabel: null,
      displayTitle: '其他记录',
      tooltip: '其他记录（缺少会话标识）',
    };
  }
  const shortId = convId.slice(0, 8);
  const tagLabel: '本会话' | 'OVSR' = isCurrentConv ? '本会话' : 'OVSR';
  const displayTitle = derivedTitle ?? `${tagLabel} · ${shortId}`;
  const tooltip = derivedTitle
    ? `${tagLabel} · ${derivedTitle} (${convId})`
    : `${tagLabel} (${convId})`;
  return { shortId, tagLabel, displayTitle, tooltip };
}

/** 根会话分组排序：本会话置顶 → 其他非空 OVSR 按最新更新时间倒序 → 其他记录置底。 */
export function sortLaneGroups<
  T extends {
    readonly domKey: string;
    readonly conversationId: string | null;
    readonly isCurrentConv: boolean;
    readonly latestUpdatedAt: string;
  },
>(groups: T[]): T[] {
  return groups.sort((a, b) => {
    const rankA = a.isCurrentConv ? 0 : a.conversationId !== null ? 1 : 2;
    const rankB = b.isCurrentConv ? 0 : b.conversationId !== null ? 1 : 2;
    if (rankA !== rankB) return rankA - rankB;
    return compareDescTimestamp(a.latestUpdatedAt, a.domKey, b.latestUpdatedAt, b.domKey);
  });
}

/** 预收集各非空根会话的标题候选，返回按活跃优先或全量回退派生标题的查询函数。 */
export function createConversationTitleResolver(
  cases: readonly BoardCompactCaseProjection[],
  runs: readonly BoardRunProjection[],
): (convId: string | null, preferActive: boolean) => string | null {
  const activeCaseTitlesByConv = new Map<string, TitleCandidate[]>();
  const allTitlesByConv = new Map<string, TitleCandidate[]>();
  const pushCandidate = (
    map: Map<string, TitleCandidate[]>,
    convId: string,
    cand: TitleCandidate,
  ): void => {
    let list = map.get(convId);
    if (!list) {
      list = [];
      map.set(convId, list);
    }
    list.push(cand);
  };

  for (const c of cases) {
    const convId = normalizeConversationId(c.conversationId);
    if (convId === null) continue;
    const title = typeof c.title === 'string' ? c.title.trim() : '';
    if (title.length === 0) continue;
    const cand: TitleCandidate = { title, updatedAt: c.updatedAt, kindRank: 0, id: c.caseId };
    pushCandidate(allTitlesByConv, convId, cand);
    if (c.state === 'running' || c.state === 'waiting') {
      pushCandidate(activeCaseTitlesByConv, convId, cand);
    }
  }

  for (const run of runs) {
    const convId = normalizeConversationId(run.conversationId);
    if (convId === null) continue;
    const rawTitle = typeof run.caseTitle === 'string' ? run.caseTitle.trim() : '';
    if (rawTitle.length === 0) continue;
    pushCandidate(allTitlesByConv, convId, {
      title: rawTitle,
      updatedAt: run.updatedAt,
      kindRank: 1,
      id: run.runId,
    });
  }

  return (convId: string | null, preferActive: boolean): string | null => {
    if (convId === null) return null;
    if (preferActive) {
      const activeTitle = pickBestCandidate(activeCaseTitlesByConv.get(convId) ?? []);
      if (activeTitle !== null) return activeTitle;
    }
    return pickBestCandidate(allTitlesByConv.get(convId) ?? []);
  };
}

/** 预统计各根会话下已加载的未释放 unknown 占位（跨视图一致去重）。 */
export function collectUnresolvedIdsByDomKey(
  cases: readonly BoardCompactCaseProjection[],
  runs: readonly BoardRunProjection[],
): Map<string, Set<string>> {
  const unresolvedIdsByDomKey = new Map<string, Set<string>>();
  const record = (convId: string | null, runId: string): void => {
    const key = toConversationDomKey(convId);
    let set = unresolvedIdsByDomKey.get(key);
    if (!set) {
      set = new Set<string>();
      unresolvedIdsByDomKey.set(key, set);
    }
    set.add(runId);
  };

  for (const run of runs) {
    if (run.status === 'unknown' && !run.releasedAt) {
      record(normalizeConversationId(run.conversationId), run.runId);
    }
  }
  for (const c of cases) {
    const convId = normalizeConversationId(c.conversationId);
    for (const id of resolveUnresolvedRunIds(c)) {
      record(convId, id);
    }
  }
  return unresolvedIdsByDomKey;
}
