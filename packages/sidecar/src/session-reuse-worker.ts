// packages/sidecar/src/session-reuse-worker.ts — V6 Worker 跨房会话历史、槽位/目录派生与 rosterRevision 连续链追溯

import { parseV6RoomConfig, parseV6WorkerConfig } from '@ovsr/protocol';
import type { RealpathResolver } from '@ovsr/platform';
import type {
  CaseDetailView,
  PostView,
  RunDetailView,
  StoreHandle,
} from '@ovsr/store';
import {
  computePersistentGeminiDir,
  computePersistentSessionKey,
  computeWorkerGeminiDir,
  computeWorkerSessionKey,
} from '@ovsr/drivers';
import {
  asRecord,
  isLegacyFullRunDeliveredPeerGuide,
  nonEmpty,
  normalizeDeliveredImageDedupKey,
} from './session-reuse-helpers.ts';
import { resolveStoredRunWorkspaceCoords } from './workspace-coords.ts';

export interface ResolvedSeatIdentity {
  readonly memberSlot: number;
  readonly workerInstanceId: string | null;
  readonly isV6Worker: boolean;
  readonly v6Keep: boolean;
  readonly isBorrowedPersistentWorker: boolean;
  readonly currentRosterRevision?: number;
}

/** 从入参、冻结席位元数据与 Case V6 配置派生权威席位身份（内联不可变 slotIndex / V6 Worker / 借入持久席）。 */
export function resolveSeatIdentityForSession(params: {
  readonly caseDetail: CaseDetailView;
  readonly memberId: string;
  readonly workerInstanceId?: string | null;
  readonly slotIndex?: number;
  readonly isBorrowedPersistentWorker?: boolean;
}): ResolvedSeatIdentity {
  const { caseDetail, memberId } = params;
  const rosterMembers = caseDetail.members;
  const memberIndex = rosterMembers.findIndex((m) => m['id'] === memberId);
  const rawMember = memberIndex >= 0 ? rosterMembers[memberIndex] : undefined;

  const v6Worker = parseV6WorkerConfig(caseDetail.config['v6']);
  const v6Room = parseV6RoomConfig(caseDetail.config['v6']);

  const rawSeatKind = rawMember?.['seatKind'];
  const rawWorkerInst = nonEmpty(rawMember?.['workerInstanceId']);
  const workerInstanceId =
    nonEmpty(params.workerInstanceId) ??
    rawWorkerInst ??
    (v6Worker ? caseDetail.caseId : null);

  const isBorrowedPersistentWorker =
    params.isBorrowedPersistentWorker === true ||
    (rawSeatKind === 'borrowed' && workerInstanceId !== null);

  const rawSlotIndex =
    typeof params.slotIndex === 'number' &&
    Number.isSafeInteger(params.slotIndex) &&
    params.slotIndex >= 1
      ? params.slotIndex
      : typeof rawMember?.['slotIndex'] === 'number' &&
          Number.isSafeInteger(rawMember['slotIndex']) &&
          (rawMember['slotIndex'] as number) >= 1
        ? (rawMember['slotIndex'] as number)
        : undefined;

  const memberSlot = rawSlotIndex ?? (memberIndex >= 0 ? memberIndex + 1 : 1);

  return {
    memberSlot,
    workerInstanceId,
    isV6Worker: v6Worker !== null,
    v6Keep: v6Worker?.keep === true,
    isBorrowedPersistentWorker,
    ...(v6Room ? { currentRosterRevision: v6Room.rosterRevision } : {}),
  };
}

/**
 * 解析本轮显式 threadId 覆盖：
 * - V6 独立 Worker 续问与借入持久 Worker 仅认本轮 runInput.threadId（或预留期显式入参），
 *   一旦已有持久历史，严禁将历史初始配置中的 threadId 重新当作显式覆盖绕过最新线程连续性校验。
 */
export function resolveExplicitThreadOverrideForSession(params: {
  readonly phase: 'reserve' | 'launch';
  readonly isV6Worker: boolean;
  readonly isBorrowedPersistentWorker: boolean;
  readonly hasPriorPersistentHistory: boolean;
  readonly explicitThreadId?: string | null;
  readonly runInput: Readonly<Record<string, unknown>>;
}): string | null {
  const fromRunInput = nonEmpty(params.runInput['threadId']);
  if (params.isV6Worker || params.isBorrowedPersistentWorker) {
    if (params.hasPriorPersistentHistory) {
      return fromRunInput ?? (params.phase === 'reserve' ? nonEmpty(params.explicitThreadId) : null);
    }
    return fromRunInput ?? nonEmpty(params.explicitThreadId);
  }
  return nonEmpty(params.explicitThreadId) ?? fromRunInput;
}

/** 计算 AGY 持久目录与资源锁键：V6 独立/借入 Worker 锚定 gemini-worker-<workerId>，内联席锚定 m<slotIndex>。 */
export function computeAgyPersistentTarget(params: {
  readonly worktreesDir?: string;
  readonly caseId: string;
  readonly workerInstanceId: string | null;
  readonly memberSlot: number;
}): { readonly sessionDir: string | null; readonly sessionKey: string } {
  if (params.workerInstanceId) {
    return {
      sessionDir: params.worktreesDir
        ? computeWorkerGeminiDir(params.worktreesDir, params.workerInstanceId)
        : null,
      sessionKey: computeWorkerSessionKey(params.workerInstanceId),
    };
  }
  return {
    sessionDir: params.worktreesDir
      ? computePersistentGeminiDir(params.worktreesDir, params.caseId, params.memberSlot)
      : null,
    sessionKey: computePersistentSessionKey(params.caseId, params.memberSlot),
  };
}

/**
 * 加载用于会话复用的运行时间线（按 createdAt ASC, runId ASC 排序）：
 * - 当 workerInstanceId 非空时，经 store.queryWorkerRunHistory(workerInstanceId) 跨 [workerId, ...participatedCaseIds] 拉取全量历史；
 * - 否则保持同房同 memberId 查询。
 */
export function loadRunHistoryForReuse(params: {
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView;
  readonly memberId: string;
  readonly workerInstanceId: string | null;
}): readonly RunDetailView[] {
  const { store, caseDetail, memberId, workerInstanceId } = params;
  if (workerInstanceId) {
    let entries: ReturnType<StoreHandle['queryWorkerRunHistory']> = [];
    try {
      entries = store.queryWorkerRunHistory(workerInstanceId);
    } catch {
      entries = [];
    }
    const details: RunDetailView[] = [];
    for (const entry of entries) {
      const detail = store.queryRunDetail(entry.runId, 'internal_gather');
      if (detail) details.push(detail);
    }
    return details.sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt.localeCompare(b.createdAt)
        : a.runId.localeCompare(b.runId),
    );
  }

  return caseDetail.runs
    .filter((r) => r.memberId === memberId)
    .map((r) => store.queryRunDetail(r.runId, 'internal_gather'))
    .filter((r): r is RunDetailView => r !== null)
    .sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt.localeCompare(b.createdAt)
        : a.runId.localeCompare(b.runId),
    );
}

/** 判断历史 Run 是否归属当前目标（跨房 Worker 按 workerInstanceId 核验，普通内联席按 memberId 核验）。 */
export function doesRunBelongToChainOwner(params: {
  readonly detail: RunDetailView;
  readonly caseId: string;
  readonly memberId: string;
  readonly workerInstanceId: string | null;
}): boolean {
  const { detail, memberId, workerInstanceId } = params;
  if (workerInstanceId) {
    if (detail.caseId === workerInstanceId) return true;
    const execWorkerId = nonEmpty(detail.execution['workerInstanceId']);
    return execWorkerId === workerInstanceId;
  }
  return detail.memberId === memberId;
}

export interface CollectDeltaChainResult {
  readonly chainRunIds: ReadonlySet<string>;
  readonly seenReplyPostIds: ReadonlySet<number>;
  readonly deliveredDirectivePostIds: ReadonlySet<number>;
  readonly deliveredSourceKeys: ReadonlySet<string>;
  readonly deliveredImagePaths: ReadonlySet<string>;
  readonly previouslyDeliveredEntryPaths?: readonly string[];
  readonly previouslyDeliveredOmittedImagePaths?: readonly string[];
  readonly hasDeliveredPeerGuide: boolean;
  /** 连续链内是否已向当前 caseId 投递过至少一次完整简报/背景（借入持久 Worker 首进新房恒为 false）。 */
  readonly hasDeliveredBriefForCurrentCase: boolean;
}

function resolveRunWorkspaceDirForImageDedup(params: {
  readonly detail: RunDetailView;
  readonly caseDetail: CaseDetailView | null | undefined;
  readonly fallbackWorkspaceDir?: string | null;
}): string | null {
  const { detail, caseDetail } = params;
  const wsLc = detail.workspace?.lifecycle ?? {};
  const expectedLocked = asRecord(detail.input['expectedLockedCheckout']);
  const explicitRunCwd = nonEmpty(detail.input['cwd']);
  if (explicitRunCwd) return explicitRunCwd;

  if (detail.workspace?.kind === 'worktree') {
    const frozenCheckoutRoot =
      nonEmpty(expectedLocked?.['checkoutRoot']) ??
      nonEmpty(wsLc['lockedPhysicalCheckoutRoot']) ??
      detail.workspace.checkoutRoot;
    if (caseDetail) {
      // 复用 workspace-coords.ts 单一权威推导：本案 caseCwdRel 优先于共享 lifecycle.worktreeCwd
      return resolveStoredRunWorkspaceCoords({
        caseDetail,
        workspace: { ...detail.workspace, checkoutRoot: frozenCheckoutRoot },
        isolateReadOnly: false,
        frozenSourceCheckoutRoot: nonEmpty(expectedLocked?.['sourceCheckoutRoot']) ?? undefined,
      }).cwd;
    }
    return (
      nonEmpty(params.fallbackWorkspaceDir) ??
      nonEmpty(wsLc['worktreeCwd']) ??
      frozenCheckoutRoot
    );
  }

  return (
    nonEmpty(caseDetail?.config['caseCwd']) ??
    nonEmpty(params.fallbackWorkspaceDir) ??
    nonEmpty(expectedLocked?.['checkoutRoot']) ??
    nonEmpty(wsLc['lockedPhysicalCheckoutRoot']) ??
    nonEmpty(detail.workspace?.checkoutRoot) ??
    nonEmpty(caseDetail?.projectRoot)
  );
}

/**
 * 沿 binding.resumedFromRunId 跨房/同房追溯连续会话链（断链即止）：
 * - 跨房时按 workerInstanceId 核验归属，按 detail.caseId === currentCaseId 精确划分当前房专属已读集与简报交付状态；
 * - V6 房间引入 rosterRevision 失效机制：仅认可同房、同 rosterRevision 且 binding.deliveredPeerGuide === true 的记录，
 *   调席递增 rosterRevision 后自动令旧白名单失效，触发下次合资格非盲回合重新投递最新白名单。
 */
export function collectWorkerAwareDeltaChain(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly memberId: string;
  readonly resumedFromRunId: string;
  readonly allReplies: readonly PostView[];
  readonly caseDetail?: CaseDetailView | null;
  readonly workerInstanceId?: string | null;
  readonly currentRosterRevision?: number;
  readonly workspaceDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly resolveReal?: RealpathResolver;
}): CollectDeltaChainResult {
  const { store, caseId, memberId, resumedFromRunId, allReplies } = params;
  const workerInstanceId = nonEmpty(params.workerInstanceId);

  let resolvedCaseDetail: CaseDetailView | null | undefined =
    params.caseDetail !== undefined ? params.caseDetail : undefined;
  const effectiveRosterRevision =
    params.currentRosterRevision ??
    parseV6RoomConfig(resolvedCaseDetail?.config['v6'])?.rosterRevision;

  const chainRunIds = new Set<string>();
  const seenReplyPostIds = new Set<number>();
  const deliveredDirectivePostIds = new Set<number>();
  const deliveredSourceKeys = new Set<string>();
  const deliveredImagePaths = new Set<string>();
  let previouslyDeliveredEntryPaths: readonly string[] | undefined;
  let previouslyDeliveredOmittedImagePaths: readonly string[] | undefined;
  let hasDeliveredPeerGuide = false;
  let hasDeliveredBriefForCurrentCase = false;

  let cursor: string | null = resumedFromRunId;
  while (cursor && !chainRunIds.has(cursor)) {
    const detail = store.queryRunDetail(cursor, 'internal_gather');
    if (
      !detail ||
      !doesRunBelongToChainOwner({ detail, caseId, memberId, workerInstanceId })
    ) {
      break;
    }
    chainRunIds.add(detail.runId);

    const isSameCase = detail.caseId === caseId;
    const b = detail.binding;

    if (isSameCase) {
      hasDeliveredBriefForCurrentCase = true;

      if (Array.isArray(b['deliveredReplyPostIds'])) {
        for (const id of b['deliveredReplyPostIds']) {
          if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
            seenReplyPostIds.add(id);
          }
        }
      }
      if (Array.isArray(b['deliveredDirectivePostIds'])) {
        for (const id of b['deliveredDirectivePostIds']) {
          if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
            deliveredDirectivePostIds.add(id);
          }
        }
      }
      const srcId = nonEmpty(b['deliveredSourceRunId']);
      if (srcId) {
        const srcMode = b['deliveredSourceMode'] === 'changes' ? 'changes' : 'default';
        deliveredSourceKeys.add(`${srcId}:${srcMode}`);
      }
      if (Array.isArray(b['deliveredSourceKeys'])) {
        for (const sk of b['deliveredSourceKeys']) {
          if (typeof sk === 'string' && sk.trim().length > 0) {
            deliveredSourceKeys.add(sk.trim());
          }
        }
      }
      // 优先消费投递期（t0）冻结的物理图片键，严禁续问时重解 Junction 导致历史身份漂移
      const rawFrozenKeys = Array.isArray(b['deliveredImageKeys'])
        ? b['deliveredImageKeys'].filter(
            (k): k is string => typeof k === 'string' && k.trim().length > 0,
          )
        : [];
      if (rawFrozenKeys.length > 0) {
        for (const key of rawFrozenKeys) {
          deliveredImagePaths.add(key.trim());
        }
      } else if (Array.isArray(b['deliveredImagePaths'])) {
        if (resolvedCaseDetail === undefined && detail.workspace?.kind === 'worktree') {
          resolvedCaseDetail = store.queryCaseDetailAllPosts(caseId, {
            viewer: 'internal_gather',
          });
        }
        const runWorkspaceDir = resolveRunWorkspaceDirForImageDedup({
          detail,
          caseDetail: resolvedCaseDetail,
          fallbackWorkspaceDir: params.workspaceDir,
        });
        for (const ip of b['deliveredImagePaths']) {
          if (typeof ip === 'string' && ip.trim().length > 0) {
            const key = normalizeDeliveredImageDedupKey(ip, {
              workspaceDir: runWorkspaceDir,
              platform: params.platform,
              resolveReal: params.resolveReal,
            });
            if (key !== null) deliveredImagePaths.add(key);
          }
        }
      }
      if (!previouslyDeliveredEntryPaths && Array.isArray(b['deliveredEntryPaths'])) {
        const entries = (b['deliveredEntryPaths'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        );
        if (entries.length > 0) {
          previouslyDeliveredEntryPaths = entries;
        }
      }
      if (!previouslyDeliveredOmittedImagePaths && Array.isArray(b['deliveredOmittedImagePaths'])) {
        const omitted = (b['deliveredOmittedImagePaths'] as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        );
        if (omitted.length > 0) {
          previouslyDeliveredOmittedImagePaths = omitted;
        }
      }

      const explicitPeerGuide = b['deliveredPeerGuide'];
      if (effectiveRosterRevision !== undefined) {
        if (
          detail.input['rosterRevision'] === effectiveRosterRevision &&
          explicitPeerGuide === true
        ) {
          hasDeliveredPeerGuide = true;
        }
      } else if (explicitPeerGuide === true) {
        hasDeliveredPeerGuide = true;
      } else if (explicitPeerGuide === undefined && !hasDeliveredPeerGuide) {
        if (resolvedCaseDetail === undefined) {
          resolvedCaseDetail = store.queryCaseDetailAllPosts(caseId, {
            viewer: 'internal_gather',
          });
        }
        if (isLegacyFullRunDeliveredPeerGuide(detail, resolvedCaseDetail)) {
          hasDeliveredPeerGuide = true;
        }
      }
    }

    cursor = nonEmpty(b['resumedFromRunId']);
  }

  // 同成员且 sourceRunId 属本连续链的自产 reply 纳入当前房已读集合
  for (const post of allReplies) {
    if (
      post.kind === 'reply' &&
      post.fromMember === memberId &&
      post.sourceRunId !== null &&
      chainRunIds.has(post.sourceRunId)
    ) {
      seenReplyPostIds.add(post.id);
    }
  }

  return {
    chainRunIds,
    seenReplyPostIds,
    deliveredDirectivePostIds,
    deliveredSourceKeys,
    deliveredImagePaths,
    ...(previouslyDeliveredEntryPaths ? { previouslyDeliveredEntryPaths } : {}),
    ...(previouslyDeliveredOmittedImagePaths ? { previouslyDeliveredOmittedImagePaths } : {}),
    hasDeliveredPeerGuide,
    hasDeliveredBriefForCurrentCase,
  };
}
