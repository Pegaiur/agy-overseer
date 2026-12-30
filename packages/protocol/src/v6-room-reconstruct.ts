// packages/protocol/src/v6-room-reconstruct.ts — V6 持久化冻结名册还原、动态 canAsk 重解析与盲审借入席拦截（零 node:*、零 DOM）

import {
  MEMBER_ROLES,
  PEER_MODES,
  PROTOCOL_VERSION,
  SALON_END_MODES,
  START_MODES,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type MemberRole,
  type PeerMode,
  type SalonEndMode,
  type StartMode,
} from './case-plan-types.ts';
import type { CaseTemplate, RunAccess } from './domain.ts';
import { ContractError, ERROR_CODES } from './errors.ts';
import {
  canonicalIntent,
  resolveEphemeralTriState,
  type WorkspaceDispatchMode,
} from './intent.ts';
import {
  isCanAskSpec,
  isV6SeatKind,
  parseV6RoomConfig,
  type CanAskSpec,
  type V6SeatKind,
} from './v6-types.ts';

export interface ReconstructV6RoomPlanInput {
  readonly template: CaseTemplate;
  readonly brief: string;
  readonly title?: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly members: readonly Readonly<Record<string, unknown>>[];
}

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 按原始 canAskSpec 与最终存续名册重解析单席的 canAsk 白名单：
 * - 'default'：round_robin（salon）默认可问其余全部存续席位，其余策略默认空集；
 * - true：其余全部存续席位；false：空集；
 * - string[]：按忽略大小写匹配最终存续名册，过滤已移除成员与自身并去重。
 */
export function resolveCanAskForSeat(params: {
  readonly selfId: string;
  readonly canAskSpec: CanAskSpec;
  readonly survivingMemberIds: readonly string[];
  readonly template: CaseTemplate;
}): readonly string[] {
  const { selfId, canAskSpec, survivingMemberIds, template } = params;
  const selfLower = selfId.toLowerCase();
  const others = survivingMemberIds.filter((id) => id.toLowerCase() !== selfLower);

  if (canAskSpec === 'default') {
    return template === 'salon' ? Object.freeze(others) : Object.freeze([]);
  }
  if (typeof canAskSpec === 'boolean') {
    return canAskSpec ? Object.freeze(others) : Object.freeze([]);
  }
  const idLookup = new Map<string, string>();
  for (const id of survivingMemberIds) {
    idLookup.set(id.toLowerCase(), id);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of canAskSpec) {
    if (typeof raw !== 'string') continue;
    const lower = raw.trim().toLowerCase();
    if (!lower || lower === selfLower) continue;
    const canonical = idLookup.get(lower);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return Object.freeze(out);
}

/** 批量按最终名册重解析全部存续席位的 canAsk（保持各席原始 canAskSpec 不变）。 */
export function resolveDynamicCanAskForRoster<
  T extends { readonly id: string; readonly canAskSpec?: CanAskSpec; readonly canAsk?: readonly string[] },
>(
  roster: readonly T[],
  template: CaseTemplate,
): readonly (T & { readonly canAskSpec: CanAskSpec; readonly canAsk: readonly string[] })[] {
  const survivingIds = roster.map((m) => m.id);
  return Object.freeze(
    roster.map((m) => {
      const spec: CanAskSpec = isCanAskSpec(m.canAskSpec)
        ? m.canAskSpec
        : Array.isArray(m.canAsk)
          ? [...m.canAsk]
          : 'default';
      const canAsk = resolveCanAskForSeat({
        selfId: m.id,
        canAskSpec: spec,
        survivingMemberIds: survivingIds,
        template,
      });
      return { ...m, canAskSpec: spec, canAsk };
    }),
  );
}

/**
 * 内部持久化 V6 冻结名册还原助手：
 * 直接消费持久化 members_json 中的 seatKind / slotIndex / workerInstanceId / canAskSpec / borrowedAtSegment，
 * 绝不送回公开输入白名单 compileCasePlan 校验，从而既不扩大公开入参白名单又完整保留 V6 运行期元数据。
 */
export function reconstructPlanFromV6Room(input: ReconstructV6RoomPlanInput): CompiledCasePlan {
  const v6Room = parseV6RoomConfig(input.config['v6']);
  if (!v6Room) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      '目标 Case 不是 V6 协作房间（历史 V5 存量行仅支持只读、close 与 release）。',
      { reason: 'legacy_v5_case_readonly' },
    );
  }

  const template = input.template;
  const brief = (input.brief ?? '').trim();
  const title =
    typeof input.title === 'string' && input.title.trim().length > 0
      ? input.title.trim()
      : brief.slice(0, 80);

  const rawPeerMode = input.config['peerMode'];
  const peerMode: PeerMode = PEER_MODES.includes(rawPeerMode as PeerMode)
    ? (rawPeerMode as PeerMode)
    : 'inline';
  const rawStartMode = input.config['startMode'];
  const startMode: StartMode = START_MODES.includes(rawStartMode as StartMode)
    ? (rawStartMode as StartMode)
    : template === 'review_loop'
      ? 'sequential'
      : v6Room.blind
        ? 'blind_parallel'
        : 'sequential';
  const independentReview =
    template === 'review_loop'
      ? true
      : typeof input.config['independentReview'] === 'boolean'
        ? input.config['independentReview']
        : v6Room.blind;
  const maxRuns =
    typeof input.config['maxRuns'] === 'number' && Number.isInteger(input.config['maxRuns']) && input.config['maxRuns'] >= 1
      ? input.config['maxRuns']
      : 12;
  const maxReworks =
    typeof input.config['maxReworks'] === 'number' && Number.isInteger(input.config['maxReworks']) && input.config['maxReworks'] >= 0
      ? input.config['maxReworks']
      : 0;
  const rawSalonEnd = input.config['salonEnd'];
  const salonEnd: SalonEndMode | undefined =
    template === 'salon'
      ? SALON_END_MODES.includes(rawSalonEnd as SalonEndMode)
        ? (rawSalonEnd as SalonEndMode)
        : 'unanimous'
      : undefined;
  const rawMaxRounds = input.config['maxRounds'];
  const maxRounds: number | null | undefined =
    template === 'salon'
      ? typeof rawMaxRounds === 'number' && Number.isInteger(rawMaxRounds) && rawMaxRounds >= 1
        ? rawMaxRounds
        : null
      : undefined;

  const rawMembers = Array.isArray(input.members) ? input.members : [];
  const prelimIds = rawMembers.map((m, idx) => nonEmptyStr(m['id']) ?? `m${idx + 1}`);

  const members: CompiledCaseMember[] = rawMembers.map((m, idx) => {
    const id = prelimIds[idx]!;
    const rawRole = m['role'];
    const role: MemberRole = MEMBER_ROLES.includes(rawRole as MemberRole)
      ? (rawRole as MemberRole)
      : template === 'review_loop'
        ? idx === 0
          ? 'author'
          : 'reviewer'
        : template === 'salon'
          ? 'peer'
          : 'advisor';
    const seatKind: V6SeatKind = isV6SeatKind(m['seatKind']) ? m['seatKind'] : 'inline';
    const slotIndex =
      typeof m['slotIndex'] === 'number' && Number.isSafeInteger(m['slotIndex']) && m['slotIndex'] >= 1
        ? m['slotIndex']
        : seatKind === 'inline'
          ? idx + 1
          : undefined;
    const workerInstanceId = nonEmptyStr(m['workerInstanceId']);
    const adapter = nonEmptyStr(m['adapter']) ?? 'agy-acp';
    const profile = nonEmptyStr(m['profile']) ?? nonEmptyStr(m['workerId']) ?? adapter;
    const workerId = nonEmptyStr(m['workerId']) ?? profile;
    const purpose =
      nonEmptyStr(m['purpose']) ??
      (role === 'author' ? 'implement' : role === 'reviewer' ? 'review' : 'consult');
    const access: RunAccess =
      m['access'] === 'write' && seatKind !== 'borrowed' ? 'write' : 'read';
    const canAskSpec: CanAskSpec = isCanAskSpec(m['canAskSpec'])
      ? m['canAskSpec']
      : Array.isArray(m['canAsk'])
        ? m['canAsk'].filter((x): x is string => typeof x === 'string')
        : 'default';
    const canAsk = Array.isArray(m['canAsk'])
      ? Object.freeze(
          m['canAsk'].filter(
            (x): x is string => typeof x === 'string' && x !== id && prelimIds.includes(x),
          ),
        )
      : resolveCanAskForSeat({
          selfId: id,
          canAskSpec,
          survivingMemberIds: prelimIds,
          template,
        });
    const ephemeralTriState =
      seatKind === 'borrowed'
        ? 'persistent'
        : resolveEphemeralTriState({
            ephemeral: typeof m['ephemeral'] === 'boolean' ? m['ephemeral'] : undefined,
            ephemeralTriState:
              m['ephemeralTriState'] === 'ephemeral' ||
              m['ephemeralTriState'] === 'persistent' ||
              m['ephemeralTriState'] === 'unspecified'
                ? m['ephemeralTriState']
                : undefined,
          });
    const alias = nonEmptyStr(m['alias']);
    const model = nonEmptyStr(m['model']);
    const thoughtLevel = nonEmptyStr(m['thoughtLevel']);
    const mode =
      m['mode'] === null
        ? null
        : typeof m['mode'] === 'string' && m['mode'].trim().length > 0
          ? m['mode']
          : undefined;
    const threadId = nonEmptyStr(m['threadId']);
    const resumeSessionId = nonEmptyStr(m['resumeSessionId']);
    const sessionId = nonEmptyStr(m['sessionId']);
    const sessionKey = nonEmptyStr(m['sessionKey']);
    const memoryKey = nonEmptyStr(m['memoryKey']);
    const hermesHome = nonEmptyStr(m['hermesHome']);

    return {
      id,
      ...(alias ? { alias } : {}),
      role,
      profile,
      workerId,
      adapter,
      purpose,
      access,
      inlinePeer: seatKind === 'borrowed' ? false : m['inlinePeer'] === true,
      canAsk,
      ephemeralTriState,
      seatKind,
      ...(slotIndex !== undefined ? { slotIndex } : {}),
      ...(workerInstanceId ? { workerInstanceId } : {}),
      canAskSpec,
      ...(model ? { model } : {}),
      ...(thoughtLevel ? { thoughtLevel } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(threadId ? { threadId } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(typeof m['keepSessionDir'] === 'boolean' ? { keepSessionDir: m['keepSessionDir'] } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(memoryKey ? { memoryKey } : {}),
      ...(m['memoryScope'] === null || typeof m['memoryScope'] === 'string'
        ? { memoryScope: m['memoryScope'] as string | null }
        : {}),
      ...(hermesHome ? { hermesHome } : {}),
    };
  });

  const memberIds = Object.freeze(members.map((m) => m.id));
  const producers: string[] = [];
  const reviewers: string[] = [];
  const advisors: string[] = [];
  let participants: string[] = [...memberIds];

  if (template === 'review_loop') {
    for (const m of members) {
      if (m.role === 'author' && m.access === 'write') producers.push(m.id);
      else if (m.role === 'reviewer' && m.access === 'read') reviewers.push(m.id);
      else if (m.role === 'advisor' && m.access === 'read') advisors.push(m.id);
    }
    if (reviewers.length > 0) {
      assertNoBorrowedPersistentInBlindBatch({ members }, reviewers);
    }
    participants = [...producers, ...reviewers];
  } else if (template === 'salon') {
    const nonAdvisors: string[] = [];
    for (const m of members) {
      if (m.role === 'advisor' && m.access === 'read') advisors.push(m.id);
      else nonAdvisors.push(m.id);
    }
    participants = nonAdvisors.length > 0 ? nonAdvisors : [...memberIds];
  } else if (template === 'consult') {
    for (const m of members) advisors.push(m.id);
  } else if (template === 'single' && members[0]?.access === 'write') {
    producers.push(members[0].id);
  }

  const rawWsMode = input.config['workspaceMode'];
  const workspaceMode: WorkspaceDispatchMode =
    rawWsMode === 'worktree' || rawWsMode === 'reuse' ? rawWsMode : 'direct';
  const topThreadId = nonEmptyStr(input.config['threadId']);
  const topEphemeral = resolveEphemeralTriState({
    ephemeral: typeof input.config['ephemeral'] === 'boolean' ? input.config['ephemeral'] : undefined,
  });

  return {
    protocolVersion: PROTOCOL_VERSION,
    template,
    brief,
    title,
    members: Object.freeze(members),
    memberIds,
    maxRuns,
    maxReworks,
    startMode,
    independentReview,
    peerMode,
    ...(salonEnd !== undefined ? { salonEnd } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    codexDefaultEphemeral: input.config['codexDefaultEphemeral'] === true,
    ephemeralTriState: topEphemeral,
    ...(topThreadId ? { threadId: topThreadId } : {}),
    workspaceMode,
    producers: Object.freeze(producers),
    reviewers: Object.freeze(reviewers),
    advisors: Object.freeze(advisors),
    participants: Object.freeze(participants),
    ...(producers.length > 0 ? { leadMemberId: producers[0] } : {}),
    legacyPauseAfterRework: false,
    diagnostics: Object.freeze([]),
    canonicalIntent: canonicalIntent({
      action: 'v6_room_reconstructed',
      template,
      policy: v6Room.policy,
      rosterRevision: v6Room.rosterRevision,
      memberIds: [...memberIds],
    }),
  };
}

/** 校验最终目标集合不含任何借入持久 Worker（防动态加席/调席/自动评审绕过盲审隔离）。 */
export function assertNoBorrowedPersistentInBlindBatch(
  planOrRoster: {
    readonly members: readonly Readonly<{ readonly id?: unknown; readonly seatKind?: unknown }>[];
  },
  targetMembers: readonly string[],
): void {
  const memberById = new Map<string, Readonly<{ readonly id?: unknown; readonly seatKind?: unknown }>>();
  for (const m of planOrRoster.members) {
    if (typeof m.id === 'string' && m.id.length > 0) {
      memberById.set(m.id, m);
    }
  }
  const borrowed = targetMembers.filter((id) => memberById.get(id)?.seatKind === 'borrowed');
  if (borrowed.length > 0) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      `借入持久 Worker 席位 [${borrowed.join(', ')}] 不支持进入正式盲审批次；请移出目标或改用内联盲审席。`,
      {
        reason: 'persistent_worker_blind_unsupported',
        details: { memberIds: borrowed },
      },
    );
  }
}
