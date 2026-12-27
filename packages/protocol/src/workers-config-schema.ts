// packages/protocol/src/workers-config-schema.ts — workers.json v2 类型定义、静态能力表、内置四槽默认表与字段校验器（零 node:*、零 DOM）

import {
  CANONICAL_DRIVER_IDS,
  STATIC_DRIVER_CAPABILITIES,
  type CanonicalDriverId,
  type DriverStaticCapabilities,
} from './drivers.ts';

export type WorkerMemoryScope = 'run' | 'case' | 'project' | 'worker' | null;

export const WORKER_MEMORY_SCOPES = Object.freeze([
  'run',
  'case',
  'project',
  'worker',
] as const);

export const BUILTIN_SLOT_IDS = Object.freeze([
  'worker',
  'heavy-worker',
  'agy-expert',
  'gpt-expert',
] as const);

export type BuiltinSlotId = (typeof BUILTIN_SLOT_IDS)[number];

export const DEFAULT_DRIVER_PRIORITY: readonly CanonicalDriverId[] = Object.freeze([
  'agy-acp',
  'codex-gpt',
  'hermes-acp',
]);

export const MAX_CUSTOM_PRESETS = 16;

export const DEFAULT_DRIVER_PROBE_TIMEOUT_MS = 15_000;
export const MIN_DRIVER_PROBE_TIMEOUT_MS = 1_000;
export const MAX_DRIVER_PROBE_TIMEOUT_MS = 60_000;

export function parseConfiguredProbeTimeoutMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  if (value < MIN_DRIVER_PROBE_TIMEOUT_MS || value > MAX_DRIVER_PROBE_TIMEOUT_MS) return null;
  return value;
}

export const CUSTOM_PRESET_ID_RE = /^custom-[a-z0-9][a-z0-9-]{0,24}$/;
const AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const GENERIC_EFFORT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,127}$/;
const WORKER_MODE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

export const V2_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'revision',
  'driverPriority',
  'probeTimeoutMs',
  'slots',
  'presets',
]);

export const V1_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'revision', 'slots', 'presets']);

export const V1_SLOT_ALLOWED_KEYS = new Set([
  'model',
  'effort',
  'label',
  'purposeHint',
  'enabled',
]);

export const V2_SLOT_ALLOWED_KEYS = new Set([
  'adapter',
  'model',
  'effort',
  'mode',
  'label',
  'purposeHint',
  'enabled',
  'memoryScope',
  'inlinePeer',
]);

export const V1_PRESET_ALLOWED_KEYS = new Set([
  'id',
  'adapter',
  'model',
  'effort',
  'label',
  'purposeHint',
  'enabled',
]);

export const V2_PRESET_ALLOWED_KEYS = new Set([
  'id',
  'adapter',
  'model',
  'effort',
  'mode',
  'label',
  'purposeHint',
  'enabled',
  'memoryScope',
  'inlinePeer',
]);

export interface DriverRuntimeMeta {
  readonly adapter: CanonicalDriverId;
  readonly role: 'acp' | 'gpt' | 'hermes';
  readonly mode: 'auto' | null;
  readonly capabilities: DriverStaticCapabilities;
}

export const WORKER_DRIVER_META: Readonly<Record<CanonicalDriverId, DriverRuntimeMeta>> =
  Object.freeze({
    'agy-acp': Object.freeze({
      adapter: 'agy-acp',
      role: 'acp',
      mode: 'auto',
      capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    }),
    'codex-gpt': Object.freeze({
      adapter: 'codex-gpt',
      role: 'gpt',
      mode: null,
      capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
    }),
    'hermes-acp': Object.freeze({
      adapter: 'hermes-acp',
      role: 'hermes',
      mode: null,
      capabilities: STATIC_DRIVER_CAPABILITIES['hermes-acp'],
    }),
  });

export interface WorkerSlotSpec {
  readonly id: string;
  readonly builtin: boolean;
  readonly adapter: CanonicalDriverId;
  readonly role: 'acp' | 'gpt' | 'hermes';
  readonly mode: string | null;
  readonly access: 'workspace-write';
  readonly model: string | null;
  readonly effort: string | null;
  readonly label: string;
  readonly purposeHint: string;
  readonly enabled: boolean;
  readonly explicitlyDisabled?: boolean;
  readonly invalidReason?: string | null;
  readonly memoryScope: WorkerMemoryScope;
  readonly inlinePeer: boolean;
  readonly capabilities: DriverStaticCapabilities;
}

export interface WorkersConfigSnapshot {
  readonly schemaVersion: 2;
  readonly revision: number;
  readonly normalizedFromV1: boolean;
  readonly driverPriority: readonly CanonicalDriverId[];
  readonly probeTimeoutMs: number | null;
  readonly slots: Readonly<Record<BuiltinSlotId, WorkerSlotSpec>>;
  readonly presets: readonly WorkerSlotSpec[];
  readonly workerWarnings: readonly string[];
}

export interface WorkerExecutionSnapshot {
  readonly snapshotVersion: 1;
  readonly workerId: string;
  readonly label: string;
  readonly registryRevision: number;
  readonly adapter: CanonicalDriverId;
  readonly role: 'acp' | 'gpt' | 'hermes';
  readonly model: string | null;
  readonly thoughtLevel: string | null;
  readonly mode: string | null;
  readonly access: 'workspace-write';
  readonly memoryScope: WorkerMemoryScope;
  readonly inlinePeer: boolean;
  readonly capabilities: DriverStaticCapabilities;
}

export interface BuiltinSlotDefault {
  readonly id: BuiltinSlotId;
  readonly adapter: CanonicalDriverId;
  readonly model: string | null;
  readonly effort: string | null;
  readonly inlinePeer: boolean;
  readonly label: string;
  readonly purposeHint: string;
}

export const BUILTIN_SLOT_DEFAULTS: Readonly<Record<BuiltinSlotId, BuiltinSlotDefault>> =
  Object.freeze({
    worker: Object.freeze({
      id: 'worker',
      adapter: 'agy-acp',
      model: 'gemini-helium',
      effort: 'high',
      inlinePeer: true,
      label: 'Worker',
      purposeHint: '日常编码与快速协作主力',
    }),
    'heavy-worker': Object.freeze({
      id: 'heavy-worker',
      adapter: 'agy-acp',
      model: 'gemini-helium',
      effort: 'xhigh',
      inlinePeer: true,
      label: 'Heavy Worker',
      purposeHint: '高推理深度实现与复杂改动',
    }),
    'agy-expert': Object.freeze({
      id: 'agy-expert',
      adapter: 'agy-acp',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      inlinePeer: true,
      label: 'AGY Expert',
      purposeHint: '深度架构设计与疑难攻坚',
    }),
    'gpt-expert': Object.freeze({
      id: 'gpt-expert',
      adapter: 'codex-gpt',
      model: null,
      effort: null,
      inlinePeer: false,
      label: 'GPT Expert',
      purposeHint: 'Codex 异构审查与独立核验',
    }),
  });

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRegisteredDriverId(value: unknown): value is CanonicalDriverId {
  return typeof value === 'string' && (CANONICAL_DRIVER_IDS as readonly string[]).includes(value);
}

export function isValidWorkerModelSlug(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!MODEL_SLUG_RE.test(value)) return false;
  if (value.endsWith(':') || value.endsWith('/')) return false;
  if (value.includes('::') || value.includes('//') || value.includes(':/') || value.includes('/:')) {
    return false;
  }
  return true;
}

export function isValidWorkerEffort(adapter: CanonicalDriverId, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (adapter === 'agy-acp') return AGY_EFFORTS.has(value);
  return GENERIC_EFFORT_RE.test(value);
}

/** 校验 workers.json v2 槽位/预设 mode 字段（非空受控模式标识，拒绝 any/all、空白、控制字符与超长串）。 */
export function isValidWorkerMode(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!WORKER_MODE_RE.test(value)) return false;
  const lower = value.toLowerCase();
  if (lower === 'any' || lower === 'all') return false;
  return true;
}

export function isValidMemoryScope(value: unknown): value is WorkerMemoryScope {
  if (value === null) return true;
  return typeof value === 'string' && (WORKER_MEMORY_SCOPES as readonly string[]).includes(value);
}

export function buildBuiltinDefaultSpec(slotId: BuiltinSlotId): WorkerSlotSpec {
  const def = BUILTIN_SLOT_DEFAULTS[slotId];
  const meta = WORKER_DRIVER_META[def.adapter];
  return Object.freeze({
    id: def.id,
    builtin: true,
    adapter: def.adapter,
    role: meta.role,
    mode: meta.mode,
    access: 'workspace-write',
    model: def.model,
    effort: def.effort,
    label: def.label,
    purposeHint: def.purposeHint,
    enabled: true,
    memoryScope: meta.capabilities.defaultMemoryScope,
    inlinePeer: def.inlinePeer,
    capabilities: meta.capabilities,
  });
}

/**
 * 构造非法内置槽位的局部隔离规格（严禁回落为默认 enabled: true 或默认模型/推理档位）：
 * - 显式 enabled: false 且含非法字段 -> 保留禁用状态（explicitlyDisabled: true）并携带 invalidReason 诊断；
 * - 未显式禁用但含非法字段 -> 局部隔离为不可派发（enabled: false + invalidReason）。
 */
export function buildIsolatedBuiltinSlotSpec(
  slotId: BuiltinSlotId,
  raw: unknown,
  reason: string,
  options: { readonly allowRawAdapter?: boolean } = {},
): WorkerSlotSpec {
  const def = BUILTIN_SLOT_DEFAULTS[slotId];
  const rawRecord = isPlainRecord(raw) ? raw : null;
  const explicitlyDisabled = rawRecord !== null && rawRecord['enabled'] === false;
  const adapter: CanonicalDriverId =
    options.allowRawAdapter === true && rawRecord !== null && isRegisteredDriverId(rawRecord['adapter'])
      ? rawRecord['adapter']
      : def.adapter;
  const meta = WORKER_DRIVER_META[adapter];
  return Object.freeze({
    id: def.id,
    builtin: true,
    adapter,
    role: meta.role,
    mode: meta.mode,
    access: 'workspace-write',
    model: null,
    effort: null,
    label: def.label,
    purposeHint: def.purposeHint,
    enabled: false,
    ...(explicitlyDisabled ? { explicitlyDisabled: true } : {}),
    invalidReason: reason,
    memoryScope: meta.capabilities.defaultMemoryScope,
    inlinePeer: false,
    capabilities: meta.capabilities,
  });
}

export function createDefaultWorkersConfig(
  warnings: readonly string[] = [],
): WorkersConfigSnapshot {
  return Object.freeze({
    schemaVersion: 2,
    revision: 0,
    normalizedFromV1: false,
    driverPriority: DEFAULT_DRIVER_PRIORITY,
    probeTimeoutMs: null,
    slots: Object.freeze({
      worker: buildBuiltinDefaultSpec('worker'),
      'heavy-worker': buildBuiltinDefaultSpec('heavy-worker'),
      'agy-expert': buildBuiltinDefaultSpec('agy-expert'),
      'gpt-expert': buildBuiltinDefaultSpec('gpt-expert'),
    }),
    presets: Object.freeze([]),
    workerWarnings: Object.freeze([...warnings]),
  });
}

export function normalizeDriverPriority(
  raw: unknown,
  warnings: string[],
): readonly CanonicalDriverId[] {
  if (raw === undefined) return DEFAULT_DRIVER_PRIORITY;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) {
    warnings.push('invalid_driver_priority:fallback_default');
    return DEFAULT_DRIVER_PRIORITY;
  }
  const seen = new Set<CanonicalDriverId>();
  const out: CanonicalDriverId[] = [];
  for (const item of raw) {
    if (!isRegisteredDriverId(item) || seen.has(item)) {
      warnings.push('invalid_driver_priority:fallback_default');
      return DEFAULT_DRIVER_PRIORITY;
    }
    seen.add(item);
    out.push(item);
  }
  for (const d of DEFAULT_DRIVER_PRIORITY) {
    if (!seen.has(d)) out.push(d);
  }
  return Object.freeze(out);
}

export function normalizeLabelOrHint(
  value: unknown,
  fallback: string,
  fieldName: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'string') return { ok: false, reason: `invalid_${fieldName}` };
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 120) {
    return { ok: false, reason: `invalid_${fieldName}` };
  }
  return { ok: true, value: trimmed };
}
