// MCP 到 Sidecar 本机 HTTP IPC 客户端（v4）：按需单飞懒拉起、ipcMajor: 4 免 Bearer 协商、同代兼容轮换、v3/v2.6→v4 12s 有界接管与发送边界幂等防护。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  READ_OPS,
  WRITE_OPS,
  parseResult,
  sanitizeEchoRequestId,
} from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { foldPathForCompare } from '../shared/workspace.mjs';
import { normalizeLocalDataDir } from '../platform/fs-security.mjs';
import { fetchBoundedText } from '../ctl/errors.mjs';
import {
  compareSemverLite,
  evaluateLegacyIdleForTakeover,
  isLegacyDescriptor,
  isV3Descriptor,
  isV4Descriptor,
  probeDescriptorHealthStep,
  readHealth,
  readTrustedDescriptor,
  requestReload,
} from '../ctl/sidecar-client.mjs';

const READ_ONLY_OPS = new Set(READ_OPS);
const WRITE_OP_SET = new Set(WRITE_OPS);
const DESC_CACHE_TTL_MS = 15_000;
const MAX_IPC_CALL_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_COLD_START_TIMEOUT_MS = 5_000;
const DEFAULT_TAKEOVER_TIMEOUT_MS = 12_000;
const DEFAULT_TAKEOVER_BACKOFF_MS = Object.freeze([250, 500, 1_000]);
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_RELOAD_SUBMIT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_LEGACY_RESURRECTIONS = 2;

// 按规范化 dataDir 单飞合并冷启、同代轮换与跨代接管（跨同进程多个 IPC 客户端实例共享）
const inFlightColdStarts = new Map();
const inFlightSameGenRotations = new Map();
const inFlightTakeovers = new Map();

export function buildStatCacheKey(dirStat, fileStat) {
  return `${dirStat.mtimeMs}:${dirStat.ctimeMs}:${fileStat.mtimeMs}:${fileStat.ctimeMs}:${fileStat.size}:${fileStat.ino}`;
}

function computeRemainingTimeout(baseTimeoutMs, deadlineMs, nowMono) {
  if (typeof deadlineMs === 'number') {
    const remaining = deadlineMs - nowMono();
    if (!Number.isFinite(remaining) || Math.floor(remaining) <= 0) {
      return 0;
    }
    return Math.min(baseTimeoutMs, Math.floor(remaining));
  }
  if (!Number.isFinite(baseTimeoutMs) || Math.floor(baseTimeoutMs) <= 0) {
    return 0;
  }
  return Math.floor(baseTimeoutMs);
}

function getRemainingBudgetMs(deadlineMs, nowMono, capMs = Infinity) {
  const safeCap = Number.isFinite(capMs) && capMs > 0 ? capMs : 0;
  if (typeof deadlineMs === 'number') {
    const rem = deadlineMs - nowMono();
    if (!Number.isFinite(rem) || rem <= 0) return 0;
    return Math.min(rem, safeCap);
  }
  return safeCap;
}

function awaitWithCallerBudget(promise, { deadlineMs, nowMono, signal, respectExternalAbort }) {
  const useSignal = Boolean(respectExternalAbort && signal);
  if (useSignal && signal.aborted) {
    return Promise.resolve({ status: 'aborted' });
  }
  const hasDeadline = typeof deadlineMs === 'number';
  const remaining = hasDeadline ? deadlineMs - nowMono() : Infinity;
  if (hasDeadline && (!Number.isFinite(remaining) || Math.floor(remaining) <= 0)) {
    return Promise.resolve({ status: 'timeout' });
  }
  if (!useSignal && !hasDeadline) {
    return promise.then(
      (value) => ({ status: 'resolved', value }),
      (error) => ({ status: 'rejected', error }),
    );
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({ status: 'aborted' });
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (useSignal) signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    if (useSignal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (hasDeadline) {
      timer = setTimeout(() => finish({ status: 'timeout' }), Math.max(1, Math.floor(remaining)));
      timer.unref?.();
    }
    promise.then(
      (value) => finish({ status: 'resolved', value }),
      (error) => finish({ status: 'rejected', error }),
    );
  });
}

async function sleepWithBudget(ms, { deadlineMs, nowMono, signal, respectExternalAbort, sleep }) {
  const waitMs = Math.floor(getRemainingBudgetMs(deadlineMs, nowMono, ms));
  if (waitMs <= 0) return false;
  if (respectExternalAbort && signal?.aborted) return false;
  if (respectExternalAbort && signal) {
    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', done);
        resolve();
      };
      signal.addEventListener('abort', done, { once: true });
      Promise.resolve(sleep(waitMs)).then(done, done);
    });
  } else {
    await sleep(waitMs);
  }
  if (respectExternalAbort && signal?.aborted) return false;
  if (typeof deadlineMs === 'number' && deadlineMs - nowMono() <= 0) return false;
  return true;
}

/**
 * 复用 ctl/errors.mjs 的 fetchBoundedText（redirect: 'manual' + maxBytes + 取消/超时排空），并保留 dispatched/aborted/timedOut/parseError/响应头契约。
 */
async function fetchAndParseJsonWithTimeout(
  fetchImpl,
  url,
  options,
  { timeoutMs, externalSignal = null, respectExternalAbort = true, maxBytes = MAX_IPC_CALL_RESPONSE_BYTES },
) {
  const resp = await fetchBoundedText(fetchImpl, url, options, {
    timeoutMs,
    maxBytes,
    includeHeaders: true,
    signal: respectExternalAbort ? externalSignal : null,
  });
  const dispatched = resp.dispatched === true;
  if (!resp.ok) {
    const base = {
      ok: false,
      status: resp.status,
      headerInstanceId: resp.headerInstanceId ?? null,
      headerVersion: resp.headerVersion ?? null,
      aborted: resp.kind === 'aborted',
      timedOut: resp.kind === 'timeout',
      dispatched,
    };
    if (resp.kind === 'oversized') return { ...base, oversized: true };
    if (resp.kind === 'parse') return { ...base, parseError: new SyntaxError('invalid_response_body') };
    if (resp.kind === 'network') return { ...base, networkError: new Error('ipc_network_error') };
    return base;
  }

  if (resp.status >= 300 && resp.status < 400) {
    return {
      ok: false,
      status: resp.status,
      headerInstanceId: resp.headerInstanceId ?? null,
      headerVersion: resp.headerVersion ?? null,
      redirected: true,
      aborted: false,
      timedOut: false,
      dispatched,
    };
  }

  let body;
  try {
    body = JSON.parse(resp.text);
  } catch (parseError) {
    return {
      ok: false,
      status: resp.status,
      headerInstanceId: resp.headerInstanceId ?? null,
      headerVersion: resp.headerVersion ?? null,
      parseError,
      aborted: false,
      timedOut: false,
      dispatched,
    };
  }

  return {
    ok: true,
    status: resp.status,
    body,
    headerInstanceId: resp.headerInstanceId ?? null,
    headerVersion: resp.headerVersion ?? null,
    aborted: false,
    timedOut: false,
    dispatched,
  };
}

function buildOfflineFailure(op, message, input) {
  const isRead = READ_ONLY_OPS.has(op);
  const reqId = !isRead && isPlainObject(input) ? sanitizeEchoRequestId(input.requestId, op) : undefined;
  const err = {
    code: ERROR_CODES.SIDECAR_OFFLINE,
    message,
    next: isRead ? 'refresh' : 'lookup',
    ...(reqId ? { requestId: reqId } : {}),
  };
  return { ok: false, error: err };
}

function buildStaleConflictResult(op, input, message = null) {
  const reqId = isPlainObject(input) ? sanitizeEchoRequestId(input.requestId, op) : undefined;
  return {
    ok: false,
    error: {
      code: ERROR_CODES.STALE_CONTROL,
      message: message || (
        READ_ONLY_OPS.has(op)
          ? 'Sidecar 实例已切换，请刷新重试。'
          : 'Sidecar 实例代次冲突，请刷新后重试。'
      ),
      ...(reqId ? { requestId: reqId } : {}),
      next: 'refresh',
    },
  };
}

function buildDispatchedDisconnectMessage(op, { isReconcile = false } = {}) {
  if (isReconcile) {
    return '核实 GPT 线程状态超时或连接中断，未自动重试，请稍后手动再次核实。';
  }
  if (READ_ONLY_OPS.has(op)) {
    return 'Sidecar 本机连接中断，请刷新重试。';
  }
  if (op === 'open_scene') {
    return 'open_scene 请求已发出但连接中断，open_scene 永不自动重发，请先核实当前状态。';
  }
  if (op === 'stop') {
    return 'stop 请求已发出但连接中断，未自动重发，请先查询任务/委托 status 核实状态。';
  }
  return '写请求已发出但连接中断或超时，未自动重发，请先通过 query(request/status) 核实结果，切勿盲目重投。';
}

function getRequiredFeaturesForOp(op, input, baseRequiredFeatures) {
  const needed = new Set(baseRequiredFeatures);
  if (
    op === 'stop' &&
    isPlainObject(input) &&
    input.caseId !== undefined &&
    input.expectedRevision !== undefined
  ) {
    needed.add('case_expected_revision');
  }
  return [...needed];
}

function isInstanceMismatchBody(body) {
  return Boolean(
    isPlainObject(body) &&
    body.ok === false &&
    isPlainObject(body.error) &&
    body.error.code === ERROR_CODES.STALE_CONTROL &&
    (body.error.instanceMismatch === true || body.error.reason === 'instance_mismatch'),
  );
}

function isDrainingOfflineBody(body) {
  return Boolean(
    isPlainObject(body) &&
    body.ok === false &&
    isPlainObject(body.error) &&
    body.error.code === ERROR_CODES.SIDECAR_OFFLINE,
  );
}

export function pickSpawnCwd() {
  // 绝不将 pluginRoot 或入口目录作为子进程 cwd，防止存活 Sidecar 在 Windows 上锁死插件目录阻碍切换升级。
  return os.tmpdir();
}

function buildSidecarSpawnEnv(baseEnv, dataDir, pluginRoot) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value === 'string') {
      out[key] = value;
    }
  }
  out.PLUGIN_DATA = dataDir;
  if (typeof pluginRoot === 'string' && pluginRoot.trim().length > 0) {
    out.PLUGIN_ROOT = pluginRoot.trim();
  }
  return out;
}

/**
 * 创建数据目录下的 Sidecar 本机 IPC 客户端（v4）。
 * - 默认 lazyStart=true，仅在业务调用时按 dataDir 单飞懒拉起 runtime/run-sidecar.mjs；
 * - v4 请求免 Bearer，按 ipcMajor === 4 与所需 features 协商；
 * - v4.x 旧版空闲自动轮换、忙时兼容续服，绝不降级新版 Sidecar；
 * - 旧代 v3（ipcMajor === 3）与旧版 v2.6（v: 1）严禁透传 /v1/call：忙态或含 awaitingSalons 抛 ContractError(BUSY)，空闲 202 进入 12s 有界循环接管。
 */
export function createIpcClient({
  dataDir,
  pluginRoot = undefined,
  sidecarEntryPath = undefined,
  lazyStart = true,
  coldStartTimeoutMs = DEFAULT_COLD_START_TIMEOUT_MS,
  takeoverTimeoutMs = DEFAULT_TAKEOVER_TIMEOUT_MS,
  takeoverBackoffMs = DEFAULT_TAKEOVER_BACKOFF_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  reloadSubmitTimeoutMs = DEFAULT_RELOAD_SUBMIT_TIMEOUT_MS,
  maxLegacyResurrections = DEFAULT_MAX_LEGACY_RESURRECTIONS,
  requiredFeatures = [],
  expectedVersion = OVERSEER_VERSION,
  spawnImpl = spawn,
  execPath = process.execPath,
  env = process.env,
  fetchImpl = fetch,
  connectTimeoutMs = 1000,
  callTimeoutMs = 5000,
  reconcileTimeoutMs = 20_000,
  now = () => Date.now(),
  nowMono = () => performance.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const normalizedDataDir = normalizeLocalDataDir(dataDir, { ensureDir: false });
  const descriptorPath = path.join(normalizedDataDir, 'sidecar-ipc.json');
  const singleflightKey = foldPathForCompare(normalizedDataDir);
  const resolvedPluginRoot =
    typeof pluginRoot === 'string' && pluginRoot.trim().length > 0 ? pluginRoot.trim() : undefined;
  const resolvedSidecarEntry =
    typeof sidecarEntryPath === 'string' && sidecarEntryPath.trim().length > 0
      ? path.resolve(sidecarEntryPath.trim())
      : undefined;
  const backoffSchedule =
    Array.isArray(takeoverBackoffMs) && takeoverBackoffMs.length > 0
      ? takeoverBackoffMs.map((v) => (Number.isFinite(v) && v >= 0 ? v : 250))
      : DEFAULT_TAKEOVER_BACKOFF_MS;
  const baseRequiredFeatures = Array.isArray(requiredFeatures)
    ? requiredFeatures.filter((f) => typeof f === 'string' && f.length > 0)
    : [];
  const safeMaxResurrections =
    Number.isSafeInteger(maxLegacyResurrections) && maxLegacyResurrections >= 2
      ? maxLegacyResurrections
      : DEFAULT_MAX_LEGACY_RESURRECTIONS;

  let cachedDesc = null;

  /**
   * 实例隔离缓存失效：仅当当前缓存仍指向目标 instanceId 时清除，绝不让旧实例响应污染新实例缓存。
   */
  let lastHealthyInstanceId = null;

  function clearCacheIfMatches(targetInstanceId) {
    if (!targetInstanceId) return;
    if (lastHealthyInstanceId === targetInstanceId) {
      lastHealthyInstanceId = null;
    }
    if (!cachedDesc) return;
    if (cachedDesc.descriptor?.instanceId === targetInstanceId) {
      cachedDesc = null;
    }
  }

  function storeV4Cache(statKey, descriptor) {
    if (!isV4Descriptor(descriptor)) return;
    cachedDesc = {
      statKey: statKey ?? null,
      verifiedAt: now(),
      descriptor,
    };
  }

  function readDescriptorSync({ bypassCache = false, signal = null, deadlineMs = undefined, mono = nowMono } = {}) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, missing: false, reason: '操作已取消，已跳过描述文件读取。' };
    }
    if (typeof deadlineMs === 'number') {
      const rem = deadlineMs - mono();
      if (!Number.isFinite(rem) || Math.floor(rem) <= 0) {
        return { ok: false, timedOut: true, missing: false, reason: '剩余预算不足，已跳过描述文件读取。' };
      }
    }

    const ts = now();
    let fallbackStatKey = null;
    if (
      !bypassCache &&
      cachedDesc &&
      ts - cachedDesc.verifiedAt < DESC_CACHE_TTL_MS &&
      isV4Descriptor(cachedDesc.descriptor)
    ) {
      let dirStat;
      let fileStat;
      try {
        dirStat = fs.statSync(normalizedDataDir);
        fileStat = fs.statSync(descriptorPath);
        if (!dirStat.isDirectory() || !fileStat.isFile()) {
          cachedDesc = null;
          return { ok: false, missing: false, reason: 'sidecar-ipc.json 必须是常规文件。' };
        }
      } catch (err) {
        const missing = err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
        if (missing) {
          cachedDesc = null;
        }
        return { ok: false, missing, reason: '未找到或无法读取 sidecar-ipc.json 描述文件。' };
      }
      fallbackStatKey = buildStatCacheKey(dirStat, fileStat);
      if (cachedDesc.statKey === fallbackStatKey) {
        return { ok: true, descriptor: cachedDesc.descriptor, statKey: fallbackStatKey, fromCache: true };
      }
    }

    const res = readTrustedDescriptor({
      dataDirOverride: normalizedDataDir,
      fsImpl: fs,
      inRotation: false,
    });
    if (!res.ok) {
      if (res.missing || res.missingKind === 'dir_error') {
        cachedDesc = null;
      }
      return {
        ok: false,
        missing: Boolean(res.missing),
        code: res.error?.code || 'IPC_UNTRUSTED',
        reason: res.error?.message || 'sidecar-ipc.json 不可用。',
      };
    }

    const statKey =
      res.dirStat && res.fileStat
        ? buildStatCacheKey(res.dirStat, res.fileStat)
        : fallbackStatKey;
    const descriptor = res.descriptor;
    if (isV4Descriptor(descriptor)) {
      storeV4Cache(statKey, descriptor);
    } else {
      // 绝不缓存旧代 v3 或旧版 v2.6 描述符，确保切版后立即观测新代际
      cachedDesc = null;
    }
    return { ok: true, descriptor, statKey, fromCache: false };
  }

  function spawnSidecarDetached() {
    if (!resolvedSidecarEntry) {
      return { spawned: false, reason: 'missing_entry' };
    }
    const args = [
      resolvedSidecarEntry,
      ...(resolvedPluginRoot ? [`--plugin-root=${resolvedPluginRoot}`] : []),
      `--plugin-data=${normalizedDataDir}`,
    ];
    try {
      const child = spawnImpl(execPath, args, {
        cwd: pickSpawnCwd(),
        env: buildSidecarSpawnEnv(env, normalizedDataDir, resolvedPluginRoot),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return { spawned: true, pid: child?.pid ?? null };
    } catch {
      return { spawned: false, reason: 'spawn_failed' };
    }
  }

  async function runSingleflightMap(map, fn, { deadlineMs, mono, signal, respectExternalAbort }) {
    if (respectExternalAbort && signal?.aborted) {
      return { ok: false, aborted: true, reason: '操作已取消。' };
    }
    if (typeof deadlineMs === 'number') {
      const rem = deadlineMs - mono();
      if (!Number.isFinite(rem) || Math.floor(rem) <= 0) {
        return { ok: false, timedOut: true, reason: '等待 Sidecar 启动或切换超出调用剩余预算。' };
      }
    }

    let entry = map.get(singleflightKey);
    if (!entry) {
      const controller = new AbortController();
      let settled = false;
      const newEntry = {
        promise: null,
        controller,
        waiters: 0,
        isSettled: () => settled,
      };
      newEntry.promise = Promise.resolve()
        .then(() => fn(controller.signal))
        .finally(() => {
          settled = true;
          if (map.get(singleflightKey) === newEntry) {
            map.delete(singleflightKey);
          }
        });
      newEntry.promise.catch(() => {});
      entry = newEntry;
      map.set(singleflightKey, entry);
    }

    entry.waiters += 1;
    let outcome;
    try {
      outcome = await awaitWithCallerBudget(entry.promise, {
        deadlineMs,
        nowMono: mono,
        signal,
        respectExternalAbort,
      });
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0 && !entry.isSettled()) {
        if (map.get(singleflightKey) === entry) {
          map.delete(singleflightKey);
        }
        entry.controller.abort(new Error('all_waiters_left'));
      }
    }

    if (outcome.status === 'aborted') {
      return { ok: false, aborted: true, reason: '操作已取消。' };
    }
    if (outcome.status === 'timeout') {
      return { ok: false, timedOut: true, reason: '等待 Sidecar 启动或切换超出调用剩余预算。' };
    }
    if (outcome.status === 'rejected') {
      throw outcome.error;
    }
    return outcome.value;
  }

  /**
   * 12s 有界循环接管（v3/v2.6 → v4 与同代轮换）：
   * - 严禁向旧代 v3 或旧版 v2.6 的 /v1/call 透传任何 v4 业务调用；
   * - 旧代存在活跃任务或未结清沙龙（activeRuns > 0 || activeSalons > 0 || awaitingSalons > 0 || activeCases > 0 || waitingCases > 0 或 reload 返 409 BUSY）时立即抛 ContractError(BUSY)；
   * - 初始 readHealth 已判定离线或 reload 已返 202 且旧实例不再可达时，即便磁盘残留同一 oldInstanceId 也按退避节奏重拉起 v4；
   * - 观测到 >= maxLegacyResurrections 个不同旧代 instanceId 连续复活时立即停止争抢并抛 ContractError(STALE_CONTROL)。
   */
  async function runTakeoverLoop({
    oldInstanceId,
    seenLegacyIds,
    effectiveDeadline,
    mono,
    signal,
    respectExternalAbort,
    skipInitialReload = false,
    initialLegacyDesc = null,
    spawnImmediatelyIfMissing = true,
    reloadAccepted = false,
  }) {
    let oldConfirmedOffline = false;
    let checkOldReachability = reloadAccepted;
    const legacyLabel = isV3Descriptor(initialLegacyDesc) ? 'v3' : 'v2.6';

    const assertLegacyIdle = (healthObj) => {
      const readiness = evaluateLegacyIdleForTakeover(healthObj, legacyLabel);
      if (!readiness.ok) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          readiness.message,
          { reason: readiness.reason, accepted: false },
        );
      }
    };

    if (!skipInitialReload && initialLegacyDesc) {
      if (respectExternalAbort && signal?.aborted) {
        return { ok: false, aborted: true, reason: '接管已取消。' };
      }
      const healthBudget = Math.max(1, Math.floor(getRemainingBudgetMs(effectiveDeadline, mono, connectTimeoutMs)));
      if (effectiveDeadline - mono() <= 0) {
        return { ok: false, timedOut: true, reason: `接管旧版 ${legacyLabel} Sidecar 剩余预算不足。` };
      }
      const healthRes = await readHealth(initialLegacyDesc, {
        fetchImpl,
        timeoutMs: healthBudget,
        expectedVersion,
        signal: respectExternalAbort ? signal : null,
      });

      if (healthRes.ok) {
        assertLegacyIdle(healthRes.health);
        if (respectExternalAbort && signal?.aborted) {
          return { ok: false, aborted: true, reason: '接管已取消。' };
        }
        const submitBudget = Math.max(1, Math.floor(getRemainingBudgetMs(effectiveDeadline, mono, reloadSubmitTimeoutMs)));
        if (effectiveDeadline - mono() <= 0) {
          return { ok: false, timedOut: true, reason: `接管旧版 ${legacyLabel} Sidecar 剩余预算不足。` };
        }
        const reloadRes = await requestReload(initialLegacyDesc, {
          fetchImpl,
          timeoutMs: submitBudget,
          expectedVersion,
          signal: respectExternalAbort ? signal : null,
        });
        if (reloadRes.ok) {
          checkOldReachability = true;
        } else {
          if (reloadRes.code === 'BUSY') {
            throw new ContractError(
              ERROR_CODES.BUSY,
              `旧版 ${legacyLabel} Sidecar 正忙拒绝重载（BUSY），暂不可切换至 v4；请先排空并结清旧沙龙后重试。`,
              { reason: 'legacy_busy', accepted: false },
            );
          }
          if (reloadRes.code === 'SIDECAR_OFFLINE') {
            checkOldReachability = true;
          } else if (reloadRes.code !== 'STALE_CONTROL') {
            return { ok: false, reason: reloadRes.message || `请求旧版 ${legacyLabel} Sidecar 重载失败。` };
          }
        }
      } else if (healthRes.code === 'SIDECAR_NOT_READY') {
        assertLegacyIdle(healthRes.health);
        // 已处于 draining===true 或启动过渡态时，不重复发 reload，后续若残留同 oldInstanceId 且转为离线则自动拉起
        checkOldReachability = true;
      } else if (healthRes.code === 'SIDECAR_OFFLINE') {
        oldConfirmedOffline = true;
        checkOldReachability = true;
      } else if (healthRes.code !== 'STALE_CONTROL') {
        return { ok: false, reason: healthRes.message || `探测旧版 ${legacyLabel} Sidecar 健康状态失败。` };
      }
    }

    const probeOldInstance = async (descriptor) => {
      if (oldConfirmedOffline) return true;
      if (!checkOldReachability) return false;
      const reqBudget = Math.floor(getRemainingBudgetMs(effectiveDeadline, mono, connectTimeoutMs));
      if (reqBudget <= 0) return 'timeout';
      const hRes = await readHealth(descriptor, {
        fetchImpl,
        timeoutMs: reqBudget,
        expectedVersion,
        signal: respectExternalAbort ? signal : null,
      });
      if (!hRes.ok && hRes.code === 'SIDECAR_OFFLINE') {
        oldConfirmedOffline = true;
        return true;
      }
      return false;
    };

    let attempt = 0;
    while (true) {
      if (respectExternalAbort && signal?.aborted) {
        return { ok: false, aborted: true, reason: '接管已取消。' };
      }
      if (effectiveDeadline - mono() <= 0) {
        return {
          ok: false,
          timedOut: true,
          reason: `等待 Sidecar 切换至 ipcMajor: ${IPC_MAJOR} 就绪超时，请稍后重试。`,
        };
      }

      let shouldSpawnThisAttempt = false;
      const step = await probeDescriptorHealthStep({
        dataDirOverride: normalizedDataDir,
        fsImpl: fs,
        fetchImpl,
        inRotation: false,
        avoidInstanceId: oldInstanceId,
        requireV4: true,
        timeoutMs: connectTimeoutMs,
        deadlineMs: effectiveDeadline,
        nowMono: mono,
        signal: respectExternalAbort ? signal : null,
        expectedVersion,
      });

      if (step.status === 'aborted') {
        return { ok: false, aborted: true, reason: '接管已取消。' };
      }
      if (step.status === 'timeout') {
        return {
          ok: false,
          timedOut: true,
          reason: `等待 Sidecar 切换至 ipcMajor: ${IPC_MAJOR} 就绪超时，请稍后重试。`,
        };
      }
      if (step.status === 'ready') {
        const statKey =
          step.descRes.dirStat && step.descRes.fileStat
            ? buildStatCacheKey(step.descRes.dirStat, step.descRes.fileStat)
            : null;
        storeV4Cache(statKey, step.descriptor);
        return { ok: true, descriptor: step.descriptor, health: step.healthRes.health };
      }
      if (step.status === 'health_fatal') {
        return { ok: false, reason: step.healthRes.message || '新 v4 Sidecar 健康响应异常。' };
      }
      if (step.status === 'same_instance') {
        const oldCheck = await probeOldInstance(step.descriptor);
        if (oldCheck === 'timeout') {
          return {
            ok: false,
            timedOut: true,
            reason: `等待 Sidecar 切换至 ipcMajor: ${IPC_MAJOR} 就绪超时，请稍后重试。`,
          };
        }
        shouldSpawnThisAttempt = oldCheck;
      } else if (step.status === 'non_v4' && isLegacyDescriptor(step.descriptor)) {
        seenLegacyIds.add(step.descriptor.instanceId);
        if (seenLegacyIds.size >= safeMaxResurrections) {
          const seenLabel = isV3Descriptor(step.descriptor) ? 'v3' : 'v2.6';
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `检测到旧托管连续复活旧版 ${seenLabel} Sidecar，已停止争抢切版，请重启 Antigravity Desktop 后重试。`,
            { reason: 'legacy_resurrection_loop', accepted: false },
          );
        }
        if (step.descriptor.instanceId === oldInstanceId) {
          const oldCheck = await probeOldInstance(step.descriptor);
          if (oldCheck === 'timeout') {
            return {
              ok: false,
              timedOut: true,
              reason: `等待 Sidecar 切换至 ipcMajor: ${IPC_MAJOR} 就绪超时，请稍后重试。`,
            };
          }
          shouldSpawnThisAttempt = oldCheck;
        }
      } else if (step.status === 'descriptor_unavailable' && step.descRes.missing) {
        shouldSpawnThisAttempt = true;
      }

      if (
        shouldSpawnThisAttempt &&
        !(respectExternalAbort && signal?.aborted) &&
        lazyStart &&
        resolvedSidecarEntry &&
        (attempt > 0 || spawnImmediatelyIfMissing)
      ) {
        spawnSidecarDetached();
      }

      const backoffMs = backoffSchedule[Math.min(attempt, backoffSchedule.length - 1)];
      attempt += 1;
      const slept = await sleepWithBudget(backoffMs, {
        deadlineMs: effectiveDeadline,
        nowMono: mono,
        signal,
        respectExternalAbort,
        sleep,
      });
      if (!slept) {
        if (respectExternalAbort && signal?.aborted) {
          return { ok: false, aborted: true, reason: '接管已取消。' };
        }
        return {
          ok: false,
          timedOut: true,
          reason: `等待 Sidecar 切换至 ipcMajor: ${IPC_MAJOR} 就绪超时，请稍后重试。`,
        };
      }
    }
  }

  function ensureLegacyTakeover(legacyDesc, { deadlineMs, mono, signal, respectExternalAbort }) {
    return runSingleflightMap(
      inFlightTakeovers,
      (sharedSignal) => {
        // 单飞任务仅受自身 takeoverTimeoutMs 与客户端 nowMono 约束，不绑定首个调用方预算或取消信号
        const effectiveDeadline = nowMono() + takeoverTimeoutMs;
        const seenLegacyIds = new Set([legacyDesc.instanceId]);
        return runTakeoverLoop({
          oldInstanceId: legacyDesc.instanceId,
          seenLegacyIds,
          effectiveDeadline,
          mono: nowMono,
          signal: sharedSignal,
          respectExternalAbort: true,
          skipInitialReload: false,
          initialLegacyDesc: legacyDesc,
          spawnImmediatelyIfMissing: true,
        });
      },
      { deadlineMs, mono, signal, respectExternalAbort },
    );
  }

  function ensureColdStart({ deadlineMs, mono, signal, respectExternalAbort, drainingInstanceId = null }) {
    return runSingleflightMap(
      inFlightColdStarts,
      async (sharedSignal) => {
        // 单飞任务仅受自身 coldStartTimeoutMs 与客户端 nowMono 约束，不绑定首个调用方预算或取消信号
        const coldDeadline = nowMono() + coldStartTimeoutMs;
        let staleInstanceId = null;
        let detectedDrainingId = drainingInstanceId;

        const delegateDrainingTakeover = (oldInstanceId) => {
          if (!lazyStart || !resolvedSidecarEntry) {
            return { ok: false, reason: 'Sidecar 正在排空，且未启用或缺少懒拉起入口。' };
          }
          if (sharedSignal.aborted) {
            return { ok: false, aborted: true, reason: '等待 Sidecar 排空切换已取消。' };
          }
          return runTakeoverLoop({
            oldInstanceId,
            seenLegacyIds: new Set(),
            effectiveDeadline: nowMono() + Math.max(coldStartTimeoutMs, takeoverTimeoutMs),
            mono: nowMono,
            signal: sharedSignal,
            respectExternalAbort: true,
            skipInitialReload: true,
            initialLegacyDesc: null,
            spawnImmediatelyIfMissing: true,
            reloadAccepted: true,
          });
        };

        // 进入单飞后二次检查，防止并发拉起或忽略已在线旧版 v2.6 / v3
        const recheckStep = await probeDescriptorHealthStep({
          dataDirOverride: normalizedDataDir,
          fsImpl: fs,
          fetchImpl,
          inRotation: false,
          avoidInstanceId: null,
          requireV4: true,
          timeoutMs: connectTimeoutMs,
          deadlineMs: coldDeadline,
          nowMono,
          signal: sharedSignal,
          expectedVersion,
        });
        if (recheckStep.status === 'non_v4' && isLegacyDescriptor(recheckStep.descriptor)) {
          return ensureLegacyTakeover(recheckStep.descriptor, {
            deadlineMs: undefined,
            mono: nowMono,
            signal: sharedSignal,
            respectExternalAbort: true,
          });
        }
        if (recheckStep.status === 'ready') {
          const statKey =
            recheckStep.descRes.dirStat && recheckStep.descRes.fileStat
              ? buildStatCacheKey(recheckStep.descRes.dirStat, recheckStep.descRes.fileStat)
              : null;
          storeV4Cache(statKey, recheckStep.descriptor);
          return { ok: true, descriptor: recheckStep.descriptor, health: recheckStep.healthRes.health };
        }
        if (recheckStep.status === 'health_retryable') {
          if (recheckStep.healthRes?.health?.draining === true) {
            detectedDrainingId = recheckStep.descriptor.instanceId;
          } else if (recheckStep.healthRes?.code === 'SIDECAR_OFFLINE') {
            staleInstanceId = recheckStep.descriptor.instanceId;
          }
        }

        if (detectedDrainingId) {
          return delegateDrainingTakeover(detectedDrainingId);
        }

        if (!lazyStart || !resolvedSidecarEntry) {
          return { ok: false, reason: 'Sidecar 未运行，且未启用或缺少懒拉起入口。' };
        }
        if (sharedSignal.aborted) {
          return { ok: false, aborted: true, reason: '等待 Sidecar 冷启已取消。' };
        }

        const respawnMs = backoffSchedule[backoffSchedule.length - 1];
        let nextRespawnAt = nowMono() + respawnMs;
        spawnSidecarDetached();

        while (true) {
          if (sharedSignal.aborted) {
            return { ok: false, aborted: true, reason: '等待 Sidecar 冷启已取消。' };
          }
          const remain = coldDeadline - nowMono();
          if (remain <= 0) {
            return { ok: false, timedOut: true, reason: `懒拉起 Sidecar（ipcMajor: ${IPC_MAJOR}）超时，请稍后重试。` };
          }

          const polledStep = await probeDescriptorHealthStep({
            dataDirOverride: normalizedDataDir,
            fsImpl: fs,
            fetchImpl,
            inRotation: false,
            avoidInstanceId: staleInstanceId,
            requireV4: true,
            timeoutMs: connectTimeoutMs,
            deadlineMs: coldDeadline,
            nowMono,
            signal: sharedSignal,
            expectedVersion,
          });
          if (polledStep.status === 'aborted') {
            return { ok: false, aborted: true, reason: '等待 Sidecar 冷启已取消。' };
          }
          if (polledStep.status === 'timeout') {
            return { ok: false, timedOut: true, reason: '等待 Sidecar 健康就绪超时。' };
          }
          if (polledStep.status === 'non_v4' && isLegacyDescriptor(polledStep.descriptor)) {
            return ensureLegacyTakeover(polledStep.descriptor, {
              deadlineMs: undefined,
              mono: nowMono,
              signal: sharedSignal,
              respectExternalAbort: true,
            });
          }
          if (polledStep.status === 'ready') {
            const statKey =
              polledStep.descRes.dirStat && polledStep.descRes.fileStat
                ? buildStatCacheKey(polledStep.descRes.dirStat, polledStep.descRes.fileStat)
                : null;
            storeV4Cache(statKey, polledStep.descriptor);
            return { ok: true, descriptor: polledStep.descriptor, health: polledStep.healthRes.health };
          }
          if (polledStep.status === 'health_retryable' && polledStep.healthRes?.health?.draining === true) {
            return delegateDrainingTakeover(polledStep.descriptor.instanceId);
          }
          if (polledStep.status === 'health_fatal') {
            return { ok: false, reason: polledStep.healthRes.message || 'Sidecar 健康响应异常。' };
          }

          if (sharedSignal.aborted) {
            return { ok: false, aborted: true, reason: '等待 Sidecar 冷启已取消。' };
          }
          if (nowMono() >= nextRespawnAt) {
            spawnSidecarDetached();
            nextRespawnAt = nowMono() + respawnMs;
          }

          const slept = await sleepWithBudget(pollIntervalMs, {
            deadlineMs: coldDeadline,
            nowMono,
            signal: sharedSignal,
            respectExternalAbort: true,
            sleep,
          });
          if (!slept) {
            if (sharedSignal.aborted) {
              return { ok: false, aborted: true, reason: '等待 Sidecar 冷启已取消。' };
            }
            return { ok: false, timedOut: true, reason: `懒拉起 Sidecar（ipcMajor: ${IPC_MAJOR}）超时，请稍后重试。` };
          }
        }
      },
      { deadlineMs, mono, signal, respectExternalAbort },
    );
  }

  function ensureSameGenRotation(oldDesc, oldHealth, { deadlineMs, mono, signal, respectExternalAbort }) {
    return runSingleflightMap(
      inFlightSameGenRotations,
      async (sharedSignal) => {
        // 单飞任务仅受自身 takeoverTimeoutMs 与客户端 nowMono 约束，不绑定首个调用方预算或取消信号
        const rotateDeadline = nowMono() + takeoverTimeoutMs;
        const submitBudget = Math.max(1, Math.floor(getRemainingBudgetMs(rotateDeadline, nowMono, reloadSubmitTimeoutMs)));
        if (rotateDeadline - nowMono() <= 0) {
          return { ok: true, descriptor: oldDesc, health: oldHealth, continuedOlderV4: true };
        }
        const reloadRes = await requestReload(oldDesc, {
          fetchImpl,
          timeoutMs: submitBudget,
          expectedVersion,
          signal: sharedSignal,
        });
        if (!reloadRes.ok) {
          if (reloadRes.code === 'BUSY') {
            // 忙时直接兼容续服
            return { ok: true, descriptor: oldDesc, health: oldHealth, continuedOlderV4: true };
          }
          if (reloadRes.code === 'STALE_CONTROL') {
            clearCacheIfMatches(oldDesc.instanceId);
            return { ok: false, retryDiscovery: true, reason: reloadRes.message || 'Sidecar 实例已变化。' };
          }
          return { ok: false, reason: reloadRes.message || '同代 Sidecar 轮换请求失败。' };
        }

        clearCacheIfMatches(oldDesc.instanceId);
        return runTakeoverLoop({
          oldInstanceId: oldDesc.instanceId,
          seenLegacyIds: new Set(),
          effectiveDeadline: rotateDeadline,
          mono: nowMono,
          signal: sharedSignal,
          respectExternalAbort: true,
          skipInitialReload: true,
          initialLegacyDesc: null,
          spawnImmediatelyIfMissing: true,
          reloadAccepted: true,
        });
      },
      { deadlineMs, mono, signal, respectExternalAbort },
    );
  }

  function checkFeatureNegotiation(descriptor, op, input) {
    if (!isV4Descriptor(descriptor)) {
      return { ok: false, code: ERROR_CODES.UNSUPPORTED, message: `在线 Sidecar 不支持 ipcMajor: ${IPC_MAJOR}。` };
    }
    const needed = getRequiredFeaturesForOp(op, input, baseRequiredFeatures);
    if (needed.length === 0) return { ok: true };
    const provided = new Set(descriptor.features);
    const missing = needed.filter((f) => !provided.has(f));
    if (missing.length > 0) {
      return {
        ok: false,
        code: ERROR_CODES.UNSUPPORTED,
        message: `在线 Sidecar（ipcMajor: ${IPC_MAJOR}）缺少所需特性：${missing.join(', ')}。`,
      };
    }
    return { ok: true };
  }

  async function ensureReadySidecar(
    op,
    input,
    { bypassCache = false, probeHealth = false, deadlineMs, mono, signal, respectExternalAbort, allowRediscover = true } = {},
  ) {
    let descRes = readDescriptorSync({ bypassCache, deadlineMs, mono, signal });
    if (!descRes.ok && !descRes.aborted && !descRes.timedOut) {
      // 缺失/损坏时先重读一次描述文件，避免原子替换瞬间误拉起
      descRes = readDescriptorSync({ bypassCache: true, deadlineMs, mono, signal });
    }

    if (!descRes.ok) {
      if (descRes.aborted) return { ok: false, aborted: true, reason: descRes.reason };
      if (descRes.timedOut) return { ok: false, timedOut: true, reason: descRes.reason };
      if (descRes.missing && lazyStart && resolvedSidecarEntry) {
        const started = await ensureColdStart({ deadlineMs, mono, signal, respectExternalAbort });
        if (!started.ok) return started;
        descRes = { ok: true, descriptor: started.descriptor, health: started.health };
      } else {
        return { ok: false, reason: descRes.reason };
      }
    }

    let descriptor = descRes.descriptor;

    // 跨代际接管：发现旧代 v3 或旧版 v2.6 时严禁向 /v1/call 透传任何请求
    if (isLegacyDescriptor(descriptor)) {
      const taken = await ensureLegacyTakeover(descriptor, { deadlineMs, mono, signal, respectExternalAbort });
      if (!taken.ok) return taken;
      descriptor = taken.descriptor;
    }

    if (!isV4Descriptor(descriptor)) {
      return { ok: false, reason: 'sidecar-ipc.json 协议代际不受支持。' };
    }

    // 同代 v4.x 版本比较：低于本地版本时空闲轮换、忙时续服；高于本地版本绝不降级
    const cmp = compareSemverLite(descriptor.version, expectedVersion);
    if (cmp !== null && cmp < 0) {
      const hBudget = Math.floor(getRemainingBudgetMs(deadlineMs, mono, connectTimeoutMs));
      if (hBudget <= 0) {
        return { ok: false, timedOut: true, reason: '剩余预算不足，已跳过同代版本探测。' };
      }
      const healthRes = await readHealth(descriptor, {
        fetchImpl,
        timeoutMs: hBudget,
        expectedVersion,
        signal: respectExternalAbort ? signal : null,
      });
      if (!healthRes.ok) {
        if (healthRes.retryable) {
          clearCacheIfMatches(descriptor.instanceId);
          if (lazyStart && resolvedSidecarEntry) {
            const started = await ensureColdStart({
              deadlineMs,
              mono,
              signal,
              respectExternalAbort,
              drainingInstanceId: healthRes.health?.draining === true ? descriptor.instanceId : null,
            });
            if (!started.ok) return started;
            descriptor = started.descriptor;
            lastHealthyInstanceId = descriptor.instanceId;
          } else if (allowRediscover) {
            return ensureReadySidecar(op, input, {
              bypassCache: true,
              probeHealth: true,
              deadlineMs,
              mono,
              signal,
              respectExternalAbort,
              allowRediscover: false,
            });
          } else {
            return { ok: false, reason: healthRes.message || '探测旧版 v4 Sidecar 健康状态失败。' };
          }
        } else {
          return { ok: false, reason: healthRes.message || '探测旧版 v4 Sidecar 健康状态失败。' };
        }
      } else {
        const confirmedCmp = healthRes.health.versionComparison;
        if (
          confirmedCmp !== null &&
          confirmedCmp < 0 &&
          healthRes.health.activeRuns === 0 &&
          healthRes.health.activeCases === 0
        ) {
          const rotated = await ensureSameGenRotation(descriptor, healthRes.health, {
            deadlineMs,
            mono,
            signal,
            respectExternalAbort,
          });
          if (!rotated.ok) {
            if (rotated.retryDiscovery && allowRediscover) {
              return ensureReadySidecar(op, input, {
                bypassCache: true,
                probeHealth: true,
                deadlineMs,
                mono,
                signal,
                respectExternalAbort,
                allowRediscover: false,
              });
            }
            return rotated;
          }
          descriptor = rotated.descriptor;
          lastHealthyInstanceId = descriptor.instanceId;
        } else {
          lastHealthyInstanceId = descriptor.instanceId;
        }
        // 忙时（activeRuns > 0 || activeCases > 0）或计数未知时直接兼容续服
      }
    } else if (lazyStart && resolvedSidecarEntry && (probeHealth || lastHealthyInstanceId !== descriptor.instanceId)) {
      // 首次接触或故障重试先探 /v1/health：崩溃残留过期 sidecar-ipc.json 或排空中时自动转单飞重拉起自愈
      const hBudget = Math.floor(getRemainingBudgetMs(deadlineMs, mono, connectTimeoutMs));
      if (hBudget <= 0) {
        return { ok: false, timedOut: true, reason: '剩余预算不足，已跳过健康探针。' };
      }
      const healthRes = await readHealth(descriptor, {
        fetchImpl,
        timeoutMs: hBudget,
        expectedVersion,
        signal: respectExternalAbort ? signal : null,
      });
      if (healthRes.ok && healthRes.health.ready !== false && healthRes.health.draining !== true) {
        lastHealthyInstanceId = descriptor.instanceId;
      } else if ((!healthRes.ok && healthRes.retryable) || healthRes.health?.draining === true) {
        clearCacheIfMatches(descriptor.instanceId);
        const started = await ensureColdStart({
          deadlineMs,
          mono,
          signal,
          respectExternalAbort,
          drainingInstanceId: healthRes.health?.draining === true ? descriptor.instanceId : null,
        });
        if (!started.ok) return started;
        descriptor = started.descriptor;
        lastHealthyInstanceId = descriptor.instanceId;
      } else if (!healthRes.ok) {
        return { ok: false, reason: healthRes.message || '探测 Sidecar 健康状态失败。' };
      }
    }

    const neg = checkFeatureNegotiation(descriptor, op, input);
    if (!neg.ok) {
      return { ok: false, errorCode: neg.code, reason: neg.message };
    }

    return { ok: true, descriptor };
  }

  async function health({ deadlineMs = undefined, nowMono: injectedNowMono = nowMono, signal = null } = {}) {
    const descRes = readDescriptorSync({ bypassCache: false, deadlineMs, mono: injectedNowMono, signal });
    if (!descRes.ok) {
      return {
        ok: false,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: descRes.reason, next: 'refresh' },
      };
    }

    const effectiveTimeout = computeRemainingTimeout(connectTimeoutMs, deadlineMs, injectedNowMono);
    if (effectiveTimeout <= 0) {
      return {
        ok: false,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: '剩余预算不足，已跳过健康检查。', next: 'refresh' },
      };
    }

    const healthRes = await readHealth(descRes.descriptor, {
      fetchImpl,
      timeoutMs: effectiveTimeout,
      expectedVersion,
      signal,
    });
    if (!healthRes.ok) {
      if (!signal?.aborted) {
        clearCacheIfMatches(descRes.descriptor.instanceId);
      }
      return {
        ok: false,
        error: {
          code: healthRes.code === 'STALE_CONTROL' ? ERROR_CODES.STALE_CONTROL : ERROR_CODES.SIDECAR_OFFLINE,
          message: healthRes.message || '无法连接本机 Sidecar 健康检查端点。',
          next: 'refresh',
        },
      };
    }

    return { ok: true, data: healthRes.health };
  }

  async function sendCallOnce(
    { actor, op, input, sessionRoot = null },
    {
      bypassCache = false,
      probeHealth = false,
      timeoutMs = callTimeoutMs,
      deadlineMs = undefined,
      mono = nowMono,
      signal = null,
      respectExternalAbort = true,
    } = {},
  ) {
    if (respectExternalAbort && signal?.aborted) {
      return {
        kind: 'aborted',
        aborted: true,
        writeDispatched: false,
        failure: buildOfflineFailure(op, '操作已取消，未发起 IPC 调用。', input),
      };
    }

    if (typeof deadlineMs === 'number' && computeRemainingTimeout(timeoutMs, deadlineMs, mono) <= 0) {
      return {
        kind: 'budget_exhausted',
        aborted: false,
        writeDispatched: false,
        failure: buildOfflineFailure(op, '剩余预算已耗尽，未发起 IPC 调用。', input),
      };
    }

    const ready = await ensureReadySidecar(op, input, {
      bypassCache,
      probeHealth,
      deadlineMs,
      mono,
      signal,
      respectExternalAbort,
    });
    if (!ready.ok) {
      if (ready.errorCode === ERROR_CODES.UNSUPPORTED) {
        return {
          kind: 'unsupported',
          aborted: false,
          writeDispatched: false,
          result: {
            ok: false,
            error: {
              code: ERROR_CODES.UNSUPPORTED,
              message: ready.reason,
              next: 'refresh',
            },
          },
        };
      }
      return {
        kind: ready.aborted ? 'aborted' : ready.timedOut ? 'budget_exhausted' : 'offline',
        aborted: Boolean(ready.aborted),
        writeDispatched: false,
        failure: buildOfflineFailure(op, ready.reason, input),
      };
    }

    const { port, instanceId } = ready.descriptor;
    const isReconcile = op === 'query' && isPlainObject(input) && input.view === 'reconcile';

    if (respectExternalAbort && signal?.aborted) {
      return {
        kind: 'aborted',
        aborted: true,
        writeDispatched: false,
        failure: buildOfflineFailure(op, '写前检测到取消信号，未发起提交。', input),
      };
    }

    const effectiveTimeoutMs = computeRemainingTimeout(timeoutMs, deadlineMs, mono);
    if (effectiveTimeoutMs <= 0) {
      return {
        kind: 'budget_exhausted',
        aborted: false,
        writeDispatched: false,
        failure: buildOfflineFailure(op, '剩余预算已耗尽，未发起 IPC 调用。', input),
      };
    }

    const safeActor = isPlainObject(actor) ? actor : { subject: 'desktop:global', conversationId: null };
    const cleanSessionRoot =
      typeof sessionRoot === 'string' && sessionRoot.trim().length > 0
        ? sessionRoot.trim()
        : null;
    const reqBody = {
      actor: safeActor,
      op,
      input,
      ...(cleanSessionRoot !== null ? { sessionRoot: cleanSessionRoot } : {}),
    };

    // v4 /v1/call：免 Bearer，携带 X-Overseer-Instance-Id 与 X-Overseer-Version
    const outcome = await fetchAndParseJsonWithTimeout(
      fetchImpl,
      `http://127.0.0.1:${port}/v1/call`,
      {
        method: 'POST',
        headers: {
          'X-Overseer-Instance-Id': instanceId,
          'X-Overseer-Version': expectedVersion,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(reqBody),
      },
      {
        timeoutMs: effectiveTimeoutMs,
        externalSignal: signal,
        respectExternalAbort,
      },
    );

    const dispatched = outcome.dispatched === true;
    const headerMismatch =
      outcome.headerInstanceId !== undefined &&
      outcome.headerInstanceId !== null &&
      outcome.headerInstanceId !== instanceId;

    if (!outcome.ok) {
      // 超限优先级高于 503/409 状态分类，保留 TOO_LARGE 事实与既有未投递/已派发语义。
      if (outcome.oversized) {
        const isRead = READ_ONLY_OPS.has(op);
        const notDelivered =
          (outcome.status === 503 && isRead) || (outcome.status === 409 && headerMismatch);
        if (outcome.status === 409 || (outcome.status === 503 && isRead)) {
          clearCacheIfMatches(instanceId);
        }
        const reqId = !isRead && isPlainObject(input) ? sanitizeEchoRequestId(input.requestId, op) : undefined;
        const statusSuffix = Number.isSafeInteger(outcome.status) && outcome.status > 0
          ? `（HTTP ${outcome.status}）`
          : '';
        return {
          kind: 'oversized',
          aborted: false,
          writeDispatched: notDelivered ? false : dispatched,
          failure: {
            ok: false,
            error: {
              code: ERROR_CODES.TOO_LARGE,
              message: isRead
                ? `Sidecar 响应体${statusSuffix}超出 2 MiB 上限，已停止读取。`
                : notDelivered
                  ? `Sidecar 写请求响应体${statusSuffix}超出 2 MiB 上限且实例失配未投递，已停止读取。`
                  : `Sidecar 写请求响应体${statusSuffix}超出 2 MiB 上限，已停止读取且未重发，请先查询核实。`,
              next: isRead ? 'refresh' : 'lookup',
              ...(reqId ? { requestId: reqId } : {}),
            },
          },
        };
      }
      if (outcome.status === 503 && READ_ONLY_OPS.has(op)) {
        clearCacheIfMatches(instanceId);
        return {
          kind: 'not_delivered_offline',
          aborted: Boolean(outcome.aborted),
          writeDispatched: false,
          failure: buildOfflineFailure(op, 'Sidecar 正在排空或离线（HTTP 503），请刷新重试。', input),
        };
      }
      if (outcome.status === 409) {
        clearCacheIfMatches(instanceId);
        if (headerMismatch) {
          return {
            kind: 'not_delivered_stale',
            aborted: Boolean(outcome.aborted),
            writeDispatched: false,
            result: buildStaleConflictResult(op, input),
          };
        }
        return {
          kind: 'conflict',
          aborted: Boolean(outcome.aborted),
          writeDispatched: dispatched,
          result: buildStaleConflictResult(op, input),
        };
      }
      if (outcome.redirected) {
        return {
          kind: 'redirect',
          aborted: false,
          writeDispatched: dispatched,
          failure: buildOfflineFailure(
            op,
            READ_ONLY_OPS.has(op)
              ? `Sidecar 返回了非预期重定向（HTTP ${outcome.status}），已拒绝跟随。`
              : `Sidecar 返回了非预期重定向（HTTP ${outcome.status}），已拒绝跟随且未重发，请先查询核实。`,
            input,
          ),
        };
      }
      if (outcome.aborted) {
        return {
          kind: 'aborted',
          aborted: true,
          writeDispatched: dispatched,
          failure: buildOfflineFailure(op, buildDispatchedDisconnectMessage(op, { isReconcile }), input),
        };
      }
      if (outcome.parseError) {
        return {
          kind: 'http_error',
          aborted: false,
          writeDispatched: dispatched,
          failure: buildOfflineFailure(
            op,
            READ_ONLY_OPS.has(op)
              ? `Sidecar 响应异常（HTTP ${outcome.status ?? 'unknown'}）。`
              : buildDispatchedDisconnectMessage(op, { isReconcile }),
            input,
          ),
        };
      }
      clearCacheIfMatches(instanceId);
      return {
        kind: 'network_error',
        aborted: false,
        writeDispatched: dispatched,
        failure: buildOfflineFailure(op, buildDispatchedDisconnectMessage(op, { isReconcile }), input),
      };
    }

    const { status, body } = outcome;

    // 503 SIDECAR_OFFLINE：在 service.call 之前明确拒收（未投递）
    if (status === 503 && isDrainingOfflineBody(body)) {
      clearCacheIfMatches(instanceId);
      return {
        kind: 'not_delivered_offline',
        aborted: false,
        writeDispatched: false,
        failure: buildOfflineFailure(
          op,
          body.error.message || 'Sidecar 正在排空重载（503 SIDECAR_OFFLINE），请求未投递。',
          input,
        ),
      };
    }

    // 409 区分实例失配（未投递，可重连一次）与业务乐观锁过期（如委托 expectedRevision，严禁自动重发）
    if (status === 409) {
      if (headerMismatch || isInstanceMismatchBody(body)) {
        clearCacheIfMatches(instanceId);
        return {
          kind: 'not_delivered_stale',
          aborted: false,
          writeDispatched: false,
          result: buildStaleConflictResult(op, input, body?.error?.message ?? null),
        };
      }
      clearCacheIfMatches(instanceId);
      if (isPlainObject(body) && body.ok === false && isPlainObject(body.error)) {
        try {
          return { kind: 'conflict', aborted: false, writeDispatched: dispatched, result: parseResult(op, body) };
        } catch {}
      }
      return {
        kind: 'conflict',
        aborted: false,
        writeDispatched: dispatched,
        result: buildStaleConflictResult(op, input),
      };
    }

    // 若 2xx/其他响应头实例标识与请求目标不一致：绝不污染新实例缓存
    if (headerMismatch) {
      clearCacheIfMatches(instanceId);
      if (READ_ONLY_OPS.has(op)) {
        return {
          kind: 'not_delivered_stale',
          aborted: false,
          writeDispatched: false,
          result: buildStaleConflictResult(op, input, 'Sidecar 响应头实例标识失配，已丢弃旧响应。'),
        };
      }
      return {
        kind: 'conflict',
        aborted: false,
        writeDispatched: dispatched,
        result: buildStaleConflictResult(
          op,
          input,
          'Sidecar 响应头实例标识失配，写请求未自动重发，请先查询 request/status 核实。',
        ),
      };
    }

    try {
      const parsedRes = parseResult(op, body);
      lastHealthyInstanceId = instanceId;
      return { kind: 'ok', aborted: false, writeDispatched: dispatched, result: parsedRes };
    } catch {
      if (status === 401 || status === 403) {
        clearCacheIfMatches(instanceId);
        return {
          kind: 'auth_error',
          aborted: false,
          writeDispatched: dispatched,
          failure: buildOfflineFailure(op, `Sidecar 拒绝本次连接（HTTP ${status}）。`, input),
        };
      }
      return {
        kind: 'bad_payload',
        aborted: false,
        writeDispatched: dispatched,
        failure: buildOfflineFailure(
          op,
          READ_ONLY_OPS.has(op)
            ? 'Sidecar 返回载荷未通过契约校验。'
            : buildDispatchedDisconnectMessage(op, { isReconcile }),
          input,
        ),
      };
    }
  }

  /**
   * 带写派发事实的 IPC 调用：{ result, writeDispatched, aborted }。
   * - 明确未投递（离线/缺描述/503 SIDECAR_OFFLINE/409 实例失配）的 writeDispatched 为 false，允许重发现并重连一次；
   * - 写请求一旦已发出遭遇断连/超时（writeDispatched === true），绝不自动重发。
   */
  async function callWithMeta({ actor, op, input, sessionRoot = null }, opts = {}) {
    if (!READ_ONLY_OPS.has(op) && !WRITE_OP_SET.has(op)) {
      return {
        result: {
          ok: false,
          error: { code: ERROR_CODES.UNSUPPORTED, message: `未知操作类型：${String(op)}`, next: 'none' },
        },
        writeDispatched: false,
        aborted: false,
      };
    }

    const isRead = READ_ONLY_OPS.has(op);
    const isReconcile = op === 'query' && isPlainObject(input) && input.view === 'reconcile';
    const baseTimeoutMs = isReconcile ? reconcileTimeoutMs : callTimeoutMs;
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : baseTimeoutMs;
    const deadlineMs = typeof opts.deadlineMs === 'number' ? opts.deadlineMs : undefined;
    const mono = typeof opts.nowMono === 'function' ? opts.nowMono : nowMono;
    const signal = opts.signal ?? null;
    const suppressRetry = opts.suppressRetry === true;
    const respectExternalAbort =
      typeof opts.respectExternalAbort === 'boolean' ? opts.respectExternalAbort : isRead;
    const bypassCache = opts.useCache === false ? true : !isRead;
    const probeHealth = Boolean(
      opts.probeHealth === true || (lazyStart && resolvedSidecarEntry && (!isRead || bypassCache || isReconcile)),
    );

    const first = await sendCallOnce(
      { actor, op, input, sessionRoot },
      { bypassCache, probeHealth, timeoutMs, deadlineMs, mono, signal, respectExternalAbort },
    );
    if (first.kind === 'ok') {
      return { result: first.result, writeDispatched: first.writeDispatched, aborted: false };
    }

    const hasBudgetForRetry = deadlineMs === undefined || Math.floor(deadlineMs - mono()) > 0;
    const isExplicitNotDelivered =
      first.kind === 'not_delivered_offline' || first.kind === 'not_delivered_stale';
    const canRetryAfterFirst =
      isExplicitNotDelivered ||
      (isRead && !isReconcile && first.kind === 'network_error');
    const shouldRetry =
      !suppressRetry &&
      !(respectExternalAbort && signal?.aborted) &&
      !first.aborted &&
      hasBudgetForRetry &&
      canRetryAfterFirst;

    if (shouldRetry) {
      const second = await sendCallOnce(
        { actor, op, input, sessionRoot },
        { bypassCache: true, probeHealth: true, timeoutMs, deadlineMs, mono, signal, respectExternalAbort },
      );
      return {
        result: second.result ?? second.failure,
        writeDispatched: first.writeDispatched || second.writeDispatched,
        aborted: Boolean(second.aborted),
      };
    }

    return {
      result: first.result ?? first.failure,
      writeDispatched: first.writeDispatched,
      aborted: Boolean(first.aborted),
    };
  }

  async function call({ actor, op, input, sessionRoot = null }, opts = {}) {
    const out = await callWithMeta({ actor, op, input, sessionRoot }, opts);
    return out.result;
  }

  return { call, callWithMeta, health };
}
