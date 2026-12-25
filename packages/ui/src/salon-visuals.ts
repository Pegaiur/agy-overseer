// packages/ui/src/salon-visuals.ts — Salon 席位共识矩阵纯逻辑（对齐 protocol/salon-decisions 与 case-plan-members；零 DOM、零 React、严守盲审零泄漏）

import {
  reconstructSalonRoundVotes,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardEmbeddedCaseRun,
  type BoardPostProjection,
  type SalonRoundReplyRecord,
} from '@ovsr/protocol/ui';
import {
  computeBlindHiddenSets,
  isPostBlindHidden,
  isRunBlindHidden,
  type UiBlindHiddenSets,
} from './blind-visibility.ts';
import {
  ACTIVE_RUN_STATUSES,
  INCOMPLETE_RUN_STATUSES,
  asRecordObj,
  dedupeStrings,
  pickLatestRun,
  readMemberStr,
  readRunTurnContextObj,
  type VisualTone,
} from './visual-helpers.ts';

export type SalonVisualTone = VisualTone;
export type SalonConsensusMode = 'unanimous' | 'explicit';
export type SalonPhase = 'salon_blind' | 'salon_turn';
export type SalonSeatRoundStatus =
  | 'consented'
  | 'spoken'
  | 'speaking'
  | 'blind_masked'
  | 'waiting'
  | 'error';

export interface SalonSeatMatrixRow {
  readonly memberId: string;
  readonly displayName: string;
  readonly role: string;
  readonly isParticipant: boolean;
  readonly status: SalonSeatRoundStatus;
  readonly statusLabel: string;
  readonly statusTone: SalonVisualTone;
  readonly consented: boolean;
  readonly blindMasked: boolean;
  readonly publicPostCount: number;
}

export interface SalonConsensusMatrixVisual {
  readonly mode: SalonConsensusMode;
  readonly modeLabel: string;
  readonly phase: SalonPhase;
  readonly currentRound: number;
  readonly roundLabel: string;
  readonly latestSegment: number;
  readonly consentedCount: number;
  readonly totalParticipants: number;
  readonly totalSeats: number;
  readonly rows: readonly SalonSeatMatrixRow[];
}

const NON_SPEECH_POST_KINDS: ReadonlySet<string> = new Set([
  'control',
  'brief',
  'solicit',
  'broadcast',
  'gather',
]);

function readPositiveRound(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  return null;
}

function parseSalonReplyActionMeta(payload: Readonly<Record<string, unknown>>): {
  readonly isAskHuman: boolean;
  readonly explicitComplete: boolean;
} {
  const parsedAction = asRecordObj(payload['parsedAction']);
  const innerAction = asRecordObj(parsedAction?.['action']) ?? asRecordObj(payload['action']);
  const actionName =
    typeof innerAction?.['action'] === 'string' && innerAction['action'].trim().length > 0
      ? innerAction['action'].trim().toLowerCase()
      : typeof payload['action'] === 'string' && payload['action'].trim().length > 0
        ? payload['action'].trim().toLowerCase()
        : null;

  const ok = parsedAction ? parsedAction['ok'] !== false : true;
  const implicit = parsedAction ? parsedAction['implicit'] === true : false;
  const isAskHuman = ok && actionName === 'ask_human';

  // 严守协议：ok === false 或 implicit === true 绝不视为显式完成；缺失 parsedAction 时仅认显式 explicitComplete === true
  let explicitComplete = false;
  if (ok && !implicit) {
    if (payload['explicitComplete'] === true) {
      explicitComplete = true;
    } else if (parsedAction !== null && actionName === 'complete') {
      explicitComplete = true;
    }
  }
  return { isAskHuman, explicitComplete };
}

/** 收集隶属于指定活跃盲审征询帖的闭环隐藏帖与 Run ID，将当前在途盲审与历史已封存失败盲卷严格隔离。 */
function collectScopedBlindIds(
  posts: readonly BoardPostProjection[],
  runs: readonly BoardEmbeddedCaseRun[],
  activeSolicitId: number,
): { readonly postIds: ReadonlySet<number>; readonly runIds: ReadonlySet<string> } {
  const postIds = new Set<number>();
  const runIds = new Set<string>();

  for (const r of runs) {
    const tc = readRunTurnContextObj(r);
    if (r.triggerPostId === activeSolicitId || tc?.['solicitPostId'] === activeSolicitId) {
      runIds.add(r.runId);
    }
  }
  for (const p of posts) {
    if (
      (p.refPostId === activeSolicitId || p.payload['solicitPostId'] === activeSolicitId) &&
      p.kind !== 'broadcast' &&
      (p.kind !== 'gather' || p.payload['kind'] === 'ask_gather')
    ) {
      postIds.add(p.id);
      if (typeof p.sourceRunId === 'string' && p.sourceRunId.length > 0) {
        runIds.add(p.sourceRunId);
      }
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const r of runs) {
      if (runIds.has(r.runId)) continue;
      const inp = asRecordObj((r as { readonly input?: unknown }).input);
      const parentRunId = typeof inp?.['parentRunId'] === 'string' ? inp['parentRunId'] : null;
      const tc = asRecordObj(inp?.['turnContext']);
      const originRunId = typeof tc?.['originRunId'] === 'string' ? tc['originRunId'] : null;
      if (
        (typeof r.triggerPostId === 'number' && postIds.has(r.triggerPostId)) ||
        (parentRunId !== null && runIds.has(parentRunId)) ||
        (originRunId !== null && runIds.has(originRunId))
      ) {
        runIds.add(r.runId);
        changed = true;
      }
    }
    for (const p of posts) {
      if (postIds.has(p.id) || p.id === activeSolicitId) continue;
      const parentRunId =
        typeof p.payload['parentRunId'] === 'string' ? p.payload['parentRunId'] : null;
      const originRunId =
        typeof p.payload['originRunId'] === 'string' ? p.payload['originRunId'] : null;
      const askPostId = typeof p.payload['askPostId'] === 'number' ? p.payload['askPostId'] : null;
      if (
        (typeof p.sourceRunId === 'string' && runIds.has(p.sourceRunId)) ||
        (p.refPostId !== null && postIds.has(p.refPostId)) ||
        (parentRunId !== null && runIds.has(parentRunId)) ||
        (originRunId !== null && runIds.has(originRunId)) ||
        (askPostId !== null && postIds.has(askPostId))
      ) {
        postIds.add(p.id);
        if (typeof p.sourceRunId === 'string' && p.sourceRunId.length > 0 && !runIds.has(p.sourceRunId)) {
          runIds.add(p.sourceRunId);
        }
        changed = true;
      }
    }
  }

  return { postIds, runIds };
}

/**
 * 推导 salon 席位共识矩阵（单一真相源对齐 protocol/salon-decisions#reconstructSalonRoundVotes）：
 * - 参与席按 case-plan-members 规则排除 role==='advisor' && access==='read'（全员顾问则全转参与席）；
 * - 公开轮次完全按 payload.stage==='salon_turn' 的 payload.round 跨 segment 聚合，绝不以 segment 当轮次；
 * - 严格保持历史失败盲卷封存不泄漏，同时仅按当前轮/当前活跃盲审态判定席位 blindMasked，避免历史失败盲卷永久遮蔽后续公开轮共识。
 */
export function deriveSalonConsensusMatrix(
  compact: Pick<BoardCompactCaseProjection, 'template' | 'segment' | 'blindReviewPending' | 'blockingBlind'>,
  full: Pick<BoardCaseDetailProjection, 'config' | 'members' | 'posts' | 'runs'> & {
    readonly currentQ?: number;
  },
  precomputedBlindSets?: UiBlindHiddenSets,
): SalonConsensusMatrixVisual | null {
  if (compact.template !== 'salon') return null;

  const blindSets =
    precomputedBlindSets ?? computeBlindHiddenSets(full.posts, full.runs, compact);

  const mode: SalonConsensusMode =
    full.config['salonEnd'] === 'explicit' ? 'explicit' : 'unanimous';
  const modeLabel = mode === 'explicit' ? '显式结案 (explicit)' : '全员一致 (unanimous)';

  let latestSegment = Number.isFinite(compact.segment) ? compact.segment : 1;
  for (const post of full.posts) {
    if (Number.isFinite(post.segment) && post.segment > latestSegment) {
      latestSegment = post.segment;
    }
  }
  for (const run of full.runs) {
    if (typeof run.segment === 'number' && Number.isFinite(run.segment) && run.segment > latestSegment) {
      latestSegment = run.segment;
    }
  }

  interface SeatIdentity {
    readonly memberId: string;
    readonly displayName: string;
    readonly role: string;
    readonly access: string;
  }

  const seats: SeatIdentity[] = [];
  const seenSeatIds = new Set<string>();
  for (let idx = 0; idx < full.members.length; idx += 1) {
    const m = full.members[idx]!;
    const memberId = readMemberStr(m, ['id']) ?? `seat-${idx + 1}`;
    if (seenSeatIds.has(memberId)) continue;
    seenSeatIds.add(memberId);
    const alias = readMemberStr(m, ['alias', 'label', 'name']);
    const role = readMemberStr(m, ['role']) ?? 'member';
    const access = readMemberStr(m, ['access']) ?? 'read';
    seats.push({
      memberId,
      displayName: alias && alias !== memberId ? `${alias} (${memberId})` : memberId,
      role,
      access,
    });
  }
  if (seats.length === 0) {
    const fallbackIds = dedupeStrings([
      ...full.runs.map((r) => r.memberId),
      ...full.posts
        .map((p) => p.fromMember)
        .filter((m): m is string => typeof m === 'string' && m !== 'host' && m !== 'system'),
    ]);
    for (const memberId of fallbackIds) {
      seats.push({ memberId, displayName: memberId, role: 'member', access: 'read' });
    }
  }

  // 对齐 case-plan-members.ts:299-305 区分参与席与顾问席（不计票）
  const nonAdvisors: string[] = [];
  for (const seat of seats) {
    if (!(seat.role === 'advisor' && seat.access === 'read')) {
      nonAdvisors.push(seat.memberId);
    }
  }
  const participants = nonAdvisors.length > 0 ? nonAdvisors : seats.map((s) => s.memberId);
  const participantSet = new Set(participants);

  // 1. 计算真实公开轮次（对齐 case-advance-helpers.ts#extractMaxSalonPublicRound 与 writes-resume-context.ts:587-596）
  let hasPublicSalonTurnPost = false;
  let maxPublicRound = 0;
  let hasSalonBlindSignal = compact.blockingBlind.blocked === true;

  for (const post of full.posts) {
    const blind = isPostBlindHidden(
      post,
      compact,
      blindSets.unpublishedSolicitIds,
      blindSets.hiddenRunIds,
      blindSets.hiddenPostIds,
    );
    if (post.payload['stage'] === 'salon_blind') {
      hasSalonBlindSignal = true;
    }
    if (blind) continue;
    if (post.payload['stage'] !== 'salon_turn' || post.payload['via'] === 'ask_reply') continue;
    if (post.kind !== 'reply' && post.kind !== 'note' && post.kind !== 'question') continue;
    hasPublicSalonTurnPost = true;
    const round = readPositiveRound(post.payload['round']) ?? 1;
    if (round > maxPublicRound) maxPublicRound = round;
  }

  // 严格对齐 writes-resume-context.ts:587-596：仅以 blocked || currentQUnpublished 判定当前未公开盲写，
  // 绝不回退激活 visibility.ts:323-328 保留的历史 failed_incomplete 旧卷
  const currentQ =
    typeof full.currentQ === 'number' && Number.isSafeInteger(full.currentQ) && full.currentQ > 0
      ? full.currentQ
      : null;
  const currentQUnpublished = currentQ !== null && blindSets.unpublishedSolicitIds.has(currentQ);
  const blindPendingUnpublished = compact.blockingBlind.blocked || currentQUnpublished;
  const activeBlindSolicitId: number | null =
    (compact.blockingBlind.blocked ? compact.blockingBlind.solicitPostId : null) ??
    (currentQUnpublished ? currentQ : null);

  const activeBlindSolicitPost =
    activeBlindSolicitId !== null
      ? full.posts.find((p) => p.id === activeBlindSolicitId)
      : undefined;
  const isActiveMidSessionSalonBlind =
    blindPendingUnpublished &&
    activeBlindSolicitId !== null &&
    activeBlindSolicitPost?.payload['stage'] === 'salon_blind';

  const phase: SalonPhase =
    (!hasPublicSalonTurnPost && (hasSalonBlindSignal || blindPendingUnpublished)) ||
    isActiveMidSessionSalonBlind
      ? 'salon_blind'
      : 'salon_turn';
  const currentRound = phase === 'salon_blind' ? 0 : Math.max(1, maxPublicRound);
  const roundLabel =
    phase === 'salon_blind'
      ? hasPublicSalonTurnPost
        ? '中段盲写（未公开）'
        : '盲写首轮'
      : `公开第 ${currentRound} 轮`;

  const activeBlindScope =
    activeBlindSolicitId !== null
      ? collectScopedBlindIds(full.posts, full.runs, activeBlindSolicitId)
      : null;

  const isPostBlindInCurrentRound = (post: BoardPostProjection): boolean => {
    if (activeBlindScope) {
      if (activeBlindScope.postIds.has(post.id)) return true;
      if (typeof post.sourceRunId === 'string' && activeBlindScope.runIds.has(post.sourceRunId)) {
        return true;
      }
      return false;
    }
    if (blindPendingUnpublished) {
      return post.segment === latestSegment;
    }
    return (
      post.payload['stage'] === 'salon_turn' &&
      readPositiveRound(post.payload['round']) === currentRound
    );
  };

  const isRunBlindInCurrentRound = (run: BoardEmbeddedCaseRun): boolean => {
    if (activeBlindScope) {
      return activeBlindScope.runIds.has(run.runId);
    }
    if (blindPendingUnpublished) {
      return run.segment === undefined || run.segment === latestSegment;
    }
    if (ACTIVE_RUN_STATUSES.has(run.status)) return true;
    const tc = readRunTurnContextObj(run);
    return (
      tc?.['stage'] === 'salon_turn' && readPositiveRound(tc['round']) === currentRound
    );
  };

  // 2. 提取非盲审可见的 salon_turn 回复历史并复用 protocol#reconstructSalonRoundVotes
  const history: SalonRoundReplyRecord[] = [];
  const currentRoundSpokenBySeat = new Set<string>();
  const publicSpeechCountBySeat = new Map<string, number>();
  const currentBlindSeatSet = new Set<string>();

  for (const post of full.posts) {
    const blind = isPostBlindHidden(
      post,
      compact,
      blindSets.unpublishedSolicitIds,
      blindSets.hiddenRunIds,
      blindSets.hiddenPostIds,
    );
    const fromMember = post.fromMember;
    if (blind) {
      // 历史封存盲帖继续严格跳过公开计数与共识投票，仅当归属当前轮/当前活跃盲审时标示席位遮罩
      if (fromMember && isPostBlindInCurrentRound(post)) {
        currentBlindSeatSet.add(fromMember);
      }
      continue;
    }
    if (fromMember && !NON_SPEECH_POST_KINDS.has(post.kind)) {
      publicSpeechCountBySeat.set(fromMember, (publicSpeechCountBySeat.get(fromMember) ?? 0) + 1);
    }
    if (
      post.kind !== 'reply' ||
      !fromMember ||
      post.payload['stage'] !== 'salon_turn' ||
      post.payload['via'] === 'ask_reply'
    ) {
      continue;
    }
    const round = readPositiveRound(post.payload['round']) ?? 1;
    if (phase === 'salon_turn' && round === currentRound) {
      currentRoundSpokenBySeat.add(fromMember);
    }
    const { isAskHuman, explicitComplete } = parseSalonReplyActionMeta(post.payload);
    // 跳过 ask_human 暂停回复，保留同轮跨 segment 恢复前已投出的显式 complete 票
    if (isAskHuman) continue;
    history.push({
      memberId: fromMember,
      stage: 'salon_turn',
      round,
      explicitComplete,
    });
  }

  const votedSeatSet = new Set<string>();
  if (phase === 'salon_turn') {
    if (mode === 'unanimous') {
      for (const id of reconstructSalonRoundVotes(participants, currentRound, history)) {
        votedSeatSet.add(id);
      }
    } else {
      for (const item of history) {
        if (item.round === currentRound && item.explicitComplete && participantSet.has(item.memberId)) {
          votedSeatSet.add(item.memberId);
        }
      }
    }
  }

  const rows: SalonSeatMatrixRow[] = seats.map((seat) => {
    const isParticipant = participantSet.has(seat.memberId);
    const seatRuns = full.runs.filter((r) => r.memberId === seat.memberId);
    const visibleOrCurrentRuns: BoardEmbeddedCaseRun[] = [];
    let hasCurrentBlindRun = false;

    for (const r of seatRuns) {
      const blindRun =
        blindSets.hiddenRunIds.has(r.runId) ||
        isRunBlindHidden(r, compact, blindSets.unpublishedSolicitIds);
      if (blindRun) {
        if (isRunBlindInCurrentRound(r)) {
          hasCurrentBlindRun = true;
          visibleOrCurrentRuns.push(r);
        }
        // 历史已封存的失败盲审 Run 不参与当前公开轮状态判定
        continue;
      }
      visibleOrCurrentRuns.push(r);
    }

    const latestRun = pickLatestRun(visibleOrCurrentRuns);
    const blindMasked = currentBlindSeatSet.has(seat.memberId) || hasCurrentBlindRun;
    const hasSpokenInCurrentRound = currentRoundSpokenBySeat.has(seat.memberId);
    const publicPostCount = publicSpeechCountBySeat.get(seat.memberId) ?? 0;

    let status: SalonSeatRoundStatus;
    let statusLabel: string;
    let statusTone: SalonVisualTone;
    let consented = false;

    if (blindMasked) {
      status = 'blind_masked';
      statusLabel = '🔒 盲审屏蔽';
      statusTone = 'amber';
    } else if (latestRun && ACTIVE_RUN_STATUSES.has(latestRun.status)) {
      status = 'speaking';
      statusLabel = '发言中';
      statusTone = 'info';
    } else if (
      latestRun &&
      INCOMPLETE_RUN_STATUSES.has(latestRun.status) &&
      (latestRun.segment === undefined || latestRun.segment === latestSegment) &&
      !hasSpokenInCurrentRound
    ) {
      status = 'error';
      statusLabel = '异常';
      statusTone = 'red';
    } else if (isParticipant && votedSeatSet.has(seat.memberId)) {
      status = 'consented';
      statusLabel = '已共识 (complete)';
      statusTone = 'green';
      consented = true;
    } else if (hasSpokenInCurrentRound) {
      status = 'spoken';
      statusLabel = '已发言';
      statusTone = 'info';
    } else {
      status = 'waiting';
      statusLabel = '待发言';
      statusTone = 'neutral';
    }

    return {
      memberId: seat.memberId,
      displayName: seat.displayName,
      role: seat.role,
      isParticipant,
      status,
      statusLabel,
      statusTone,
      consented,
      blindMasked,
      publicPostCount,
    };
  });

  const consentedCount = rows.filter((r) => r.consented).length;

  return {
    mode,
    modeLabel,
    phase,
    currentRound,
    roundLabel,
    latestSegment,
    consentedCount,
    totalParticipants: participants.length,
    totalSeats: rows.length,
    rows,
  };
}
