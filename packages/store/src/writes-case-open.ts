// packages/store/src/writes-case-open.ts — V6 协作房间单事务 open 与席位构建原语

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  MAX_CASE_RUNS,
  MEMBER_ROLES,
  assertNoBorrowedPersistentInBlindBatch,
  canonicalIntent,
  compileInitialTurnSpec,
  mapV6PolicyToTemplate,
  reconstructPlanFromV6Room,
  resolveDynamicCanAskForRoster,
  resolveEphemeralTriState,
  serializeSourcesForCanonicalIntent,
  type CanAskSpec,
  type CaseTemplate,
  type MemberRole,
  type NormalizedCaseSourceInput,
  type PeerMode,
  type ProtocolTurnContext,
  type ResolvedCaseSourceEntry,
  type RunAccess,
  type SalonEndMode,
  type V6RoomConfig,
  type V6RoomPolicy,
  type V6SeatSpec,
  type WorkspaceKind,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { foldFrozenCwdKey } from '@ovsr/platform';
import {
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import {
  checkSessionAndMemoryConflicts,
  normalizeMemoryResourceKey,
  normalizeSessionResourceKey,
} from './session-keys.ts';
import { acquireWorkspaceWriteLock, assertWriteLockAvailable } from './workspace-locks.ts';
import { ensureWorkspaceRow, insertRunRow } from './writes-primitives.ts';
import {
  acquireWorkerLeaseInTx,
  buildWorkerExecutionJson,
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
  readonly mode?: string;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
}

export interface OpenV6RoomInput {
  readonly requestId: string;
  readonly instanceId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly frozenCwd: string;
  readonly workspace: WorkspaceProbeResult;
  readonly workspaceKind?: WorkspaceKind;
  readonly baseCommit?: string | null;
  readonly workspaceLifecycleExtra?: Readonly<Record<string, unknown>>;
  readonly caseId?: string;
  readonly title?: string;
  readonly brief: string;
  readonly policy?: V6RoomPolicy | null;
  readonly blind?: boolean;
  readonly end?: SalonEndMode;
  readonly maxRounds?: number | null;
  readonly maxReworks?: number;
  readonly maxRuns?: number;
  readonly peerMode?: PeerMode;
  readonly members: readonly V6RoomMemberInput[];
  readonly runIdsByMember?: Readonly<Record<string, string>>;
  readonly memoryKeysByMember?: Readonly<Record<string, string | null>>;
  readonly effectiveEphemeralByMember?: Readonly<Record<string, boolean>>;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly resolvedSources?: readonly ResolvedCaseSourceEntry[];
  readonly codexDefaultEphemeral?: boolean;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly now?: string;
}

export interface OpenV6RoomResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly policy: V6RoomPolicy | null;
  readonly revision: number;
  readonly rosterRevision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly runIds: readonly string[];
  readonly solicitPostId: number | null;
  readonly replayed: boolean;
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
    ...(m.mode ? { mode: m.mode } : {}),
    ...(typeof m.ephemeral === 'boolean'
      ? { ephemeralTriState: resolveEphemeralTriState({ ephemeral: m.ephemeral }) }
      : {}),
    ...(threadId ? { threadId } : {}),
    ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
    ...(m.memoryKey ? { memoryKey: m.memoryKey } : {}),
    ...(m.memoryScope !== undefined ? { memoryScope: m.memoryScope } : {}),
    ...(m.hermesHome ? { hermesHome: m.hermesHome } : {}),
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
    snapshotsOut[seatId] = {
      ...(leased.executionSnapshot ?? {}),
      ...(raw.executionSnapshot ?? {}),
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
      ...(raw.mode ?? leased.mode ? { mode: raw.mode ?? leased.mode } : {}),
      ...(raw.threadId ?? leased.threadId ? { threadId: raw.threadId ?? leased.threadId } : {}),
      ...(raw.sessionKey ?? leased.sessionKey
        ? { sessionKey: raw.sessionKey ?? leased.sessionKey }
        : {}),
      ...(raw.memoryKey ?? leased.memoryKey
        ? { memoryKey: raw.memoryKey ?? leased.memoryKey }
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
    ...(raw.mode ? { mode: raw.mode } : {}),
    ...(raw.threadId ? { threadId: raw.threadId.trim() } : {}),
    ...(raw.sessionKey ? { sessionKey: raw.sessionKey } : {}),
    ...(raw.memoryKey ? { memoryKey: raw.memoryKey } : {}),
    ...(raw.memoryScope !== undefined ? { memoryScope: raw.memoryScope } : {}),
    ...(raw.hermesHome ? { hermesHome: raw.hermesHome } : {}),
  };
}

/** 单事务创建 V6 协作房间（单调 slotIndex、借入持久 Worker 0..1 租约、初始 rosterRevision=1 并冻结至 Run input_json）。 */
export function openV6RoomTx(
  db: SqliteDatabaseLike,
  input: OpenV6RoomInput,
): OpenV6RoomResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const instanceId = requireNonEmptyString(input.instanceId, 'instanceId');
  const projectId = requireNonEmptyString(input.projectId, 'projectId');
  const projectRoot = requireNonEmptyString(input.projectRoot, 'projectRoot');
  const foldedCwd = foldFrozenCwdKey(requireNonEmptyString(input.frozenCwd, 'frozenCwd'));
  const now = input.now ?? new Date().toISOString();

  const policy: V6RoomPolicy | null = input.policy ?? null;
  const template = mapV6PolicyToTemplate(policy);
  const blind =
    policy === 'verify_loop'
      ? true
      : policy === 'round_robin'
        ? input.blind !== false
        : input.blind === true;
  const maxRuns = input.maxRuns ?? (policy === null ? 8 : 12);
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_CASE_RUNS) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `maxRuns 必须为 1–${MAX_CASE_RUNS} 之间的整数。`, {
      reason: 'invalid_max_runs',
    });
  }
  const maxReworks = input.maxReworks ?? 0;
  if (!Number.isInteger(maxReworks) || maxReworks < 0 || maxReworks > 16) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxReworks 必须为 0–16 之间的整数。', {
      reason: 'invalid_max_reworks',
    });
  }
  const peerMode: PeerMode = input.peerMode ?? 'inline';
  const brief = requireNonEmptyString(input.brief, 'brief');
  const title =
    typeof input.title === 'string' && input.title.trim().length > 0
      ? input.title.trim()
      : brief.slice(0, 80);

  const topThreadId = typeof input.threadId === 'string' && input.threadId.trim().length > 0 ? input.threadId.trim() : undefined;
  const intentStr = canonicalIntent({
    action: 'open',
    policy,
    blind,
    brief,
    maxRuns,
    maxReworks,
    peerMode,
    workspaceKind: input.workspaceKind ?? 'direct',
    ...(input.workspace.cwdRel ? { workspaceCwdRel: input.workspace.cwdRel } : {}),
    ...(policy === 'round_robin' ? { end: input.end ?? 'unanimous' } : input.end !== undefined ? { end: input.end } : {}),
    ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
    ...(typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
    ...(topThreadId ? { threadId: topThreadId } : {}),
    ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
    ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
    ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
    ...(input.sources && input.sources.length > 0 ? { sources: serializeSourcesForCanonicalIntent(input.sources) } : {}),
    members: input.members.map((m, idx) =>
      serializeV6MemberForCanonicalIntent(m, { role: defaultRoleForRoom(template, idx) }),
    ),
  });

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as
      | { id: number; case_id: string; payload_json: string; receipt_json: string }
      | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      const storedCwd =
        typeof payload['frozenCwd'] === 'string' && payload['frozenCwd']
          ? foldFrozenCwdKey(payload['frozenCwd'])
          : '';
      if (payload['action'] === 'open' && payload['canonicalIntent'] === intentStr && storedCwd === foldedCwd) {
        const r = parseJsonObject(existing.receipt_json);
        return {
          accepted: true,
          requestId,
          caseId: String(r['caseId'] ?? existing.case_id),
          template: (r['template'] as CaseTemplate) ?? template,
          policy: (r['policy'] as V6RoomPolicy | null) ?? policy,
          revision: Number(r['revision'] ?? 1),
          rosterRevision: Number(r['rosterRevision'] ?? 1),
          segment: Number(r['segment'] ?? 1),
          waitId: String(r['waitId'] ?? `${existing.case_id}.s1`),
          runIds: Array.isArray(r['runIds']) ? (r['runIds'] as string[]) : [],
          solicitPostId: typeof r['solicitPostId'] === 'number' ? r['solicitPostId'] : null,
          replayed: true,
        };
      }
      throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但 open 意图不一致。`, {
        reason: 'idempotency_mismatch',
      });
    }

    const caseId = input.caseId ?? `case-${crypto.randomUUID()}`;
    const nextInlineSlotRef = { value: 1 };
    const explicitLowerSet = new Set<string>();
    for (const raw of input.members) {
      if (raw.id !== undefined) {
        const explicitId = normalizeSeatId(raw.id, 1);
        const lower = explicitId.toLowerCase();
        if (explicitLowerSet.has(lower)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ID 重复（忽略大小写）：${explicitId}`, {
            reason: 'duplicate_member_id',
            details: { memberId: explicitId },
          });
        }
        explicitLowerSet.add(lower);
      }
    }
    const usedLowerSet = new Set<string>(explicitLowerSet);
    let autoIdCursor = 1;
    const snapshotsOut: Record<string, Readonly<Record<string, unknown>>> = {};

    const rawSeats: V6SeatSpec[] = input.members.map((raw, idx) => {
      const seatId =
        raw.id !== undefined
          ? normalizeSeatId(raw.id, 1)
          : allocateDefaultSeatId(usedLowerSet, autoIdCursor);
      if (raw.id === undefined) {
        const lower = seatId.toLowerCase();
        usedLowerSet.add(lower);
        const mNum = /^m(\d+)$/.exec(lower);
        if (mNum) autoIdCursor = Number(mNum[1]) + 1;
      }
      return buildSeatInTx(db, {
        raw,
        seatId,
        index: idx,
        template,
        peerMode,
        roomId: caseId,
        segment: 1,
        nextInlineSlotRef,
        now,
        snapshotsOut,
      });
    });

    validateRoomRosterPolicy(template, rawSeats);
    const resolvedSeats = resolveDynamicCanAskForRoster(rawSeats, template);

    const v6Room: V6RoomConfig = {
      version: 6,
      kind: 'room',
      policy,
      blind,
      nextInlineSlot: nextInlineSlotRef.value,
      rosterRevision: 1,
      removedMemberIds: Object.freeze([]),
    };

    const startMode =
      policy === 'verify_loop' ? 'sequential' : blind ? 'blind_parallel' : 'sequential';
    const configPayload: Record<string, unknown> = {
      v6: v6Room,
      protocolVersion: 1,
      maxRuns,
      maxReworks,
      startMode,
      independentReview: policy === 'verify_loop' ? true : policy === null ? blind : false,
      peerMode,
      ...(policy === 'round_robin' ? { salonEnd: input.end ?? 'unanimous' } : {}),
      ...(policy === 'round_robin' && input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
      ...(input.codexDefaultEphemeral === true ? { codexDefaultEphemeral: true } : {}),
      ...(typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      caseCwd: input.workspace.cwd,
      caseCwdRel: input.workspace.cwdRel,
      workspaceMode: input.workspaceKind ?? 'direct',
      pendingWakes: [],
      ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
      ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
      ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
      ...(input.sources && input.sources.length > 0 ? { sources: [...input.sources] } : {}),
      ...(input.resolvedSources && input.resolvedSources.length > 0
        ? { resolvedSources: [...input.resolvedSources] }
        : {}),
      ...(Object.keys(snapshotsOut).length > 0 ? { memberExecutionSnapshots: snapshotsOut } : {}),
    };

    const plan = reconstructPlanFromV6Room({
      template,
      brief,
      title,
      config: configPayload,
      members: resolvedSeats as unknown as readonly Readonly<Record<string, unknown>>[],
    });
    const initialSpec = compileInitialTurnSpec(plan);
    if (initialSpec.blindIsolated) {
      assertNoBorrowedPersistentInBlindBatch(plan, initialSpec.targetMembers);
    }
    if (maxRuns < initialSpec.directBudget) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns=${maxRuns} 不足以启动初始 ${initialSpec.targetMembers.length} 个成员。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }

    const seatById = new Map(resolvedSeats.map((s) => [s.id, s]));
    const launchSpecs = initialSpec.targetMembers.map((id) => {
      const seat = seatById.get(id)!;
      const hasExplicitMemKey =
        input.memoryKeysByMember !== undefined &&
        Object.prototype.hasOwnProperty.call(input.memoryKeysByMember, id);
      // 凡盲审隔离批次绝不继承席位旧 memoryKey（仅接受外部按 runId 显式传入的隔离键，未提供则置 null）
      const effectiveMemKey = initialSpec.blindIsolated
        ? hasExplicitMemKey
          ? input.memoryKeysByMember![id]
          : null
        : hasExplicitMemKey
          ? input.memoryKeysByMember![id]
          : seat.memoryKey;
      const effectiveEph =
        seat.seatKind === 'borrowed' ? false : input.effectiveEphemeralByMember?.[id] === true;
      const pendingThreadId =
        !initialSpec.blindIsolated && !effectiveEph && seat.adapter === 'codex-gpt' && seat.threadId
          ? seat.threadId
          : null;
      const effectiveSessionKey = initialSpec.blindIsolated
        ? null
        : normalizeSessionResourceKey(seat.sessionKey, seat.adapter);
      return {
        seat,
        memberId: seat.id,
        adapter: seat.adapter,
        workerInstanceId: seat.workerInstanceId ?? null,
        runId: input.runIdsByMember?.[id] ?? `run-${crypto.randomUUID()}`,
        access: initialSpec.access,
        purpose: initialSpec.stagePurposeOverride ?? seat.purpose,
        sessionKey: effectiveSessionKey,
        memoryKey: normalizeMemoryResourceKey(effectiveMemKey),
        pendingThreadId,
      };
    });

    checkSessionAndMemoryConflicts(db, launchSpecs, { currentCaseId: caseId });

    const wsRow = ensureWorkspaceRow(db, {
      workspace: input.workspace,
      workspaceKind: input.workspaceKind ?? 'direct',
      baseCommit: input.baseCommit ?? null,
      lifecycleExtra: input.workspaceLifecycleExtra,
      now,
    });
    const writers = launchSpecs.filter((s) => s.access === 'write');
    if (writers.length === 1) {
      assertWriteLockAvailable(db, caseId, {
        workspaceId: wsRow.id,
        checkoutKey: input.workspace.checkoutKey,
        checkoutRoot: input.workspace.checkoutRoot,
        gitProbeAnchor: input.workspace.gitProbeAnchor,
      });
    }

    db.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 1, 1, ?, '{}', 0, 0, ?, ?, NULL)`,
    ).run(
      caseId,
      template,
      projectId,
      projectRoot,
      title,
      brief,
      input.actorSubject ?? null,
      input.conversationId ?? null,
      JSON.stringify(configPayload),
      JSON.stringify(resolvedSeats),
      maxRuns - launchSpecs.length,
      now,
      now,
    );

    const waitId = `${caseId}.s1`;
    const runIds = launchSpecs.map((s) => s.runId);
    const ctrlRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, 1, 'control', NULL, NULL, NULL, NULL, ?, ?, '{}', ?)`,
      )
      .run(
        caseId,
        requestId,
        JSON.stringify({ action: 'open', policy, blind, rosterRevision: 1, canonicalIntent: intentStr, frozenCwd: foldedCwd }),
        now,
      );
    const controlPostId = Number(ctrlRes.lastInsertRowid);

    let triggerPostId = controlPostId;
    let solicitPostId: number | null = null;
    if (initialSpec.needsSolicit) {
      const solRes = db
        .prepare(
          `INSERT INTO posts (
             case_id, segment, kind, from_member, to_members_json,
             ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
           ) VALUES (?, 1, 'question', NULL, ?, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          caseId,
          JSON.stringify(initialSpec.targetMembers),
          JSON.stringify({
            kind: 'solicit',
            stage: initialSpec.stage,
            independentReview: initialSpec.blindIsolated,
            ...(initialSpec.initialRound !== undefined ? { round: initialSpec.initialRound } : {}),
          }),
          now,
        );
      solicitPostId = Number(solRes.lastInsertRowid);
      triggerPostId = solicitPostId;
      db.prepare(`UPDATE cases SET current_q = ?, updated_at = ? WHERE id = ?`).run(solicitPostId, now, caseId);
    }

    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      template,
      policy,
      revision: 1,
      rosterRevision: 1,
      segment: 1,
      waitId,
      runIds,
      solicitPostId,
    };
    db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(JSON.stringify(receipt), controlPostId);

    const turnContext: ProtocolTurnContext = {
      stage: initialSpec.stage,
      ...(solicitPostId ? { solicitPostId } : {}),
      ...(initialSpec.initialCycle !== undefined ? { cycle: initialSpec.initialCycle } : {}),
      ...(initialSpec.initialRound !== undefined ? { round: initialSpec.initialRound } : {}),
    };

    for (const spec of launchSpecs) {
      const runInput: Record<string, unknown> = {
        brief,
        rosterRevision: 1,
        turnContext,
        ephemeralTriState: spec.seat.ephemeralTriState,
        ...(spec.seat.seatKind === 'borrowed' ? { ephemeral: false } : {}),
        ...(spec.seat.threadId ? { threadId: spec.seat.threadId } : {}),
      };
      const execJson = spec.seat.workerInstanceId
        ? buildWorkerExecutionJson(spec.seat.workerInstanceId, snapshotsOut[spec.memberId])
        : snapshotsOut[spec.memberId]
          ? JSON.stringify(snapshotsOut[spec.memberId])
          : '{}';
      insertRunRow(db, {
        id: spec.runId,
        caseId,
        segment: 1,
        triggerPostId,
        memberId: spec.memberId,
        workspaceId: wsRow.id,
        adapter: spec.adapter,
        purpose: spec.purpose,
        access: spec.access,
        instanceId,
        inputJson: JSON.stringify(runInput),
        executionJson: execJson,
        bindingJson: spec.pendingThreadId ? JSON.stringify({ pendingThreadId: spec.pendingThreadId }) : '{}',
        sessionKey: spec.sessionKey,
        memoryKey: spec.memoryKey,
        now,
      });
    }

    if (writers.length === 1) {
      acquireWorkspaceWriteLock(db, {
        workspaceId: wsRow.id,
        caseId,
        runId: writers[0]!.runId,
        now,
        workspace: input.workspace,
        skipPrecheck: true,
      });
    }

    return { ...receipt, replayed: false };
  });
}
