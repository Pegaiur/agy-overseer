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
import {
  isActiveRun,
  parseTimestampMs,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
} from './formatters.ts';
import {
  HISTORY_RECENT_WINDOW,
  type BoardFilters,
  type BoardSelection,
  type HistoryLaneMode,
} from './state-model.ts';

export type BoardLaneItem =
  | { readonly kind: 'run'; readonly id: string; readonly run: BoardRunProjection }
  | { readonly kind: 'case'; readonly id: string; readonly caseItem: BoardCompactCaseProjection };

export interface CaseGroupEntry {
  readonly kind: 'case_group';
  readonly id: string;
  readonly caseItem: BoardCompactCaseProjection;
  readonly activeRuns: readonly BoardRunProjection[];
  readonly historicalRuns: readonly BoardRunProjection[];
  readonly historicalExpanded: boolean;
  readonly hasSelectedChild: boolean;
  readonly totalRunCount: number;
}

export type ConversationLaneEntry =
  | CaseGroupEntry
  | { readonly kind: 'case'; readonly id: string; readonly caseItem: BoardCompactCaseProjection }
  | { readonly kind: 'run'; readonly id: string; readonly run: BoardRunProjection };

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
  readonly entries: readonly ConversationLaneEntry[];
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
  readonly entries: readonly ConversationLaneEntry[];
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
  readonly expandedCaseRunIds?: ReadonlySet<string> | readonly string[];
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

function isCaseRunsExpanded(
  expanded: LaneDerivationInput['expandedCaseRunIds'],
  caseId: string,
): boolean {
  if (!expanded) return false;
  if (Array.isArray(expanded)) return expanded.includes(caseId);
  return (expanded as ReadonlySet<string>).has(caseId);
}

function entryConversationId(entry: ConversationLaneEntry): string | null {
  return normalizeConversationId(
    entry.kind === 'run' ? entry.run.conversationId : entry.caseItem.conversationId,
  );
}

function waitingCasePriorityRank(caseItem: BoardCompactCaseProjection): 0 | 2 {
  if (resolveUnresolvedRunIds(caseItem).length > 0) return 0;
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  if (
    exitDisplay &&
    (exitDisplay.exitClass === 'converged' || exitDisplay.exitClass === 'interrupted')
  ) {
    return 2;
  }
  return 0;
}

/**
 * 泳道内 4 档优先级排序：
 * 0 = waiting 需处置（fault / needs_ruling 或存在未释放 unresolvedRunIds）
 * 1 = 在途 running（含仍有活跃子运行的 Case）
 * 2 = 静默 waiting（converged / interrupted 且无未释放占位、无活跃运行）
 * 3 = 历史终态（closed Case / 终态 Run）
 */
function entryPriorityRank(entry: ConversationLaneEntry): number {
  if (entry.kind === 'case_group') {
    if (entry.caseItem.state === 'waiting') {
      const waitRank = waitingCasePriorityRank(entry.caseItem);
      if (waitRank === 0) return 0;
      if (entry.caseItem.activeRunCount > 0) return 1;
      return 2;
    }
    if (entry.caseItem.state === 'running' || entry.activeRuns.length > 0) return 1;
    return 3;
  }
  if (entry.kind === 'case') {
    if (entry.caseItem.state === 'waiting') {
      const waitRank = waitingCasePriorityRank(entry.caseItem);
      if (waitRank === 0) return 0;
      if (entry.caseItem.activeRunCount > 0) return 1;
      return 2;
    }
    if (entry.caseItem.state === 'running') return 1;
    return 3;
  }
  if (isActiveRun(entry.run)) return 1;
  return 3;
}

function entryUpdatedAt(entry: ConversationLaneEntry): string {
  if (entry.kind === 'run') return entry.run.updatedAt;
  if (entry.kind === 'case') return entry.caseItem.updatedAt;
  let best = entry.caseItem.updatedAt;
  for (const r of entry.activeRuns) {
    if (compareDescTimestamp(r.updatedAt, r.runId, best, entry.id) < 0) {
      best = r.updatedAt;
    }
  }
  return best;
}

function compareLaneEntries(a: ConversationLaneEntry, b: ConversationLaneEntry): number {
  const priA = entryPriorityRank(a);
  const priB = entryPriorityRank(b);
  if (priA !== priB) return priA - priB;
  return compareDescTimestamp(entryUpdatedAt(a), a.id, entryUpdatedAt(b), b.id);
}

function flattenEntryVisibleItems(entry: ConversationLaneEntry): BoardLaneItem[] {
  if (entry.kind === 'run') {
    return [Object.freeze({ kind: 'run', id: entry.run.runId, run: entry.run })];
  }
  if (entry.kind === 'case') {
    return [Object.freeze({ kind: 'case', id: entry.caseItem.caseId, caseItem: entry.caseItem })];
  }
  const out: BoardLaneItem[] = [
    Object.freeze({ kind: 'case', id: entry.caseItem.caseId, caseItem: entry.caseItem }),
  ];
  for (const r of entry.activeRuns) {
    out.push(Object.freeze({ kind: 'run', id: r.runId, run: r }));
  }
  if (entry.historicalExpanded) {
    for (const r of entry.historicalRuns) {
      out.push(Object.freeze({ kind: 'run', id: r.runId, run: r }));
    }
  }
  return out;
}

function entryHasSelected(entry: ConversationLaneEntry, selected: BoardSelection): boolean {
  if (!selected) return false;
  if (entry.kind === 'run') return selected.kind === 'run' && selected.id === entry.id;
  if (entry.kind === 'case') return selected.kind === 'case' && selected.id === entry.id;
  return (
    (selected.kind === 'case' && selected.id === entry.id) || entry.hasSelectedChild
  );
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
  entries: readonly ConversationLaneEntry[],
  convUnresolvedIds?: ReadonlySet<string>,
): {
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly unknownCount: number;
} {
  let runningCount = 0;
  let waitingCount = 0;
  const unresolvedIds = new Set<string>(convUnresolvedIds ?? []);
  for (const entry of entries) {
    if (entry.kind === 'run') {
      if (isActiveRun(entry.run)) runningCount += 1;
      if (entry.run.status === 'unknown' && !entry.run.releasedAt) {
        unresolvedIds.add(entry.run.runId);
      }
    } else if (entry.kind === 'case') {
      if (entry.caseItem.state === 'running') runningCount += 1;
      else if (entry.caseItem.state === 'waiting') waitingCount += 1;
      for (const id of resolveUnresolvedRunIds(entry.caseItem)) {
        unresolvedIds.add(id);
      }
    } else {
      if (entry.caseItem.state === 'waiting') {
        waitingCount += 1;
      }
      if (entry.activeRuns.length > 0) {
        for (const r of entry.activeRuns) {
          if (isActiveRun(r)) runningCount += 1;
          if (r.status === 'unknown' && !r.releasedAt) {
            unresolvedIds.add(r.runId);
          }
        }
      } else if (entry.caseItem.state === 'running') {
        runningCount += 1;
      }
      for (const id of resolveUnresolvedRunIds(entry.caseItem)) {
        unresolvedIds.add(id);
      }
    }
  }
  return { runningCount, waitingCount, unknownCount: unresolvedIds.size };
}

function computeHistoryLaneCounts(entries: readonly ConversationLaneEntry[]): {
  readonly completedCount: number;
  readonly closedCount: number;
  readonly failedOrBlockedCount: number;
} {
  let completedCount = 0;
  let closedCount = 0;
  let failedOrBlockedCount = 0;
  for (const entry of entries) {
    if (entry.kind === 'case' || entry.kind === 'case_group') {
      if (entry.caseItem.state === 'closed') closedCount += 1;
    } else if (entry.run.status === 'completed') {
      completedCount += 1;
    } else if (
      entry.run.status === 'failed' ||
      entry.run.status === 'blocked' ||
      entry.run.status === 'unknown'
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

  // --- 1. 收集活跃与历史候选条目（混合视图按 Case 聚合下属 Worker，单任务/孤儿 Run 保持独立） ---
  const activeEntries: ConversationLaneEntry[] = [];
  const allHistoryEntries: ConversationLaneEntry[] = [];
  const claimedRunIds = new Set<string>();

  if (state.filters.viewMode === 'mixed') {
    const filteredRunsByCaseId = new Map<string, BoardRunProjection[]>();
    for (const run of state.runs) {
      if (unknownOnly && !(run.status === 'unknown' && !run.releasedAt)) {
        continue;
      }
      let list = filteredRunsByCaseId.get(run.caseId);
      if (!list) {
        list = [];
        filteredRunsByCaseId.set(run.caseId, list);
      }
      list.push(run);
    }

    for (const c of state.cases) {
      const hasUnresolved = resolveUnresolvedRunIds(c).length > 0;
      if (unknownOnly && !hasUnresolved) {
        continue;
      }
      if (
        !unknownOnly &&
        c.template === 'single' &&
        runCaseIds.has(c.caseId) &&
        c.state !== 'waiting' &&
        c.caseId !== selectedCaseId
      ) {
        continue;
      }

      const caseIsActive =
        c.state === 'running' || c.state === 'waiting' || (unknownOnly && hasUnresolved);
      const caseConv = normalizeConversationId(c.conversationId);
      const sameConvRuns = (filteredRunsByCaseId.get(c.caseId) ?? []).filter(
        (r) => normalizeConversationId(r.conversationId) === caseConv,
      );

      const activeRuns: BoardRunProjection[] = [];
      const historicalRuns: BoardRunProjection[] = [];
      for (const r of sameConvRuns) {
        const runIsActive =
          isActiveRun(r) || (unknownOnly && r.status === 'unknown' && !r.releasedAt);
        // 历史（closed）Case 不吞并意外仍活跃的 Run，避免活跃运行被折叠埋入历史泳道
        if (!caseIsActive && runIsActive) {
          continue;
        }
        claimedRunIds.add(r.runId);
        if (runIsActive) activeRuns.push(r);
        else historicalRuns.push(r);
      }
      activeRuns.sort((a, b) => compareDescTimestamp(a.updatedAt, a.runId, b.updatedAt, b.runId));
      historicalRuns.sort((a, b) =>
        compareDescTimestamp(a.updatedAt, a.runId, b.updatedAt, b.runId),
      );

      const selectedActiveChild =
        state.selected?.kind === 'run' && activeRuns.some((r) => r.runId === state.selected!.id);
      const selectedHistChild =
        state.selected?.kind === 'run' &&
        historicalRuns.some((r) => r.runId === state.selected!.id);
      const historicalExpanded =
        historicalRuns.length > 0 &&
        (isCaseRunsExpanded(state.expandedCaseRunIds, c.caseId) || selectedHistChild);

      const groupEntry: CaseGroupEntry = Object.freeze({
        kind: 'case_group',
        id: c.caseId,
        caseItem: c,
        activeRuns: Object.freeze(activeRuns),
        historicalRuns: Object.freeze(historicalRuns),
        historicalExpanded,
        hasSelectedChild: selectedActiveChild || selectedHistChild,
        totalRunCount: activeRuns.length + historicalRuns.length,
      });
      if (caseIsActive) {
        activeEntries.push(groupEntry);
      } else {
        allHistoryEntries.push(groupEntry);
      }
    }

    for (const run of state.runs) {
      if (claimedRunIds.has(run.runId)) continue;
      if (unknownOnly && !(run.status === 'unknown' && !run.releasedAt)) {
        continue;
      }
      const entry: ConversationLaneEntry = Object.freeze({ kind: 'run', id: run.runId, run });
      if (isActiveRun(run) || (unknownOnly && run.status === 'unknown' && !run.releasedAt)) {
        activeEntries.push(entry);
      } else {
        allHistoryEntries.push(entry);
      }
    }
  } else if (state.filters.viewMode === 'runs') {
    for (const run of state.runs) {
      if (unknownOnly && !(run.status === 'unknown' && !run.releasedAt)) {
        continue;
      }
      const entry: ConversationLaneEntry = Object.freeze({ kind: 'run', id: run.runId, run });
      if (isActiveRun(run) || (unknownOnly && run.status === 'unknown' && !run.releasedAt)) {
        activeEntries.push(entry);
      } else {
        allHistoryEntries.push(entry);
      }
    }
  } else {
    for (const c of state.cases) {
      const hasUnresolved = resolveUnresolvedRunIds(c).length > 0;
      if (unknownOnly && !hasUnresolved) {
        continue;
      }
      const entry: ConversationLaneEntry = Object.freeze({ kind: 'case', id: c.caseId, caseItem: c });
      if (c.state === 'running' || c.state === 'waiting' || (unknownOnly && hasUnresolved)) {
        activeEntries.push(entry);
      } else {
        allHistoryEntries.push(entry);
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
  const activeByKey = new Map<
    string,
    { conversationId: string | null; entries: ConversationLaneEntry[] }
  >();
  for (const entry of activeEntries) {
    const convId = entryConversationId(entry);
    const domKey = toConversationDomKey(convId);
    let bucket = activeByKey.get(domKey);
    if (!bucket) {
      bucket = { conversationId: convId, entries: [] };
      activeByKey.set(domKey, bucket);
    }
    bucket.entries.push(entry);
  }

  const activeLaneDrafts = [...activeByKey.entries()].map(([domKey, bucket]) => {
    bucket.entries.sort(compareLaneEntries);
    const isCurrentConv = bucket.conversationId !== null && bucket.conversationId === currentConvId;
    const latestUpdatedAt = bucket.entries.reduce(
      (best, entry) =>
        compareDescTimestamp(entryUpdatedAt(entry), entry.id, best, '') < 0
          ? entryUpdatedAt(entry)
          : best,
      entryUpdatedAt(bucket.entries[0]!),
    );
    const derivedTitle = deriveConvTitle(bucket.conversationId, true);
    const labelMeta = buildConversationLabelMeta(bucket.conversationId, isCurrentConv, derivedTitle);
    const counts = computeActiveLaneCounts(bucket.entries, unresolvedIdsByDomKey.get(domKey));
    const flatItems = bucket.entries.flatMap(flattenEntryVisibleItems);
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
      entries: Object.freeze(bucket.entries),
      items: Object.freeze(flatItems),
    } satisfies ActiveConversationLane;
  });
  sortLaneGroups(activeLaneDrafts);
  const activeLanes = Object.freeze(activeLaneDrafts.map((lane) => Object.freeze(lane)));
  const flatActive = Object.freeze(activeLanes.flatMap((lane) => lane.items));

  // --- 3. 历史区按根会话分组为可折叠泳道 ---
  const historyByKey = new Map<
    string,
    { conversationId: string | null; entries: ConversationLaneEntry[] }
  >();
  for (const entry of allHistoryEntries) {
    const convId = entryConversationId(entry);
    const domKey = toConversationDomKey(convId);
    let bucket = historyByKey.get(domKey);
    if (!bucket) {
      bucket = { conversationId: convId, entries: [] };
      historyByKey.set(domKey, bucket);
    }
    bucket.entries.push(entry);
  }

  const historyGroupDrafts = [...historyByKey.entries()].map(([domKey, bucket]) => {
    bucket.entries.sort(compareLaneEntries);
    const isCurrentConv = bucket.conversationId !== null && bucket.conversationId === currentConvId;
    const latestUpdatedAt = bucket.entries.reduce(
      (best, entry) =>
        compareDescTimestamp(entryUpdatedAt(entry), entry.id, best, '') < 0
          ? entryUpdatedAt(entry)
          : best,
      entryUpdatedAt(bucket.entries[0]!),
    );
    return {
      domKey,
      conversationId: bucket.conversationId,
      isCurrentConv,
      latestUpdatedAt,
      allEntries: bucket.entries,
    };
  });
  sortLaneGroups(historyGroupDrafts);

  const firstOtherOvsrDomKey =
    historyGroupDrafts.find((g) => !g.isCurrentConv && g.conversationId !== null)?.domKey ?? null;

  const historyLanes: HistoryConversationLane[] = [];
  const flatVisibleHistory: BoardLaneItem[] = [];
  let visibleHistoryEntryCount = 0;

  for (const group of historyGroupDrafts) {
    const defaultMode: HistoryLaneMode = state.showAllHistory
      ? 'all'
      : historyGroupDrafts.length === 1 || group.isCurrentConv || group.domKey === firstOtherOvsrDomKey
        ? 'recent'
        : 'collapsed';

    const override = readLaneOverride(state.historyLaneOverrides, group.domKey);
    let mode: HistoryLaneMode = override ?? defaultMode;

    const selectedIndex = group.allEntries.findIndex((entry) =>
      entryHasSelected(entry, state.selected),
    );
    const hasSelected = selectedIndex >= 0;

    // 选中项（含嵌套历史子 Run）所在历史泳道自动展开并保活对应条目
    if (hasSelected && mode === 'collapsed') {
      mode = 'recent';
    }

    let visibleEntries: readonly ConversationLaneEntry[];
    if (mode === 'collapsed') {
      visibleEntries = [];
    } else if (mode === 'all') {
      visibleEntries = group.allEntries;
    } else {
      const recent = group.allEntries.slice(0, HISTORY_RECENT_WINDOW);
      visibleEntries =
        hasSelected && selectedIndex >= HISTORY_RECENT_WINDOW
          ? [...recent, group.allEntries[selectedIndex]!]
          : recent;
    }

    const derivedTitle = deriveConvTitle(group.conversationId, false);
    const labelMeta = buildConversationLabelMeta(group.conversationId, group.isCurrentConv, derivedTitle);
    const termCounts = computeHistoryLaneCounts(group.allEntries);
    const frozenEntries = Object.freeze([...visibleEntries]);
    const frozenItems = Object.freeze(frozenEntries.flatMap(flattenEntryVisibleItems));
    visibleHistoryEntryCount += frozenEntries.length;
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
        totalCount: group.allEntries.length,
        hiddenCount: Math.max(0, group.allEntries.length - frozenEntries.length),
        hasSelected,
        completedCount: termCounts.completedCount,
        closedCount: termCounts.closedCount,
        failedOrBlockedCount: termCounts.failedOrBlockedCount,
        entries: frozenEntries,
        items: frozenItems,
      }),
    );
  }

  return Object.freeze({
    active: flatActive,
    history: Object.freeze(flatVisibleHistory),
    activeLanes,
    historyLanes: Object.freeze(historyLanes),
    totalHistoryCount: allHistoryEntries.length,
    hiddenHistoryCount: Math.max(0, allHistoryEntries.length - visibleHistoryEntryCount),
  });
}
