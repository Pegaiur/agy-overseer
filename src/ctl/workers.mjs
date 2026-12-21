// src/ctl/workers.mjs — 受限 workers.json 严格读写、变更构造及 ctl/workers 兼容门面（再导出 CLI 投影与零提示词探针）。
import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject } from '../shared/primitives.mjs';
import {
  BUILTIN_SLOT_IDS,
  DEFAULT_WORKERS_BY_ID,
  REGISTERED_DRIVERS,
  WORKERS_FILENAME,
  WORKERS_SCHEMA_VERSION,
  WORKERS_V2_SCHEMA_VERSION,
  buildEffectiveWorkerRegistry,
  getDriverCapabilities,
  hasWorkersV2Feature,
  isValidCustomWorkerId,
  isValidRegisteredDriver,
  parseWorkersConfig,
  slotAllowsLabelAndPurposeHint,
  slotAllowsNullModelEffort,
} from '../shared/workers.mjs';
import {
  readJsonFileSafe,
  withConfigWriteLock,
  writeJsonAtomic,
} from '../platform/fs-security.mjs';
import { CtlError, sanitizeErrno } from './errors.mjs';

export { WORKERS_FILENAME };
export {
  buildWorkersProbeTargets,
  buildWorkersWriteSummary,
  formatWorkersCheckPayload,
  formatWorkersListPayload,
  parseWorkersMutationArgs,
  parseWorkersProbeArgs,
} from './workers-cli.mjs';
export {
  probeAcpWorkerConfig,
  probeGptWorkerConfig,
  probeHermesWorkerConfig,
  resolveConfiguredAgyExe,
} from './workers-probe.mjs';

/**
 * 判断异常是否属于明确受信任文件上的 JSON/Schema 内容损坏（仅此类错误允许 workers reset 恢复删除）。
 */
export function isCorruptWorkersContentError(err) {
  return Boolean(
    err instanceof CtlError &&
      (err.corruptContent === true ||
        err.detailCode === 'WORKERS_JSON_INVALID' ||
        err.detailCode === 'WORKERS_SCHEMA_INVALID'),
  );
}

/**
 * 严格同句柄读取已有 workers.json：
 * - ENOENT → { exists: false, config: null, registry: 默认 4 档 }
 * - 非常规文件/ACL 失败/JSON 损坏/schema 非法 → 抛 CtlError('IPC_UNTRUSTED')，绝不静默回退默认模型。
 */
export function readExistingWorkersStrict(
  dataDir,
  workersPath = path.join(dataDir, WORKERS_FILENAME),
  { fsImpl = fs } = {},
) {
  const readRes = readJsonFileSafe(workersPath, {
    fsImpl,
    allowMissing: true,
  });
  if (!readRes.ok) {
    if (readRes.reason === 'missing') {
      return {
        exists: false,
        config: null,
        registry: buildEffectiveWorkerRegistry(null, { source: 'default' }),
      };
    }
    if (readRes.reason === 'invalid_file') {
      throw new CtlError('IPC_UNTRUSTED', '已有 workers.json 必须是常规文件。');
    }
    if (readRes.reason === 'unreadable') {
      throw new CtlError('IPC_UNTRUSTED', '读取已有 workers.json 失败。', {
        errno: sanitizeErrno(readRes.errno),
      });
    }
    if (readRes.reason === 'corrupt_json') {
      throw new CtlError('IPC_UNTRUSTED', '已有 workers.json JSON 损坏。', {
        detailCode: 'WORKERS_JSON_INVALID',
        corruptContent: true,
      });
    }
    throw new CtlError('IPC_UNTRUSTED', '读取已有 workers.json 失败。');
  }

  const parsedRaw = readRes.data;
  if (!isPlainObject(parsedRaw)) {
    throw new CtlError('IPC_UNTRUSTED', '已有 workers.json 顶层必须为 JSON 对象。', {
      detailCode: 'WORKERS_SCHEMA_INVALID',
      corruptContent: true,
    });
  }

  let config;
  try {
    config = parseWorkersConfig(parsedRaw);
  } catch (err) {
    throw new CtlError('IPC_UNTRUSTED', `已有 workers.json 校验失败：${err?.message || 'schema invalid'}`, {
      detailCode: 'WORKERS_SCHEMA_INVALID',
      corruptContent: true,
    });
  }

  return {
    exists: true,
    config,
    registry: buildEffectiveWorkerRegistry(config, { source: 'file' }),
  };
}

function cloneMutableConfig(existingConfig) {
  const slots = {};
  if (existingConfig?.slots) {
    for (const [k, v] of Object.entries(existingConfig.slots)) {
      slots[k] = { ...v };
    }
  }
  const presets = Array.isArray(existingConfig?.presets)
    ? existingConfig.presets.map((p) => ({ ...p }))
    : [];
  const nextRevision = Number.isSafeInteger(existingConfig?.revision)
    ? existingConfig.revision + 1
    : 1;
  return {
    schemaVersion: existingConfig?.schemaVersion === WORKERS_SCHEMA_VERSION
      ? WORKERS_SCHEMA_VERSION
      : WORKERS_V2_SCHEMA_VERSION,
    revision: nextRevision,
    ...(existingConfig?.driverPriority !== undefined
      ? { driverPriority: [...existingConfig.driverPriority] }
      : {}),
    slots,
    presets,
  };
}

function finalizeConfig(rawNext) {
  const schemaVersion = hasWorkersV2Feature(rawNext)
    ? WORKERS_V2_SCHEMA_VERSION
    : (rawNext.schemaVersion || WORKERS_V2_SCHEMA_VERSION);
  const out = {
    schemaVersion,
    revision: rawNext.revision,
    ...(rawNext.driverPriority !== undefined ? { driverPriority: rawNext.driverPriority } : {}),
  };
  if (Object.keys(rawNext.slots).length > 0) {
    out.slots = rawNext.slots;
  }
  if (rawNext.presets.length > 0) {
    out.presets = rawNext.presets;
  }
  try {
    return parseWorkersConfig(out, { allowV2: true });
  } catch (err) {
    throw new CtlError('USAGE', err?.message || 'Worker 配置变更校验失败。');
  }
}

/**
 * 构造覆盖内置 Worker 档位（worker / heavy-worker / agy-expert / gpt-expert）的下一份配置。
 * 统一字段级增量语义：undefined 保留原值、null 删除键恢复继承、字符串/布尔显式覆盖；
 * 支持 adapter 改绑任意已注册驱动，切换驱动时自动丢弃未显式传入的旧驱动 model/effort 及不兼容 inlinePeer。
 */
export function buildWorkersSetMutation(
  existingConfig,
  { slot, adapter, model, effort, label, purposeHint, enabled, memoryScope, inlinePeer },
) {
  if (typeof slot !== 'string' || !BUILTIN_SLOT_IDS.includes(slot)) {
    throw new CtlError(
      'USAGE',
      `仅允许修改内置 Worker 档位（${BUILTIN_SLOT_IDS.join(' | ')}），收到：${String(slot)}`,
    );
  }
  if (
    adapter === undefined &&
    model === undefined &&
    effort === undefined &&
    label === undefined &&
    purposeHint === undefined &&
    enabled === undefined &&
    memoryScope === undefined &&
    inlinePeer === undefined
  ) {
    throw new CtlError('USAGE', 'workers set 未提供任何变更参数。');
  }

  const base = DEFAULT_WORKERS_BY_ID[slot];
  const next = cloneMutableConfig(existingConfig);
  const entry = { ...(next.slots[slot] ?? {}) };
  const prevAdapter = entry.adapter ?? base.adapter;

  if (adapter === null) {
    delete entry.adapter;
  } else if (adapter !== undefined) {
    if (!isValidRegisteredDriver(adapter)) {
      throw new CtlError('USAGE', `adapter 必须为已注册驱动（${REGISTERED_DRIVERS.join(' | ')}），收到：${String(adapter)}`);
    }
    entry.adapter = adapter;
  }
  const nextAdapter = entry.adapter ?? base.adapter;
  const adapterChanged = prevAdapter !== nextAdapter;
  const allowLabelHint = slotAllowsLabelAndPurposeHint(slot, nextAdapter);

  if (!allowLabelHint && (label !== undefined || purposeHint !== undefined)) {
    throw new CtlError('USAGE', 'gpt-expert 在 codex-gpt 驱动下仅允许修改 adapter / enabled / model / effort / memoryScope / inlinePeer。');
  }

  if (adapterChanged) {
    if (model === undefined) delete entry.model;
    if (effort === undefined) delete entry.effort;
    if (inlinePeer === undefined && !getDriverCapabilities(nextAdapter)?.inlinePeer) {
      delete entry.inlinePeer;
    }
    if (!allowLabelHint) {
      delete entry.label;
      delete entry.purposeHint;
    }
  }

  if (model === null) {
    if (!slotAllowsNullModelEffort(nextAdapter)) {
      throw new CtlError('USAGE', `驱动 ${nextAdapter} 的内置槽位 ${slot} 不支持清除 model，请显式指定 --model。`);
    }
    delete entry.model;
  } else if (model !== undefined) {
    entry.model = model;
  }
  if (effort === null) {
    if (!slotAllowsNullModelEffort(nextAdapter)) {
      throw new CtlError('USAGE', `驱动 ${nextAdapter} 的内置槽位 ${slot} 不支持清除 effort，请显式指定 --effort。`);
    }
    delete entry.effort;
  } else if (effort !== undefined) {
    entry.effort = effort;
  }
  if (label !== undefined) entry.label = label;
  if (purposeHint !== undefined) entry.purposeHint = purposeHint;
  if (enabled !== undefined) entry.enabled = enabled;
  if (memoryScope === null) {
    delete entry.memoryScope;
  } else if (memoryScope !== undefined) {
    entry.memoryScope = memoryScope;
  }
  if (inlinePeer === null) {
    delete entry.inlinePeer;
  } else if (inlinePeer !== undefined) {
    entry.inlinePeer = inlinePeer;
  }
  if (Object.keys(entry).length === 0) {
    delete next.slots[slot];
  } else {
    next.slots[slot] = entry;
  }
  return finalizeConfig(next);
}

/**
 * 构造更新或清除顶层 driverPriority 的下一份配置（null 表示清除并回落默认顺序）。
 */
export function buildWorkersPriorityMutation(existingConfig, driverPriority) {
  const next = cloneMutableConfig(existingConfig);
  if (driverPriority === null) {
    delete next.driverPriority;
  } else {
    next.driverPriority = Array.isArray(driverPriority) ? [...driverPriority] : driverPriority;
  }
  return finalizeConfig(next);
}

/**
 * 构造新增 custom-* 预设的下一份配置（字段级约束与 v2 判定统一由 shared/workers.mjs 校验）。
 */
export function buildWorkersAddMutation(
  existingConfig,
  { id, adapter = 'agy-acp', model = null, effort = null, label, purposeHint, enabled, memoryScope, inlinePeer },
) {
  const next = cloneMutableConfig(existingConfig);
  const entry = {
    id,
    adapter,
    ...(model !== null && model !== undefined ? { model } : {}),
    ...(effort !== null && effort !== undefined ? { effort } : {}),
  };
  if (label !== undefined) entry.label = label;
  if (purposeHint !== undefined) entry.purposeHint = purposeHint;
  if (enabled !== undefined) entry.enabled = enabled;
  if (memoryScope !== undefined) entry.memoryScope = memoryScope;
  if (inlinePeer !== undefined) entry.inlinePeer = inlinePeer;
  next.presets.push(entry);
  return finalizeConfig(next);
}

/**
 * 构造移除指定 custom-* 预设的下一份配置。
 */
export function buildWorkersRemoveMutation(existingConfig, id) {
  if (!isValidCustomWorkerId(id)) {
    throw new CtlError('USAGE', `仅允许移除 custom-* 预设：${String(id)}`);
  }
  const next = cloneMutableConfig(existingConfig);
  const idx = next.presets.findIndex((p) => p.id.toLowerCase() === id.toLowerCase());
  if (idx < 0) {
    throw new CtlError('USAGE', `未找到自定义预设：${id}`);
  }
  next.presets.splice(idx, 1);
  return finalizeConfig(next);
}

/**
 * 原子写入已校验的 workers.json 并复核读回（内部已通过 finalizeConfig 校验的路径可传 skipValidate: true 避免重复全量解析）。
 */
export async function writeWorkersConfigAtomic(
  dataDir,
  workersPath,
  nextConfig,
  { fsImpl = fs, skipValidate = false } = {},
) {
  let validated = nextConfig;
  if (!skipValidate) {
    try {
      validated = parseWorkersConfig(nextConfig);
    } catch (err) {
      throw new CtlError('USAGE', err?.message || 'workers.json 校验失败。');
    }
  }
  const doc = {
    schemaVersion: validated.schemaVersion,
    revision: validated.revision,
    ...(validated.driverPriority !== undefined ? { driverPriority: validated.driverPriority } : {}),
    ...(validated.slots && Object.keys(validated.slots).length > 0 ? { slots: validated.slots } : {}),
    ...(Array.isArray(validated.presets) && validated.presets.length > 0 ? { presets: validated.presets } : {}),
  };
  writeJsonAtomic(workersPath, doc, { fsImpl });
  return readExistingWorkersStrict(dataDir, workersPath, { fsImpl });
}

/**
 * 在写锁内移除 workers.json 恢复内置默认 4 档。
 */
export async function resetWorkersConfig(
  dataDir,
  workersPath = path.join(dataDir, WORKERS_FILENAME),
  { fsImpl = fs, stderr = process.stderr } = {},
) {
  return withConfigWriteLock(
    dataDir,
    async () => {
      try {
        const existing = readExistingWorkersStrict(dataDir, workersPath, { fsImpl });
        if (!existing.exists) {
          return {
            changed: false,
            registry: buildEffectiveWorkerRegistry(null, { source: 'default' }),
          };
        }
      } catch (err) {
        if (!isCorruptWorkersContentError(err)) {
          throw err;
        }
      }
      fsImpl.unlinkSync(workersPath);
      return {
        changed: true,
        registry: buildEffectiveWorkerRegistry(null, { source: 'default' }),
      };
    },
    { fsImpl, stderr },
  );
}
