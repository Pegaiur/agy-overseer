// packages/sidecar/src/service-v6-helpers.ts — Sidecar V6 Worker/Room 共享入参解析、槽位冲突核验、重放构建与图片/来源预检

import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  isV6WorkerCaseConfig,
  isValidWorkerMode,
  mapV6PolicyToTemplate,
  normalizeValidatedEntryPaths,
  normalizeValidatedImagePaths,
  normalizeValidatedScope,
  normalizeValidatedSourceSelection,
  reconstructPlanFromV6Room,
  resolveWorkerSlot,
  validateExternalCodexEphemeralInput,
  type CanAskSpec,
  type CompiledCasePlan,
  type DriverCapabilitiesRequirement,
  type DriverProbeResult,
  type DriverRegistryPort,
  type MemberRole,
  type NormalizedSourceSelection,
  type RunAccess,
  type V6RoomPolicy,
} from '@ovsr/protocol';
import type {
  RequestQueryView,
  SlotCallerOverrides,
  StoreHandle,
  V6RoomMemberInput,
} from '@ovsr/store';
import {
  assertDirectAdapterCapabilitiesAndThrow,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
  type WorkersHotLoadResult,
} from './workers.ts';

export function asOptStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 解析驱动运行模式三态：undefined（省略）/ null（沿用宿主默认）/ 非空字符串。 */
export function asOptDriverMode(value: unknown): string | null | undefined {
  if (value === null) return null;
  return asOptStr(value);
}

export function asOptBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function asOptNum(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

export function asOptStrArr(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export function isCanonicalDriverId(value: string): boolean {
  return (CANONICAL_DRIVER_IDS as readonly string[]).includes(value);
}

/** 校验单发/续问 dispatch 拒绝已废除 V5 字段（retention / prompt / confirmedStopped）。 */
export function assertNoDeprecatedDispatchFields(
  input: Record<string, unknown>,
  action: string | undefined,
): void {
  if (input['retention'] !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'dispatch 已废除 retention 字段，请改用 keep: true / false。',
      { reason: 'deprecated_field', details: { field: 'retention' } },
    );
  }
  if (input['prompt'] !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'dispatch 已废除 prompt 别名，请统一使用 brief。',
      { reason: 'deprecated_field', details: { field: 'prompt' } },
    );
  }
  if (action === 'release' && input['confirmedStopped'] !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'dispatch(release) 已废除 confirmedStopped 字段，请直接传入 runId。',
      { reason: 'deprecated_field', details: { field: 'confirmedStopped' } },
    );
  }
}

/** 校验驱动 mode 字段为 undefined / null / 合法受控模式名（复用 isValidWorkerMode 并显式区分保留字 any / all）。 */
export function assertValidWorkerModeField(rawMode: unknown, fieldName = 'mode'): void {
  if (rawMode === undefined || rawMode === null) return;
  if (typeof rawMode !== 'string' || rawMode.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${fieldName} 必须为非空字符串或 null。`, {
      reason: 'invalid_field_value',
      details: { field: fieldName },
    });
  }
  const modeLower = rawMode.trim().toLowerCase();
  if (modeLower === 'any' || modeLower === 'all') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${fieldName} 仅用于驱动运行模式覆盖，禁止传入等待模式保留字 "${rawMode.trim()}"。`,
      { reason: 'reserved_wait_mode', details: { field: fieldName } },
    );
  }
  if (!isValidWorkerMode(rawMode)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${fieldName} 含非法字符、空白或超出长度上限（仅允许 1–64 字符 ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$ 或 null）。`,
      { reason: 'invalid_field_value', details: { field: fieldName } },
    );
  }
}

const ALLOWED_WORKSPACE_OPTION_KEYS = new Set(['mode', 'workspaceId', 'scope']);

/** 严格校验 Sidecar 直连 dispatch 的可选数组、布尔与 workspace 对象结构，杜绝非法类型或路径逃逸静默吞错。 */
export function validateStrictDispatchFields(input: Record<string, unknown>): {
  readonly scope?: readonly string[];
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly ephemeral?: boolean;
} {
  if (input['ephemeral'] !== undefined && typeof input['ephemeral'] !== 'boolean') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 ephemeral 必须为布尔值。', {
      reason: 'invalid_field_type',
      details: { field: 'ephemeral' },
    });
  }
  if (input['keep'] !== undefined && typeof input['keep'] !== 'boolean') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 keep 必须为布尔值。', {
      reason: 'invalid_field_type',
      details: { field: 'keep' },
    });
  }
  if (input['workspace'] !== undefined) {
    const rawWs = input['workspace'];
    if (!rawWs || typeof rawWs !== 'object' || Array.isArray(rawWs)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 workspace 必须为普通对象。', {
        reason: 'invalid_workspace',
      });
    }
    const wsObj = rawWs as Record<string, unknown>;
    for (const key of Object.keys(wsObj)) {
      if (!ALLOWED_WORKSPACE_OPTION_KEYS.has(key)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `workspace 含不支持的字段：${key}`, {
          reason: 'unknown_field',
          details: { field: `workspace.${key}` },
        });
      }
    }
    if (wsObj['scope'] !== undefined) {
      normalizeValidatedScope(wsObj['scope'] as readonly string[], 'workspace.scope');
    }
  }
  const topScope =
    input['scope'] !== undefined
      ? normalizeValidatedScope(input['scope'] as readonly string[], 'scope')
      : undefined;
  const wsScope =
    input['workspace'] &&
    typeof input['workspace'] === 'object' &&
    !Array.isArray(input['workspace']) &&
    (input['workspace'] as Record<string, unknown>)['scope'] !== undefined
      ? normalizeValidatedScope(
          (input['workspace'] as Record<string, unknown>)['scope'] as readonly string[],
          'workspace.scope',
        )
      : undefined;
  const entryPaths =
    input['entryPaths'] !== undefined
      ? normalizeValidatedEntryPaths(input['entryPaths'] as readonly string[])
      : undefined;
  const imagePaths =
    input['imagePaths'] !== undefined
      ? normalizeValidatedImagePaths(input['imagePaths'] as readonly string[])
      : undefined;
  return {
    scope: topScope ?? wsScope,
    entryPaths,
    imagePaths,
    ephemeral: input['ephemeral'] as boolean | undefined,
  };
}

/** 提取调用方显式传入的可覆盖执行参数（严格区分调用方覆盖与槽位派生默认值）。 */
export function extractSlotCallerOverrides(
  raw: Record<string, unknown>,
  opts?: { readonly includeInlinePeer?: boolean },
): SlotCallerOverrides {
  const adapter = asOptStr(raw['adapter']);
  const model = asOptStr(raw['model']);
  const thoughtLevel = asOptStr(raw['thoughtLevel']);
  const mode = asOptDriverMode(raw['mode']);
  const inlinePeer =
    opts?.includeInlinePeer && typeof raw['inlinePeer'] === 'boolean' ? raw['inlinePeer'] : undefined;
  const memoryScope =
    raw['memoryScope'] === null
      ? null
      : typeof raw['memoryScope'] === 'string'
        ? (asOptStr(raw['memoryScope']) ?? raw['memoryScope'])
        : undefined;
  return {
    ...(adapter ? { adapter } : {}),
    ...(model ? { model } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(inlinePeer !== undefined ? { inlinePeer } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
  };
}

/** 统一校验显式 adapter 与解析后的配置槽位/驱动名是否一致（新请求必填，重放跳过）。 */
export function assertAdapterMatchesSlot(params: {
  readonly profile: string;
  readonly adapter: string | undefined;
  readonly slotAdapter: string;
  readonly memberId?: string;
}): void {
  const { profile, adapter, slotAdapter, memberId } = params;
  if (!adapter || adapter === slotAdapter) return;
  const prefix = memberId ? `成员 ${memberId} 的 ` : '';
  throw new ContractError(
    ERROR_CODES.INVALID_INPUT,
    `${prefix}profile(${profile}) 与显式 adapter(${adapter}) 冲突（有效槽位驱动为 ${slotAdapter}）。`,
    {
      reason: 'adapter_slot_mismatch',
      details: {
        ...(memberId ? { memberId } : {}),
        profile,
        adapter,
        slotAdapter,
      },
    },
  );
}

/** 安全解析已落库控制帖中的 canonicalIntent JSON 对象供幂等重放核验使用。 */
export function parseStoredCanonicalIntent(
  existingReq: RequestQueryView | null | undefined,
): Record<string, unknown> | undefined {
  if (!existingReq || typeof existingReq.payload['canonicalIntent'] !== 'string') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(existingReq.payload['canonicalIntent']) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 忽略畸形历史意图，交由 Store 单事务裁决冲突
  }
  return undefined;
}

/** 提取并规范化 Worker 执行载荷字段（sourceRunId / sourceMode / resumeSessionId / sessionId / keepSessionDir）。 */
export function extractWorkerExecutionPayloadFields(input: Record<string, unknown>): {
  readonly sourceSelection: NormalizedSourceSelection;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly inputPayload: Record<string, unknown>;
} {
  const sourceSelection = normalizeValidatedSourceSelection(
    input['sourceRunId'],
    input['sourceMode'],
  );
  const resumeSessionId = asOptStr(input['resumeSessionId']);
  const sessionId = asOptStr(input['sessionId']);
  const keepSessionDir = asOptBool(input['keepSessionDir']);
  const inputPayload: Record<string, unknown> = {
    ...(sourceSelection.sourceRunId ? { sourceRunId: sourceSelection.sourceRunId } : {}),
    ...(sourceSelection.sourceMode ? { sourceMode: sourceSelection.sourceMode } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
  };
  return {
    sourceSelection,
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
    inputPayload,
  };
}

/** 建房前提前校验单来源 sourceRunId 资格（复用 Store 盲审隔离判定，零建树零占锁拒收未公开盲卷）。 */
export function assertSourceRunEligibleForRoom(store: StoreHandle, sourceRunId: string): void {
  const eligibility = store.checkRunEligibleForWorkerSource(sourceRunId);
  if (eligibility.eligible) return;
  if (eligibility.reason === 'source_run_not_found') {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到指定的 sourceRunId：${sourceRunId}`, {
      reason: 'source_run_not_found',
      details: { sourceRunId },
    });
  }
  throw new ContractError(
    ERROR_CODES.STALE_CONTROL,
    `来源运行 ${sourceRunId} 归属未公开盲审征询，禁止作为 Worker 来源引用。`,
    { reason: 'blind_review_pending', details: { sourceRunId } },
  );
}

export interface ResolvedV6MemberResult {
  readonly memberInput: V6RoomMemberInput;
  readonly effectiveAdapter: string;
  readonly seatKind: 'inline' | 'borrowed';
}

/** 解析单个新请求 V6 房间成员（严格区分借入运行期 workerId 与内联 profile/adapter，执行冲突、会话参数与能力预检）。 */
export async function resolveV6MemberInput(params: {
  readonly raw: Record<string, unknown>;
  readonly index: number;
  readonly loadedWorkers: WorkersHotLoadResult;
  readonly drivers: DriverRegistryPort;
  readonly store: StoreHandle;
  readonly probeCache: Map<string, DriverProbeResult | undefined>;
  readonly needsWorktreeCap: boolean;
}): Promise<ResolvedV6MemberResult> {
  const { raw, index, loadedWorkers, drivers, store, probeCache, needsWorktreeCap } = params;
  const id = asOptStr(raw['id']);
  const diagId = id ?? `m${index + 1}`;
  const rawBorrowId = asOptStr(raw['borrowWorkerId']);
  const rawWorkerId = asOptStr(raw['workerId']);
  const rawProfile = asOptStr(raw['profile']);
  const rawAdapter = asOptStr(raw['adapter']);
  const role = asOptStr(raw['role']) as MemberRole | undefined;
  const access = asOptStr(raw['access']) as RunAccess | undefined;
  const purpose = asOptStr(raw['purpose']);
  const rawCanAsk = raw['canAsk'] as CanAskSpec | undefined;
  const rawEphemeral = asOptBool(raw['ephemeral']);
  const threadId = asOptStr(raw['threadId']);

  // 只要成员显式传入 workerId 或 borrowWorkerId，一律按运行期 Worker 实例引用解析，绝不回落内联席
  if (rawBorrowId !== undefined || rawWorkerId !== undefined) {
    if (rawProfile !== undefined || rawAdapter !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${diagId} 借入持久 Worker（workerId / borrowWorkerId）禁止同时传入 profile 或 adapter。`,
        {
          reason: 'worker_id_conflicts_with_inline_selector',
          details: {
            memberId: diagId,
            ...(rawProfile ? { profile: rawProfile } : {}),
            ...(rawAdapter ? { adapter: rawAdapter } : {}),
          },
        },
      );
    }
    if (rawBorrowId !== undefined && rawWorkerId !== undefined && rawBorrowId !== rawWorkerId) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${diagId} 的 workerId(${rawWorkerId}) 与 borrowWorkerId(${rawBorrowId}) 不一致。`,
        {
          reason: 'conflicting_borrow_worker_id',
          details: { memberId: diagId, workerId: rawWorkerId, borrowWorkerId: rawBorrowId },
        },
      );
    }
    const borrowWorkerId = rawBorrowId ?? rawWorkerId!;
    if (isWorkerSlotSelector(borrowWorkerId) || isCanonicalDriverId(borrowWorkerId)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${diagId} 的 workerId 仅用于引用运行期 Worker 实例（wrk-<uuid>），禁止传入配置槽位或驱动名 "${borrowWorkerId}"。`,
        {
          reason: 'worker_id_must_be_instance',
          details: { memberId: diagId, workerId: borrowWorkerId },
        },
      );
    }
    const workerDetail = store.queryCaseDetail(borrowWorkerId, { viewer: 'internal_gather', limit: 1 });
    if (!workerDetail) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Worker 实例：${borrowWorkerId}`, {
        reason: 'worker_not_found',
        details: { memberId: diagId, workerId: borrowWorkerId },
      });
    }
    if (!isV6WorkerCaseConfig(workerDetail.config)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `目标 ${borrowWorkerId} 不是 V6 Worker 实例，禁止借入协作房间。`,
        {
          reason: 'not_a_v6_worker',
          details: { memberId: diagId, workerId: borrowWorkerId },
        },
      );
    }
    const sole = workerDetail.members[0] ?? {};
    const effectiveAdapter =
      typeof sole['adapter'] === 'string' && sole['adapter'].length > 0
        ? sole['adapter']
        : 'agy-acp';
    validateExternalCodexEphemeralInput({
      adapter: effectiveAdapter,
      keep: true,
      ephemeral: rawEphemeral,
      threadId,
    });
    await assertDirectAdapterCapabilitiesAndThrow({
      config: loadedWorkers.config,
      drivers,
      adapter: effectiveAdapter,
      excludeWorkerId: '',
      memberId: diagId,
      requiredCapabilities: {},
      probeCache,
    });
    return {
      memberInput: {
        ...(id ? { id } : {}),
        ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
        ...(role ? { role } : {}),
        ...(access ? { access } : {}),
        ...(purpose ? { purpose } : {}),
        borrowWorkerId,
        ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
        ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
        ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
        ...(asOptDriverMode(raw['mode']) !== undefined ? { mode: asOptDriverMode(raw['mode']) } : {}),
        ...(rawEphemeral !== undefined ? { ephemeral: rawEphemeral } : {}),
        ...(threadId ? { threadId } : {}),
        ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
        ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
        ...(raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
          ? { memoryScope: raw['memoryScope'] as string | null }
          : {}),
        ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
      },
      effectiveAdapter,
      seatKind: 'borrowed',
    };
  }

  const slotSelector = rawProfile;
  const reqCaps: DriverCapabilitiesRequirement = {
    ...(needsWorktreeCap && (access === 'write' || role === 'author') ? { supportsWorktree: true } : {}),
  };

  if (slotSelector && isWorkerSlotSelector(slotSelector)) {
    const previewSlot = resolveWorkerSlot(loadedWorkers.config, slotSelector);
    assertAdapterMatchesSlot({
      profile: previewSlot.id,
      adapter: rawAdapter,
      slotAdapter: previewSlot.adapter,
      memberId: diagId,
    });
    const inputMode = asOptDriverMode(raw['mode']);
    const resolved = await resolveWorkerAndBuildSnapshot({
      loaded: loadedWorkers,
      workerId: slotSelector,
      memberId: diagId,
      drivers,
      probeCache,
      overrides: {
        ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
        ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
        ...(inputMode !== undefined ? { mode: inputMode } : {}),
        ...(raw['inlinePeer'] === false ? { inlinePeer: false } : {}),
      },
      requiredCapabilities: reqCaps,
    });
    validateExternalCodexEphemeralInput({
      adapter: resolved.slot.adapter,
      ephemeral: rawEphemeral,
      threadId,
    });
    const effectiveInlinePeer = resolved.slot.inlinePeer && raw['inlinePeer'] !== false;
    const effectiveSlotMode = inputMode !== undefined ? inputMode : resolved.slot.mode;
    return {
      memberInput: {
        ...(id ? { id } : {}),
        ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
        ...(role ? { role } : {}),
        ...(access ? { access } : {}),
        ...(purpose ? { purpose } : {}),
        profile: resolved.slot.id,
        adapter: resolved.slot.adapter,
        inlinePeer: effectiveInlinePeer,
        ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
        ...(asOptStr(raw['model']) ?? resolved.slot.model
          ? { model: (asOptStr(raw['model']) ?? resolved.slot.model) as string }
          : {}),
        ...(asOptStr(raw['thoughtLevel']) ?? resolved.slot.effort
          ? { thoughtLevel: (asOptStr(raw['thoughtLevel']) ?? resolved.slot.effort) as string }
          : {}),
        ...(effectiveSlotMode !== undefined ? { mode: effectiveSlotMode } : {}),
        ...(rawEphemeral !== undefined ? { ephemeral: rawEphemeral } : {}),
        ...(threadId ? { threadId } : {}),
        ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
        ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
        ...(raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
          ? { memoryScope: raw['memoryScope'] as string | null }
          : resolved.slot.memoryScope !== null
            ? { memoryScope: resolved.slot.memoryScope }
            : {}),
        ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
        callerOverrides: extractSlotCallerOverrides(raw, { includeInlinePeer: true }),
        executionSnapshot: {
          ...(resolved.executionSnapshot as unknown as Record<string, unknown>),
          inlinePeer: effectiveInlinePeer,
        },
      },
      effectiveAdapter: resolved.slot.adapter,
      seatKind: 'inline',
    };
  }

  const isKnownDriverProfile = Boolean(
    slotSelector && (isCanonicalDriverId(slotSelector) || drivers.hasAdapter(slotSelector)),
  );
  if (slotSelector && !isKnownDriverProfile) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `成员 ${diagId} 的 profile 槽位无效：${slotSelector}`,
      {
        reason: 'unknown_worker_slot',
        details: { memberId: diagId, requestedSlotId: slotSelector },
      },
    );
  }

  if (slotSelector && isKnownDriverProfile) {
    assertAdapterMatchesSlot({
      profile: slotSelector,
      adapter: rawAdapter,
      slotAdapter: slotSelector,
      memberId: diagId,
    });
  }

  const adapter = rawAdapter ?? (slotSelector && isKnownDriverProfile ? slotSelector : '');
  if (!adapter) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `成员 ${diagId} 必须提供有效的 profile / adapter / workerId。`,
      { reason: 'member_profile_required', details: { memberId: diagId } },
    );
  }
  validateExternalCodexEphemeralInput({
    adapter,
    ephemeral: rawEphemeral,
    threadId,
  });
  await assertDirectAdapterCapabilitiesAndThrow({
    config: loadedWorkers.config,
    drivers,
    adapter,
    excludeWorkerId: '',
    memberId: diagId,
    requiredCapabilities: reqCaps,
    probeCache,
  });

  const directMode = asOptDriverMode(raw['mode']);
  return {
    memberInput: {
      ...(id ? { id } : {}),
      ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
      ...(role ? { role } : {}),
      ...(access ? { access } : {}),
      ...(purpose ? { purpose } : {}),
      profile: slotSelector ?? adapter,
      adapter,
      ...(typeof raw['inlinePeer'] === 'boolean' ? { inlinePeer: raw['inlinePeer'] } : {}),
      ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
      ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
      ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
      ...(directMode !== undefined ? { mode: directMode } : {}),
      ...(rawEphemeral !== undefined ? { ephemeral: rawEphemeral } : {}),
      ...(threadId ? { threadId } : {}),
      ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
      ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
      ...(raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
        ? { memoryScope: raw['memoryScope'] as string | null }
        : {}),
      ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
      callerOverrides: extractSlotCallerOverrides(raw, { includeInlinePeer: true }),
      ...(directMode !== undefined ? { executionSnapshot: { mode: directMode } } : {}),
    },
    effectiveAdapter: adapter,
    seatKind: 'inline',
  };
}

/**
 * 幂等重放成员构建器（跳过实时 workers.json 准入与驱动探测）：
 * - 仅对同 profile 槽位且调用方省略的槽位派生默认值从已落库冻结意图回填；
 * - 任何显式传入或篡改字段原样保留，交由 Store 单事务裁决 replayed 或 REQUEST_CONFLICT。
 */
export function buildReplayV6MemberInput(params: {
  readonly raw: Record<string, unknown>;
  readonly index: number;
  readonly storedMembers: readonly Record<string, unknown>[] | undefined;
}): V6RoomMemberInput {
  const { raw, index, storedMembers } = params;
  const id = asOptStr(raw['id']);
  const rawBorrowId = asOptStr(raw['borrowWorkerId']);
  const rawWorkerId = asOptStr(raw['workerId']);
  const rawProfile = asOptStr(raw['profile']);
  const rawAdapter = asOptStr(raw['adapter']);
  const role = asOptStr(raw['role']) as MemberRole | undefined;
  const access = asOptStr(raw['access']) as RunAccess | undefined;
  const purpose = asOptStr(raw['purpose']);
  const rawCanAsk = raw['canAsk'] as CanAskSpec | undefined;

  if (rawBorrowId !== undefined || rawWorkerId !== undefined) {
    const borrowWorkerId = rawBorrowId ?? rawWorkerId!;
    return {
      ...(id ? { id } : {}),
      ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
      ...(role ? { role } : {}),
      ...(access ? { access } : {}),
      ...(purpose ? { purpose } : {}),
      borrowWorkerId,
      ...(rawProfile ? { profile: rawProfile } : {}),
      ...(rawAdapter ? { adapter: rawAdapter } : {}),
      ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
      ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
      ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
      ...(asOptDriverMode(raw['mode']) !== undefined ? { mode: asOptDriverMode(raw['mode']) } : {}),
      ...(typeof raw['ephemeral'] === 'boolean' ? { ephemeral: raw['ephemeral'] } : {}),
      ...(asOptStr(raw['threadId']) ? { threadId: asOptStr(raw['threadId']) } : {}),
      ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
      ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
      ...(raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
        ? { memoryScope: raw['memoryScope'] as string | null }
        : {}),
      ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
    };
  }

  const orig =
    id !== undefined
      ? storedMembers?.find((m) => m && typeof m === 'object' && m['id'] === id)
      : storedMembers?.[index];
  const canReuseStoredSlot = Boolean(
    orig &&
      rawProfile &&
      isWorkerSlotSelector(rawProfile) &&
      orig['profile'] === rawProfile,
  );
  const adapter =
    rawAdapter ??
    (canReuseStoredSlot ? asOptStr(orig?.['adapter']) : undefined) ??
    (rawProfile && isCanonicalDriverId(rawProfile) ? rawProfile : undefined);
  const profile = rawProfile ?? adapter;
  const model = asOptStr(raw['model']) ?? (canReuseStoredSlot ? asOptStr(orig?.['model']) : undefined);
  const thoughtLevel =
    asOptStr(raw['thoughtLevel']) ?? (canReuseStoredSlot ? asOptStr(orig?.['thoughtLevel']) : undefined);
  const inputMode = asOptDriverMode(raw['mode']);
  const mode =
    inputMode !== undefined
      ? inputMode
      : canReuseStoredSlot && orig && Object.prototype.hasOwnProperty.call(orig, 'mode')
        ? orig['mode'] === null
          ? null
          : asOptStr(orig['mode'])
        : undefined;
  const inlinePeer = canReuseStoredSlot
    ? raw['inlinePeer'] === false
      ? false
      : typeof orig?.['inlinePeer'] === 'boolean'
        ? (orig['inlinePeer'] as boolean)
        : undefined
    : typeof raw['inlinePeer'] === 'boolean'
      ? raw['inlinePeer']
      : undefined;
  const memoryScope =
    raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
      ? (raw['memoryScope'] as string | null)
      : canReuseStoredSlot && (orig?.['memoryScope'] === null || typeof orig?.['memoryScope'] === 'string')
        ? (orig['memoryScope'] as string | null)
        : undefined;

  return {
    ...(id ? { id } : {}),
    ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
    ...(role ? { role } : {}),
    ...(access ? { access } : {}),
    ...(purpose ? { purpose } : {}),
    ...(profile ? { profile } : {}),
    ...(adapter ? { adapter } : {}),
    ...(inlinePeer !== undefined ? { inlinePeer } : {}),
    ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
    ...(model ? { model } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(typeof raw['ephemeral'] === 'boolean' ? { ephemeral: raw['ephemeral'] } : {}),
    ...(asOptStr(raw['threadId']) ? { threadId: asOptStr(raw['threadId']) } : {}),
    ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
    ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
    callerOverrides: extractSlotCallerOverrides(raw, { includeInlinePeer: true }),
  };
}

/** 构造用于 assertMultiMemberImagePolicy 预检的权威预览计划（精确排除 standby advisor）。 */
export function buildPreviewPlanForV6ImagePolicy(params: {
  readonly policy: V6RoomPolicy | null;
  readonly blind: boolean;
  readonly brief: string;
  readonly title?: string;
  readonly resolvedMembers: readonly ResolvedV6MemberResult[];
}): CompiledCasePlan {
  const { policy, blind, brief, title, resolvedMembers } = params;
  const template = mapV6PolicyToTemplate(policy);
  const usedLowerSet = new Set<string>();
  for (const r of resolvedMembers) {
    if (r.memberInput.id !== undefined) {
      usedLowerSet.add(r.memberInput.id.toLowerCase());
    }
  }
  let autoCursor = 1;
  const previewMembers = resolvedMembers.map((r, idx) => {
    const m = r.memberInput;
    let seatId = m.id;
    if (seatId === undefined) {
      while (usedLowerSet.has(`m${autoCursor}`)) autoCursor += 1;
      seatId = `m${autoCursor}`;
      usedLowerSet.add(seatId.toLowerCase());
      autoCursor += 1;
    }
    const defaultRole: MemberRole =
      template === 'review_loop'
        ? idx === 0
          ? 'author'
          : 'reviewer'
        : template === 'salon'
          ? 'peer'
          : 'advisor';
    const role: MemberRole = m.role ?? defaultRole;
    const access: RunAccess =
      r.seatKind === 'borrowed'
        ? 'read'
        : (m.access ?? (role === 'author' || m.purpose === 'implement' ? 'write' : 'read'));
    return {
      id: seatId,
      role,
      access,
      seatKind: r.seatKind,
      adapter: r.effectiveAdapter,
      profile: m.profile ?? r.effectiveAdapter,
      workerId: m.profile ?? r.effectiveAdapter,
    };
  });

  return reconstructPlanFromV6Room({
    template,
    brief,
    title,
    config: {
      v6: {
        version: 6,
        kind: 'room',
        policy,
        blind,
        nextInlineSlot: 1,
        rosterRevision: 1,
        removedMemberIds: [],
      },
    },
    members: previewMembers,
  });
}
