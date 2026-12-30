// packages/protocol/src/case-plan-members.ts — 成员归一化、canAsk 白名单与角色分区（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { CaseTemplate, RunAccess } from './domain.ts';
import { resolveEphemeralTriState } from './intent.ts';
import { isValidWorkerMode } from './workers-config-schema.ts';
import {
  ALLOWED_MEMBER_KEYS,
  MEMBER_ROLES,
  type CompiledCaseMember,
  type MemberRole,
  type PeerMode,
  type RawCaseMemberInput,
} from './case-plan-types.ts';

export function assertClosedKeys(
  obj: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `${label} 含未知字段：${key}`, {
        reason: 'unknown_field',
        details: { field: key, label },
      });
    }
  }
}

function normalizeMemberId(raw: unknown, index: number): string {
  const value = raw === undefined || raw === null ? `m${index + 1}` : raw;
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '成员 id 长度必须为 1–64 字符。', {
      reason: 'invalid_member_id',
    });
  }
  if (/[\s\x00-\x1f\x7f]/.test(value)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `成员 id 禁止空白与控制字符：${JSON.stringify(value)}`,
      { reason: 'invalid_member_id' },
    );
  }
  return value;
}

function defaultRoleForTemplate(template: CaseTemplate, index: number): MemberRole {
  if (template === 'single') return 'worker';
  if (template === 'consult') return 'advisor';
  if (template === 'review_loop') return index === 0 ? 'author' : 'reviewer';
  return 'peer';
}

function defaultPurposeForRole(role: MemberRole): string {
  if (role === 'author') return 'implement';
  if (role === 'reviewer') return 'review';
  if (role === 'expert') return 'research';
  return 'consult';
}

function normalizeOptionalAlias(raw: unknown, memberId: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${memberId} 的 alias 必须为字符串。`, {
      reason: 'invalid_member_alias',
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 32 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `成员 ${memberId} 的 alias 长度必须为 1–32 且不含控制字符。`,
      { reason: 'invalid_member_alias' },
    );
  }
  return trimmed;
}

export function normalizePermissionList(
  raw: boolean | readonly string[] | undefined,
  selfId: string,
  allMemberIds: readonly string[],
  defaultAllOthers: boolean,
  fieldName: 'canAsk',
): readonly string[] {
  const idLookup = new Map<string, string>();
  for (const id of allMemberIds) idLookup.set(id.toLowerCase(), id);
  const selfLower = selfId.toLowerCase();

  if (raw === undefined) {
    return defaultAllOthers
      ? Object.freeze(allMemberIds.filter((id) => id.toLowerCase() !== selfLower))
      : Object.freeze([]);
  }
  if (typeof raw === 'boolean') {
    return raw
      ? Object.freeze(allMemberIds.filter((id) => id.toLowerCase() !== selfLower))
      : Object.freeze([]);
  }
  if (!Array.isArray(raw)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `成员 ${selfId} 的 ${fieldName} 必须为布尔值或成员 ID 数组。`,
      { reason: `invalid_${fieldName}` },
    );
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${selfId} 的 ${fieldName} 包含非法成员 ID。`,
        { reason: `invalid_${fieldName}` },
      );
    }
    const lower = item.toLowerCase();
    if (lower === selfLower) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${selfId} 的 ${fieldName} 禁止包含自身。`,
        { reason: `${fieldName}_self_forbidden` },
      );
    }
    const canonical = idLookup.get(lower);
    if (!canonical) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${selfId} 的 ${fieldName} 引用了未知成员：${item}`,
        { reason: `${fieldName}_unknown_member`, details: { memberId: item } },
      );
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return Object.freeze(out);
}

/** 归一化全部成员并完成角色分区校验。 */
export function compileCaseMembers(input: {
  readonly template: CaseTemplate;
  readonly rawMembers: readonly RawCaseMemberInput[];
  readonly peerMode: PeerMode;
  readonly independentReview: boolean;
  readonly strict: boolean;
}): {
  readonly members: readonly CompiledCaseMember[];
  readonly memberIds: readonly string[];
  readonly producers: readonly string[];
  readonly reviewers: readonly string[];
  readonly advisors: readonly string[];
  readonly participants: readonly string[];
  readonly leadMemberId?: string;
  readonly diagnostics: readonly string[];
} {
  const { template, rawMembers, peerMode, independentReview, strict } = input;
  const seenLower = new Set<string>();
  const prelim = rawMembers.map((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `members[${i}] 必须为对象。`);
    }
    assertClosedKeys(m as unknown as Record<string, unknown>, ALLOWED_MEMBER_KEYS, `members[${i}]`);

    const id = normalizeMemberId(m.id, i);
    const lower = id.toLowerCase();
    if (seenLower.has(lower)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ID 重复（忽略大小写）：${id}`, {
        reason: 'duplicate_member_id',
        details: { memberId: id },
      });
    }
    seenLower.add(lower);

    const profileTrim = typeof m.profile === 'string' ? m.profile.trim() : '';
    const workerTrim = typeof m.workerId === 'string' ? m.workerId.trim() : '';
    const adapterTrim = typeof m.adapter === 'string' ? m.adapter.trim() : '';
    if (profileTrim && workerTrim && profileTrim !== workerTrim) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${id} 同时提供的 profile(${profileTrim}) 与 workerId(${workerTrim}) 不一致。`,
        { reason: 'profile_worker_mismatch' },
      );
    }
    if (!profileTrim && !workerTrim && (strict || !adapterTrim)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${id} 必须至少提供 profile 或 workerId。`,
        { reason: 'member_profile_required' },
      );
    }
    const resolvedWorker = profileTrim || workerTrim || adapterTrim;
    const adapter = adapterTrim || resolvedWorker;

    const alias = normalizeOptionalAlias(m.alias, id);
    const roleRaw = m.role ?? defaultRoleForTemplate(template, i);
    if (!MEMBER_ROLES.includes(roleRaw as MemberRole)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${id} 角色非法：${String(roleRaw)}`, {
        reason: 'invalid_member_role',
      });
    }
    const role = roleRaw as MemberRole;
    const purpose =
      typeof m.purpose === 'string' && m.purpose.trim().length > 0
        ? m.purpose.trim()
        : defaultPurposeForRole(role);
    const access: RunAccess = m.access ?? (purpose === 'implement' ? 'write' : 'read');
    if (access !== 'read' && access !== 'write') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${id} access 非法：${String(access)}`, {
        reason: 'invalid_member_access',
      });
    }
    if ((template === 'consult' || template === 'salon') && access === 'write' && strict) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `模板 ${template} 的成员 ${id} 强制只读，禁止 access=write。`,
        { reason: 'template_read_only' },
      );
    }

    const ephemeralTriState = resolveEphemeralTriState({
      ephemeral: m.ephemeral,
      ephemeralTriState: m.ephemeralTriState,
    });
    if (ephemeralTriState === 'ephemeral' && typeof m.threadId === 'string' && m.threadId.trim()) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${id} 的 ephemeral=true 与 threadId 互斥。`, {
        reason: 'ephemeral_thread_conflict',
      });
    }
    let validatedMode: string | null | undefined;
    if (m.mode !== undefined) {
      if (m.mode === null) {
        validatedMode = null;
      } else if (typeof m.mode !== 'string' || m.mode.trim().length === 0) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `成员 ${id} 的 mode 必须为非空字符串或 null。`,
          { reason: 'invalid_member_mode' },
        );
      } else if (m.mode.trim().toLowerCase() === 'any' || m.mode.trim().toLowerCase() === 'all') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `成员 ${id} 的 mode 禁止传入等待模式保留字 "${m.mode.trim()}"。`,
          { reason: 'reserved_wait_mode' },
        );
      } else if (!isValidWorkerMode(m.mode)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `成员 ${id} 的 mode 含非法字符、空白或超出长度上限（仅允许 1–64 字符 ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$ 或 null）。`,
          { reason: 'invalid_member_mode' },
        );
      } else {
        validatedMode = m.mode;
      }
    }
    if (m.keepSessionDir !== undefined && typeof m.keepSessionDir !== 'boolean') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${id} 的 keepSessionDir 必须为布尔值。`,
        { reason: 'invalid_member_keep_session_dir' },
      );
    }
    return { raw: m, id, alias, role, profile: resolvedWorker, workerId: resolvedWorker, adapter, purpose, access, ephemeralTriState, mode: validatedMode };
  });

  const memberIds = Object.freeze(prelim.map((p) => p.id));
  const defaultSalonCanAsk = template === 'salon' && !independentReview;

  const members: CompiledCaseMember[] = prelim.map((p) => ({
    id: p.id,
    ...(p.alias ? { alias: p.alias } : {}),
    role: p.role,
    profile: p.profile,
    workerId: p.workerId,
    adapter: p.adapter,
    purpose: p.purpose,
    access: p.access,
    inlinePeer: p.raw.inlinePeer ?? peerMode === 'inline',
    canAsk: normalizePermissionList(p.raw.canAsk, p.id, memberIds, defaultSalonCanAsk, 'canAsk'),
    ephemeralTriState: p.ephemeralTriState,
    ...(p.raw.model ? { model: p.raw.model } : {}),
    ...(p.raw.thoughtLevel ? { thoughtLevel: p.raw.thoughtLevel } : {}),
    ...(p.mode !== undefined ? { mode: p.mode } : {}),
    ...(p.raw.threadId ? { threadId: p.raw.threadId } : {}),
    ...(p.raw.resumeSessionId ? { resumeSessionId: p.raw.resumeSessionId } : {}),
    ...(p.raw.sessionId ? { sessionId: p.raw.sessionId } : {}),
    ...(typeof p.raw.keepSessionDir === 'boolean' ? { keepSessionDir: p.raw.keepSessionDir } : {}),
    ...(p.raw.sessionKey ? { sessionKey: p.raw.sessionKey } : {}),
    ...(p.raw.memoryKey ? { memoryKey: p.raw.memoryKey } : {}),
    ...(p.raw.memoryScope !== undefined ? { memoryScope: p.raw.memoryScope } : {}),
    ...(p.raw.hermesHome ? { hermesHome: p.raw.hermesHome } : {}),
  }));

  const producers: string[] = [];
  const reviewers: string[] = [];
  const advisors: string[] = [];
  let participants: string[] = [...memberIds];
  const diagnostics: string[] = [];

  if (template === 'review_loop') {
    for (const m of members) {
      if (m.role === 'author' && m.access === 'write') producers.push(m.id);
      else if (m.role === 'reviewer' && m.access === 'read') reviewers.push(m.id);
      else if (m.role === 'advisor' && m.access === 'read') advisors.push(m.id);
      else if (strict) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `review_loop 成员 ${m.id} 角色与权限组合冲突（role=${m.role}, access=${m.access}）。`,
          { reason: 'role_conflict', details: { memberId: m.id, role: m.role, access: m.access } },
        );
      } else {
        diagnostics.push(`legacy_member_partition:${m.id}:${m.role}/${m.access}`);
      }
    }
    if (!strict) {
      if (producers.length === 0) for (const m of members) if (m.access === 'write') producers.push(m.id);
      if (reviewers.length === 0) for (const m of members) if (m.access === 'read' && !advisors.includes(m.id)) reviewers.push(m.id);
    }
    if (producers.length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'review_loop 至少需要 1 名 author/write 成员。', {
        reason: 'producers_missing',
      });
    }
    if (reviewers.length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'review_loop 至少需要 1 名 reviewer/read 成员。', {
        reason: 'reviewers_missing',
      });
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
  } else if (template === 'single' && members[0]!.access === 'write') {
    producers.push(members[0]!.id);
  }

  return {
    members: Object.freeze(members),
    memberIds,
    producers: Object.freeze(producers),
    reviewers: Object.freeze(reviewers),
    advisors: Object.freeze(advisors),
    participants: Object.freeze(participants),
    ...(producers.length > 0 ? { leadMemberId: producers[0] } : {}),
    diagnostics: Object.freeze(diagnostics),
  };
}
