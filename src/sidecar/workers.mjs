// Sidecar Worker 注册表加载器（v3.0）：按需单飞热读、局部坏预设隔离与 Codex 60s/5s 单飞探测缓存。
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSafe } from '../platform/fs-security.mjs';
import { probeCodexExe } from '../platform/codex-exe.mjs';
import { probeHermesExe } from '../platform/hermes-exe.mjs';
import {
  ALLOWED_WORKERS_TOP_LEVEL_KEYS,
  BUILTIN_SLOT_IDS,
  MAX_CUSTOM_PRESETS,
  WORKERS_FILENAME,
  WORKERS_SCHEMA_VERSION,
  WORKERS_V2_SCHEMA_VERSION,
  buildEffectiveWorkerRegistry,
  parseWorkersConfig,
  validateDriverPriority,
} from '../shared/workers.mjs';

export { WORKERS_FILENAME };

/**
 * 创建只读实时委托视图 Proxy（供 entry.mjs 与 service.mjs 共用，完整转发 get/has/ownKeys/getOwnPropertyDescriptor）。
 */
export function createWorkersStateView(getState) {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const state = getState();
        return state ? Reflect.get(state, prop, state) : undefined;
      },
      has(_target, prop) {
        const state = getState();
        return state ? Reflect.has(state, prop) : false;
      },
      ownKeys() {
        const state = getState();
        return state ? Reflect.ownKeys(state) : [];
      },
      getOwnPropertyDescriptor(_target, prop) {
        const state = getState();
        if (!state) return undefined;
        const desc = Object.getOwnPropertyDescriptor(state, prop);
        return desc ? { ...desc, configurable: true } : undefined;
      },
    },
  );
}

const MAX_WORKERS_BYTES = 1024 * 1024;
const CODEX_SUCCESS_TTL_MS = 60_000;
const CODEX_FAILURE_TTL_MS = 5_000;
const HERMES_SUCCESS_TTL_MS = 60_000;
const HERMES_FAILURE_TTL_MS = 5_000;
export const HERMES_PROBE_TIMEOUT_MS = 2_500;

function normalizeProbeValue(res) {
  const available = Boolean(res && typeof res.exe === 'string' && res.exe.trim().length > 0);
  return Object.freeze({
    codexAvailable: available,
    codexProbeIndeterminate: available ? false : Boolean(res?.indeterminate || res?.timedOut),
    codexProbeError: available ? null : (typeof res?.error === 'string' ? res.error : null),
  });
}

function normalizeProbeErrorValue(err) {
  const rawCode = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code)
    ? err.code
    : 'PROBE_ERROR';
  return Object.freeze({
    codexAvailable: false,
    codexProbeIndeterminate: true,
    codexProbeError: rawCode,
  });
}

/**
 * 创建按需单飞探测缓存（成功/失败各自 TTL，支持即时失效且防在途回填）。
 */
function createSingleflightProbeCache({
  env = process.env,
  probeFn,
  isAvailable,
  normalizeResult,
  normalizeError,
  now = () => Date.now(),
  successTtlMs,
  failureTtlMs,
  probeTimeoutMs = null,
}) {
  let cached = null;
  let inFlight = null;
  let rawInFlight = null;
  let epoch = 0;

  const effectiveTimeoutMs =
    Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0
      ? Math.floor(probeTimeoutMs)
      : null;

  function startOrReuseRawProbe(startEpoch) {
    if (rawInFlight && rawInFlight.epoch === startEpoch) {
      return rawInFlight;
    }
    const controller = new AbortController();
    const entry = { epoch: startEpoch, promise: null, controller };
    let rawCall;
    try {
      const probeOpts = effectiveTimeoutMs !== null
        ? { env, totalTimeoutMs: effectiveTimeoutMs, signal: controller.signal }
        : { env, signal: controller.signal };
      rawCall = Promise.resolve(probeFn(probeOpts));
    } catch (err) {
      rawCall = Promise.reject(err);
    }
    const promise = rawCall.then(
      (res) => ({ ok: true, value: normalizeResult(res) }),
      (err) => ({ ok: false, value: normalizeError(err) }),
    );
    entry.promise = promise;
    rawInFlight = entry;
    void promise.finally(() => {
      if (rawInFlight === entry) {
        rawInFlight = null;
      }
    });
    return entry;
  }

  function awaitWithTimeout(entry) {
    const rawPromise = entry.promise;
    if (effectiveTimeoutMs === null) {
      return rawPromise.then((outcome) => outcome.value);
    }
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        entry.controller?.abort();
        const err = new Error('probe_timeout');
        err.code = 'ETIMEDOUT';
        resolve(normalizeError(err));
      }, effectiveTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([
      rawPromise.then((outcome) => outcome.value),
      timeoutPromise,
    ]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  }

  return {
    invalidate() {
      epoch += 1;
      rawInFlight?.controller?.abort();
      cached = null;
      inFlight = null;
      rawInFlight = null;
    },

    async probe({ now: probeNow = now } = {}) {
      if (cached) {
        const ttl = isAvailable(cached.value) ? successTtlMs : failureTtlMs;
        if (probeNow() - cached.at < ttl) {
          return cached.value;
        }
      }
      if (inFlight) {
        return inFlight;
      }

      const startEpoch = epoch;
      const entry = startOrReuseRawProbe(startEpoch);
      const task = awaitWithTimeout(entry)
        .then((value) => {
          if (epoch === startEpoch) {
            cached = { at: probeNow(), value };
          }
          return value;
        })
        .finally(() => {
          if (epoch === startEpoch && inFlight === task) {
            inFlight = null;
          }
        });

      inFlight = task;
      return task;
    },
  };
}

/**
 * 创建独立的 Codex 探测按需单飞缓存（成功 60s / 失败 5s，支持即时失效且防在途回填）。
 */
export function createCodexProbeCache({
  env = process.env,
  probeCodex = probeCodexExe,
  now = () => Date.now(),
  successTtlMs = CODEX_SUCCESS_TTL_MS,
  failureTtlMs = CODEX_FAILURE_TTL_MS,
} = {}) {
  return createSingleflightProbeCache({
    env,
    probeFn: probeCodex,
    isAvailable: (v) => v.codexAvailable,
    normalizeResult: normalizeProbeValue,
    normalizeError: normalizeProbeErrorValue,
    now,
    successTtlMs,
    failureTtlMs,
  });
}

function normalizeHermesProbeValue(res) {
  const available = Boolean(res && res.available === true && typeof res.exe === 'string' && res.exe.trim().length > 0);
  return Object.freeze({
    hermesAvailable: available,
    hermesReason: available ? null : (typeof res?.reason === 'string' ? res.reason : 'executable_not_found'),
    hermesWarnings: Object.freeze(
      Array.isArray(res?.warnings) ? res.warnings.filter((w) => typeof w === 'string' && w.trim()) : (available ? [] : ['hermes_not_installed']),
    ),
  });
}

function normalizeHermesProbeErrorValue(err) {
  const rawCode = typeof err?.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(err.code)
    ? err.code
    : 'probe_error';
  return Object.freeze({
    hermesAvailable: false,
    hermesReason: rawCode,
    hermesWarnings: Object.freeze(['hermes_probe_failed']),
  });
}

/**
 * 创建独立的 Hermes CLI 探测按需单飞缓存（成功 60s / 失败 5s，缺失时诚实报 available: false / executable_not_found）。
 */
export function createHermesProbeCache({
  env = process.env,
  probeHermes = probeHermesExe,
  now = () => Date.now(),
  successTtlMs = HERMES_SUCCESS_TTL_MS,
  failureTtlMs = HERMES_FAILURE_TTL_MS,
  probeTimeoutMs = HERMES_PROBE_TIMEOUT_MS,
} = {}) {
  return createSingleflightProbeCache({
    env,
    probeFn: probeHermes,
    isAvailable: (v) => v.hermesAvailable,
    normalizeResult: normalizeHermesProbeValue,
    normalizeError: normalizeHermesProbeErrorValue,
    now,
    successTtlMs,
    failureTtlMs,
    probeTimeoutMs,
  });
}

function attachWarnings(registry, warnings) {
  const frozenWarnings = Object.freeze([...warnings]);
  if (frozenWarnings.length === 0) {
    return registry;
  }
  return Object.freeze({
    ...registry,
    warnings: frozenWarnings,
    workerWarnings: frozenWarnings,
  });
}

function fallbackRegistry(previousState, warningMsg) {
  const base =
    previousState && previousState.status === 'ok' && previousState.byId
      ? previousState
      : buildEffectiveWorkerRegistry(null, { source: 'default' });
  const warnings = typeof warningMsg === 'string' && warningMsg.length > 0 ? [warningMsg] : [];
  return attachWarnings(base, warnings);
}

function finalizeWorkersReadResult(readRes, previousState) {
  if (!readRes.ok) {
    if (readRes.reason === 'missing') {
      return buildEffectiveWorkerRegistry(null, { source: 'default' });
    }
    if (readRes.reason === 'corrupt_json') {
      return fallbackRegistry(previousState, 'workers.json JSON 损坏，已保留上一有效快照或内置默认槽位。');
    }
    if (readRes.reason === 'invalid_file') {
      return fallbackRegistry(previousState, 'workers.json 不是有效文件，已保留上一有效快照或内置默认槽位。');
    }
    if (readRes.reason === 'too_large') {
      return fallbackRegistry(previousState, 'workers.json 超出 1 MiB 大小限制，已保留上一有效快照或内置默认槽位。');
    }
    return fallbackRegistry(previousState, `读取 workers.json 失败（${readRes.reason || 'unreadable'}），已保留上一有效快照或内置默认槽位。`);
  }

  const sanitized = sanitizePartialWorkersConfig(readRes.data);
  if (!sanitized.ok) {
    return fallbackRegistry(previousState, sanitized.warning);
  }

  const registry = buildEffectiveWorkerRegistry(sanitized.config, { source: 'file' });
  return attachWarnings(registry, sanitized.warnings);
}

async function readWorkersJsonAsync(filePath, fsImpl = fs) {
  const fsp = fsImpl?.promises;
  if (!fsp || typeof fsp.stat !== 'function' || typeof fsp.readFile !== 'function') {
    await Promise.resolve();
    return readJsonFileSafe(filePath, {
      fsImpl,
      maxBytes: MAX_WORKERS_BYTES,
      allowMissing: true,
    });
  }

  let st;
  try {
    st = await fsp.stat(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, reason: 'missing', errno: err.code };
    }
    return { ok: false, reason: 'unreadable', errno: err?.code || null };
  }

  if (!st?.isFile?.()) {
    return { ok: false, reason: 'invalid_file' };
  }
  if (Number.isFinite(st.size) && st.size > MAX_WORKERS_BYTES) {
    return { ok: false, reason: 'too_large', fileSize: st.size };
  }

  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, reason: 'missing', errno: err.code };
    }
    return { ok: false, reason: 'unreadable', errno: err?.code || null };
  }

  const byteLen = Buffer.byteLength(text, 'utf8');
  if (byteLen > MAX_WORKERS_BYTES) {
    return { ok: false, reason: 'too_large', fileSize: byteLen };
  }

  try {
    return { ok: true, data: JSON.parse(text), fileSize: byteLen };
  } catch {
    return { ok: false, reason: 'corrupt_json' };
  }
}

function sanitizePartialWorkersConfig(raw) {
  const warnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, warning: 'workers.json 顶层必须为 JSON 对象，已回退默认槽位。' };
  }
  if (raw.schemaVersion !== WORKERS_SCHEMA_VERSION && raw.schemaVersion !== WORKERS_V2_SCHEMA_VERSION) {
    return {
      ok: false,
      warning: `workers.json schemaVersion 不受支持（期望 ${WORKERS_SCHEMA_VERSION} 或 ${WORKERS_V2_SCHEMA_VERSION}），已回退默认槽位。`,
    };
  }
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) {
    return {
      ok: false,
      warning: 'workers.json revision 非法（须为 >= 1 的安全整数），已回退默认槽位。',
    };
  }

  // 先尝试整份严格解析（快路径：默认接受 v1 与 v2，并在内存中归一化为 v2）
  try {
    const parsed = parseWorkersConfig(raw, { allowV2: true });
    return { ok: true, config: parsed, warnings };
  } catch {
    // 降级为逐槽位、逐预设隔离，确保单一坏字段或重名预设不连坐其他合法槽位
  }

  const targetSchemaVersion = raw.schemaVersion === WORKERS_V2_SCHEMA_VERSION
    ? WORKERS_V2_SCHEMA_VERSION
    : WORKERS_SCHEMA_VERSION;

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WORKERS_TOP_LEVEL_KEYS.includes(key)) {
      warnings.push(`workers.json 存在未知顶层字段 "${key}"，已忽略。`);
    }
  }

  let driverPriority = undefined;
  if (raw.driverPriority !== undefined) {
    if (targetSchemaVersion !== WORKERS_V2_SCHEMA_VERSION) {
      warnings.push('workers.json v1 不支持顶层字段 "driverPriority"，已忽略并回落默认顺序。');
    } else {
      try {
        driverPriority = validateDriverPriority(raw.driverPriority, 'workers.json.driverPriority');
      } catch (err) {
        warnings.push(`workers.json.driverPriority 无效，已忽略并回落默认顺序：${err?.message || 'invalid'}`);
      }
    }
  }

  const slots = {};
  if (raw.slots !== undefined) {
    if (!raw.slots || typeof raw.slots !== 'object' || Array.isArray(raw.slots)) {
      warnings.push('workers.json.slots 不是对象，已忽略槽位覆盖。');
    } else {
      for (const slotId of Object.keys(raw.slots)) {
        if (!BUILTIN_SLOT_IDS.includes(slotId)) {
          warnings.push(`workers.json.slots 存在未知槽位 "${slotId}"，已忽略。`);
          continue;
        }
        try {
          const single = parseWorkersConfig({
            schemaVersion: targetSchemaVersion,
            revision: raw.revision,
            slots: { [slotId]: raw.slots[slotId] },
          }, { allowV2: true });
          slots[slotId] = single.slots[slotId];
        } catch (err) {
          warnings.push(`槽位 "${slotId}" 配置无效，已回退内置默认：${err?.message || 'invalid'}`);
        }
      }
    }
  }

  const presets = [];
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets)) {
      warnings.push('workers.json.presets 不是数组，已忽略自定义预设。');
    } else {
      // 预扫描大小写折叠重名 ID：整组跳过禁用并记录告警，杜绝显式选中时静默按首项执行
      const idCountsLower = new Map();
      for (const entry of raw.presets) {
        if (typeof entry?.id === 'string' && entry.id.length > 0) {
          const lower = entry.id.toLowerCase();
          idCountsLower.set(lower, (idCountsLower.get(lower) ?? 0) + 1);
        }
      }
      const duplicateIdsLower = new Set(
        [...idCountsLower.entries()].filter(([, count]) => count > 1).map(([lower]) => lower),
      );
      const warnedDuplicateIds = new Set();

      for (let i = 0; i < raw.presets.length; i += 1) {
        if (presets.length >= MAX_CUSTOM_PRESETS) {
          warnings.push(`workers.json.presets 有效自定义预设超出上限 ${MAX_CUSTOM_PRESETS} 条，已截断其余预设。`);
          break;
        }
        const entry = raw.presets[i];
        const entryId = typeof entry?.id === 'string' ? entry.id : `#${i}`;
        if (typeof entry?.id === 'string' && entry.id.length > 0) {
          const lower = entry.id.toLowerCase();
          if (duplicateIdsLower.has(lower)) {
            if (!warnedDuplicateIds.has(lower)) {
              warnedDuplicateIds.add(lower);
              warnings.push(`自定义预设 "${entry.id}" 存在大小写重名（共 ${idCountsLower.get(lower)} 项），已整组跳过禁用。`);
            }
            continue;
          }
        }
        try {
          const single = parseWorkersConfig({
            schemaVersion: targetSchemaVersion,
            revision: raw.revision,
            presets: [entry],
          }, { allowV2: true });
          presets.push(single.presets[0]);
        } catch (err) {
          warnings.push(`自定义预设 "${entryId}" 配置无效，已忽略：${err?.message || 'invalid'}`);
        }
      }
    }
  }

  return {
    ok: true,
    config: Object.freeze({
      schemaVersion: WORKERS_V2_SCHEMA_VERSION,
      revision: raw.revision,
      ...(driverPriority !== undefined ? { driverPriority } : {}),
      slots: Object.freeze(slots),
      presets: Object.freeze(presets),
    }),
    warnings,
  };
}

/**
 * 构建不可变 Worker 注册表状态（供 entry.mjs / service.mjs / ipc.mjs 共用）。
 * - ENOENT → 默认 4 档（revision: 0, source: 'default', status: 'ok'）
 * - JSON 损坏/顶层异常 → 回退上一有效快照或默认 4 档并记录 warnings，绝不硬阻断启动
 * - 单个槽位/预设非法或重名 → 仅禁用/回退对应项并记录 warnings
 */
export function loadSidecarWorkersState({
  dataDir,
  fsImpl = fs,
  previousState = null,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    return fallbackRegistry(previousState, '未提供有效的 Sidecar 数据目录，已使用内置默认槽位。');
  }

  const filePath = path.join(dataDir, WORKERS_FILENAME);
  const readRes = readJsonFileSafe(filePath, {
    fsImpl,
    maxBytes: MAX_WORKERS_BYTES,
    allowMissing: true,
  });

  return finalizeWorkersReadResult(readRes, previousState);
}

/**
 * 异步按需读取 workers.json 并发布不可变快照（无 TTL / mtime 缓存，避免同时间戳漏读）。
 */
export async function loadSidecarWorkersStateAsync({
  dataDir,
  fsImpl = fs,
  previousState = null,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    return fallbackRegistry(previousState, '未提供有效的 Sidecar 数据目录，已使用内置默认槽位。');
  }

  const filePath = path.join(dataDir, WORKERS_FILENAME);
  const readRes = await readWorkersJsonAsync(filePath, fsImpl);
  return finalizeWorkersReadResult(readRes, previousState);
}

/**
 * 创建 workers.json 按需单飞热读加载器：同轮并发调用合并为一次读取，发布不可变快照，完成后立即可再次热读。
 */
export function createWorkersHotLoader({
  dataDir,
  fsImpl = fs,
  initialState = null,
  onStateChange = null,
} = {}) {
  let currentState = initialState ?? buildEffectiveWorkerRegistry(null, { source: 'default' });
  let inFlight = null;

  return {
    getState() {
      return currentState;
    },

    isRefreshing() {
      return inFlight !== null;
    },

    refresh() {
      if (inFlight) {
        return inFlight;
      }
      const prev = currentState;
      const task = loadSidecarWorkersStateAsync({
        dataDir,
        fsImpl,
        previousState: prev,
      })
        .then((nextState) => {
          currentState = nextState;
          if (typeof onStateChange === 'function') {
            onStateChange(nextState);
          }
          return nextState;
        })
        .finally(() => {
          if (inFlight === task) {
            inFlight = null;
          }
        });
      inFlight = task;
      return task;
    },
  };
}
