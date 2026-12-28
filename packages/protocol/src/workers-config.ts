// packages/protocol/src/workers-config.ts — workers.json v2 解析、四槽改绑重算、v1 仅内存归一化与冻结快照（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import {
  checkDriverCapabilityRequirements,
  narrowDriverCapabilities,
  type CanonicalDriverId,
  type DriverCapabilitiesRequirement,
  type DriverStaticCapabilities,
} from './drivers.ts';
import {
  BUILTIN_SLOT_DEFAULTS,
  BUILTIN_SLOT_IDS,
  CUSTOM_PRESET_ID_RE,
  DEFAULT_DRIVER_PRIORITY,
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  MAX_CUSTOM_PRESETS,
  MAX_DRIVER_PROBE_TIMEOUT_MS,
  MIN_DRIVER_PROBE_TIMEOUT_MS,
  V1_PRESET_ALLOWED_KEYS,
  V1_SLOT_ALLOWED_KEYS,
  V1_TOP_LEVEL_KEYS,
  V2_PRESET_ALLOWED_KEYS,
  V2_SLOT_ALLOWED_KEYS,
  V2_TOP_LEVEL_KEYS,
  WORKER_DRIVER_META,
  WORKER_MEMORY_SCOPES,
  buildBuiltinDefaultSpec,
  buildIsolatedBuiltinSlotSpec,
  createDefaultWorkersConfig,
  isPlainRecord,
  isRegisteredDriverId,
  isValidMemoryScope,
  isValidWorkerEffort,
  isValidWorkerMode,
  isValidWorkerModelSlug,
  normalizeDriverPriority,
  normalizeLabelOrHint,
  parseConfiguredProbeTimeoutMs,
  type BuiltinSlotId,
  type WorkerExecutionSnapshot,
  type WorkerMemoryScope,
  type WorkerSlotSpec,
  type WorkersConfigSnapshot,
} from './workers-config-schema.ts';

export {
  BUILTIN_SLOT_DEFAULTS,
  BUILTIN_SLOT_IDS,
  DEFAULT_DRIVER_PRIORITY,
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  MAX_CUSTOM_PRESETS,
  MAX_DRIVER_PROBE_TIMEOUT_MS,
  MIN_DRIVER_PROBE_TIMEOUT_MS,
  WORKER_DRIVER_META,
  WORKER_MEMORY_SCOPES,
  createDefaultWorkersConfig,
  isRegisteredDriverId,
  isValidWorkerEffort,
  isValidWorkerMode,
  isValidWorkerModelSlug,
  normalizeDriverPriority,
  parseConfiguredProbeTimeoutMs,
  type BuiltinSlotId,
  type WorkerExecutionSnapshot,
  type WorkerMemoryScope,
  type WorkerSlotSpec,
  type WorkersConfigSnapshot,
};

function parseV2BuiltinSlot(
  slotId: BuiltinSlotId,
  raw: unknown,
): { readonly ok: true; readonly spec: WorkerSlotSpec } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) return { ok: false, reason: 'slot_not_object' };
  for (const key of Object.keys(raw)) {
    if (!V2_SLOT_ALLOWED_KEYS.has(key)) return { ok: false, reason: `unknown_slot_field:${key}` };
  }

  const def = BUILTIN_SLOT_DEFAULTS[slotId];
  let adapter: CanonicalDriverId = def.adapter;
  if (raw['adapter'] !== undefined) {
    if (!isRegisteredDriverId(raw['adapter'])) return { ok: false, reason: 'invalid_adapter' };
    adapter = raw['adapter'];
  }

  const meta = WORKER_DRIVER_META[adapter];
  const sameDriver = adapter === def.adapter;

  if (slotId === 'gpt-expert' && adapter === 'codex-gpt') {
    if (raw['label'] !== undefined || raw['purposeHint'] !== undefined) {
      return { ok: false, reason: 'gpt_expert_codex_label_immutable' };
    }
  }

  const hasModel = Object.prototype.hasOwnProperty.call(raw, 'model') && raw['model'] !== undefined;
  const hasEffort = Object.prototype.hasOwnProperty.call(raw, 'effort') && raw['effort'] !== undefined;
  let model: string | null;
  let effort: string | null;

  if (sameDriver) {
    if (hasModel) {
      if (raw['model'] === null) {
        if (adapter === 'agy-acp') return { ok: false, reason: 'agy_model_required' };
        model = null;
      } else if (isValidWorkerModelSlug(raw['model'])) {
        model = raw['model'];
      } else {
        return { ok: false, reason: 'invalid_model' };
      }
    } else {
      model = def.model;
    }

    if (hasEffort) {
      if (raw['effort'] === null) {
        if (adapter === 'agy-acp') return { ok: false, reason: 'agy_effort_required' };
        effort = null;
      } else if (isValidWorkerEffort(adapter, raw['effort'])) {
        effort = raw['effort'];
      } else {
        return { ok: false, reason: 'invalid_effort' };
      }
    } else {
      effort = def.effort;
    }
  } else if (adapter === 'agy-acp') {
    if (!hasModel || !isValidWorkerModelSlug(raw['model'])) {
      return { ok: false, reason: 'agy_rebind_requires_model' };
    }
    if (!hasEffort || !isValidWorkerEffort('agy-acp', raw['effort'])) {
      return { ok: false, reason: 'agy_rebind_requires_effort' };
    }
    model = raw['model'];
    effort = raw['effort'];
  } else {
    if (!hasModel || raw['model'] === null) model = null;
    else if (isValidWorkerModelSlug(raw['model'])) model = raw['model'];
    else return { ok: false, reason: 'invalid_model' };

    if (!hasEffort || raw['effort'] === null) effort = null;
    else if (isValidWorkerEffort(adapter, raw['effort'])) effort = raw['effort'];
    else return { ok: false, reason: 'invalid_effort' };
  }

  let mode: string | null = meta.mode;
  if (Object.prototype.hasOwnProperty.call(raw, 'mode') && raw['mode'] !== undefined) {
    if (raw['mode'] === null) {
      mode = null;
    } else if (isValidWorkerMode(raw['mode'])) {
      mode = raw['mode'];
    } else {
      return { ok: false, reason: 'invalid_mode' };
    }
  }

  let memoryScope: WorkerMemoryScope = meta.capabilities.defaultMemoryScope;
  if (raw['memoryScope'] !== undefined) {
    if (!isValidMemoryScope(raw['memoryScope'])) return { ok: false, reason: 'invalid_memory_scope' };
    memoryScope = raw['memoryScope'];
  }

  let inlinePeer: boolean;
  if (raw['inlinePeer'] !== undefined) {
    if (typeof raw['inlinePeer'] !== 'boolean') return { ok: false, reason: 'invalid_inline_peer' };
    if (raw['inlinePeer'] === true && !meta.capabilities.inlinePeer) {
      return { ok: false, reason: 'inline_peer_unsupported' };
    }
    inlinePeer = raw['inlinePeer'];
  } else {
    inlinePeer = meta.capabilities.inlinePeer ? def.inlinePeer : false;
  }

  if (raw['enabled'] !== undefined && typeof raw['enabled'] !== 'boolean') {
    return { ok: false, reason: 'invalid_enabled' };
  }
  const labelRes = normalizeLabelOrHint(raw['label'], def.label, 'label');
  if (!labelRes.ok) return labelRes;
  const hintRes = normalizeLabelOrHint(raw['purposeHint'], def.purposeHint, 'purposeHint');
  if (!hintRes.ok) return hintRes;

  return {
    ok: true,
    spec: Object.freeze({
      id: slotId,
      builtin: true,
      adapter,
      role: meta.role,
      mode,
      access: 'workspace-write',
      model,
      effort,
      label: labelRes.value,
      purposeHint: hintRes.value,
      enabled: (raw['enabled'] as boolean | undefined) ?? true,
      memoryScope,
      inlinePeer,
      capabilities: meta.capabilities,
    }),
  };
}

function parseV2Preset(
  raw: unknown,
): { readonly ok: true; readonly spec: WorkerSlotSpec } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) return { ok: false, reason: 'preset_not_object' };
  for (const key of Object.keys(raw)) {
    if (!V2_PRESET_ALLOWED_KEYS.has(key)) return { ok: false, reason: `unknown_preset_field:${key}` };
  }
  const id = raw['id'];
  if (typeof id !== 'string' || !CUSTOM_PRESET_ID_RE.test(id)) {
    return { ok: false, reason: 'invalid_preset_id' };
  }

  let adapter: CanonicalDriverId = 'agy-acp';
  if (raw['adapter'] !== undefined) {
    if (!isRegisteredDriverId(raw['adapter'])) return { ok: false, reason: 'invalid_preset_adapter' };
    adapter = raw['adapter'];
  }
  const meta = WORKER_DRIVER_META[adapter];

  let model: string | null = null;
  if (raw['model'] !== undefined && raw['model'] !== null) {
    if (!isValidWorkerModelSlug(raw['model'])) return { ok: false, reason: 'invalid_preset_model' };
    model = raw['model'];
  }

  let effort: string | null = null;
  if (raw['effort'] !== undefined && raw['effort'] !== null) {
    if (!isValidWorkerEffort(adapter, raw['effort'])) {
      return { ok: false, reason: 'invalid_preset_effort' };
    }
    effort = raw['effort'];
  }

  let mode: string | null = meta.mode;
  if (Object.prototype.hasOwnProperty.call(raw, 'mode') && raw['mode'] !== undefined) {
    if (raw['mode'] === null) {
      mode = null;
    } else if (isValidWorkerMode(raw['mode'])) {
      mode = raw['mode'];
    } else {
      return { ok: false, reason: 'invalid_preset_mode' };
    }
  }

  let memoryScope: WorkerMemoryScope = meta.capabilities.defaultMemoryScope;
  if (raw['memoryScope'] !== undefined) {
    if (!isValidMemoryScope(raw['memoryScope'])) {
      return { ok: false, reason: 'invalid_preset_memory_scope' };
    }
    memoryScope = raw['memoryScope'];
  }

  let inlinePeer = false;
  if (raw['inlinePeer'] !== undefined) {
    if (typeof raw['inlinePeer'] !== 'boolean') {
      return { ok: false, reason: 'invalid_preset_inline_peer' };
    }
    if (raw['inlinePeer'] === true && !meta.capabilities.inlinePeer) {
      return { ok: false, reason: 'inline_peer_unsupported' };
    }
    inlinePeer = raw['inlinePeer'];
  }

  if (raw['enabled'] !== undefined && typeof raw['enabled'] !== 'boolean') {
    return { ok: false, reason: 'invalid_preset_enabled' };
  }
  const labelRes = normalizeLabelOrHint(raw['label'], id, 'label');
  if (!labelRes.ok) return labelRes;
  const hintRes = normalizeLabelOrHint(raw['purposeHint'], '自定义 Worker 预设', 'purposeHint');
  if (!hintRes.ok) return hintRes;

  return {
    ok: true,
    spec: Object.freeze({
      id,
      builtin: false,
      adapter,
      role: meta.role,
      mode,
      access: 'workspace-write',
      model,
      effort,
      label: labelRes.value,
      purposeHint: hintRes.value,
      enabled: (raw['enabled'] as boolean | undefined) ?? true,
      memoryScope,
      inlinePeer,
      capabilities: meta.capabilities,
    }),
  };
}

function collectDuplicateFoldedPresetIds(items: readonly unknown[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (isPlainRecord(item) && typeof item['id'] === 'string') {
      const folded = item['id'].toLowerCase();
      counts.set(folded, (counts.get(folded) ?? 0) + 1);
    }
  }
  const dups = new Set<string>();
  for (const [k, c] of counts) {
    if (c > 1) dups.add(k);
  }
  return dups;
}

function parseV1ConfigToV2InMemory(
  raw: Record<string, unknown>,
  revision: number,
  previous: WorkersConfigSnapshot | undefined,
): WorkersConfigSnapshot {
  const warnings: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!V1_TOP_LEVEL_KEYS.has(key)) {
      if (key === 'driverPriority' || key === 'probeTimeoutMs') {
        const fb = previous ?? createDefaultWorkersConfig();
        return Object.freeze({
          ...fb,
          workerWarnings: Object.freeze([...fb.workerWarnings, `v1_rejects_v2_field:${key}`]),
        });
      }
      warnings.push(`unknown_top_level_field:${key}`);
    }
  }

  const slotMap: Record<BuiltinSlotId, WorkerSlotSpec> = {
    worker: buildBuiltinDefaultSpec('worker'),
    'heavy-worker': buildBuiltinDefaultSpec('heavy-worker'),
    'agy-expert': buildBuiltinDefaultSpec('agy-expert'),
    'gpt-expert': buildBuiltinDefaultSpec('gpt-expert'),
  };

  if (raw['slots'] !== undefined) {
    if (!isPlainRecord(raw['slots'])) {
      warnings.push('invalid_slots:fallback_default');
    } else {
      for (const [slotKey, slotVal] of Object.entries(raw['slots'])) {
        if (!(BUILTIN_SLOT_IDS as readonly string[]).includes(slotKey)) {
          warnings.push(`unknown_slot:${slotKey}`);
          continue;
        }
        const slotId = slotKey as BuiltinSlotId;
        if (!isPlainRecord(slotVal)) {
          warnings.push(`invalid_slot:${slotId}:slot_not_object`);
          slotMap[slotId] = buildIsolatedBuiltinSlotSpec(slotId, slotVal, 'slot_not_object');
          continue;
        }
        const badKey = Object.keys(slotVal).find((k) => !V1_SLOT_ALLOWED_KEYS.has(k));
        if (badKey) {
          const reason = `v1_field_unsupported:${badKey}`;
          warnings.push(`invalid_slot:${slotId}:${reason}`);
          slotMap[slotId] = buildIsolatedBuiltinSlotSpec(slotId, slotVal, reason);
          continue;
        }
        if (slotId !== 'gpt-expert' && (slotVal['model'] !== undefined) !== (slotVal['effort'] !== undefined)) {
          const reason = 'v1_model_effort_must_be_paired';
          warnings.push(`invalid_slot:${slotId}:${reason}`);
          slotMap[slotId] = buildIsolatedBuiltinSlotSpec(slotId, slotVal, reason);
          continue;
        }
        const parsed = parseV2BuiltinSlot(slotId, slotVal);
        if (!parsed.ok) {
          warnings.push(`invalid_slot:${slotId}:${parsed.reason}`);
          slotMap[slotId] = buildIsolatedBuiltinSlotSpec(slotId, slotVal, parsed.reason);
        } else {
          slotMap[slotId] = parsed.spec;
        }
      }
    }
  }

  const presets: WorkerSlotSpec[] = [];
  if (raw['presets'] !== undefined) {
    if (!Array.isArray(raw['presets'])) {
      warnings.push('invalid_presets:ignored');
    } else {
      const dups = collectDuplicateFoldedPresetIds(raw['presets']);
      const warnedDup = new Set<string>();
      for (const item of raw['presets']) {
        if (!isPlainRecord(item)) {
          warnings.push('invalid_preset:not_object');
          continue;
        }
        const badKey = Object.keys(item).find((k) => !V1_PRESET_ALLOWED_KEYS.has(k));
        if (badKey) {
          warnings.push(`invalid_preset:v1_field_unsupported:${badKey}`);
          continue;
        }
        const rawId = item['id'];
        if (typeof rawId === 'string' && dups.has(rawId.toLowerCase())) {
          const folded = rawId.toLowerCase();
          if (!warnedDup.has(folded)) {
            warnedDup.add(folded);
            warnings.push(`duplicate_preset_id_group_disabled:${folded}`);
          }
          continue;
        }
        const adapter = item['adapter'] ?? 'agy-acp';
        if (adapter !== 'agy-acp') {
          warnings.push(`invalid_preset:${String(rawId ?? '?')}:v1_preset_agy_only`);
          continue;
        }
        if (!isValidWorkerModelSlug(item['model']) || !isValidWorkerEffort('agy-acp', item['effort'])) {
          warnings.push(`invalid_preset:${String(rawId ?? '?')}:v1_preset_requires_model_and_effort`);
          continue;
        }
        const parsed = parseV2Preset({ ...item, adapter: 'agy-acp', memoryScope: null, inlinePeer: false });
        if (!parsed.ok) {
          warnings.push(`invalid_preset:${String(rawId ?? '?')}:${parsed.reason}`);
          continue;
        }
        if (presets.length >= MAX_CUSTOM_PRESETS) {
          warnings.push(`preset_limit_exceeded:${parsed.spec.id}`);
          continue;
        }
        presets.push(parsed.spec);
      }
    }
  }

  return Object.freeze({
    schemaVersion: 2,
    revision,
    normalizedFromV1: true,
    driverPriority: DEFAULT_DRIVER_PRIORITY,
    probeTimeoutMs: null,
    slots: Object.freeze(slotMap),
    presets: Object.freeze(presets),
    workerWarnings: Object.freeze(warnings),
  });
}

export interface ParseWorkersConfigOptions {
  readonly previous?: WorkersConfigSnapshot;
}

/** 解析并校验 workers.json（支持 v2 封闭 Schema 与 v1 仅内存归一化为 v2，局部错误隔离回退）。 */
export function parseWorkersConfig(
  raw: unknown,
  options: ParseWorkersConfigOptions = {},
): WorkersConfigSnapshot {
  // 仅 undefined（文件缺失）静默使用内置默认；JSON null 属于损坏配置，须沿用 previous 并告警
  if (raw === undefined) return createDefaultWorkersConfig();

  const fallback = (reason: string): WorkersConfigSnapshot => {
    const base = options.previous ?? createDefaultWorkersConfig();
    return Object.freeze({ ...base, workerWarnings: Object.freeze([...base.workerWarnings, reason]) });
  };

  if (!isPlainRecord(raw)) return fallback('workers_config_corrupt:root_not_object');

  const schemaVersion = raw['schemaVersion'];
  const revision = raw['revision'];
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    return fallback('workers_config_invalid:revision');
  }
  if (schemaVersion === 1) return parseV1ConfigToV2InMemory(raw, revision, options.previous);
  if (schemaVersion !== 2) return fallback(`workers_config_invalid:schemaVersion:${String(schemaVersion)}`);

  const warnings: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!V2_TOP_LEVEL_KEYS.has(key)) warnings.push(`unknown_top_level_field:${key}`);
  }

  const driverPriority = normalizeDriverPriority(raw['driverPriority'], warnings);
  let probeTimeoutMs: number | null = null;
  if (raw['probeTimeoutMs'] !== undefined) {
    const parsedTimeout = parseConfiguredProbeTimeoutMs(raw['probeTimeoutMs']);
    if (parsedTimeout === null) {
      warnings.push('invalid_probe_timeout_ms:fallback_default');
    } else {
      probeTimeoutMs = parsedTimeout;
    }
  }
  const slotMap: Record<BuiltinSlotId, WorkerSlotSpec> = {
    worker: buildBuiltinDefaultSpec('worker'),
    'heavy-worker': buildBuiltinDefaultSpec('heavy-worker'),
    'agy-expert': buildBuiltinDefaultSpec('agy-expert'),
    'gpt-expert': buildBuiltinDefaultSpec('gpt-expert'),
  };

  if (raw['slots'] !== undefined) {
    if (!isPlainRecord(raw['slots'])) {
      warnings.push('invalid_slots:fallback_default');
    } else {
      for (const [slotKey, slotVal] of Object.entries(raw['slots'])) {
        if (!(BUILTIN_SLOT_IDS as readonly string[]).includes(slotKey)) {
          warnings.push(`unknown_slot:${slotKey}`);
          continue;
        }
        const slotId = slotKey as BuiltinSlotId;
        const parsed = parseV2BuiltinSlot(slotId, slotVal);
        if (!parsed.ok) {
          warnings.push(`invalid_slot:${slotId}:${parsed.reason}`);
          slotMap[slotId] = buildIsolatedBuiltinSlotSpec(slotId, slotVal, parsed.reason, {
            allowRawAdapter: true,
          });
        } else {
          slotMap[slotId] = parsed.spec;
        }
      }
    }
  }

  const presets: WorkerSlotSpec[] = [];
  if (raw['presets'] !== undefined) {
    if (!Array.isArray(raw['presets'])) {
      warnings.push('invalid_presets:ignored');
    } else {
      const dups = collectDuplicateFoldedPresetIds(raw['presets']);
      const warnedDup = new Set<string>();
      for (const item of raw['presets']) {
        if (isPlainRecord(item) && typeof item['id'] === 'string' && dups.has(item['id'].toLowerCase())) {
          const folded = item['id'].toLowerCase();
          if (!warnedDup.has(folded)) {
            warnedDup.add(folded);
            warnings.push(`duplicate_preset_id_group_disabled:${folded}`);
          }
          continue;
        }
        const parsed = parseV2Preset(item);
        if (!parsed.ok) {
          const pid = isPlainRecord(item) && typeof item['id'] === 'string' ? item['id'] : '?';
          warnings.push(`invalid_preset:${pid}:${parsed.reason}`);
          continue;
        }
        if (presets.length >= MAX_CUSTOM_PRESETS) {
          warnings.push(`preset_limit_exceeded:${parsed.spec.id}`);
          continue;
        }
        presets.push(parsed.spec);
      }
    }
  }

  return Object.freeze({
    schemaVersion: 2,
    revision,
    normalizedFromV1: false,
    driverPriority,
    probeTimeoutMs,
    slots: Object.freeze(slotMap),
    presets: Object.freeze(presets),
    workerWarnings: Object.freeze(warnings),
  });
}

export function listWorkersSortedByPriority(
  config: WorkersConfigSnapshot,
): readonly WorkerSlotSpec[] {
  const all: WorkerSlotSpec[] = [
    config.slots.worker,
    config.slots['heavy-worker'],
    config.slots['agy-expert'],
    config.slots['gpt-expert'],
    ...config.presets,
  ];
  const rank = new Map<CanonicalDriverId, number>();
  config.driverPriority.forEach((d, idx) => rank.set(d, idx));
  return all
    .map((item, idx) => ({ item, idx, r: rank.get(item.adapter) ?? 99 }))
    .sort((a, b) => (a.r !== b.r ? a.r - b.r : a.idx - b.idx))
    .map((entry) => entry.item);
}

export interface RecommendWorkerAlternativesOptions {
  readonly requiredCapabilities?: DriverCapabilitiesRequirement;
  readonly driverCapabilities?: Readonly<
    Record<string, Partial<DriverStaticCapabilities> | undefined>
  >;
}

/**
 * 按 driverPriority 稳定排序推荐可用替代 Worker 槽位（仅作报错建议，严禁自动换驱动）：
 * - 省略第 4 参时与历史 3 参行为 100% 兼容；
 * - 传入 requiredCapabilities 时对全部 6 项能力执行静态 × 实探交集过滤（布尔项只收窄不放宽），
 *   且 requiredCapabilities.inlinePeer === true 时同步要求槽位自身 w.inlinePeer === true。
 */
export function recommendWorkerAlternatives(
  config: WorkersConfigSnapshot,
  excludeWorkerId: string,
  driverAvailable: Readonly<Record<string, boolean>>,
  options?: RecommendWorkerAlternativesOptions,
): readonly string[] {
  const required = options?.requiredCapabilities;
  const driverCapabilities = options?.driverCapabilities;
  return listWorkersSortedByPriority(config)
    .filter((w) => {
      if (
        w.id === excludeWorkerId ||
        !w.enabled ||
        Boolean(w.invalidReason) ||
        driverAvailable[w.adapter] === false
      ) {
        return false;
      }
      if (!required) return true;
      if (required.inlinePeer === true && w.inlinePeer !== true) {
        return false;
      }
      const effectiveCaps = narrowDriverCapabilities(
        w.capabilities,
        driverCapabilities?.[w.adapter],
      );
      return checkDriverCapabilityRequirements(effectiveCaps, required).length === 0;
    })
    .map((w) => w.id);
}

export function resolveWorkerSlot(config: WorkersConfigSnapshot, workerId: string): WorkerSlotSpec {
  const clean = typeof workerId === 'string' ? workerId.trim() : '';
  if ((BUILTIN_SLOT_IDS as readonly string[]).includes(clean)) {
    const slot = config.slots[clean as BuiltinSlotId];
    if (slot.explicitlyDisabled === true || (!slot.enabled && !slot.invalidReason)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `Worker ${clean} 已被禁用。`, {
        reason: 'worker_disabled',
        details: {
          workerId: clean,
          ...(slot.invalidReason ? { invalidReason: slot.invalidReason } : {}),
        },
      });
    }
    if (slot.invalidReason) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `Worker ${clean} 配置非法，已局部隔离：${slot.invalidReason}`,
        {
          reason: 'worker_config_invalid',
          details: { workerId: clean, invalidReason: slot.invalidReason },
        },
      );
    }
    return slot;
  }

  const preset = config.presets.find((p) => p.id === clean);
  if (!preset) {
    const isCustom = clean.startsWith('custom-');
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      isCustom ? `找不到自定义 Worker 预设：${clean}` : `未知 Worker：${clean}`,
      { reason: isCustom ? 'worker_preset_missing' : 'unknown_worker', details: { workerId: clean } },
    );
  }
  if (!preset.enabled) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `Worker 预设 ${clean} 已被禁用。`, {
      reason: 'worker_disabled',
      details: { workerId: clean },
    });
  }
  return preset;
}

export function buildWorkerExecutionSnapshot(
  worker: WorkerSlotSpec,
  registryRevision: number,
  overrides?: {
    readonly model?: string | null;
    readonly thoughtLevel?: string | null;
    readonly mode?: string | null;
    readonly memoryScope?: WorkerMemoryScope;
    readonly inlinePeer?: boolean;
  },
): WorkerExecutionSnapshot {
  return Object.freeze({
    snapshotVersion: 1,
    workerId: worker.id,
    label: worker.label,
    registryRevision,
    adapter: worker.adapter,
    role: worker.role,
    model: overrides?.model !== undefined ? overrides.model : worker.model,
    thoughtLevel: overrides?.thoughtLevel !== undefined ? overrides.thoughtLevel : worker.effort,
    mode: overrides?.mode !== undefined ? overrides.mode : worker.mode,
    access: worker.access,
    memoryScope: overrides?.memoryScope !== undefined ? overrides.memoryScope : worker.memoryScope,
    inlinePeer:
      overrides?.inlinePeer !== undefined
        ? overrides.inlinePeer && worker.capabilities.inlinePeer
        : worker.inlinePeer,
    capabilities: worker.capabilities,
  });
}
