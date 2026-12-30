// packages/ui/src/conversation-lanes.ts — 活跃/历史根会话单列宽卡片分组排序、默认近 2 条预览与双向钻取锚点保活

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  buildConversationLabelMeta,
  compareDescTimestamp,
  createConversationTitleResolver,
  normalizeConversationId,
  sortLaneGroups,
  toConversationDomKey,
} from './conversation-lane-labels.ts';
import {
  isActiveRun,
  isPersistentWorkerActive,
  isPersistentWorkerCase,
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

export { normalizeConversationId, toConversationDomKey } from './conversation-lane-labels.ts';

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

export interface ActiveFlatCard {
  readonly entry: ConversationLaneEntry;
  readonly domKey: string;
  readonly conversationId: string | null;
  readonly shortId: string | null;
  readonly isCurrentConv: boolean;
  readonly tagLabel: '本会话' | 'OVSR' | null;
  readonly derivedTitle: string | null;
  readonly displayTitle: string;
  readonly tooltip: string;
}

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
  readonly totalCount: number;
  readonly pendingCount: number;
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
  readonly activeCards: readonly ActiveFlatCard[];
  readonly historyLanes: readonly HistoryConversationLane[];
  readonly totalHistoryCount: number;
  readonly hiddenHistoryCount: number;
  readonly earliestHistoryUpdatedAt: string | null;
  readonly totalHistoryNestedRunCount: number;
}

export interface LaneDerivationInput {
  readonly runs: readonly BoardRunProjection[];
  readonly cases: readonly BoardCompactCaseProjection[];
  readonly filters: BoardFilters;
  readonly selected: BoardSelection;
  readonly detailAnchorKey?: string | null;
  readonly conversationId: string | null;
  readonly showAllHistory: boolean;
  readonly unknownLoadedOnly?: boolean;
  readonly historyLaneOverrides?: ReadonlyMap<string, HistoryLaneMode> | Readonly<Record<string, HistoryLaneMode>>;
  readonly expandedCaseRunIds?: ReadonlySet<string> | readonly string[];
  readonly caseDetails?: ReadonlyMap<string, BoardCaseDetailProjection> | Readonly<Record<string, BoardCaseDetailProjection>>;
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

function persistentWorkerPriorityRank(
  caseItem: BoardCompactCaseProjection,
  hasActiveRuns: boolean,
): number {
  const runtimeState = caseItem.workerMeta?.runtimeState;
  if (runtimeState === 'unresolved' || resolveUnresolvedRunIds(caseItem).length > 0) return 0;
  if (runtimeState === 'busy' || caseItem.state === 'running' || hasActiveRuns) return 1;
  // 物理空闲但存在明确待裁决/故障出点（ask_human / needs_ruling / fault）时保持最高处置优先级，避免被排在运行中任务之后
  if (caseItem.state === 'waiting') {
    const exitDisplay = resolveCaseExitDisplay(caseItem);
    const hasExplicitAttentionExit =
      exitDisplay !== null &&
      !exitDisplay.isFallback &&
      (exitDisplay.exitClass === 'needs_ruling' || exitDisplay.exitClass === 'fault');
    const hasFallbackAttentionReason =
      exitDisplay !== null &&
      exitDisplay.isFallback &&
      typeof caseItem.reason === 'string' &&
      caseItem.reason.trim().length > 0 &&
      caseItem.reason !== 'standby_ready' &&
      caseItem.reason !== 'single_completed';
    if (hasExplicitAttentionExit || hasFallbackAttentionReason) {
      return 0;
    }
  }
  if (runtimeState === 'idle') return 2;
  if (runtimeState === 'retired' || caseItem.state === 'closed') return 3;
  return 2;
}

/**
 * 泳道内 4 档优先级排序：
 * 0 = waiting 需处置（fault / needs_ruling 或存在未释放 unresolvedRunIds，含 unresolved 持久 Worker）
 * 1 = 在途 running（含仍有活跃子运行的 Case 与 busy 持久 Worker）
 * 2 = 静默 waiting（converged / interrupted 且无未释放占位、无活跃运行，含 idle 持久 Worker）
 * 3 = 历史终态（closed Case / retired 持久 Worker / 终态 Run）
 */
function entryPriorityRank(entry: ConversationLaneEntry): number {
  if (entry.kind === 'case_group') {
    if (isPersistentWorkerCase(entry.caseItem)) {
      return persistentWorkerPriorityRank(entry.caseItem, entry.activeRuns.length > 0);
    }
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
    if (isPersistentWorkerCase(entry.caseItem)) {
      return persistentWorkerPriorityRank(entry.caseItem, entry.caseItem.activeRunCount > 0);
    }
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

function parseDetailAnchorKey(raw: string | null | undefined): BoardSelection {
  if (typeof raw !== 'string') return null;
  if (raw.startsWith('case:') && raw.length > 5) {
    return { kind: 'case', id: raw.slice(5) };
  }
  if (raw.startsWith('run:') && raw.length > 4) {
    return { kind: 'run', id: raw.slice(4) };
  }
  return null;
}

function entryHasSelected(
  entry: ConversationLaneEntry,
  pinnedCaseIds: ReadonlySet<string>,
  pinnedRunIds: ReadonlySet<string>,
): boolean {
  if (entry.kind === 'run') return pinnedRunIds.has(entry.id);
  if (entry.kind === 'case') return pinnedCaseIds.has(entry.id);
  return pinnedCaseIds.has(entry.id) || entry.hasSelectedChild;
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
 * 派生单列宽 OVSR 瀑布流泳道条目：
 * - 活跃区：按根 conversationId 聚类为 activeLanes（本会话绝对第一 → 其他 OVSR 按组内最高紧急度与最新时间倒序 → 其他记录置底），同会话条目按 4 档紧急度与时间倒序内部顺次纵排；同步派生顺序一致的 activeCards 兼容消费点；
 * - 历史区：按根 conversationId 聚类为 historyLanes（本会话置顶 → 非空 OVSR 按最新更新时间倒序 → 其他记录置底），每张会话卡默认展示最近 HISTORY_RECENT_WINDOW(2) 条（showAllHistory 为全展，支持单卡头折叠与卡底展开其余）；
 * - 双向钻取保活：同时合并 selected 与 detailAnchorKey 纳入 single 母 Case 保留、历史子运行展开与历史泳道自动展开保活。
 */
export function deriveBoardLanes(state: LaneDerivationInput): DerivedBoardLanes {
  const currentConvId = normalizeConversationId(state.conversationId);
  const runCaseIds = new Set(state.runs.map((r) => r.caseId));
  const anchorTarget = parseDetailAnchorKey(state.detailAnchorKey);
  const pinnedCaseIds = new Set<string>();
  const pinnedRunIds = new Set<string>();
  for (const target of [state.selected, anchorTarget]) {
    if (!target) continue;
    if (target.kind === 'case') pinnedCaseIds.add(target.id);
    else pinnedRunIds.add(target.id);
  }
  const unknownOnly = state.unknownLoadedOnly === true;

  const deriveConvTitle = createConversationTitleResolver(state.cases, state.runs);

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
      const isPersistentWorker = isPersistentWorkerCase(c);
      if (unknownOnly && !hasUnresolved && c.workerMeta?.runtimeState !== 'unresolved') {
        continue;
      }
      // keep: false 单发继续沿用独立 Run 卡不双层嵌套；keep: true 持久 Worker 独立成卡
      if (
        !unknownOnly &&
        !isPersistentWorker &&
        c.template === 'single' &&
        runCaseIds.has(c.caseId) &&
        c.state !== 'waiting' &&
        !pinnedCaseIds.has(c.caseId)
      ) {
        continue;
      }

      const caseIsActive = isPersistentWorker
        ? isPersistentWorkerActive(c) || (unknownOnly && hasUnresolved)
        : c.state === 'running' || c.state === 'waiting' || (unknownOnly && hasUnresolved);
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

      const selectedActiveChild = activeRuns.some((r) => pinnedRunIds.has(r.runId));
      const selectedHistChild = historicalRuns.some((r) => pinnedRunIds.has(r.runId));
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
      const isPersistentWorker = isPersistentWorkerCase(c);
      if (unknownOnly && !hasUnresolved && c.workerMeta?.runtimeState !== 'unresolved') {
        continue;
      }
      const entry: ConversationLaneEntry = Object.freeze({ kind: 'case', id: c.caseId, caseItem: c });
      const caseIsActive = isPersistentWorker
        ? isPersistentWorkerActive(c) || (unknownOnly && hasUnresolved)
        : c.state === 'running' || c.state === 'waiting' || (unknownOnly && hasUnresolved);
      if (caseIsActive) {
        activeEntries.push(entry);
      } else {
        allHistoryEntries.push(entry);
      }
    }
  }

  // --- 2. 活跃区按根会话聚类为单列宽卡片（本会话绝对第一 → 其他 OVSR 按最高紧急度与时间倒序 → 其他记录置底） ---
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

  const activeGroupDrafts = [...activeByKey.entries()].map(([domKey, bucket]) => {
    bucket.entries.sort(compareLaneEntries);
    const isCurrentConv = bucket.conversationId !== null && bucket.conversationId === currentConvId;
    const minPriority = entryPriorityRank(bucket.entries[0]!);
    const pendingCount = bucket.entries.reduce(
      (acc, entry) => (entryPriorityRank(entry) === 0 ? acc + 1 : acc),
      0,
    );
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
      minPriority,
      pendingCount,
      latestUpdatedAt,
      entries: bucket.entries,
    };
  });

  activeGroupDrafts.sort((a, b) => {
    const rankA = a.isCurrentConv ? 0 : a.conversationId !== null ? 1 : 2;
    const rankB = b.isCurrentConv ? 0 : b.conversationId !== null ? 1 : 2;
    if (rankA !== rankB) return rankA - rankB;
    if (a.minPriority !== b.minPriority) return a.minPriority - b.minPriority;
    return compareDescTimestamp(a.latestUpdatedAt, a.domKey, b.latestUpdatedAt, b.domKey);
  });

  const activeLanes: ActiveConversationLane[] = [];
  const activeCardDrafts: ActiveFlatCard[] = [];
  const flatActiveItems: BoardLaneItem[] = [];

  for (const group of activeGroupDrafts) {
    const derivedTitle = deriveConvTitle(group.conversationId, true);
    const labelMeta = buildConversationLabelMeta(
      group.conversationId,
      group.isCurrentConv,
      derivedTitle,
    );
    const frozenEntries = Object.freeze([...group.entries]);
    const frozenItems = Object.freeze(frozenEntries.flatMap(flattenEntryVisibleItems));
    flatActiveItems.push(...frozenItems);

    activeLanes.push(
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
        totalCount: frozenEntries.length,
        pendingCount: group.pendingCount,
        entries: frozenEntries,
        items: frozenItems,
      }),
    );

    for (const entry of frozenEntries) {
      activeCardDrafts.push(
        Object.freeze({
          entry,
          domKey: group.domKey,
          conversationId: group.conversationId,
          shortId: labelMeta.shortId,
          isCurrentConv: group.isCurrentConv,
          tagLabel: labelMeta.tagLabel,
          derivedTitle,
          displayTitle: labelMeta.displayTitle,
          tooltip: labelMeta.tooltip,
        }),
      );
    }
  }

  const frozenActiveLanes = Object.freeze(activeLanes);
  const activeCards = Object.freeze(activeCardDrafts);
  const flatActive = Object.freeze(flatActiveItems);

  // --- 3. 历史区按根会话分组为可折叠泳道（折叠前派生全量历史最早时间戳与嵌套子运行计数） ---
  let earliestHistoryUpdatedAt: string | null = null;
  let earliestHistoryMs = Number.POSITIVE_INFINITY;
  let totalHistoryNestedRunCount = 0;
  const trackEarliestIso = (iso: string | null | undefined): void => {
    if (!iso) return;
    const ms = parseTimestampMs(iso);
    if (!Number.isFinite(ms)) return;
    if (ms < earliestHistoryMs || (ms === earliestHistoryMs && (earliestHistoryUpdatedAt === null || iso < earliestHistoryUpdatedAt))) {
      earliestHistoryMs = ms;
      earliestHistoryUpdatedAt = iso;
    }
  };
  const historyByKey = new Map<
    string,
    { conversationId: string | null; entries: ConversationLaneEntry[] }
  >();
  for (const entry of allHistoryEntries) {
    trackEarliestIso(entryUpdatedAt(entry));
    if (entry.kind === 'case_group') {
      totalHistoryNestedRunCount += entry.historicalRuns.length;
      for (const r of entry.historicalRuns) {
        trackEarliestIso(r.updatedAt);
      }
      for (const r of entry.activeRuns) {
        trackEarliestIso(r.updatedAt);
      }
    }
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

  const historyLanes: HistoryConversationLane[] = [];
  const flatVisibleHistory: BoardLaneItem[] = [];
  let visibleHistoryEntryCount = 0;

  for (const group of historyGroupDrafts) {
    const defaultMode: HistoryLaneMode = state.showAllHistory ? 'all' : 'recent';

    const override = readLaneOverride(state.historyLaneOverrides, group.domKey);
    let mode: HistoryLaneMode = override ?? defaultMode;

    const pinnedIndices: number[] = [];
    group.allEntries.forEach((entry, idx) => {
      if (entryHasSelected(entry, pinnedCaseIds, pinnedRunIds)) {
        pinnedIndices.push(idx);
      }
    });
    const hasSelected = pinnedIndices.length > 0;

    // 选中项或钻取源锚点（含嵌套历史子 Run）所在历史泳道自动展开并保活对应条目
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
      const extraPinned = pinnedIndices
        .filter((idx) => idx >= HISTORY_RECENT_WINDOW)
        .map((idx) => group.allEntries[idx]!);
      visibleEntries = extraPinned.length > 0 ? [...recent, ...extraPinned] : recent;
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
    activeLanes: frozenActiveLanes,
    activeCards,
    historyLanes: Object.freeze(historyLanes),
    totalHistoryCount: allHistoryEntries.length,
    hiddenHistoryCount: Math.max(0, allHistoryEntries.length - visibleHistoryEntryCount),
    earliestHistoryUpdatedAt,
    totalHistoryNestedRunCount,
  });
}
