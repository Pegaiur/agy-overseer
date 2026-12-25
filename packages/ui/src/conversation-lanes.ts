// packages/ui/src/conversation-lanes.ts — 根会话泳道分组、OVSR 内部标题派生（盲审零泄漏）、活跃置顶与历史折叠保活

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  computeBlindHiddenSets,
  isRunBlindHiddenWithDetail,
  type UiBlindHiddenSets,
} from './blind-visibility.ts';
import { isActiveRun, parseTimestampMs, resolveUnresolvedRunIds } from './formatters.ts';
import {
  HISTORY_RECENT_WINDOW,
  type BoardFilters,
  type BoardSelection,
  type HistoryLaneMode,
} from './state-model.ts';

export type BoardLaneItem =
  | { readonly kind: 'run'; readonly id: string; readonly run: BoardRunProjection }
  | { readonly kind: 'case'; readonly id: string; readonly caseItem: BoardCompactCaseProjection };

export interface ActiveConversationLane {
  readonly domKey: string;
  readonly conversationId: string | null;
  readonly shortId: string | null;
  readonly isCurrentConv: boolean;
  readonly tagLabel: '本会话' | 'OVSR' | null;
  readonly derivedTitle: string | null;
  readonly displayTitle: string;
  readonly tooltip: string;
  readonly latestUpdatedAt: string;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly unknownCount: number;
  readonly items: readonly BoardLaneItem[];
}

export interface HistoryConversationLane {
  readonly domKey: string;
  readonly conversationId: string | null;
  readonly shortId: string | null;
  readonly isCurrentConv: boolean;
  readonly tagLabel: '本会话' | 'OVSR' | null;
  readonly derivedTitle: string | null;
  readonly displayTitle: string;
  readonly tooltip: string;
  readonly latestUpdatedAt: string;
  readonly mode: HistoryLaneMode;
  readonly defaultMode: HistoryLaneMode;
  readonly totalCount: number;
  readonly hiddenCount: number;
  readonly hasSelected: boolean;
  readonly completedCount: number;
  readonly closedCount: number;
  readonly failedOrBlockedCount: number;
  readonly items: readonly BoardLaneItem[];
}

export interface DerivedBoardLanes {
  readonly active: readonly BoardLaneItem[];
  readonly history: readonly BoardLaneItem[];
  readonly activeLanes: readonly ActiveConversationLane[];
  readonly historyLanes: readonly HistoryConversationLane[];
  readonly totalHistoryCount: number;
  readonly hiddenHistoryCount: number;
}

export interface LaneDerivationInput {
  readonly runs: readonly BoardRunProjection[];
  readonly cases: readonly BoardCompactCaseProjection[];
  readonly filters: BoardFilters;
  readonly selected: BoardSelection;
  readonly conversationId: string | null;
  readonly showAllHistory: boolean;
  readonly unknownLoadedOnly?: boolean;
  readonly historyLaneOverrides?: ReadonlyMap<string, HistoryLaneMode> | Readonly<Record<string, HistoryLaneMode>>;
  readonly caseDetails?: ReadonlyMap<string, BoardCaseDetailProjection> | Readonly<Record<string, BoardCaseDetailProjection>>;
}

export function normalizeConversationId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function toConversationDomKey(convId: string | null): string {
  return convId === null ? 'unknown' : `conv:${convId}`;
}

function compareDescTimestamp(aIso: string, aId: string, bIso: string, bId: string): number {
  const tsA = parseTimestampMs(aIso);
  const tsB = parseTimestampMs(bIso);
  if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) {
    return tsB - tsA;
  }
  const strCmp = bIso.localeCompare(aIso);
  if (strCmp !== 0) return strCmp;
  return aId.localeCompare(bId);
}

function itemConversationId(item: BoardLaneItem): string | null {
  return normalizeConversationId(
    item.kind === 'run' ? item.run.conversationId : item.caseItem.conversationId,
  );
}

function itemPriorityRank(item: BoardLaneItem): number {
  if (item.kind === 'case' && item.caseItem.state === 'waiting') return 0;
  if (item.kind === 'run' && isActiveRun(item.run)) return 1;
  if (item.kind === 'case' && item.caseItem.state === 'running') return 1;
  return 2;
}

function itemUpdatedAt(item: BoardLaneItem): string {
  return item.kind === 'run' ? item.run.updatedAt : item.caseItem.updatedAt;
}

function compareLaneItems(a: BoardLaneItem, b: BoardLaneItem): number {
  const priA = itemPriorityRank(a);
  const priB = itemPriorityRank(b);
  if (priA !== priB) return priA - priB;
  return compareDescTimestamp(itemUpdatedAt(a), a.id, itemUpdatedAt(b), b.id);
}

function readCaseDetail(
  caseDetails: LaneDerivationInput['caseDetails'],
  caseId: string,
): BoardCaseDetailProjection | null {
  if (!caseDetails) return null;
  if (caseDetails instanceof Map) {
    return caseDetails.get(caseId) ?? null;
  }
  return (caseDetails as Readonly<Record<string, BoardCaseDetailProjection>>)[caseId] ?? null;
}

function readLaneOverride(
  overrides: LaneDerivationInput['historyLaneOverrides'],
  domKey: string,
): HistoryLaneMode | undefined {
  if (!overrides) return undefined;
  if (overrides instanceof Map) {
    return overrides.get(domKey);
  }
  return (overrides as Readonly<Record<string, HistoryLaneMode>>)[domKey];
}

function isCaseBlindPending(c: BoardCompactCaseProjection): boolean {
  return Boolean(c.blindReviewPending || c.blockingBlind?.blocked);
}

interface TitleCandidate {
  readonly title: string;
  readonly updatedAt: string;
  readonly kindRank: 0 | 1;
  readonly id: string;
}

function pickBestCandidate(candidates: readonly TitleCandidate[]): string | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const timeCmp = compareDescTimestamp(a.updatedAt, a.id, b.updatedAt, b.id);
    if (timeCmp !== 0) return timeCmp;
    if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank;
    return a.id.localeCompare(b.id);
  });
  return sorted[0]?.title ?? null;
}

function buildConversationLabelMeta(
  convId: string | null,
  isCurrentConv: boolean,
  derivedTitle: string | null,
): {
  readonly shortId: string | null;
  readonly tagLabel: '本会话' | 'OVSR' | null;
  readonly displayTitle: string;
  readonly tooltip: string;
} {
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

function sortLaneGroups<
  T extends { readonly domKey: string; readonly conversationId: string | null; readonly isCurrentConv: boolean; readonly latestUpdatedAt: string },
>(groups: T[]): T[] {
  return groups.sort((a, b) => {
    const rankA = a.isCurrentConv ? 0 : a.conversationId !== null ? 1 : 2;
    const rankB = b.isCurrentConv ? 0 : b.conversationId !== null ? 1 : 2;
    if (rankA !== rankB) return rankA - rankB;
    return compareDescTimestamp(a.latestUpdatedAt, a.domKey, b.latestUpdatedAt, b.domKey);
  });
}

function computeActiveLaneCounts(
  items: readonly BoardLaneItem[],
  convUnresolvedIds?: ReadonlySet<string>,
): {
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly unknownCount: number;
} {
  let runningCount = 0;
  let waitingCount = 0;
  const unresolvedIds = new Set<string>(convUnresolvedIds ?? []);
  for (const item of items) {
    if (item.kind === 'run') {
      if (isActiveRun(item.run)) runningCount += 1;
      if (item.run.status === 'unknown' && !item.run.releasedAt) {
        unresolvedIds.add(item.run.runId);
      }
    } else {
      if (item.caseItem.state === 'running') runningCount += 1;
      else if (item.caseItem.state === 'waiting') waitingCount += 1;
      for (const id of resolveUnresolvedRunIds(item.caseItem)) {
        unresolvedIds.add(id);
      }
    }
  }
  return { runningCount, waitingCount, unknownCount: unresolvedIds.size };
}

function computeHistoryLaneCounts(items: readonly BoardLaneItem[]): {
  readonly completedCount: number;
  readonly closedCount: number;
  readonly failedOrBlockedCount: number;
} {
  let completedCount = 0;
  let closedCount = 0;
  let failedOrBlockedCount = 0;
  for (const item of items) {
    if (item.kind === 'case') {
      if (item.caseItem.state === 'closed') closedCount += 1;
    } else if (item.run.status === 'completed') {
      completedCount += 1;
    } else if (
      item.run.status === 'failed' ||
      item.run.status === 'blocked' ||
      item.run.status === 'unknown'
    ) {
      failedOrBlockedCount += 1;
    }
  }
  return { completedCount, closedCount, failedOrBlockedCount };
}

/**
 * 派生双泳道与根会话分组：
 * - 活跃区：全部活跃项完整展开，按根会话分组且本会话高亮置顶，泳道头展示 OVSR 内部标题与实时状态摘要；
 * - 历史区：按根会话分组为可折叠泳道（本会话置顶 -> 非空 OVSR 按最新更新时间倒序 -> 其他记录置底），
 *   支持默认策略、单独覆写与选中项自动展开保活；
 * - 盲审红线：严禁从盲审隐藏 Run 或盲审保护中 Case 提取任何内部标题。
 */
export function deriveBoardLanes(state: LaneDerivationInput): DerivedBoardLanes {
  const currentConvId = normalizeConversationId(state.conversationId);
  const runCaseIds = new Set(state.runs.map((r) => r.caseId));
  const caseById = new Map(state.cases.map((c) => [c.caseId, c]));
  const selectedCaseId = state.selected?.kind === 'case' ? state.selected.id : null;
  const unknownOnly = state.unknownLoadedOnly === true;

  // 为已缓存完整详情预计算传递盲审隐藏集合，用于标题派生严格防泄
  const blindSetsByCaseId = new Map<string, UiBlindHiddenSets>();
  if (state.caseDetails) {
    const entries =
      state.caseDetails instanceof Map
        ? [...state.caseDetails.entries()]
        : Object.entries(state.caseDetails);
    for (const [caseId, detail] of entries) {
      const authCase = caseById.get(caseId) ?? detail;
      blindSetsByCaseId.set(caseId, computeBlindHiddenSets(detail.posts, detail.runs, authCase));
    }
  }

  // 预收集每个非空根会话下的全部非盲审标题候选（活跃 Case / 全部 Case / 非盲审 Run）
  const activeCaseTitlesByConv = new Map<string, TitleCandidate[]>();
  const allNonBlindTitlesByConv = new Map<string, TitleCandidate[]>();
  const pushCandidate = (map: Map<string, TitleCandidate[]>, convId: string, cand: TitleCandidate): void => {
    let list = map.get(convId);
    if (!list) {
      list = [];
      map.set(convId, list);
    }
    list.push(cand);
  };

  for (const c of state.cases) {
    const convId = normalizeConversationId(c.conversationId);
    if (convId === null || isCaseBlindPending(c)) continue;
    const title = typeof c.title === 'string' ? c.title.trim() : '';
    if (title.length === 0) continue;
    const cand: TitleCandidate = { title, updatedAt: c.updatedAt, kindRank: 0, id: c.caseId };
    pushCandidate(allNonBlindTitlesByConv, convId, cand);
    if (c.state === 'running' || c.state === 'waiting') {
      pushCandidate(activeCaseTitlesByConv, convId, cand);
    }
  }

  for (const run of state.runs) {
    const convId = normalizeConversationId(run.conversationId);
    if (convId === null) continue;
    const parentCase = caseById.get(run.caseId);
    const parentDetail = readCaseDetail(state.caseDetails, run.caseId);
    const blindSets = blindSetsByCaseId.get(run.caseId) ?? null;
    if (isRunBlindHiddenWithDetail(run, parentCase, parentDetail, blindSets)) {
      continue;
    }
    const rawTitle = typeof run.caseTitle === 'string' ? run.caseTitle.trim() : '';
    if (rawTitle.length === 0) continue;
    pushCandidate(allNonBlindTitlesByConv, convId, {
      title: rawTitle,
      updatedAt: run.updatedAt,
      kindRank: 1,
      id: run.runId,
    });
  }

  const deriveConvTitle = (convId: string | null, preferActive: boolean): string | null => {
    if (convId === null) return null;
    if (preferActive) {
      const activeTitle = pickBestCandidate(activeCaseTitlesByConv.get(convId) ?? []);
      if (activeTitle !== null) return activeTitle;
    }
    return pickBestCandidate(allNonBlindTitlesByConv.get(convId) ?? []);
  };

  // --- 1. 收集活跃与历史候选条目 ---
  const activeItems: BoardLaneItem[] = [];
  const allHistoryItems: BoardLaneItem[] = [];

  if (state.filters.viewMode === 'mixed' || state.filters.viewMode === 'runs') {
    for (const run of state.runs) {
      if (unknownOnly && !(run.status === 'unknown' && !run.releasedAt)) {
        continue;
      }
      const item: BoardLaneItem = Object.freeze({ kind: 'run', id: run.runId, run });
      if (isActiveRun(run) || (unknownOnly && run.status === 'unknown' && !run.releasedAt)) {
        activeItems.push(item);
      } else {
        allHistoryItems.push(item);
      }
    }
  }

  if (state.filters.viewMode === 'mixed' || state.filters.viewMode === 'cases') {
    for (const c of state.cases) {
      const hasUnresolved = resolveUnresolvedRunIds(c).length > 0;
      if (unknownOnly && !hasUnresolved) {
        continue;
      }
      if (
        !unknownOnly &&
        state.filters.viewMode === 'mixed' &&
        c.template === 'single' &&
        runCaseIds.has(c.caseId) &&
        c.state !== 'waiting' &&
        c.caseId !== selectedCaseId
      ) {
        continue;
      }
      const item: BoardLaneItem = Object.freeze({ kind: 'case', id: c.caseId, caseItem: c });
      if (c.state === 'running' || c.state === 'waiting' || (unknownOnly && hasUnresolved)) {
        activeItems.push(item);
      } else {
        allHistoryItems.push(item);
      }
    }
  }

  // 预统计各根会话下已加载的未释放 unknown 占位（跨混合/协作/运行视图一致去重，避免运行视图下漏计历史区 unknown Run）
  const unresolvedIdsByDomKey = new Map<string, Set<string>>();
  const recordConvUnresolved = (convId: string | null, runId: string): void => {
    const key = toConversationDomKey(convId);
    let set = unresolvedIdsByDomKey.get(key);
    if (!set) {
      set = new Set<string>();
      unresolvedIdsByDomKey.set(key, set);
    }
    set.add(runId);
  };
  for (const run of state.runs) {
    if (run.status === 'unknown' && !run.releasedAt) {
      recordConvUnresolved(normalizeConversationId(run.conversationId), run.runId);
    }
  }
  for (const c of state.cases) {
    const convId = normalizeConversationId(c.conversationId);
    for (const id of resolveUnresolvedRunIds(c)) {
      recordConvUnresolved(convId, id);
    }
  }

  // --- 2. 活跃区按根会话分组并完整展开（本会话高亮置顶） ---
  const activeByKey = new Map<string, { conversationId: string | null; items: BoardLaneItem[] }>();
  for (const item of activeItems) {
    const convId = itemConversationId(item);
    const domKey = toConversationDomKey(convId);
    let bucket = activeByKey.get(domKey);
    if (!bucket) {
      bucket = { conversationId: convId, items: [] };
      activeByKey.set(domKey, bucket);
    }
    bucket.items.push(item);
  }

  const activeLaneDrafts = [...activeByKey.entries()].map(([domKey, bucket]) => {
    bucket.items.sort(compareLaneItems);
    const isCurrentConv = bucket.conversationId !== null && bucket.conversationId === currentConvId;
    const latestUpdatedAt = bucket.items.reduce(
      (best, it) => (compareDescTimestamp(itemUpdatedAt(it), it.id, best, '') < 0 ? itemUpdatedAt(it) : best),
      itemUpdatedAt(bucket.items[0]!),
    );
    const derivedTitle = deriveConvTitle(bucket.conversationId, true);
    const labelMeta = buildConversationLabelMeta(bucket.conversationId, isCurrentConv, derivedTitle);
    const counts = computeActiveLaneCounts(bucket.items, unresolvedIdsByDomKey.get(domKey));
    return {
      domKey,
      conversationId: bucket.conversationId,
      shortId: labelMeta.shortId,
      isCurrentConv,
      tagLabel: labelMeta.tagLabel,
      derivedTitle,
      displayTitle: labelMeta.displayTitle,
      tooltip: labelMeta.tooltip,
      latestUpdatedAt,
      runningCount: counts.runningCount,
      waitingCount: counts.waitingCount,
      unknownCount: counts.unknownCount,
      items: Object.freeze(bucket.items),
    } satisfies ActiveConversationLane;
  });
  sortLaneGroups(activeLaneDrafts);
  const activeLanes = Object.freeze(activeLaneDrafts.map((lane) => Object.freeze(lane)));
  const flatActive = Object.freeze(activeLanes.flatMap((lane) => lane.items));

  // --- 3. 历史区按根会话分组为可折叠泳道 ---
  const historyByKey = new Map<string, { conversationId: string | null; items: BoardLaneItem[] }>();
  for (const item of allHistoryItems) {
    const convId = itemConversationId(item);
    const domKey = toConversationDomKey(convId);
    let bucket = historyByKey.get(domKey);
    if (!bucket) {
      bucket = { conversationId: convId, items: [] };
      historyByKey.set(domKey, bucket);
    }
    bucket.items.push(item);
  }

  const historyGroupDrafts = [...historyByKey.entries()].map(([domKey, bucket]) => {
    bucket.items.sort(compareLaneItems);
    const isCurrentConv = bucket.conversationId !== null && bucket.conversationId === currentConvId;
    const latestUpdatedAt = bucket.items.reduce(
      (best, it) => (compareDescTimestamp(itemUpdatedAt(it), it.id, best, '') < 0 ? itemUpdatedAt(it) : best),
      itemUpdatedAt(bucket.items[0]!),
    );
    return {
      domKey,
      conversationId: bucket.conversationId,
      isCurrentConv,
      latestUpdatedAt,
      allItems: bucket.items,
    };
  });
  sortLaneGroups(historyGroupDrafts);

  const firstOtherOvsrDomKey =
    historyGroupDrafts.find((g) => !g.isCurrentConv && g.conversationId !== null)?.domKey ?? null;

  const historyLanes: HistoryConversationLane[] = [];
  const flatVisibleHistory: BoardLaneItem[] = [];

  for (const group of historyGroupDrafts) {
    const defaultMode: HistoryLaneMode = state.showAllHistory
      ? 'all'
      : historyGroupDrafts.length === 1 || group.isCurrentConv || group.domKey === firstOtherOvsrDomKey
        ? 'recent'
        : 'collapsed';

    const override = readLaneOverride(state.historyLaneOverrides, group.domKey);
    let mode: HistoryLaneMode = override ?? defaultMode;

    const selectedIndex = state.selected
      ? group.allItems.findIndex(
          (it) => it.kind === state.selected!.kind && it.id === state.selected!.id,
        )
      : -1;
    const hasSelected = selectedIndex >= 0;

    // 选中项所在历史泳道自动展开并保活选中卡片
    if (hasSelected && mode === 'collapsed') {
      mode = 'recent';
    }

    let visibleItems: readonly BoardLaneItem[];
    if (mode === 'collapsed') {
      visibleItems = [];
    } else if (mode === 'all') {
      visibleItems = group.allItems;
    } else {
      const recent = group.allItems.slice(0, HISTORY_RECENT_WINDOW);
      visibleItems =
        hasSelected && selectedIndex >= HISTORY_RECENT_WINDOW
          ? [...recent, group.allItems[selectedIndex]!]
          : recent;
    }

    const derivedTitle = deriveConvTitle(group.conversationId, false);
    const labelMeta = buildConversationLabelMeta(group.conversationId, group.isCurrentConv, derivedTitle);
    const termCounts = computeHistoryLaneCounts(group.allItems);
    const frozenItems = Object.freeze([...visibleItems]);
    flatVisibleHistory.push(...frozenItems);

    historyLanes.push(
      Object.freeze({
        domKey: group.domKey,
        conversationId: group.conversationId,
        shortId: labelMeta.shortId,
        isCurrentConv: group.isCurrentConv,
        tagLabel: labelMeta.tagLabel,
        derivedTitle,
        displayTitle: labelMeta.displayTitle,
        tooltip: labelMeta.tooltip,
        latestUpdatedAt: group.latestUpdatedAt,
        mode,
        defaultMode,
        totalCount: group.allItems.length,
        hiddenCount: Math.max(0, group.allItems.length - frozenItems.length),
        hasSelected,
        completedCount: termCounts.completedCount,
        closedCount: termCounts.closedCount,
        failedOrBlockedCount: termCounts.failedOrBlockedCount,
        items: frozenItems,
      }),
    );
  }

  return Object.freeze({
    active: flatActive,
    history: Object.freeze(flatVisibleHistory),
    activeLanes,
    historyLanes: Object.freeze(historyLanes),
    totalHistoryCount: allHistoryItems.length,
    hiddenHistoryCount: Math.max(0, allHistoryItems.length - flatVisibleHistory.length),
  });
}
