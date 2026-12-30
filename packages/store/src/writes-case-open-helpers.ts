// packages/store/src/writes-case-open-helpers.ts — V6 协作房间席位校验、ID 分配、意图序列化与租约构建辅助

import {
  ContractError,
  ERROR_CODES,
  MEMBER_ROLES,
  assertNoBorrowedPersistentInBlindBatch,
  resolveEphemeralTriState,
  type CanAskSpec,
  type CaseTemplate,
  type MemberRole,
  type PeerMode,
  type RunAccess,
  type V6SeatSpec,
} from '@ovsr/protocol';
import type { SqliteDatabaseLike } from './db-types.ts';
import {
  acquireWorkerLeaseInTx,
  mergeWorkerTurnExecutionSnapshot,
  type SlotCallerOverrides,
} from './writes-worker-lease.ts';

export interface V6RoomMemberInput {
  readonly id?: string;
  readonly alias?: string;
  readonly role?: MemberRole;
  readonly access?: RunAccess;
  readonly purpose?: string;
  /** 借入持久 Worker 实例 ID（wrk-<uuid>）；存在时走借入席位，否则为内联新建席。 */
  readonly borrowWorkerId?: string;
  readonly profile?: string;
  readonly adapter?: string;
  readonly inlinePeer?: boolean;
  readonly canAsk?: CanAskSpec;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly callerOverrides?: SlotCallerOverrides;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
}

export function normalizeSeatId(raw: string | undefined, fallbackIndex: number): string {
  const id = raw === undefined ? `m${fallbackIndex}` : raw;
  if (typeof id !== 'string' || id.length < 1 || id.length > 64 || /[\s\x00-\x1f\x7f]/.test(id)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 id 非法：${JSON.stringify(id)}`, {
      reason: 'invalid_member_id',
    });
  }
  return id;
}

/** 分配不与已占用/已移除/同批显式 ID 碰撞的缺省成员 ID（与物理槽位 nextInlineSlot 解耦）。 */
export function allocateDefaultSeatId(
  usedLowerSet: ReadonlySet<string>,
  startIndex = 1,
): string {
  let n = Math.max(1, startIndex);
  while (usedLowerSet.has(`m${n}`)) {
    n += 1;
  }
  return `m${n}`;
}

/** 序列化单个 V6 成员的完整执行影响字段供 canonicalIntent 使用（剥离展示字段 alias 与运行期快照）。 */
export function serializeV6MemberForCanonicalIntent(
  m: V6RoomMemberInput,
  defaults?: { readonly role?: MemberRole },
): Readonly<Record<string, unknown>> {
  const role = m.role ?? defaults?.role;
  const threadId = typeof m.threadId === 'string' && m.threadId.trim().length > 0 ? m.threadId.trim() : undefined;
  return {
    ...(m.id !== undefined ? { id: m.id } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(m.access !== undefined ? { access: m.access } : {}),
    ...(m.purpose !== undefined ? { purpose: m.purpose } : {}),
    ...(m.borrowWorkerId ? { borrowWorkerId: m.borrowWorkerId } : {}),
    ...(m.profile ? { profile: m.profile } : {}),
    ...(m.adapter ? { adapter: m.adapter } : {}),
    ...(typeof m.inlinePeer === 'boolean' ? { inlinePeer: m.inlinePeer } : {}),
    ...(m.canAsk !== undefined ? { canAsk: Array.isArray(m.canAsk) ? [...m.canAsk] : m.canAsk } : {}),
    ...(m.model ? { model: m.model } : {}),
    ...(m.thoughtLevel ? { thoughtLevel: m.thoughtLevel } : {}),
    ...(m.mode !== undefined ? { mode: m.mode } : {}),
    ...(typeof m.ephemeral === 'boolean'
      ? { ephemeralTriState: resolveEphemeralTriState({ ephemeral: m.ephemeral }) }
      : {}),
    ...(threadId ? { threadId } : {}),
    ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
    ...(m.memoryKey ? { memoryKey: m.memoryKey } : {}),
    ...(m.memoryScope !== undefined ? { memoryScope: m.memoryScope } : {}),
    ...(m.hermesHome ? { hermesHome: m.hermesHome } : {}),
    ...(m.callerOverrides !== undefined ? { callerOverrides: m.callerOverrides } : {}),
  };
}

export function defaultRoleForRoom(template: CaseTemplate, index: number): MemberRole {
  if (template === 'review_loop') return index === 0 ? 'author' : 'reviewer';
  if (template === 'salon') return 'peer';
  return 'advisor';
}

function defaultPurposeForRole(role: MemberRole): string {
  if (role === 'author') return 'implement';
  if (role === 'reviewer') return 'review';
  if (role === 'expert') return 'research';
  return 'consult';
}

export function validateRoomRosterPolicy(
  template: CaseTemplate,
  seats: readonly V6SeatSpec[],
): void {
  const minMembers = template === 'consult' ? 1 : 2;
  if (seats.length < minMembers || seats.length > 8) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `当前策略要求同时在册成员数为 ${minMembers}–8，当前为 ${seats.length}。`,
      { reason: 'invalid_member_count' },
    );
  }
  if (template === 'review_loop') {
    let producers = 0;
    let reviewers = 0;
    const reviewerIds: string[] = [];
    for (const s of seats) {
      if (s.role === 'author' && s.access === 'write') producers += 1;
      else if (s.role === 'reviewer' && s.access === 'read') {
        reviewers += 1;
        reviewerIds.push(s.id);
      } else if (s.role === 'advisor' && s.access === 'read') continue;
      else {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `verify_loop 成员 ${s.id} 角色与权限组合冲突（role=${s.role}, access=${s.access}）。`,
          { reason: 'role_conflict', details: { memberId: s.id, role: s.role, access: s.access } },
        );
      }
    }
    if (reviewerIds.length > 0) {
      assertNoBorrowedPersistentInBlindBatch({ members: seats }, reviewerIds);
    }
    if (producers < 1) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'verify_loop 至少需保留 1 名 author/write 席位。', {
        reason: 'producers_missing',
      });
    }
    if (reviewers < 1) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'verify_loop 至少需保留 1 名 reviewer/read 席位。', {
        reason: 'reviewers_missing',
      });
    }
  } else {
    for (const s of seats) {
      if (s.access === 'write') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `只读房间（template=${template}）成员 ${s.id} 禁止 access=write。`,
          { reason: 'template_read_only', details: { memberId: s.id } },
        );
      }
    }
  }
}

export function buildSeatInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly raw: V6RoomMemberInput;
    readonly seatId: string;
    readonly index: number;
    readonly template: CaseTemplate;
    readonly peerMode: PeerMode;
    readonly roomId: string;
    readonly segment: number;
    readonly nextInlineSlotRef: { value: number };
    readonly now: string;
    readonly snapshotsOut: Record<string, Readonly<Record<string, unknown>>>;
  },
): V6SeatSpec {
  const { raw, seatId, index, template, peerMode, roomId, segment, nextInlineSlotRef, now, snapshotsOut } =
    params;
  const role: MemberRole = raw.role ?? defaultRoleForRoom(template, index);
  if (!MEMBER_ROLES.includes(role)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${seatId} 角色非法：${String(role)}`, {
      reason: 'invalid_member_role',
    });
  }
  const canAskSpec: CanAskSpec = raw.canAsk !== undefined ? raw.canAsk : 'default';

  if (typeof raw.borrowWorkerId === 'string' && raw.borrowWorkerId.trim().length > 0) {
    const borrowWorkerId = raw.borrowWorkerId.trim();
    const requestedAccess: RunAccess = raw.access ?? 'read';
    if (requestedAccess === 'write') {
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `借入持久 Worker 席位 ${seatId}（${borrowWorkerId}）首波限定只读，禁止 access=write。`,
        { reason: 'borrowed_worker_readonly_only', details: { memberId: seatId, workerId: borrowWorkerId } },
      );
    }
    const leased = acquireWorkerLeaseInTx(db, {
      workerId: borrowWorkerId,
      roomId,
      seatId,
      now,
    });
    const effectiveMode = raw.mode !== undefined ? raw.mode : leased.mode;
    const mergedSnap = mergeWorkerTurnExecutionSnapshot(
      {
        ...(leased.executionSnapshot ?? {}),
        ...(raw.executionSnapshot ?? {}),
      },
      {
        model: raw.model ?? leased.model,
        thoughtLevel: raw.thoughtLevel ?? leased.thoughtLevel,
        mode: effectiveMode,
      },
    );
    snapshotsOut[seatId] = {
      ...(mergedSnap ?? {}),
      workerInstanceId: borrowWorkerId,
    };
    const purpose =
      typeof raw.purpose === 'string' && raw.purpose.trim().length > 0
        ? raw.purpose.trim()
        : role === 'advisor'
          ? 'consult'
          : leased.purpose;
    return {
      id: seatId,
      ...(raw.alias ? { alias: raw.alias.trim() } : {}),
      role,
      access: 'read',
      purpose,
      seatKind: 'borrowed',
      workerInstanceId: borrowWorkerId,
      profile: leased.profile,
      workerId: leased.profile,
      adapter: leased.adapter,
      inlinePeer: false,
      canAskSpec,
      canAsk: Object.freeze([]),
      ephemeralTriState: 'persistent',
      ephemeral: false,
      ...(raw.model ?? leased.model ? { model: raw.model ?? leased.model } : {}),
      ...(raw.thoughtLevel ?? leased.thoughtLevel
        ? { thoughtLevel: raw.thoughtLevel ?? leased.thoughtLevel }
        : {}),
      ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}),
      // 借入席仅消费本轮显式传入的 threadId，绝不把 Worker 历史初始 threadId 重新当成显式覆盖
      ...(raw.threadId && raw.threadId.trim().length > 0 ? { threadId: raw.threadId.trim() } : {}),
      ...(raw.sessionKey ?? leased.sessionKey
        ? { sessionKey: raw.sessionKey ?? leased.sessionKey }
        : {}),
      ...(raw.memoryKey && raw.memoryKey.trim().length > 0
        ? { memoryKey: raw.memoryKey.trim(), explicitMemoryKey: raw.memoryKey.trim() }
        : leased.explicitMemoryKey
          ? { memoryKey: leased.explicitMemoryKey, explicitMemoryKey: leased.explicitMemoryKey }
          : leased.memoryKey
            ? { memoryKey: leased.memoryKey }
            : {}),
      ...(raw.memoryScope !== undefined
        ? { memoryScope: raw.memoryScope }
        : leased.memoryScope !== undefined
          ? { memoryScope: leased.memoryScope }
          : {}),
      ...(raw.hermesHome ?? leased.hermesHome
        ? { hermesHome: raw.hermesHome ?? leased.hermesHome }
        : {}),
      borrowedAtSegment: segment,
    };
  }

  const profile =
    typeof raw.profile === 'string' && raw.profile.trim().length > 0
      ? raw.profile.trim()
      : typeof raw.adapter === 'string' && raw.adapter.trim().length > 0
        ? raw.adapter.trim()
        : '';
  const adapter =
    typeof raw.adapter === 'string' && raw.adapter.trim().length > 0 ? raw.adapter.trim() : profile;
  if (!profile || !adapter) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `内联成员 ${seatId} 必须提供 profile 或 adapter。`, {
      reason: 'member_profile_required',
      details: { memberId: seatId },
    });
  }
  const purpose =
    typeof raw.purpose === 'string' && raw.purpose.trim().length > 0
      ? raw.purpose.trim()
      : defaultPurposeForRole(role);
  const access: RunAccess = raw.access ?? (role === 'author' || purpose === 'implement' ? 'write' : 'read');
  const slotIndex = nextInlineSlotRef.value;
  nextInlineSlotRef.value += 1;
  const ephemeralTriState = resolveEphemeralTriState({ ephemeral: raw.ephemeral });
  if (ephemeralTriState === 'ephemeral' && typeof raw.threadId === 'string' && raw.threadId.trim()) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${seatId} 的 ephemeral=true 与 threadId 互斥。`, {
      reason: 'ephemeral_thread_conflict',
    });
  }
  if (raw.executionSnapshot) {
    snapshotsOut[seatId] = raw.executionSnapshot;
  } else if (raw.mode !== undefined) {
    snapshotsOut[seatId] = { mode: raw.mode };
  }

  return {
    id: seatId,
    ...(raw.alias ? { alias: raw.alias.trim() } : {}),
    role,
    access,
    purpose,
    seatKind: 'inline',
    slotIndex,
    profile,
    workerId: profile,
    adapter,
    inlinePeer: raw.inlinePeer ?? peerMode === 'inline',
    canAskSpec,
    canAsk: Object.freeze([]),
    ephemeralTriState,
    ...(typeof raw.ephemeral === 'boolean' ? { ephemeral: raw.ephemeral } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    ...(raw.thoughtLevel ? { thoughtLevel: raw.thoughtLevel } : {}),
    ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
    ...(raw.threadId ? { threadId: raw.threadId.trim() } : {}),
    ...(raw.sessionKey ? { sessionKey: raw.sessionKey } : {}),
    ...(raw.memoryKey && raw.memoryKey.trim().length > 0
      ? { memoryKey: raw.memoryKey.trim(), explicitMemoryKey: raw.memoryKey.trim() }
      : {}),
    ...(raw.memoryScope !== undefined ? { memoryScope: raw.memoryScope } : {}),
    ...(raw.hermesHome ? { hermesHome: raw.hermesHome } : {}),
  };
}
