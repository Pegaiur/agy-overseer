// packages/ui/src/salon-visuals.ts — Salon 席位共识矩阵纯逻辑（对齐 protocol/salon-decisions 与 case-plan-members；零 DOM、零 React、闭案不回潮盲写提示）

import {
  isMessageClearingControlPost,
  reconstructSalonRoundVotes,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardEmbeddedCaseRun,
  type SalonRoundReplyRecord,
} from '@ovsr/protocol/ui';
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

/**
 * 推导 salon 席位共识矩阵（单一真相源对齐 protocol/salon-decisions#reconstructSalonRoundVotes）：
 * - 参与席按 case-plan-members 规则排除 role==='advisor' && access==='read'（全员顾问则全转参与席）；
 * - 公开轮次按 payload.stage==='salon_turn' 的 payload.round 跨 segment 聚合，绝不以 segment 当轮次；
 * - 当 Case 已 closed 或 blockingBlind.state === null 且无活跃 salon_blind 运行时，绝不从历史未广播集合回潮推导活跃盲写提示；
 * - 所有席位直出真实状态。
 */
export function deriveSalonConsensusMatrix(
  compact: Pick<BoardCompactCaseProjection, 'template' | 'segment' | 'blindReviewPending' | 'blockingBlind'> & {
    readonly state?: string;
  },
  full: Pick<BoardCaseDetailProjection, 'config' | 'members' | 'posts' | 'runs'> & {
    readonly currentQ?: number;
  },
): SalonConsensusMatrixVisual | null {
  if (compact.template !== 'salon') return null;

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

  // 对齐 case-plan-members 区分参与席与顾问席（不计票）
  const nonAdvisors: string[] = [];
  for (const seat of seats) {
    if (!(seat.role === 'advisor' && seat.access === 'read')) {
      nonAdvisors.push(seat.memberId);
    }
  }
  const participants = nonAdvisors.length > 0 ? nonAdvisors : seats.map((s) => s.memberId);
  const participantSet = new Set(participants);

  const publishedSolicitIds = new Set<number>();
  for (const post of full.posts) {
    if (
      (post.kind === 'broadcast' || post.kind === 'gather') &&
      post.payload['kind'] !== 'ask_gather' &&
      typeof post.refPostId === 'number'
    ) {
      publishedSolicitIds.add(post.refPostId);
    }
  }

  // 1. 计算真实公开轮次（salon_blind 帖不计入公开共识）
  let hasPublicSalonTurnPost = false;
  let maxPublicRound = 0;

  for (const post of full.posts) {
    if (post.payload['stage'] !== 'salon_turn' || post.payload['via'] === 'ask_reply') continue;
    if (post.kind !== 'reply' && post.kind !== 'note' && post.kind !== 'question') continue;
    hasPublicSalonTurnPost = true;
    const round = readPositiveRound(post.payload['round']) ?? 1;
    if (round > maxPublicRound) maxPublicRound = round;
  }

  const isClosed = compact.state === 'closed';
  const currentQ =
    typeof full.currentQ === 'number' && Number.isSafeInteger(full.currentQ) && full.currentQ > 0
      ? full.currentQ
      : null;
  const blockingSolicitId = compact.blockingBlind.solicitPostId ?? null;
  const hasActiveSalonBlindRun =
    !isClosed &&
    full.runs.some(
      (r) => ACTIVE_RUN_STATUSES.has(r.status) && readRunTurnContextObj(r)?.['stage'] === 'salon_blind',
    );
  const isActiveBlockingBlind =
    !isClosed &&
    (compact.blockingBlind.blocked === true ||
      compact.blockingBlind.state === 'in_flight' ||
      compact.blockingBlind.state === 'ready_to_publish');
  const isCurrentFailedBlindSolicit =
    !isClosed &&
    compact.blockingBlind.state === 'failed_incomplete' &&
    blockingSolicitId !== null &&
    currentQ === blockingSolicitId &&
    !publishedSolicitIds.has(blockingSolicitId);

  const activeBlindSolicitId = isActiveBlockingBlind
    ? (blockingSolicitId ?? currentQ)
    : isCurrentFailedBlindSolicit
      ? blockingSolicitId
      : null;
  const activeBlindSolicitPost =
    activeBlindSolicitId !== null
      ? full.posts.find((p) => p.id === activeBlindSolicitId)
      : undefined;
  const isActiveMidSessionSalonBlind =
    !isClosed &&
    (hasActiveSalonBlindRun ||
      (activeBlindSolicitId !== null &&
        !publishedSolicitIds.has(activeBlindSolicitId) &&
        activeBlindSolicitPost?.payload['stage'] === 'salon_blind'));

  const phase: SalonPhase =
    isClosed
      ? 'salon_turn'
      : (!hasPublicSalonTurnPost &&
            (isActiveBlockingBlind || isCurrentFailedBlindSolicit || hasActiveSalonBlindRun)) ||
          isActiveMidSessionSalonBlind
        ? 'salon_blind'
        : 'salon_turn';
  const currentRound = phase === 'salon_blind' ? 0 : maxPublicRound > 0 ? maxPublicRound : isClosed ? 0 : 1;
  const roundLabel =
    phase === 'salon_blind'
      ? hasPublicSalonTurnPost
        ? '中段盲写（未公开）'
        : '盲写首轮'
      : isClosed && maxPublicRound === 0
        ? '已结案（无公开轮）'
        : `公开第 ${currentRound} 轮`;

  // 2. 提取公开 salon_turn 回复历史并复用 protocol#reconstructSalonRoundVotes（绝不把 salon_blind 计入共识票；public/brief 新裁决构成清票屏障）
  const history: SalonRoundReplyRecord[] = [];
  const currentRoundSpokenBySeat = new Set<string>();
  const publicSpeechCountBySeat = new Map<string, number>();

  for (const post of full.posts) {
    if (post.kind === 'control') {
      const planObj = asRecordObj(post.payload['plan']);
      const normalizedPayload =
        post.payload['messageScope'] === undefined && planObj?.['messageScope'] !== undefined
          ? { ...post.payload, messageScope: planObj['messageScope'] }
          : post.payload;
      if (isMessageClearingControlPost({ kind: post.kind, payload: normalizedPayload })) {
        history.push({
          postId: post.id,
          segment: post.segment,
          memberId: '',
          stage: 'salon_turn',
          round: 0,
          explicitComplete: false,
          voteBarrier: true,
        });
      }
      continue;
    }
    const fromMember = post.fromMember;
    if (
      fromMember &&
      !NON_SPEECH_POST_KINDS.has(post.kind) &&
      post.payload['stage'] !== 'salon_blind'
    ) {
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
      postId: post.id,
      segment: post.segment,
      memberId: fromMember,
      stage: 'salon_turn',
      round,
      explicitComplete,
    });
  }

  const votedSeatSet = new Set<string>();
  if (phase === 'salon_turn' && currentRound > 0) {
    if (mode === 'unanimous') {
      for (const id of reconstructSalonRoundVotes(participants, currentRound, history)) {
        votedSeatSet.add(id);
      }
    } else {
      let latestBarrierSeg: number | null = null;
      for (const item of history) {
        if (item.voteBarrier === true && typeof item.segment === 'number' && item.segment > 0) {
          latestBarrierSeg = latestBarrierSeg === null ? item.segment : Math.max(latestBarrierSeg, item.segment);
        }
      }
      for (const item of history) {
        if (item.voteBarrier === true) {
          votedSeatSet.clear();
          continue;
        }
        if (latestBarrierSeg !== null && typeof item.segment === 'number' && item.segment < latestBarrierSeg) {
          continue;
        }
        if (item.round === currentRound && item.explicitComplete && participantSet.has(item.memberId)) {
          votedSeatSet.add(item.memberId);
        }
      }
    }
  }

  const rows: SalonSeatMatrixRow[] = seats.map((seat) => {
    const isParticipant = participantSet.has(seat.memberId);
    const seatRuns = full.runs.filter((r) => r.memberId === seat.memberId);
    const latestRun: BoardEmbeddedCaseRun | null = pickLatestRun(seatRuns);
    const hasSpokenInCurrentRound = currentRoundSpokenBySeat.has(seat.memberId);
    const publicPostCount = publicSpeechCountBySeat.get(seat.memberId) ?? 0;

    let status: SalonSeatRoundStatus;
    let statusLabel: string;
    let statusTone: SalonVisualTone;
    let consented = false;

    if (latestRun && ACTIVE_RUN_STATUSES.has(latestRun.status)) {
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
