// 可配置多档 Worker 纯注册表与冻结执行快照模块：零导入、零 Node 内置依赖、零副作用（与 primitives.mjs 同值对齐）。

export const WORKERS_SCHEMA_VERSION = 1;
export const WORKERS_V2_SCHEMA_VERSION = 2;
export const REGISTERED_DRIVERS = Object.freeze(['agy-acp', 'codex-gpt', 'hermes-acp']);
export const DEFAULT_DRIVER_PRIORITY = Object.freeze([...REGISTERED_DRIVERS]);

const MEMORY_SCOPES = Object.freeze(['run', 'case', 'project', 'worker']);

const DRIVER_CAPABILITIES = Object.freeze({
  'agy-acp': Object.freeze({
    adapter: 'agy-acp',
    role: 'acp',
    stop: 'process',
    inlinePeer: true,
    resumeSession: true,
    memoryIsolation: 'none',
    supportsImages: true,
    supportsWorktree: true,
    defaultMemoryScope: null,
  }),
  'codex-gpt': Object.freeze({
    adapter: 'codex-gpt',
    role: 'gpt',
    stop: 'external',
    inlinePeer: false,
    resumeSession: true,
    memoryIsolation: 'none',
    supportsImages: false,
    supportsWorktree: true,
    defaultMemoryScope: null,
  }),
  'hermes-acp': Object.freeze({
    adapter: 'hermes-acp',
    role: 'hermes',
    stop: 'protocol',
    inlinePeer: true,
    resumeSession: true,
    memoryIsolation: 'session_rules',
    supportsImages: false,
    supportsWorktree: true,
    defaultMemoryScope: 'case',
  }),
});

const WORKER_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
const WORKER_PURPOSE_HINTS = Object.freeze([
  'quick_task',
  'implementation',
  'deep_reasoning',
  'expert_reasoning',
  'independent_review',
]);

export const BUILTIN_SLOT_IDS = Object.freeze(['worker', 'heavy-worker', 'agy-expert', 'gpt-expert']);

const WORKER_MODEL_SLUG_RE = /^(?=.{2,128}$)[A-Za-z0-9][A-Za-z0-9._-]*(?:[:/][A-Za-z0-9][A-Za-z0-9._-]*)*$/;
export const GPT_EFFORT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const CUSTOM_WORKER_ID_RE = /^custom-[a-z0-9][a-z0-9-]{0,24}$/;
export const ACP_WORKER_SELECTOR_RE = /^(worker|heavy-worker|agy-expert|custom-[a-z0-9][a-z0-9-]{0,24})$/;
export const SALON_PEER_PROFILE_RE = /^(worker|heavy-worker|agy-expert|gpt-expert|custom-[a-z0-9][a-z0-9-]{0,24})$/;

export const WORKERS_FILENAME = 'workers.json';
export const MAX_CUSTOM_PRESETS = 16;
export const ALLOWED_WORKERS_V1_TOP_LEVEL_KEYS = Object.freeze([
  'schemaVersion',
  'revision',
  'slots',
  'presets',
]);
export const ALLOWED_WORKERS_TOP_LEVEL_KEYS = Object.freeze([
  'schemaVersion',
  'revision',
  'driverPriority',
  'slots',
  'presets',
]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * 已知模型 slug 的人类可读简称映射；未知新 slug 透明原样展示。
 */
const MODEL_DISPLAY_NAMES = Object.freeze({
  'gemini-helium': 'Helium',
  'gemini-4-neon': 'Neon',
  'gemini-4-carbon': 'Carbon',
  'gemini-4-hydrogen': 'Hydrogen',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
});

/**
 * 内置默认 4 档 Worker 定义（不可变）。
 */
export const DEFAULT_WORKERS = Object.freeze([
  Object.freeze({
    id: 'worker',
    label: '主力 Worker',
    kind: 'slot',
    adapter: 'agy-acp',
    role: 'acp',
    model: 'gemini-helium',
    effort: 'high',
    mode: 'auto',
    access: 'workspace-write',
    purposeHint: 'implementation',
    enabled: true,
    inlinePeer: true,
  }),
  Object.freeze({
    id: 'heavy-worker',
    label: '重度 Worker',
    kind: 'slot',
    adapter: 'agy-acp',
    role: 'acp',
    model: 'gemini-helium',
    effort: 'xhigh',
    mode: 'auto',
    access: 'workspace-write',
    purposeHint: 'deep_reasoning',
    enabled: true,
    inlinePeer: true,
  }),
  Object.freeze({
    id: 'agy-expert',
    label: 'AGY 专家',
    kind: 'slot',
    adapter: 'agy-acp',
    role: 'acp',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    mode: 'auto',
    access: 'workspace-write',
    purposeHint: 'expert_reasoning',
    enabled: true,
    inlinePeer: true,
  }),
  Object.freeze({
    id: 'gpt-expert',
    label: 'GPT 专家',
    kind: 'slot',
    adapter: 'codex-gpt',
    role: 'gpt',
    model: null,
    effort: null,
    mode: null,
    access: 'workspace-write',
    purposeHint: 'independent_review',
    enabled: true,
    inlinePeer: false,
  }),
]);

export const DEFAULT_WORKERS_BY_ID = Object.freeze(
  Object.fromEntries(DEFAULT_WORKERS.map((w) => [w.id, w])),
);

/**
 * 不可变历史 5 代旧名规格（仅用于只读解码历史记录与旧 execution_json === null 行，严禁用于新派发与新沙龙）。
 */
export const LEGACY_PROFILE_SPECS = Object.freeze({
  gpt: Object.freeze({
    adapter: 'codex-gpt',
    profile: 'gpt',
    workerId: 'gpt',
    label: 'GPT',
    role: 'gpt',
    access: 'workspace-write',
    model: null,
    thoughtLevel: null,
    mode: null,
  }),
  'helium-high': Object.freeze({
    adapter: 'agy-acp',
    profile: 'helium-high',
    workerId: 'helium-high',
    label: 'Helium High',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-helium',
    thoughtLevel: 'high',
    mode: 'auto',
  }),
  'neon-xhigh': Object.freeze({
    adapter: 'agy-acp',
    profile: 'neon-xhigh',
    workerId: 'neon-xhigh',
    label: 'Neon XHigh',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
    mode: 'auto',
  }),
  'helium-medium': Object.freeze({
    adapter: 'agy-acp',
    profile: 'helium-medium',
    workerId: 'helium-medium',
    label: 'Helium Medium',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-helium',
    thoughtLevel: 'medium',
    mode: 'auto',
  }),
  'hydrogen-high': Object.freeze({
    adapter: 'agy-acp',
    profile: 'hydrogen-high',
    workerId: 'hydrogen-high',
    label: 'Hydrogen High',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-4-hydrogen',
    thoughtLevel: 'high',
    mode: 'auto',
  }),
});

const LEGACY_ACP_WORKER_IDS = new Set([
  'helium-high',
  'neon-xhigh',
  'helium-medium',
  'hydrogen-high',
]);
const LEGACY_GPT_WORKER_IDS = new Set(['gpt']);
const EMPTY_ID_SET = new Set();

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertClosedKeys(obj, allowedKeys, label) {
  if (!isPlainObject(obj)) {
    throw new Error(`${label} 必须是 JSON 对象。`);
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} 包含未允许字段：${key}`);
    }
  }
}

export function isValidWorkerModelSlug(value) {
  return typeof value === 'string' && !value.includes('..') && WORKER_MODEL_SLUG_RE.test(value);
}

export function isValidWorkerEffort(value) {
  return typeof value === 'string' && WORKER_EFFORTS.includes(value);
}

export function isValidGptWorkerEffort(value) {
  return typeof value === 'string' && GPT_EFFORT_SLUG_RE.test(value);
}

export function isValidCustomWorkerId(value) {
  return typeof value === 'string' && CUSTOM_WORKER_ID_RE.test(value);
}

export function isAcpWorkerSelector(value) {
  return typeof value === 'string' && ACP_WORKER_SELECTOR_RE.test(value);
}

export function isSalonPeerSelector(value) {
  return typeof value === 'string' && SALON_PEER_PROFILE_RE.test(value);
}

export function isValidRegisteredDriver(value) {
  return typeof value === 'string' && REGISTERED_DRIVERS.includes(value);
}

export function isValidMemoryScope(value) {
  return typeof value === 'string' && MEMORY_SCOPES.includes(value);
}

const DRIVER_RULES = Object.freeze({
  'agy-acp': Object.freeze({
    displayName: 'ACP',
    snapshotMode: 'auto',
    allowNullModelEffortForSlot: false,
    alwaysIncludeInlinePeer: false,
    legacyWorkerIds: LEGACY_ACP_WORKER_IDS,
    legacyNullOnlyIds: EMPTY_ID_SET,
    isValidEffort: isValidWorkerEffort,
  }),
  'codex-gpt': Object.freeze({
    displayName: 'GPT',
    snapshotMode: null,
    allowNullModelEffortForSlot: true,
    alwaysIncludeInlinePeer: false,
    legacyWorkerIds: LEGACY_GPT_WORKER_IDS,
    legacyNullOnlyIds: LEGACY_GPT_WORKER_IDS,
    isValidEffort: isValidGptWorkerEffort,
  }),
  'hermes-acp': Object.freeze({
    displayName: 'Hermes',
    snapshotMode: null,
    allowNullModelEffortForSlot: true,
    alwaysIncludeInlinePeer: true,
    legacyWorkerIds: EMPTY_ID_SET,
    legacyNullOnlyIds: EMPTY_ID_SET,
    isValidEffort: isValidGptWorkerEffort,
  }),
});

export function isValidDriverEffort(adapter, value) {
  if (typeof adapter !== 'string' || !Object.hasOwn(DRIVER_RULES, adapter)) return false;
  return DRIVER_RULES[adapter].isValidEffort(value);
}

/**
 * 内置槽位在指定驱动下是否允许自定义 label 与 purposeHint。
 */
export function slotAllowsLabelAndPurposeHint(slotId, adapter) {
  return slotId !== 'gpt-expert' || adapter !== 'codex-gpt';
}

/**
 * 指定驱动在 v2 内置槽位下是否允许 model / effort 留空（null 或省略）。
 */
export function slotAllowsNullModelEffort(adapter) {
  return typeof adapter === 'string' && Object.hasOwn(DRIVER_RULES, adapter)
    ? DRIVER_RULES[adapter].allowNullModelEffortForSlot
    : false;
}

/**
 * 判断自定义预设条目是否包含 v2 特性字段。
 */
export function isV2PresetEntry(preset) {
  if (!preset || typeof preset !== 'object') return false;
  return (
    (preset.adapter !== undefined && preset.adapter !== 'agy-acp') ||
    preset.model === null ||
    preset.model === undefined ||
    preset.effort === null ||
    preset.effort === undefined ||
    preset.memoryScope !== undefined ||
    preset.inlinePeer !== undefined
  );
}

/**
 * 判断内置槽位覆盖条目是否包含 v2 特性字段（与 parseWorkersConfigInternal 的 v1/v2 槽位规则对齐）。
 */
export function isV2SlotEntry(slot, slotId = undefined) {
  if (!slot || typeof slot !== 'object') return false;
  const hasModel = slot.model !== undefined;
  const hasEffort = slot.effort !== undefined;
  return (
    slot.adapter !== undefined ||
    slot.memoryScope !== undefined ||
    slot.inlinePeer !== undefined ||
    slot.model === null ||
    slot.effort === null ||
    (slotId !== 'gpt-expert' && hasModel !== hasEffort)
  );
}

/**
 * 判断 workers.json 配置对象是否使用了任意 v2 特性（供 ctl 写回统一判定 schemaVersion）。
 */
export function hasWorkersV2Feature(config) {
  if (!config || typeof config !== 'object') return false;
  if (config.driverPriority !== undefined) return true;
  if (Array.isArray(config.presets) && config.presets.some(isV2PresetEntry)) return true;
  if (
    config.slots &&
    typeof config.slots === 'object' &&
    Object.entries(config.slots).some(([slotId, slot]) => isV2SlotEntry(slot, slotId))
  ) {
    return true;
  }
  return false;
}

/**
 * 严格校验 workers.json.driverPriority（须为 REGISTERED_DRIVERS 的非空无重复有序子集或全量）。
 */
export function validateDriverPriority(raw, label = 'workers.json.driverPriority') {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} 必须为数组。`);
  }
  if (raw.length < 1 || raw.length > REGISTERED_DRIVERS.length) {
    throw new Error(`${label} 长度必须在 1..${REGISTERED_DRIVERS.length} 之间。`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isValidRegisteredDriver(item)) {
      throw new Error(`${label}[${i}] 必须为已注册驱动（${REGISTERED_DRIVERS.join(' | ')}）：${String(item)}`);
    }
    if (seen.has(item)) {
      throw new Error(`${label} 存在重复驱动：${item}`);
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

/**
 * 将可选 driverPriority 子集补齐为完整的默认优先顺序（未列驱动按 DEFAULT_DRIVER_PRIORITY 顺序追加）。
 */
export function resolveEffectiveDriverPriority(driverPriority = null) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(driverPriority)) {
    for (const item of driverPriority) {
      if (isValidRegisteredDriver(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  for (const driver of DEFAULT_DRIVER_PRIORITY) {
    if (!seen.has(driver)) {
      seen.add(driver);
      out.push(driver);
    }
  }
  return Object.freeze(out);
}

/**
 * 按 driverPriority 对 Worker 列表执行稳定排序（同驱动相对顺序不变，仅影响目录排序与提示）。
 */
export function sortWorkersByDriverPriority(workers, driverPriority = null) {
  const list = Array.isArray(workers) ? [...workers] : [];
  if (list.length <= 1) return list;
  const order = resolveEffectiveDriverPriority(driverPriority);
  const rank = (adapter) => {
    const idx = order.indexOf(adapter);
    return idx >= 0 ? idx : order.length;
  };
  return list.sort((a, b) => rank(a?.adapter) - rank(b?.adapter));
}

/**
 * 返回已注册驱动的静态能力声明（未知驱动诚实返回 null，绝不猜测降档）。
 */
export function getDriverCapabilities(adapter) {
  if (typeof adapter !== 'string' || !Object.hasOwn(DRIVER_CAPABILITIES, adapter)) {
    return null;
  }
  return DRIVER_CAPABILITIES[adapter];
}

function defaultMemoryScopeForDriver(adapter) {
  return getDriverCapabilities(adapter)?.defaultMemoryScope ?? null;
}

function driverDisplayName(adapter) {
  if (typeof adapter === 'string' && Object.hasOwn(DRIVER_RULES, adapter)) {
    return DRIVER_RULES[adapter].displayName;
  }
  return String(adapter || 'Worker');
}

function validateLabel(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`${label} 必须为字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 32 || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${label} 长度必须在 1..32 字符之间且不含控制字符。`);
  }
  return trimmed;
}

function validatePurposeHint(value, label) {
  if (typeof value !== 'string' || !WORKER_PURPOSE_HINTS.includes(value)) {
    throw new Error(`${label} 取值非法：${String(value)}`);
  }
  return value;
}

/**
 * 格式化模型 slug 为人类可读展示名；未知新 slug 透明原样展示。
 */
export function formatModelDisplayName(rawModel) {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const known = Object.hasOwn(MODEL_DISPLAY_NAMES, lower) ? MODEL_DISPLAY_NAMES[lower] : null;
  if (known) return known;
  const gptMatch = /^gpt-(.+)$/i.exec(trimmed);
  if (gptMatch) return `GPT-${gptMatch[1]}`;
  return trimmed;
}

/**
 * 格式化推理强度标签（含历史 minimal 兼容）。
 */
export function formatEffortDisplayLabel(rawEffort) {
  if (typeof rawEffort !== 'string') return null;
  const lower = rawEffort.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'xhigh') return 'XHigh';
  if (lower === 'high') return 'High';
  if (lower === 'medium') return 'Med';
  if (lower === 'low') return 'Low';
  if (lower === 'minimal') return 'Min';
  return rawEffort.trim();
}

function validateMemoryScopeAndInlinePeer(entry, adapter, fieldLabel, norm) {
  const caps = getDriverCapabilities(adapter);
  if (entry.memoryScope !== undefined) {
    if (entry.memoryScope !== null && !isValidMemoryScope(entry.memoryScope)) {
      throw new Error(`${fieldLabel}.memoryScope 取值非法：${String(entry.memoryScope)}`);
    }
    norm.memoryScope = entry.memoryScope;
  }
  if (entry.inlinePeer !== undefined) {
    if (typeof entry.inlinePeer !== 'boolean') {
      throw new Error(`${fieldLabel}.inlinePeer 必须为布尔值。`);
    }
    if (entry.inlinePeer === true && !caps?.inlinePeer) {
      throw new Error(`${fieldLabel}.inlinePeer 不受驱动 ${adapter} 支持。`);
    }
    norm.inlinePeer = entry.inlinePeer;
  }
}

function parseWorkersConfigInternal(raw, { isV1 = false } = {}) {
  if (!isPlainObject(raw)) {
    throw new Error('workers.json 必须是 JSON 对象。');
  }
  assertClosedKeys(
    raw,
    isV1 ? ALLOWED_WORKERS_V1_TOP_LEVEL_KEYS : ALLOWED_WORKERS_TOP_LEVEL_KEYS,
    'workers.json',
  );

  if (isV1) {
    if (raw.schemaVersion !== WORKERS_SCHEMA_VERSION) {
      throw new Error(`workers.json schemaVersion 必须为 ${WORKERS_SCHEMA_VERSION}。`);
    }
  } else if (raw.schemaVersion !== WORKERS_V2_SCHEMA_VERSION) {
    throw new Error(`workers.json schemaVersion 必须为 ${WORKERS_SCHEMA_VERSION} 或 ${WORKERS_V2_SCHEMA_VERSION}。`);
  }
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) {
    throw new Error('workers.json revision 必须为 >= 1 的安全整数。');
  }

  let driverPriority = undefined;
  if (!isV1 && raw.driverPriority !== undefined) {
    driverPriority = validateDriverPriority(raw.driverPriority, 'workers.json.driverPriority');
  }

  const slots = {};
  if (raw.slots !== undefined) {
    assertClosedKeys(raw.slots, BUILTIN_SLOT_IDS, 'workers.json.slots');
    for (const slotId of Object.keys(raw.slots)) {
      const entry = raw.slots[slotId];
      const fieldLabel = `workers.json.slots.${slotId}`;
      if (!isPlainObject(entry)) {
        throw new Error(`${fieldLabel} 必须是 JSON 对象。`);
      }
      const base = DEFAULT_WORKERS_BY_ID[slotId];
      let effectiveAdapter = base.adapter;
      if (!isV1 && entry.adapter !== undefined) {
        if (!isValidRegisteredDriver(entry.adapter)) {
          throw new Error(`${fieldLabel}.adapter 必须为已注册驱动（${REGISTERED_DRIVERS.join(' | ')}）：${String(entry.adapter)}`);
        }
        effectiveAdapter = entry.adapter;
      }
      const adapterChanged = effectiveAdapter !== base.adapter;
      const allowLabelHint = slotAllowsLabelAndPurposeHint(slotId, effectiveAdapter);
      const allowedKeys = !allowLabelHint
        ? (isV1 ? ['enabled', 'model', 'effort'] : ['adapter', 'enabled', 'model', 'effort', 'memoryScope', 'inlinePeer'])
        : (isV1
            ? ['model', 'effort', 'label', 'purposeHint', 'enabled']
            : ['adapter', 'model', 'effort', 'label', 'purposeHint', 'enabled', 'memoryScope', 'inlinePeer']);
      assertClosedKeys(entry, allowedKeys, fieldLabel);

      const hasModel = entry.model !== undefined;
      const hasEffort = entry.effort !== undefined;
      // v1 差异约束 1：非 gpt-expert 内置槽位修改 model/effort 必须成对出现
      if (isV1 && slotId !== 'gpt-expert' && hasModel !== hasEffort) {
        throw new Error(`${fieldLabel} 修改 model 或 effort 时必须同时提供两者。`);
      }
      // v2：从非 agy-acp 改绑至 agy-acp 时，旧默认 model/effort 为 null，必须显式提供合法 model 与 effort
      if (!isV1 && adapterChanged && !slotAllowsNullModelEffort(effectiveAdapter) && (!hasModel || !hasEffort)) {
        throw new Error(`${fieldLabel} 从 ${base.adapter} 改绑至 agy-acp 时必须同时提供合法 model 与 effort。`);
      }

      const norm = {};
      if (!isV1 && entry.adapter !== undefined) {
        norm.adapter = entry.adapter;
      }
      const allowNullModelEffort = !isV1 && slotAllowsNullModelEffort(effectiveAdapter);
      if (hasModel) {
        const modelOk = allowNullModelEffort
          ? (entry.model === null || isValidWorkerModelSlug(entry.model))
          : isValidWorkerModelSlug(entry.model);
        if (!modelOk) {
          throw new Error(`${fieldLabel}.model 非法：${String(entry.model)}`);
        }
        norm.model = entry.model;
      }
      if (hasEffort) {
        const effortOk = isV1 && slotId === 'gpt-expert'
          ? isValidGptWorkerEffort(entry.effort)
          : allowNullModelEffort
            ? (entry.effort === null || isValidDriverEffort(effectiveAdapter, entry.effort))
            : isValidDriverEffort(effectiveAdapter, entry.effort);
        if (!effortOk) {
          throw new Error(`${fieldLabel}.effort 非法：${String(entry.effort)}`);
        }
        norm.effort = entry.effort;
      }
      if (allowLabelHint) {
        if (entry.label !== undefined) {
          norm.label = validateLabel(entry.label, `${fieldLabel}.label`);
        }
        if (entry.purposeHint !== undefined) {
          norm.purposeHint = validatePurposeHint(entry.purposeHint, `${fieldLabel}.purposeHint`);
        }
      }
      if (entry.enabled !== undefined) {
        if (typeof entry.enabled !== 'boolean') {
          throw new Error(`${fieldLabel}.enabled 必须为布尔值。`);
        }
        norm.enabled = entry.enabled;
      }
      if (!isV1) {
        validateMemoryScopeAndInlinePeer(entry, effectiveAdapter, fieldLabel, norm);
      }
      slots[slotId] = Object.freeze(norm);
    }
  }

  const presets = [];
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets)) {
      throw new Error('workers.json.presets 必须为数组。');
    }
    if (raw.presets.length > MAX_CUSTOM_PRESETS) {
      throw new Error(`workers.json.presets 至多允许 ${MAX_CUSTOM_PRESETS} 条。`);
    }
    const presetAllowedKeys = isV1
      ? ['id', 'adapter', 'model', 'effort', 'label', 'purposeHint', 'enabled']
      : ['id', 'adapter', 'model', 'effort', 'label', 'purposeHint', 'enabled', 'memoryScope', 'inlinePeer'];
    const seenIds = new Set();
    for (let i = 0; i < raw.presets.length; i += 1) {
      const entry = raw.presets[i];
      const fieldLabel = `workers.json.presets[${i}]`;
      assertClosedKeys(entry, presetAllowedKeys, fieldLabel);
      if (!isValidCustomWorkerId(entry.id)) {
        throw new Error(`${fieldLabel}.id 必须匹配 ${CUSTOM_WORKER_ID_RE.source}。`);
      }
      const lowerId = entry.id.toLowerCase();
      if (seenIds.has(lowerId)) {
        throw new Error(`${fieldLabel}.id 存在重复（忽略大小写）：${entry.id}`);
      }
      seenIds.add(lowerId);

      // v1 差异约束 2：仅允许 agy-acp；v2 允许全部已注册驱动
      const adapter = entry.adapter === undefined ? 'agy-acp' : entry.adapter;
      if (isV1) {
        if (entry.adapter !== undefined && entry.adapter !== 'agy-acp') {
          throw new Error(`${fieldLabel}.adapter 仅允许固定为 agy-acp。`);
        }
      } else if (!isValidRegisteredDriver(adapter)) {
        throw new Error(`${fieldLabel}.adapter 必须为已注册驱动（${REGISTERED_DRIVERS.join(' | ')}）：${String(adapter)}`);
      }

      // v1 差异约束 3：model/effort 必填；v2 可选/允许 null 且补齐 memoryScope/inlinePeer 默认值
      let model = null;
      let effort = null;
      if (isV1) {
        if (!isValidWorkerModelSlug(entry.model)) {
          throw new Error(`${fieldLabel}.model 非法或缺失。`);
        }
        if (!isValidWorkerEffort(entry.effort)) {
          throw new Error(`${fieldLabel}.effort 非法或缺失。`);
        }
        model = entry.model;
        effort = entry.effort;
      } else {
        if (entry.model !== undefined && entry.model !== null) {
          if (!isValidWorkerModelSlug(entry.model)) {
            throw new Error(`${fieldLabel}.model 非法：${String(entry.model)}`);
          }
          model = entry.model;
        }
        if (entry.effort !== undefined && entry.effort !== null) {
          if (!isValidDriverEffort(adapter, entry.effort)) {
            throw new Error(`${fieldLabel}.effort 非法：${String(entry.effort)}`);
          }
          effort = entry.effort;
        }
      }

      const norm = isV1
        ? { id: entry.id, adapter: 'agy-acp', model, effort }
        : {
            id: entry.id,
            adapter,
            model,
            effort,
            memoryScope: defaultMemoryScopeForDriver(adapter),
            inlinePeer: false,
          };
      if (entry.label !== undefined) {
        norm.label = validateLabel(entry.label, `${fieldLabel}.label`);
      }
      if (entry.purposeHint !== undefined) {
        norm.purposeHint = validatePurposeHint(entry.purposeHint, `${fieldLabel}.purposeHint`);
      }
      if (entry.enabled !== undefined) {
        if (typeof entry.enabled !== 'boolean') {
          throw new Error(`${fieldLabel}.enabled 必须为布尔值。`);
        }
        norm.enabled = entry.enabled;
      }
      if (!isV1) {
        validateMemoryScopeAndInlinePeer(entry, adapter, fieldLabel, norm);
      }
      presets.push(Object.freeze(norm));
    }
  }

  return Object.freeze({
    schemaVersion: isV1 ? WORKERS_SCHEMA_VERSION : WORKERS_V2_SCHEMA_VERSION,
    revision: raw.revision,
    ...(driverPriority !== undefined ? { driverPriority } : {}),
    slots: Object.freeze(slots),
    presets: Object.freeze(presets),
  });
}

function parseWorkersConfigV1Strict(raw) {
  return parseWorkersConfigInternal(raw, { isV1: true });
}

/**
 * 将已校验的 v1 workers.json 内存归一化为 schemaVersion: 2（零磁盘写副作用）。
 */
export function normalizeWorkersConfigToV2(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('workers.json 必须是 JSON 对象。');
  }
  if (raw.schemaVersion === WORKERS_V2_SCHEMA_VERSION) {
    return parseWorkersConfigV2(raw);
  }
  const v1 = parseWorkersConfigV1Strict(raw);
  const presets = v1.presets.map((preset) =>
    Object.freeze({
      ...preset,
      memoryScope: defaultMemoryScopeForDriver(preset.adapter),
      inlinePeer: false,
    }),
  );
  return Object.freeze({
    schemaVersion: WORKERS_V2_SCHEMA_VERSION,
    revision: v1.revision,
    slots: v1.slots,
    presets: Object.freeze(presets),
  });
}

/**
 * 解析 workers.json v2 配置（并在内存中自动兼容归一化 v1 配置）：
 * - 支持注册表驱动 agy-acp / codex-gpt / hermes-acp；
 * - 自定义预设 model / effort 可选；
 * - 新增可选 memoryScope（Hermes 默认 'case'）与 inlinePeer（默认 false）。
 */
export function parseWorkersConfigV2(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('workers.json 必须是 JSON 对象。');
  }
  if (raw.schemaVersion === WORKERS_SCHEMA_VERSION) {
    return normalizeWorkersConfigToV2(raw);
  }
  return parseWorkersConfigInternal(raw, { isV1: false });
}

/**
 * 严格封闭对象校验 workers.json 配置；默认同时接受 v1 与 schemaVersion: 2 并在内存中归一化为 v2（零磁盘写副作用）。
 * 仅显式传 { allowV2: false } 时保持旧 v1 严格校验语义。
 */
export function parseWorkersConfig(raw, { allowV2 = true } = {}) {
  if (allowV2) {
    return parseWorkersConfigV2(raw);
  }
  return parseWorkersConfigV1Strict(raw);
}

/**
 * 基于已校验的 workers.json（或 null 使用默认 4 档）构造生效 Worker 注册表。
 * v1 配置保持原有输出结构向后兼容；v2 配置额外输出 memoryScope、inlinePeer 与 capabilities。
 */
export function buildEffectiveWorkerRegistry(config = null, { source = null } = {}) {
  const effectiveSource = source ?? (config ? 'file' : 'default');
  const revision = config ? config.revision : 0;
  const isV2 = config?.schemaVersion === WORKERS_V2_SCHEMA_VERSION;
  const outSchemaVersion = isV2 ? WORKERS_V2_SCHEMA_VERSION : WORKERS_SCHEMA_VERSION;
  const driverPriority = resolveEffectiveDriverPriority(config?.driverPriority);
  const workers = [];
  const byId = Object.create(null);

  for (const base of DEFAULT_WORKERS) {
    const override = config?.slots && Object.hasOwn(config.slots, base.id)
      ? config.slots[base.id]
      : null;
    const adapter = override?.adapter !== undefined ? override.adapter : base.adapter;
    const caps = getDriverCapabilities(adapter);
    const sameAdapter = adapter === base.adapter;
    const hasModelOverride = override && Object.hasOwn(override, 'model');
    const hasEffortOverride = override && Object.hasOwn(override, 'effort');
    // 改绑驱动时绝不沿用旧驱动默认 model/effort；未显式覆写则按目标驱动缺省归 null（agy-acp 由校验保证非空）
    const model = sameAdapter
      ? (hasModelOverride ? (override.model ?? null) : base.model)
      : (hasModelOverride ? (override.model ?? null) : null);
    const effort = sameAdapter
      ? (hasEffortOverride ? (override.effort ?? null) : base.effort)
      : (hasEffortOverride ? (override.effort ?? null) : null);
    const mode = DRIVER_RULES[adapter]?.snapshotMode ?? null;
    const role = caps?.role ?? base.role;
    // 改绑至不支持 inlinePeer 的驱动（如 codex-gpt）且未显式指定时自然归 false
    const inlinePeer = caps?.inlinePeer === true
      ? (override && Object.hasOwn(override, 'inlinePeer')
          ? override.inlinePeer === true
          : base.inlinePeer === true)
      : false;
    const allowLabelHint = slotAllowsLabelAndPurposeHint(base.id, adapter);

    const entry = Object.freeze({
      id: base.id,
      label: allowLabelHint ? (override?.label ?? base.label) : base.label,
      kind: 'slot',
      adapter,
      role,
      model,
      effort,
      mode,
      access: base.access,
      purposeHint: allowLabelHint ? (override?.purposeHint ?? base.purposeHint) : base.purposeHint,
      enabled: override?.enabled ?? base.enabled,
      inlinePeer,
      ...(isV2
        ? {
            memoryScope: override?.memoryScope !== undefined
              ? override.memoryScope
              : (caps?.defaultMemoryScope ?? null),
            capabilities: caps,
          }
        : {}),
    });
    workers.push(entry);
    byId[entry.id] = entry;
  }

  for (const preset of config?.presets ?? []) {
    const caps = getDriverCapabilities(preset.adapter);
    const modelDisplay = preset.model ? (formatModelDisplayName(preset.model) ?? preset.model) : null;
    const effortDisplay = preset.effort ? (formatEffortDisplayLabel(preset.effort) ?? preset.effort) : null;
    let defaultLabel;
    if (modelDisplay) {
      const suffix = effortDisplay ? ` ${effortDisplay}` : '';
      const maxModelLen = Math.max(1, 64 - suffix.length);
      const constrainedModel =
        modelDisplay.length > maxModelLen ? modelDisplay.slice(0, maxModelLen) : modelDisplay;
      defaultLabel = `${constrainedModel}${suffix}`.slice(0, 64);
    } else if (effortDisplay) {
      defaultLabel = `${driverDisplayName(preset.adapter)} ${effortDisplay}`.slice(0, 64);
    } else {
      defaultLabel = `${driverDisplayName(preset.adapter)} (${preset.id})`.slice(0, 64);
    }

    const mode = DRIVER_RULES[preset.adapter]?.snapshotMode ?? null;
    const role = caps?.role ?? 'acp';
    const entry = Object.freeze({
      id: preset.id,
      label: preset.label ?? defaultLabel,
      kind: 'preset',
      adapter: preset.adapter,
      role,
      model: preset.model ?? null,
      effort: preset.effort ?? null,
      mode,
      access: 'workspace-write',
      purposeHint: preset.purposeHint ?? (preset.adapter === 'codex-gpt' ? 'independent_review' : 'implementation'),
      enabled: preset.enabled ?? true,
      inlinePeer: preset.inlinePeer === true,
      ...(isV2
        ? {
            memoryScope: preset.memoryScope !== undefined
              ? preset.memoryScope
              : (caps?.defaultMemoryScope ?? null),
            capabilities: caps,
          }
        : {}),
    });
    workers.push(entry);
    byId[entry.id] = entry;
  }

  const sortedWorkers = sortWorkersByDriverPriority(workers, driverPriority);
  return Object.freeze({
    schemaVersion: outSchemaVersion,
    revision,
    source: effectiveSource,
    status: 'ok',
    driverPriority,
    workers: Object.freeze(sortedWorkers),
    byId: Object.freeze(byId),
  });
}

function validateOptionalDisclosureArg(value, label) {
  if (value === undefined) return { present: false, value: undefined };
  const parsed = parseOptionalSnapshotDisclosure(value);
  if (!parsed.ok) {
    throw new Error(`makeExecutionSnapshot ${label} 校验失败。`);
  }
  return { present: parsed.present, value: parsed.value };
}

function isValidSnapshotModelAndEffort(adapter, model, thoughtLevel, allowNull) {
  const modelOk = allowNull
    ? (model === null || isValidWorkerModelSlug(model))
    : isValidWorkerModelSlug(model);
  const effortOk = allowNull
    ? (thoughtLevel === null || isValidDriverEffort(adapter, thoughtLevel))
    : isValidDriverEffort(adapter, thoughtLevel);
  return modelOk && effortOk;
}

/**
 * 从生效 Worker 条目生成不可变冻结执行快照（表驱动支持 agy-acp / codex-gpt / hermes-acp 与 requested/observed）。
 */
export function makeExecutionSnapshot(worker, registryRevision = 0, options = undefined) {
  if (!worker || typeof worker !== 'object') {
    throw new Error('makeExecutionSnapshot 需要合法 Worker 定义。');
  }
  const adapter = worker.adapter;
  if (!isValidRegisteredDriver(adapter)) {
    throw new Error(`makeExecutionSnapshot 遇到非法 adapter：${String(adapter)}`);
  }
  const caps = DRIVER_CAPABILITIES[adapter];
  const rule = DRIVER_RULES[adapter];
  const isCustomPreset = isValidCustomWorkerId(worker.id);
  if (!BUILTIN_SLOT_IDS.includes(worker.id) && !isCustomPreset) {
    throw new Error(`非法 ${adapter} Worker ID：${String(worker.id)}`);
  }
  const rev = Number.isSafeInteger(registryRevision) && registryRevision >= 0 ? registryRevision : 0;
  const reqArg = validateOptionalDisclosureArg(options?.requested, 'requested');
  const obsArg = validateOptionalDisclosureArg(options?.observed, 'observed');
  const extraDisclosure = {
    ...(reqArg.present ? { requested: reqArg.value } : {}),
    ...(obsArg.present ? { observed: obsArg.value } : {}),
  };

  let memoryScopeExtra = {};
  if (worker.memoryScope !== undefined && worker.memoryScope !== null) {
    if (!isValidMemoryScope(worker.memoryScope)) {
      throw new Error(`Worker ${worker.id} memoryScope 非法：${String(worker.memoryScope)}`);
    }
    memoryScopeExtra = { memoryScope: worker.memoryScope };
  } else if (caps.defaultMemoryScope !== null) {
    memoryScopeExtra = { memoryScope: caps.defaultMemoryScope };
  }

  let inlinePeerExtra = {};
  if (worker.inlinePeer === true) {
    if (!caps.inlinePeer) {
      throw new Error(`Worker ${worker.id} inlinePeer 不受驱动 ${adapter} 支持。`);
    }
    inlinePeerExtra = { inlinePeer: true };
  } else if (rule.alwaysIncludeInlinePeer) {
    inlinePeerExtra = { inlinePeer: false };
  }

  const allowNull = rule.allowNullModelEffortForSlot || isCustomPreset;
  const model = allowNull ? (worker.model ?? null) : worker.model;
  const thoughtLevel = allowNull ? (worker.effort ?? null) : worker.effort;
  if (!isValidSnapshotModelAndEffort(adapter, model, thoughtLevel, allowNull)) {
    throw new Error(`${rule.displayName} Worker ${worker.id} model 或 effort 非法。`);
  }
  return Object.freeze({
    snapshotVersion: 1,
    workerId: worker.id,
    label: worker.label,
    registryRevision: rev,
    adapter,
    role: caps.role,
    model,
    thoughtLevel,
    mode: rule.snapshotMode,
    access: 'workspace-write',
    ...memoryScopeExtra,
    ...inlinePeerExtra,
    ...extraDisclosure,
  });
}

function parseOptionalSnapshotScalar(value, maxLen = 128) {
  if (value === undefined) return { ok: true, present: false, value: undefined };
  if (value === null) return { ok: true, present: true, value: null };
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen || CONTROL_CHAR_RE.test(value)) {
    return { ok: false, present: true, value: undefined };
  }
  return { ok: true, present: true, value };
}

function parseOptionalSnapshotDisclosure(raw) {
  if (raw === undefined) return { ok: true, present: false, value: undefined };
  if (raw === null) return { ok: true, present: true, value: null };
  if (!isPlainObject(raw)) return { ok: false, present: true, value: undefined };
  const stringKeys = new Set([
    'model',
    'thoughtLevel',
    'effort',
    'reasoningEffort',
    'mode',
    'access',
    'sandbox',
    'approvalPolicy',
    'approvalsReviewer',
    'memoryScope',
    'sessionId',
    'adapter',
    'driver',
    'hermesHome',
  ]);
  const boolKeys = new Set(['inlinePeer']);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (boolKeys.has(k)) {
      if (v !== null && typeof v !== 'boolean') return { ok: false, present: true, value: undefined };
      out[k] = v;
      continue;
    }
    if (!stringKeys.has(k)) continue;
    const scalar = parseOptionalSnapshotScalar(v, k === 'hermesHome' ? 4096 : 128);
    if (!scalar.ok) return { ok: false, present: true, value: undefined };
    if (scalar.present) {
      if (k === 'memoryScope' && scalar.value !== null && !isValidMemoryScope(scalar.value)) {
        return { ok: false, present: true, value: undefined };
      }
      out[k] = scalar.value;
    }
  }
  return { ok: true, present: true, value: Object.freeze(out) };
}

/**
 * 严格校验并反序列化已落库的 execution_json 冻结快照；
 * 支持 agy-acp / codex-gpt / hermes-acp、可选 mode/access/memoryScope/inlinePeer 与完整 requested/observed 披露字段，兼读旧 v2.6 快照。
 */
export function parseExecutionSnapshot(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(obj)) return null;
  if (obj.snapshotVersion !== 1) return null;
  if (typeof obj.workerId !== 'string' || !obj.workerId.trim() || CONTROL_CHAR_RE.test(obj.workerId)) {
    return null;
  }
  if (typeof obj.label !== 'string' || !obj.label.trim() || obj.label.length > 64 || CONTROL_CHAR_RE.test(obj.label)) {
    return null;
  }
  if (!Number.isSafeInteger(obj.registryRevision) || obj.registryRevision < 0) {
    return null;
  }

  const modeParsed = parseOptionalSnapshotScalar(obj.mode);
  const accessParsed = parseOptionalSnapshotScalar(obj.access);
  const requestedParsed = parseOptionalSnapshotDisclosure(obj.requested);
  const observedParsed = parseOptionalSnapshotDisclosure(obj.observed);
  if (!modeParsed.ok || !accessParsed.ok || !requestedParsed.ok || !observedParsed.ok) {
    return null;
  }

  let memoryScopeField = {};
  if (obj.memoryScope !== undefined) {
    if (obj.memoryScope !== null && !isValidMemoryScope(obj.memoryScope)) {
      return null;
    }
    memoryScopeField = { memoryScope: obj.memoryScope };
  }

  let inlinePeerField = {};
  if (obj.inlinePeer !== undefined) {
    if (typeof obj.inlinePeer !== 'boolean') {
      return null;
    }
    inlinePeerField = { inlinePeer: obj.inlinePeer };
  }

  const optionalFields = {
    ...(modeParsed.present ? { mode: modeParsed.value } : {}),
    ...(accessParsed.present ? { access: accessParsed.value } : {}),
    ...memoryScopeField,
    ...inlinePeerField,
    ...(requestedParsed.present ? { requested: requestedParsed.value } : {}),
    ...(observedParsed.present ? { observed: observedParsed.value } : {}),
  };

  if (!isValidRegisteredDriver(obj.adapter)) return null;
  const caps = DRIVER_CAPABILITIES[obj.adapter];
  const rule = DRIVER_RULES[obj.adapter];
  const isCustomPreset = isValidCustomWorkerId(obj.workerId);
  if (!BUILTIN_SLOT_IDS.includes(obj.workerId) && !isCustomPreset && !rule.legacyWorkerIds.has(obj.workerId)) {
    return null;
  }
  if (obj.role !== caps.role) return null;
  if (rule.legacyNullOnlyIds.has(obj.workerId)) {
    if (obj.model !== null || obj.thoughtLevel !== null) return null;
  } else {
    const allowNull = rule.allowNullModelEffortForSlot || isCustomPreset;
    if (!isValidSnapshotModelAndEffort(obj.adapter, obj.model, obj.thoughtLevel, allowNull)) return null;
  }
  return Object.freeze({
    snapshotVersion: 1,
    workerId: obj.workerId,
    label: obj.label,
    registryRevision: obj.registryRevision,
    adapter: obj.adapter,
    role: caps.role,
    model: obj.model,
    thoughtLevel: obj.thoughtLevel,
    ...optionalFields,
  });
}

/**
 * 投影公开只读 Worker 目录（供 projects / open_board / board_list 使用，零敏感字段）。
 */
export function projectPublicWorkersCatalog(state, { codexAvailable = true, hermesAvailable = false } = {}) {
  const driverPriority = resolveEffectiveDriverPriority(state?.driverPriority);
  if (!state || state.status === 'error') {
    return {
      workersRevision: Number.isSafeInteger(state?.revision) ? state.revision : null,
      workersSource: typeof state?.source === 'string' ? state.source : 'error',
      workersStatus: 'error',
      driverPriority,
      workers: [],
    };
  }
  const list = sortWorkersByDriverPriority(Array.isArray(state.workers) ? state.workers : [], driverPriority);
  return {
    workersRevision: Number.isSafeInteger(state.revision) ? state.revision : 0,
    workersSource: state.source === 'file' ? 'file' : 'default',
    workersStatus: 'ok',
    driverPriority,
    workers: list.map((w) => ({
      id: w.id,
      label: w.label,
      kind: w.kind,
      adapter: w.adapter,
      role: w.role,
      model: w.model ?? null,
      modelDisplay: w.model ? formatModelDisplayName(w.model) : null,
      effort: w.effort ?? null,
      effortDisplay: w.effort ? formatEffortDisplayLabel(w.effort) : null,
      mode: w.mode ?? null,
      access: w.access,
      purposeHint: w.purposeHint,
      enabled: w.enabled === true,
      ...(w.memoryScope !== undefined ? { memoryScope: w.memoryScope } : {}),
      ...(w.inlinePeer !== undefined ? { inlinePeer: w.inlinePeer === true } : {}),
      ...(w.capabilities !== undefined ? { capabilities: w.capabilities } : {}),
      ...(w.adapter === 'codex-gpt' ? { available: codexAvailable !== false } : {}),
      ...(w.adapter === 'hermes-acp' ? { available: hermesAvailable === true } : {}),
    })),
  };
}
