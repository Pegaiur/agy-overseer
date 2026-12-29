// packages/protocol/src/v6-types.ts — V6 Worker-First 核心类型、配置解析与盲审/缺卷公共类型（零 node:*、零 DOM）

import type { MemberRole } from './case-plan-types.ts';
import type { CaseTemplate, RunAccess, RunStatus } from './domain.ts';
import type { TurnStage, TurnVia } from './turn-context.ts';
import type { EphemeralTriState } from './ui.ts';

export const V6_PROTOCOL_VERSION = 6 as const;

export const V6_ROOM_POLICIES = Object.freeze(['round_robin', 'verify_loop'] as const);
export type V6RoomPolicy = (typeof V6_ROOM_POLICIES)[number];

export const V6_ENTITY_KINDS = Object.freeze(['worker', 'room'] as const);
export type V6EntityKind = (typeof V6_ENTITY_KINDS)[number];

export const WORKER_RUNTIME_STATES = Object.freeze([
  'idle',
  'busy',
  'unresolved',
  'retired',
] as const);
export type WorkerRuntimeState = (typeof WORKER_RUNTIME_STATES)[number];

export const V6_SEAT_KINDS = Object.freeze(['standalone', 'inline', 'borrowed'] as const);
export type V6SeatKind = (typeof V6_SEAT_KINDS)[number];

/** 成员原始问询授权意向：供动态调席按最终名册重解析 canAsk。 */
export type CanAskSpec = 'default' | boolean | readonly string[];

export interface V6WorkerConfig {
  readonly version: 6;
  readonly kind: 'worker';
  readonly keep: boolean;
  readonly turnRetireOnClean: boolean;
  readonly profile: string;
  readonly adapter: string;
  readonly leasedCaseId: string | null;
  readonly leasedMemberId: string | null;
  readonly participatedCaseIds: readonly string[];
  readonly retiredAt: string | null;
  readonly retireReason: string | null;
}

export interface V6RemovedMemberAudit {
  readonly id: string;
  readonly seatKind: V6SeatKind;
  readonly role?: MemberRole;
  readonly profile?: string;
  readonly adapter?: string;
  readonly workerInstanceId?: string;
  readonly slotIndex?: number;
  readonly removedAt: string;
  readonly removedAtRevision: number;
}

export interface V6RoomConfig {
  readonly version: 6;
  readonly kind: 'room';
  readonly policy: V6RoomPolicy | null;
  readonly blind: boolean;
  readonly nextInlineSlot: number;
  readonly rosterRevision: number;
  readonly removedMemberIds: readonly string[];
  readonly removedMembers?: readonly V6RemovedMemberAudit[];
}

export type V6CaseConfig = V6WorkerConfig | V6RoomConfig;

/** V6 持久化冻结席位规范（覆盖独立 Worker 席、房内内联席与房内借入持久 Worker 席）。 */
export interface V6SeatSpec {
  readonly id: string;
  readonly alias?: string;
  readonly role: MemberRole;
  readonly access: RunAccess;
  readonly purpose: string;
  readonly seatKind: V6SeatKind;
  /** 内联席不可变物理槽位号（单调分配 1, 2, ...，恒用于 agy-dir:<caseId>:m<slotIndex>）。 */
  readonly slotIndex?: number;
  /** 独立/借入持久 Worker 实例 ID（wrk-<uuid>）。 */
  readonly workerInstanceId?: string;
  readonly profile: string;
  readonly workerId: string;
  readonly adapter: string;
  readonly inlinePeer: boolean;
  readonly canAskSpec: CanAskSpec;
  readonly canAsk: readonly string[];
  readonly canHandover?: readonly string[];
  readonly ephemeralTriState: EphemeralTriState;
  readonly ephemeral?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly threadId?: string;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly explicitMemoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly borrowedAtSegment?: number;
}

/** 轻量运行期 Worker 实例摘要（供 overseer_query(view:'workers') 与看板 Workers 抽屉共用）。 */
export interface WorkerInstanceSummary {
  readonly workerId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly conversationId: string | null;
  readonly title: string;
  readonly profile: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly keep: boolean;
  readonly runtimeState: WorkerRuntimeState;
  readonly revision: number;
  readonly segment: number;
  readonly leasedCaseId: string | null;
  readonly leasedMemberId: string | null;
  readonly participatedCaseIds: readonly string[];
  readonly activeRunIds: readonly string[];
  readonly unresolvedRunIds: readonly string[];
  readonly latestRunId: string | null;
  readonly latestRunStatus: RunStatus | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly retiredAt: string | null;
}

// ── 从 resume-plan-helpers.ts 抽离的可复用盲审/缺卷/阶段公共类型（W3 删档前保持双端兼容） ──

export type BlockingBlindStateKind = 'in_flight' | 'ready_to_publish' | 'failed_incomplete';

export interface BlockingBlindProjection {
  readonly blocked: boolean;
  readonly state: BlockingBlindStateKind | null;
  readonly solicitPostId: number | null;
}

export interface IncompleteBlindSolicitHint {
  readonly solicitPostId: number;
  readonly stage: TurnStage;
  readonly requiredMembers: readonly string[];
  readonly repliedMembers: readonly string[];
  readonly missingMembers: readonly string[];
  readonly deliveryPostId?: number;
  readonly cycle?: number;
  readonly round?: number;
  readonly hasValidReply: boolean;
}

export interface ValidGatherBroadcastRef {
  readonly solicitPostId: number;
  readonly broadcastPostId: number;
  readonly deliveryPostId: number;
  readonly kind: 'gather' | 'ask_gather' | string;
}

export interface LastRunResumeHint {
  readonly runId: string;
  readonly memberId: string;
  readonly access: RunAccess;
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly cycle?: number;
  readonly round?: number;
  readonly originMemberId?: string;
  readonly originAccess?: RunAccess;
}

export interface SalonResumeHint {
  readonly currentRound: number;
  readonly maxSalonTurnRound?: number;
  readonly lastMemberId?: string;
  readonly lastSeatIndex?: number;
  readonly incompleteMemberId?: string;
  readonly isActionErrorRetry?: boolean;
  readonly blindPendingUnpublished?: boolean;
  readonly pendingBlindBroadcastPostId?: number | null;
}

export interface PendingReturnHoldHint {
  readonly askPostId: number;
  readonly askerMemberId: string;
  readonly access: RunAccess;
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly round?: number;
}

// ── 类型守卫与配置解析纯函数 ──

export function isV6RoomPolicy(value: unknown): value is V6RoomPolicy {
  return value === 'round_robin' || value === 'verify_loop';
}

export function isWorkerRuntimeState(value: unknown): value is WorkerRuntimeState {
  return value === 'idle' || value === 'busy' || value === 'unresolved' || value === 'retired';
}

export function isV6SeatKind(value: unknown): value is V6SeatKind {
  return value === 'standalone' || value === 'inline' || value === 'borrowed';
}

export function isCanAskSpec(value: unknown): value is CanAskSpec {
  if (value === 'default' || typeof value === 'boolean') return true;
  if (!Array.isArray(value)) return false;
  return value.every((item) => typeof item === 'string');
}

/** 将 V6 协作策略映射至既有 V5 cases.template 枚举（零 DDL 变更）。 */
export function mapV6PolicyToTemplate(policy: V6RoomPolicy | null | undefined): CaseTemplate {
  if (policy === 'round_robin') return 'salon';
  if (policy === 'verify_loop') return 'review_loop';
  return 'consult';
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return Object.freeze(out);
}

export function parseV6WorkerConfig(raw: unknown): V6WorkerConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj['version'] !== 6 || obj['kind'] !== 'worker') return null;
  const adapter = readOptionalNonEmptyString(obj['adapter']);
  if (!adapter) return null;
  const profile = readOptionalNonEmptyString(obj['profile']) ?? adapter;
  return {
    version: 6,
    kind: 'worker',
    keep: obj['keep'] === true,
    turnRetireOnClean: obj['turnRetireOnClean'] === true,
    profile,
    adapter,
    leasedCaseId: readOptionalNonEmptyString(obj['leasedCaseId']),
    leasedMemberId: readOptionalNonEmptyString(obj['leasedMemberId']),
    participatedCaseIds: readStringArray(obj['participatedCaseIds']),
    retiredAt: readOptionalNonEmptyString(obj['retiredAt']),
    retireReason: readOptionalNonEmptyString(obj['retireReason']),
  };
}

export function parseV6RoomConfig(raw: unknown): V6RoomConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj['version'] !== 6 || obj['kind'] !== 'room') return null;
  const rawPolicy = obj['policy'];
  const policy: V6RoomPolicy | null =
    rawPolicy === null || rawPolicy === undefined
      ? null
      : isV6RoomPolicy(rawPolicy)
        ? rawPolicy
        : null;
  if (rawPolicy !== null && rawPolicy !== undefined && policy === null) return null;
  const nextInlineSlot =
    typeof obj['nextInlineSlot'] === 'number' &&
    Number.isSafeInteger(obj['nextInlineSlot']) &&
    obj['nextInlineSlot'] >= 1
      ? obj['nextInlineSlot']
      : 1;
  const rosterRevision =
    typeof obj['rosterRevision'] === 'number' &&
    Number.isSafeInteger(obj['rosterRevision']) &&
    obj['rosterRevision'] >= 1
      ? obj['rosterRevision']
      : 1;
  const rawRemovedMembers = Array.isArray(obj['removedMembers'])
    ? (obj['removedMembers'] as unknown[]).filter(
        (item): item is V6RemovedMemberAudit =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>)['id'] === 'string',
      )
    : undefined;
  return {
    version: 6,
    kind: 'room',
    policy,
    blind: obj['blind'] === true,
    nextInlineSlot,
    rosterRevision,
    removedMemberIds: readStringArray(obj['removedMemberIds']),
    ...(rawRemovedMembers && rawRemovedMembers.length > 0
      ? { removedMembers: Object.freeze([...rawRemovedMembers]) }
      : {}),
  };
}

export function readV6ConfigFromCaseConfig(
  config: Readonly<Record<string, unknown>> | null | undefined,
): V6CaseConfig | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const rawV6 = config['v6'];
  if (!rawV6 || typeof rawV6 !== 'object' || Array.isArray(rawV6)) return null;
  return parseV6WorkerConfig(rawV6) ?? parseV6RoomConfig(rawV6);
}

export function isV6WorkerCaseConfig(
  config: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const v6 = readV6ConfigFromCaseConfig(config);
  return v6?.kind === 'worker';
}

export function isV6RoomCaseConfig(
  config: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const v6 = readV6ConfigFromCaseConfig(config);
  return v6?.kind === 'room';
}
