// src/ctl/sidecar-client.mjs — 共享双代际 IPC 描述解析、免 Bearer v3 健康探测、受控轮换与轻量 SemVer 比较（仅依赖内置/shared/platform）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ERROR_CODES, IPC_MAJOR, OVERSEER_VERSION } from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { parseHealthWorktreeRetention } from '../shared/worktree-retention.mjs';
import {
  normalizeLocalDataDir,
  readJsonFileSafe,
} from '../platform/fs-security.mjs';
import {
  CTL_EXIT_CODES,
  CtlError,
  MAX_HTTP_RESPONSE_BYTES,
  PLUGIN_NAME,
  extractSafeSidecarErrorEnvelope,
  fetchBoundedText,
  isSafeHeaderValue,
  parseJsonSafe,
  sanitizeErrno,
  sanitizeVersion,
} from './errors.mjs';

const LITE_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function defaultUserHome() {
  return process.env?.USERPROFILE || os.homedir();
}

/**
 * 轻量 SemVer 解析（仅提取 major.minor.patch 与预发布段，忽略 +build，零 scripts/version.mjs 依赖）。
 */
export function parseLiteSemver(version) {
  if (typeof version !== 'string') return null;
  const match = LITE_SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
  };
}

function compareLitePrerelease(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const pa = a.split('.');
  const pb = b.split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const ia = pa[i];
    const ib = pb[i];
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba === bb) continue;
      return ba < bb ? -1 : 1;
    }
    if (na !== nb) return na ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

/**
 * 轻量 SemVer 比较：仅比较 major.minor.patch 及预发布段。
 * 返回 -1（a < b）、0（a == b）、1（a > b）；任一参数非法返回 null。
 */
export function compareSemverLite(a, b) {
  const pa = parseLiteSemver(a);
  const pb = parseLiteSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return compareLitePrerelease(pa.prerelease, pb.prerelease);
}

function hasValidPort(port) {
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

function hasValidInstanceId(instanceId) {
  return isSafeHeaderValue(instanceId, 256);
}

function hasValidDescriptorFeatures(features, { strictItems = false } = {}) {
  if (!Array.isArray(features)) return false;
  if (!strictItems) return true;
  return features.every((f) => typeof f === 'string' && f.length > 0 && f.length <= 128);
}

function hasValidDescriptorVersion(version) {
  return typeof version === 'string' && version.trim().length > 0 && isSafeHeaderValue(version, 64);
}

function matchesModernDescriptorBase(descriptor, expectedMajor, { strict = false } = {}) {
  return Boolean(
    isPlainObject(descriptor) &&
    descriptor.ipcMajor === expectedMajor &&
    hasValidDescriptorFeatures(descriptor.features, { strictItems: strict }) &&
    (!strict || hasValidDescriptorVersion(descriptor.version)) &&
    hasValidPort(descriptor.port) &&
    hasValidInstanceId(descriptor.instanceId),
  );
}

function matchesLegacyV2Descriptor(descriptor, { strict = false } = {}) {
  return Boolean(
    isPlainObject(descriptor) &&
    descriptor.v === 1 &&
    (strict ? descriptor.ipcMajor === undefined : (descriptor.ipcMajor !== IPC_MAJOR && descriptor.ipcMajor !== 3)) &&
    (!strict || descriptor.pid === undefined || (Number.isSafeInteger(descriptor.pid) && descriptor.pid > 0)) &&
    hasValidPort(descriptor.port) &&
    hasValidInstanceId(descriptor.instanceId) &&
    isSafeHeaderValue(descriptor.token, 512),
  );
}

/**
 * 判断描述对象是否为当前 v4（ipcMajor: 4，免 Bearer）。
 */
export function isV4Descriptor(descriptor) {
  return matchesModernDescriptorBase(descriptor, IPC_MAJOR) && descriptor.legacy !== true;
}

/**
 * 判断描述对象是否为旧代 v3（ipcMajor: 3，免 Bearer，合法旧代识别）。
 */
export function isV3Descriptor(descriptor) {
  return matchesModernDescriptorBase(descriptor, 3);
}

function isLegacyV2Descriptor(descriptor) {
  return matchesLegacyV2Descriptor(descriptor);
}

/**
 * 判断描述对象是否为合法旧代（v3 ipcMajor: 3 免 Bearer，或 v2.6 v: 1 + Bearer token）。
 */
export function isLegacyDescriptor(descriptor) {
  return isV3Descriptor(descriptor) || isLegacyV2Descriptor(descriptor);
}

/**
 * 判定旧代 Sidecar（v3 / v2.6）是否明确空闲、允许自动轮换接管至 v4：
 * - 严禁将缺失的 awaitingSalons / activeRuns / activeSalons 按 `?? 0` 放行；
 * - 仅当明确返回 activeRuns === 0 && activeSalons === 0 && awaitingSalons === 0 时才允许自动接管。
 */
export function evaluateLegacyIdleForTakeover(health, descriptorOrLabel = 'v3') {
  const isNonNegSafeInt = (v) => Number.isSafeInteger(v) && v >= 0;
  const legacyLabel =
    typeof descriptorOrLabel === 'string'
      ? (descriptorOrLabel === 'v2.6' ? 'v2.6' : 'v3')
      : (isV3Descriptor(descriptorOrLabel) || descriptorOrLabel?.ipcMajor === 3 ? 'v3' : 'v2.6');

  if (!isPlainObject(health)) {
    return {
      ok: false,
      code: ERROR_CODES.BUSY,
      reason: 'legacy_counts_unknown',
      message: `旧代 ${legacyLabel} Sidecar 健康响应缺少明确的空闲计数，暂禁止自动轮换，请先核实并手工排空后再切换至 v4。`,
    };
  }

  const { activeRuns, activeSalons, awaitingSalons } = health;
  // 1) 先检查已明确观测到的非零忙态计数，确保有在途任务/沙龙时准确返回 legacy_busy
  if (isNonNegSafeInt(awaitingSalons) && awaitingSalons > 0) {
    return {
      ok: false,
      code: ERROR_CODES.BUSY,
      reason: 'legacy_busy',
      message: `旧版 ${legacyLabel} Sidecar 存在未结清沙龙（awaitingSalons=${awaitingSalons}），暂不可切换至 v4；请先排空并结清旧沙龙后重试。`,
    };
  }
  if (
    (isNonNegSafeInt(activeRuns) && activeRuns > 0) ||
    (isNonNegSafeInt(activeSalons) && activeSalons > 0)
  ) {
    return {
      ok: false,
      code: ERROR_CODES.BUSY,
      reason: 'legacy_busy',
      message: `旧版 ${legacyLabel} Sidecar 正在执行任务或尚有未结清会话，暂不可切换至 v4；请先排空/结清后重试。`,
    };
  }
  // 2) 未观测到忙态时，严禁把缺失或非数字型的 awaitingSalons / activeRuns / activeSalons 当作 0 放行
  if (!isNonNegSafeInt(awaitingSalons)) {
    return {
      ok: false,
      code: ERROR_CODES.BUSY,
      reason: 'legacy_awaiting_salons_unknown',
      message: `旧代 ${legacyLabel} Sidecar 可能存在待人工处理沙龙，请先核实/结清并手工排空后再切换至 v4。`,
    };
  }
  if (!isNonNegSafeInt(activeRuns) || !isNonNegSafeInt(activeSalons)) {
    return {
      ok: false,
      code: ERROR_CODES.BUSY,
      reason: 'legacy_counts_unknown',
      message: `旧代 ${legacyLabel} Sidecar 健康响应缺少明确的 activeRuns/activeSalons 计数，暂禁止自动轮换，请先核实并手工排空后再切换至 v4。`,
    };
  }
  return { ok: true };
}

function validateDescriptorObject(parsed) {
  if (!isPlainObject(parsed)) {
    throw new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json 字段结构或取值非法。', { step: 'descriptor' });
  }

  // v4.0 / 旧代 v3.0 描述文件：{ ipcMajor: 4|3, features, version, instanceId, port }（免 Bearer）
  if (parsed.ipcMajor === IPC_MAJOR || parsed.ipcMajor === 3) {
    const isV4 = parsed.ipcMajor === IPC_MAJOR;
    if (!matchesModernDescriptorBase(parsed, parsed.ipcMajor, { strict: true })) {
      throw new CtlError('IPC_UNTRUSTED', `sidecar-ipc.json（${isV4 ? 'v4' : 'v3'}）字段结构或取值非法。`, { step: 'descriptor' });
    }
    return {
      ipcMajor: parsed.ipcMajor,
      features: [...parsed.features],
      version: parsed.version,
      instanceId: parsed.instanceId,
      port: parsed.port,
      legacy: !isV4,
    };
  }

  // 旧版 v2.6 描述文件：{ v: 1, version?, pid?, instanceId, port, token }（仅用于跨代 health / reload）
  if (parsed.ipcMajor === undefined && parsed.v === 1) {
    if (!matchesLegacyV2Descriptor(parsed, { strict: true })) {
      throw new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json（v2.6）字段结构或取值非法。', { step: 'descriptor' });
    }
    const safeVersion =
      typeof parsed.version === 'string' && parsed.version.trim().length > 0
        ? sanitizeVersion(parsed.version.trim())
        : null;
    return {
      v: 1,
      ipcMajor: null,
      ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
      version: safeVersion,
      port: parsed.port,
      instanceId: parsed.instanceId,
      token: parsed.token,
      legacy: true,
    };
  }

  throw new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json 协议代际不受支持或字段非法。', { step: 'descriptor' });
}

/**
 * 双代际/三代际解析 sidecar-ipc.json（支持 ipcMajor: 4 免 Bearer、旧代 ipcMajor: 3 免 Bearer 与旧版 v: 1 + token）。
 * 严禁向外部拼接原始 JSON.parse 错误或凭据。
 */
export function parseDescriptor(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json 内容为空或类型非法。', { step: 'descriptor' });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json JSON 损坏。', { step: 'descriptor' });
  }
  return validateDescriptorObject(parsed);
}

/**
 * 纯解码 Sidecar POST /v1/admin/reload 响应（绝不从 message 猜码，绝不回显原始响应体）。
 */
export function decodeReloadReply(status, body, expectedId) {
  const httpStatus = Number.isSafeInteger(status) ? status : 0;
  const parsedRes = parseJsonSafe(body);

  if (httpStatus === 202) {
    if (
      parsedRes.ok &&
      isPlainObject(parsedRes.value) &&
      parsedRes.value.draining === true &&
      typeof expectedId === 'string' &&
      expectedId.length > 0 &&
      parsedRes.value.instanceId === expectedId
    ) {
      return {
        ok: true,
        reloadState: 'accepted',
        httpStatus: 202,
        instanceId: parsedRes.value.instanceId,
      };
    }
    return {
      ok: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      reloadState: 'unknown',
      httpStatus: 202,
      remoteCode: null,
      message: 'Sidecar 返回了异常的 202 排空回执，无法确认提交状态。',
    };
  }

  const envelope = parsedRes.ok ? extractSafeSidecarErrorEnvelope(parsedRes.value) : { valid: false, remoteCode: null };

  if (httpStatus === 409) {
    if (envelope.valid && envelope.remoteCode === ERROR_CODES.BUSY) {
      return {
        ok: false,
        code: 'BUSY',
        exitCode: CTL_EXIT_CODES.BUSY,
        reloadState: 'rejected',
        httpStatus: 409,
        remoteCode: 'BUSY',
        message: 'Sidecar 存在在途运行任务，已拒绝重载。',
      };
    }
    if (envelope.valid && envelope.remoteCode === ERROR_CODES.STALE_CONTROL) {
      return {
        ok: false,
        code: 'STALE_CONTROL',
        exitCode: CTL_EXIT_CODES.STALE_CONTROL,
        reloadState: 'rejected',
        httpStatus: 409,
        remoteCode: 'STALE_CONTROL',
        message: 'Sidecar 实例代次已过期，已拒绝重载。',
      };
    }
    return {
      ok: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      reloadState: envelope.valid ? 'rejected' : 'unknown',
      httpStatus: 409,
      remoteCode: envelope.valid ? envelope.remoteCode : null,
      message: 'Sidecar 返回了未识别的 409 响应。',
    };
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return {
      ok: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      reloadState: 'unknown',
      httpStatus,
      remoteCode: null,
      message: 'Sidecar 重载端点返回了非预期重定向。',
    };
  }

  if (httpStatus >= 400 && httpStatus < 500) {
    return {
      ok: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      reloadState: 'rejected',
      httpStatus,
      remoteCode: envelope.valid ? envelope.remoteCode : null,
      message: `Sidecar 拒绝了重载请求（HTTP ${httpStatus}）。`,
    };
  }

  return {
    ok: false,
    code: 'SIDECAR_PROTOCOL',
    exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
    reloadState: 'unknown',
    httpStatus,
    remoteCode: envelope.valid ? envelope.remoteCode : null,
    message: `Sidecar 返回了异常重载状态（HTTP ${httpStatus}）。`,
  };
}

/**
 * 常规有界读取 sidecar-ipc.json（双代际解析，零 ACL / win-acl-check 依赖）。
 */
export function readTrustedDescriptor({
  userHome = defaultUserHome(),
  dataDirOverride = undefined,
  platform = process.platform,
  fsImpl = fs,
  inRotation = false,
} = {}) {
  const step = inRotation ? 'rotate' : 'descriptor';
  const rawDataDir =
    dataDirOverride ?? path.join(userHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);

  let dataDir;
  try {
    dataDir = normalizeLocalDataDir(rawDataDir, { ensureDir: false, platform, fsImpl });
  } catch {
    return {
      ok: false,
      missing: false,
      missingKind: 'dir_error',
      error: new CtlError('IPC_UNTRUSTED', '插件数据目录路径非法。', { step }),
    };
  }

  let dirStat;
  try {
    dirStat = fsImpl.statSync(dataDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return {
        ok: false,
        missing: true,
        missingKind: 'dir_missing',
        error: new CtlError('SIDECAR_OFFLINE', '未找到 Sidecar 数据目录。', { step }),
      };
    }
    return {
      ok: false,
      missing: false,
      missingKind: 'dir_error',
      error: new CtlError('IPC_UNTRUSTED', '无法访问 Sidecar 数据目录。', {
        step,
        errno: sanitizeErrno(err?.code),
      }),
    };
  }
  if (!dirStat.isDirectory()) {
    return {
      ok: false,
      missing: false,
      missingKind: 'dir_error',
      error: new CtlError('IPC_UNTRUSTED', 'Sidecar 数据目录不是有效目录。', { step }),
    };
  }

  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const readRes = readJsonFileSafe(descPath, {
    fsImpl,
    allowMissing: true,
    maxBytes: MAX_HTTP_RESPONSE_BYTES,
  });
  if (!readRes.ok) {
    if (readRes.reason === 'missing') {
      return {
        ok: false,
        missing: true,
        missingKind: inRotation ? 'rotation_vanished' : 'descriptor_missing',
        error: new CtlError('SIDECAR_OFFLINE', '未找到 sidecar-ipc.json 描述文件。', { step }),
      };
    }
    if (readRes.reason === 'unreadable') {
      return {
        ok: false,
        missing: false,
        missingKind: 'descriptor_error',
        error: new CtlError('IPC_UNTRUSTED', '读取 sidecar-ipc.json 失败。', {
          step,
          errno: sanitizeErrno(readRes.errno),
        }),
      };
    }
    if (readRes.reason === 'invalid_file') {
      return {
        ok: false,
        missing: false,
        missingKind: 'descriptor_error',
        error: new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json 不是普通文件。', { step }),
      };
    }
    if (readRes.reason === 'too_large') {
      return {
        ok: false,
        missing: false,
        missingKind: 'descriptor_error',
        error: new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json 超出 64 KiB 限制。', { step }),
      };
    }
    if (readRes.reason === 'corrupt_json') {
      return {
        ok: false,
        missing: false,
        missingKind: 'descriptor_error',
        error: new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json JSON 损坏。', { step }),
      };
    }
    if (inRotation) {
      try {
        fsImpl.lstatSync(descPath);
      } catch (recheckErr) {
        if (recheckErr?.code === 'ENOENT') {
          return {
            ok: false,
            missing: true,
            missingKind: 'rotation_vanished',
            error: new CtlError('SIDECAR_OFFLINE', '轮换期间描述文件已短暂移除。', { step: 'rotate' }),
          };
        }
        return {
          ok: false,
          missing: false,
          missingKind: 'descriptor_error',
          error: new CtlError('IPC_UNTRUSTED', '轮换期间复查描述文件失败。', {
            step: 'rotate',
            errno: sanitizeErrno(recheckErr?.code),
          }),
        };
      }
    }
    return {
      ok: false,
      missing: false,
      missingKind: 'descriptor_error',
      error: new CtlError('IPC_UNTRUSTED', 'sidecar-ipc.json 安全校验未通过。', { step }),
    };
  }

  let descriptor;
  try {
    descriptor = validateDescriptorObject(readRes.data);
  } catch (err) {
    return {
      ok: false,
      missing: false,
      missingKind: 'descriptor_error',
      error: new CtlError(
        'IPC_UNTRUSTED',
        err instanceof CtlError ? err.message : 'sidecar-ipc.json 格式非法。',
        { step },
      ),
    };
  }

  return {
    ok: true,
    dataDir,
    descPath,
    descriptor,
    dirStat,
    fileStat: readRes.stat ?? null,
  };
}

function sanitizeWorkerWarnings(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed.slice(0, 512));
    } else if (isPlainObject(item) && typeof item.message === 'string' && item.message.trim().length > 0) {
      out.push(item.message.trim().slice(0, 512));
    }
    if (out.length >= 32) break;
  }
  return out;
}

function parseOptionalCount(raw) {
  if (raw === null || raw === undefined) return null;
  if (Number.isSafeInteger(raw) && raw >= 0) return raw;
  return undefined;
}

/**
 * 向 127.0.0.1:<port>/v1/health 发起一次多代际健康检查。
 * - v4：免 Bearer，携带/校验 X-Overseer-Instance-Id，解析 activeRuns/activeCases/waitingCases/workerWarnings。
 * - 旧代 v3（ipcMajor: 3）：免 Bearer，携带/校验 X-Overseer-Instance-Id，兼容解析 activeRuns/activeSalons/awaitingSalons。
 * - 旧版 v2.6（v: 1）：仅在 health 探测中兼容携带 Bearer <token> 与 X-Overseer-Version。
 */
export async function readHealth(
  descriptor,
  {
    fetchImpl = fetch,
    timeoutMs = 1_000,
    expectedVersion = OVERSEER_VERSION,
    signal = null,
  } = {},
) {
  const isV4 = isV4Descriptor(descriptor);
  const isLegacyV3 = !isV4 && isV3Descriptor(descriptor);
  const isLegacyV2 = !isV4 && !isLegacyV3 && isLegacyV2Descriptor(descriptor);
  if (!isV4 && !isLegacyV3 && !isLegacyV2) {
    return {
      ok: false,
      retryable: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      message: 'Sidecar 描述文件协议代际不受支持或缺少必需字段。',
    };
  }

  const url = `http://127.0.0.1:${descriptor.port}/v1/health`;
  const headers = (isV4 || isLegacyV3)
    ? {
        'X-Overseer-Instance-Id': descriptor.instanceId,
      }
    : {
        Authorization: `Bearer ${descriptor.token}`,
        'X-Overseer-Instance': descriptor.instanceId,
        'X-Overseer-Version': expectedVersion,
      };

  const resp = await fetchBoundedText(
    fetchImpl,
    url,
    { method: 'GET', headers },
    { timeoutMs, maxBytes: MAX_HTTP_RESPONSE_BYTES, includeHeaders: true, signal },
  );

  if (!resp.ok) {
    if (resp.kind === 'oversized') {
      return {
        ok: false,
        retryable: false,
        code: 'SIDECAR_PROTOCOL',
        exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
        httpStatus: resp.status,
        message: 'Sidecar 健康响应超出 64 KiB 上限。',
      };
    }
    return {
      ok: false,
      retryable: true,
      code: 'SIDECAR_OFFLINE',
      exitCode: CTL_EXIT_CODES.SIDECAR_OFFLINE,
      message: resp.kind === 'timeout' ? '连接 Sidecar 健康端点超时。' : '无法连接本机 Sidecar 健康端点。',
    };
  }

  // 若响应头携带 X-Overseer-Instance-Id 且与请求目标实例失配，立即拒绝以防旧实例污染缓存
  if (resp.headerInstanceId !== null && resp.headerInstanceId !== descriptor.instanceId) {
    return {
      ok: false,
      retryable: true,
      instanceMismatch: true,
      code: 'STALE_CONTROL',
      exitCode: CTL_EXIT_CODES.STALE_CONTROL,
      httpStatus: resp.status,
      message: 'Sidecar 健康响应头实例标识与请求目标不一致。',
    };
  }

  if (resp.status >= 300 && resp.status < 400) {
    return {
      ok: false,
      retryable: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      httpStatus: resp.status,
      message: 'Sidecar 健康端点返回了非预期重定向。',
    };
  }

  if (resp.status !== 200) {
    const parsedErr = parseJsonSafe(resp.text);
    const envelope = parsedErr.ok ? extractSafeSidecarErrorEnvelope(parsedErr.value) : { valid: false, remoteCode: null };
    if (resp.status === 409 && envelope.valid && envelope.remoteCode === ERROR_CODES.STALE_CONTROL) {
      const errObj = parsedErr.value?.error;
      const instanceMismatch =
        errObj?.instanceMismatch === true || errObj?.reason === 'instance_mismatch';
      return {
        ok: false,
        retryable: instanceMismatch,
        instanceMismatch,
        code: 'STALE_CONTROL',
        exitCode: CTL_EXIT_CODES.STALE_CONTROL,
        httpStatus: 409,
        remoteCode: 'STALE_CONTROL',
        message: 'Sidecar 健康检查报告实例代次已过期。',
      };
    }
    if (resp.status === 503 && envelope.valid && envelope.remoteCode === ERROR_CODES.SIDECAR_OFFLINE) {
      return {
        ok: false,
        retryable: true,
        code: 'SIDECAR_OFFLINE',
        exitCode: CTL_EXIT_CODES.SIDECAR_OFFLINE,
        httpStatus: 503,
        remoteCode: 'SIDECAR_OFFLINE',
        message: 'Sidecar 正在排空或离线。',
      };
    }
    return {
      ok: false,
      retryable: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      httpStatus: resp.status,
      remoteCode: envelope.valid ? envelope.remoteCode : undefined,
      message: `Sidecar 健康端点返回异常状态（HTTP ${resp.status}）。`,
    };
  }

  const parsed = parseJsonSafe(resp.text);
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    return {
      ok: false,
      retryable: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      httpStatus: 200,
      message: 'Sidecar 健康响应 JSON 非法。',
    };
  }

  const body = parsed.value;

  if (isV4 || isLegacyV3) {
    const expectedMajor = isV4 ? IPC_MAJOR : 3;
    const majorLabel = isV4 ? 'v4' : 'v3';
    const activeRuns = parseOptionalCount(body.activeRuns);
    const activeCases = isV4 ? parseOptionalCount(body.activeCases) : null;
    const waitingCases = isV4 ? parseOptionalCount(body.waitingCases) : null;
    const activeSalons = parseOptionalCount(body.activeSalons);
    const awaitingSalons = parseOptionalCount(body.awaitingSalons);
    const countsValid = isV4
      ? activeRuns !== undefined && activeCases !== undefined && waitingCases !== undefined
      : activeRuns !== undefined && activeSalons !== undefined && awaitingSalons !== undefined;
    if (
      body.ok !== true ||
      body.ipcMajor !== expectedMajor ||
      !Array.isArray(body.features) ||
      !body.features.every((f) => typeof f === 'string' && f.length > 0) ||
      typeof body.instanceId !== 'string' ||
      body.instanceId.length === 0 ||
      typeof body.ready !== 'boolean' ||
      typeof body.draining !== 'boolean' ||
      !countsValid ||
      (body.workerWarnings !== undefined && !Array.isArray(body.workerWarnings))
    ) {
      return {
        ok: false,
        retryable: false,
        code: 'SIDECAR_PROTOCOL',
        exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
        httpStatus: 200,
        message: `Sidecar ${majorLabel} 健康响应缺少必需协议字段或格式非法。`,
      };
    }
    if (resp.headerVersion !== null && typeof body.version === 'string' && resp.headerVersion !== body.version) {
      return {
        ok: false,
        retryable: false,
        code: 'SIDECAR_PROTOCOL',
        exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
        httpStatus: 200,
        message: `Sidecar ${majorLabel} 健康响应头与响应体版本不一致。`,
      };
    }
    if (body.instanceId !== descriptor.instanceId) {
      return {
        ok: false,
        retryable: true,
        instanceMismatch: true,
        code: 'STALE_CONTROL',
        exitCode: CTL_EXIT_CODES.STALE_CONTROL,
        httpStatus: 200,
        message: `Sidecar ${majorLabel} 健康响应实例标识与请求目标不一致。`,
      };
    }

    const rawVersionPresent = typeof body.version === 'string' && body.version.length > 0;
    const safeVersion = rawVersionPresent ? sanitizeVersion(body.version) : null;
    const versionMatches = rawVersionPresent && body.version === expectedVersion;
    const versionComparison = rawVersionPresent ? compareSemverLite(body.version, expectedVersion) : null;
    const workersStatus =
      body.workersStatus === 'ok' || body.workersStatus === 'error' ? body.workersStatus : null;
    const workersRevision =
      Number.isSafeInteger(body.workersRevision) && body.workersRevision >= 0 ? body.workersRevision : null;
    const workerWarnings = sanitizeWorkerWarnings(body.workerWarnings);

    let worktreeRetention = null;
    let worktreeRetentionStatus = 'absent';
    if (Object.hasOwn(body, 'worktreeRetention') && body.worktreeRetention !== undefined) {
      if (body.worktreeRetention === null) {
        worktreeRetention = null;
        worktreeRetentionStatus = 'absent';
      } else {
        const parsedRetention = parseHealthWorktreeRetention(body.worktreeRetention);
        if (parsedRetention.ok) {
          worktreeRetention = parsedRetention.value;
          worktreeRetentionStatus = 'valid';
        } else {
          worktreeRetention = null;
          worktreeRetentionStatus = 'invalid';
        }
      }
    }

    const health = {
      ipcMajor: expectedMajor,
      features: [...body.features],
      instanceId: body.instanceId,
      port: Number.isSafeInteger(body.port) && body.port >= 1 && body.port <= 65535 ? body.port : descriptor.port,
      ready: body.ready,
      draining: body.draining,
      activeRuns,
      activeCases: activeCases ?? null,
      waitingCases: waitingCases ?? null,
      activeSalons: activeSalons === undefined ? null : activeSalons,
      awaitingSalons: awaitingSalons === undefined ? null : awaitingSalons,
      version: safeVersion,
      rawVersion: rawVersionPresent ? body.version : null,
      rawVersionPresent,
      versionMatches,
      versionComparison,
      workersStatus,
      workersRevision,
      workerWarnings,
      worktreeRetention,
      worktreeRetentionStatus,
      legacy: isLegacyV3,
    };

    if (body.ready !== true || body.draining !== false) {
      return {
        ok: false,
        retryable: true,
        code: 'SIDECAR_NOT_READY',
        exitCode: CTL_EXIT_CODES.SIDECAR_NOT_READY,
        httpStatus: 200,
        health,
        message: `Sidecar ${majorLabel} 实例未就绪或正在排空。`,
      };
    }

    return { ok: true, httpStatus: 200, health };
  }

  // 旧版 v2.6 /v1/health 解码
  if (
    body.v !== 1 ||
    typeof body.instanceId !== 'string' ||
    typeof body.ready !== 'boolean' ||
    typeof body.draining !== 'boolean'
  ) {
    return {
      ok: false,
      retryable: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      httpStatus: 200,
      message: '旧版 Sidecar 健康响应缺少必需协议字段或格式非法。',
    };
  }
  if (body.instanceId !== descriptor.instanceId) {
    return {
      ok: false,
      retryable: true,
      instanceMismatch: true,
      code: 'STALE_CONTROL',
      exitCode: CTL_EXIT_CODES.STALE_CONTROL,
      httpStatus: 200,
      message: '旧版 Sidecar 健康响应实例标识不匹配。',
    };
  }

  const rawVersionPresent = typeof body.version === 'string' && body.version.length > 0;
  const safeVersion = rawVersionPresent ? sanitizeVersion(body.version) : null;
  const versionMatches = rawVersionPresent && body.version === expectedVersion;
  const activeRunsRaw = parseOptionalCount(body.activeRuns);
  const activeSalonsRaw = parseOptionalCount(body.activeSalons);
  const awaitingSalonsRaw = parseOptionalCount(body.awaitingSalons);
  const activeRuns = activeRunsRaw === undefined ? null : activeRunsRaw;
  const activeSalons = activeSalonsRaw === undefined ? null : activeSalonsRaw;
  const awaitingSalons = awaitingSalonsRaw === undefined ? null : awaitingSalonsRaw;
  const workersStatus =
    body.workersStatus === 'ok' || body.workersStatus === 'error' ? body.workersStatus : null;
  const workersRevision =
    Number.isSafeInteger(body.workersRevision) && body.workersRevision >= 0 ? body.workersRevision : null;
  const workerWarnings = sanitizeWorkerWarnings(body.workerWarnings);

  const health = {
    v: 1,
    ipcMajor: null,
    features: [],
    instanceId: body.instanceId,
    port: descriptor.port,
    ready: body.ready,
    draining: body.draining,
    activeRuns,
    activeCases: null,
    waitingCases: null,
    activeSalons,
    awaitingSalons,
    version: safeVersion,
    rawVersion: rawVersionPresent ? body.version : null,
    rawVersionPresent,
    versionMatches,
    versionComparison: rawVersionPresent ? compareSemverLite(body.version, expectedVersion) : null,
    workersStatus,
    workersRevision,
    workerWarnings,
    worktreeRetention: null,
    worktreeRetentionStatus: 'absent',
    legacy: true,
  };

  if (body.ready !== true || body.draining !== false) {
    return {
      ok: false,
      retryable: true,
      code: 'SIDECAR_NOT_READY',
      exitCode: CTL_EXIT_CODES.SIDECAR_NOT_READY,
      httpStatus: 200,
      health,
      message: '旧版 Sidecar 实例未就绪或正在排空。',
    };
  }

  return { ok: true, httpStatus: 200, health };
}

/**
 * 向目标 Sidecar 发起一次 POST /v1/admin/reload({ ifInstanceId })（绝不重发 POST，不向外返回凭据）。
 * - v3：免 Bearer，携带并校验 X-Overseer-Instance-Id。
 * - 旧版 v2.6：仅在 reload 中兼容携带 Bearer <token> 与 X-Overseer-Version。
 */
export async function requestReload(
  descriptor,
  {
    fetchImpl = fetch,
    timeoutMs = 5_000,
    expectedVersion = OVERSEER_VERSION,
    signal = null,
  } = {},
) {
  const isV4 = isV4Descriptor(descriptor);
  const isLegacyV3 = !isV4 && isV3Descriptor(descriptor);
  const isLegacyV2 = !isV4 && !isLegacyV3 && isLegacyV2Descriptor(descriptor);
  if (!isV4 && !isLegacyV3 && !isLegacyV2) {
    return {
      ok: false,
      code: 'SIDECAR_PROTOCOL',
      exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
      step: 'submit',
      reloadState: 'not_attempted',
      message: 'Sidecar 描述文件协议代际不受支持或缺少必需字段。',
    };
  }

  const headers = (isV4 || isLegacyV3)
    ? {
        'X-Overseer-Instance-Id': descriptor.instanceId,
        'X-Overseer-Version': expectedVersion,
        'Content-Type': 'application/json',
      }
    : {
        Authorization: `Bearer ${descriptor.token}`,
        'X-Overseer-Instance': descriptor.instanceId,
        'X-Overseer-Version': expectedVersion,
        'Content-Type': 'application/json',
      };

  const submitResp = await fetchBoundedText(
    fetchImpl,
    `http://127.0.0.1:${descriptor.port}/v1/admin/reload`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ ifInstanceId: descriptor.instanceId }),
    },
    { timeoutMs, maxBytes: MAX_HTTP_RESPONSE_BYTES, includeHeaders: true, signal },
  );

  if (!submitResp.ok) {
    if (submitResp.kind === 'oversized') {
      return {
        ok: false,
        code: 'SIDECAR_PROTOCOL',
        exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
        step: 'submit',
        reloadState: 'unknown',
        httpStatus: submitResp.status,
        message: 'Sidecar 重载响应超出 64 KiB 上限。',
      };
    }
    const notAttempted = submitResp.dispatched === false;
    return {
      ok: false,
      code: 'SIDECAR_OFFLINE',
      exitCode: CTL_EXIT_CODES.SIDECAR_OFFLINE,
      step: 'submit',
      reloadState: notAttempted ? 'not_attempted' : 'unknown',
      ...(submitResp.kind === 'aborted' ? { aborted: true } : {}),
      message: submitResp.kind === 'aborted'
        ? (notAttempted ? 'Sidecar 重载请求在发送前已取消。' : 'Sidecar 重载请求已取消，无法确认是否已受理。')
        : submitResp.kind === 'timeout'
          ? (notAttempted ? 'Sidecar 重载请求超时预算耗尽，未发起请求。' : 'Sidecar 重载请求超时，无法确认是否已受理。')
          : 'Sidecar 重载请求连接中断，无法确认是否已受理。',
    };
  }

  if (submitResp.headerInstanceId !== null && submitResp.headerInstanceId !== descriptor.instanceId) {
    return {
      ok: false,
      code: 'STALE_CONTROL',
      exitCode: CTL_EXIT_CODES.STALE_CONTROL,
      step: 'submit',
      reloadState: 'rejected',
      instanceMismatch: true,
      httpStatus: submitResp.status,
      remoteCode: 'STALE_CONTROL',
      message: 'Sidecar 重载响应头实例标识不匹配。',
    };
  }

  const decoded = decodeReloadReply(submitResp.status, submitResp.text, descriptor.instanceId);
  if (!decoded.ok) {
    return {
      ok: false,
      code: decoded.code,
      exitCode: decoded.exitCode,
      step: 'submit',
      reloadState: decoded.reloadState,
      httpStatus: decoded.httpStatus,
      remoteCode: decoded.remoteCode ?? undefined,
      message: decoded.message,
    };
  }
  return {
    ok: true,
    reloadState: decoded.reloadState,
    httpStatus: decoded.httpStatus,
    instanceId: decoded.instanceId,
  };
}

/**
 * 单步探测：重读描述文件 → 校验实例变化（若指定 avoidInstanceId）→ 请求 /v1/health 确认就绪。
 * 仅封装单次观测，不包含重试循环、懒拉起单飞或 CLI 轮换策略，供 reloadSidecar 与 ipc-client 共用。
 */
export async function probeDescriptorHealthStep({
  userHome = defaultUserHome(),
  dataDirOverride = undefined,
  platform = process.platform,
  fsImpl = fs,
  fetchImpl = fetch,
  inRotation = false,
  avoidInstanceId = null,
  requireV4 = true,
  timeoutMs = 1_000,
  deadlineMs = undefined,
  nowMono = () => performance.now(),
  signal = null,
  expectedVersion = OVERSEER_VERSION,
} = {}) {
  if (signal?.aborted) {
    return { status: 'aborted' };
  }
  if (typeof deadlineMs === 'number') {
    const rem = deadlineMs - nowMono();
    if (!Number.isFinite(rem) || Math.floor(rem) <= 0) {
      return { status: 'timeout' };
    }
  }

  const descRes = readTrustedDescriptor({
    userHome,
    dataDirOverride,
    platform,
    fsImpl,
    inRotation,
  });

  if (typeof deadlineMs === 'number') {
    const rem = deadlineMs - nowMono();
    if (!Number.isFinite(rem) || Math.floor(rem) <= 0) {
      return { status: 'timeout', descRes };
    }
  }

  if (!descRes.ok) {
    return { status: 'descriptor_unavailable', descRes };
  }

  const descriptor = descRes.descriptor;
  if (requireV4 && !isV4Descriptor(descriptor)) {
    return { status: 'non_v4', descRes, descriptor };
  }
  if (avoidInstanceId !== null && descriptor.instanceId === avoidInstanceId) {
    return { status: 'same_instance', descRes, descriptor };
  }

  const reqBudget = typeof deadlineMs === 'number'
    ? Math.min(timeoutMs, Math.floor(deadlineMs - nowMono()))
    : Math.floor(timeoutMs);
  if (!Number.isFinite(reqBudget) || reqBudget <= 0) {
    return { status: 'timeout', descRes, descriptor };
  }

  const healthRes = await readHealth(descriptor, {
    fetchImpl,
    timeoutMs: reqBudget,
    expectedVersion,
    signal,
  });

  if (signal?.aborted) {
    return { status: 'aborted', descRes, descriptor, healthRes };
  }
  if (typeof deadlineMs === 'number') {
    const rem = deadlineMs - nowMono();
    if (!Number.isFinite(rem) || Math.floor(rem) <= 0) {
      return { status: 'timeout', descRes, descriptor, healthRes };
    }
  }

  if (!healthRes.ok) {
    return {
      status: healthRes.retryable ? 'health_retryable' : 'health_fatal',
      descRes,
      descriptor,
      healthRes,
    };
  }

  if (
    requireV4 &&
    (healthRes.health.ipcMajor !== IPC_MAJOR ||
      healthRes.health.ready !== true ||
      healthRes.health.draining !== false ||
      (avoidInstanceId !== null && healthRes.health.instanceId === avoidInstanceId))
  ) {
    return { status: 'health_retryable', descRes, descriptor, healthRes };
  }

  return { status: 'ready', descRes, descriptor, healthRes };
}

/**
 * 单一共享 Sidecar 重载与轮换实现（绝不重发 POST，不向外返回凭据）。
 * - allowInitialOffline：初始无 sidecar-ipc.json 时视为空闲离线待首次 MCP 懒起。
 * - allowOfflineAfterDrain：202 排空后描述文件撤除即视为成功离线待首次 MCP 懒起（适配 v3.0 无外部 daemon）。
 */
export async function reloadSidecar({
  userHome = defaultUserHome(),
  dataDirOverride = undefined,
  platform = process.platform,
  fsImpl = fs,
  fetchImpl = fetch,
  nowMs = () => performance.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  submitTimeoutMs = 5_000,
  reloadTimeoutMs = 40_000,
  pollIntervalMs = 200,
  healthTimeoutMs = 1_000,
  expectedVersion = OVERSEER_VERSION,
  requireVersionMatch = true,
  allowInitialOffline = false,
  allowOfflineAfterDrain = false,
} = {}) {
  const initial = readTrustedDescriptor({
    userHome,
    dataDirOverride,
    platform,
    fsImpl,
    inRotation: false,
  });
  if (!initial.ok) {
    if (allowInitialOffline && initial.missing) {
      return {
        ok: true,
        initialMissing: true,
        reloadState: 'offline_idle',
        instanceId: null,
        version: null,
        versionMatches: true,
        versionWarning: null,
        offlinePendingLazyStart: true,
        message: 'Sidecar 当前离线，将在首次 MCP 业务调用时按需懒拉起。',
      };
    }
    return {
      ok: false,
      initialMissing: initial.missing,
      initialMissingKind: initial.missingKind ?? (initial.missing ? 'unknown_missing' : 'error'),
      code: initial.error.code,
      exitCode: initial.error.exitCode,
      step: initial.error.step ?? 'descriptor',
      reloadState: 'not_attempted',
      errno: initial.error.errno,
      artifact: initial.error.artifact,
      message: initial.error.message,
    };
  }

  const descA = initial.descriptor;
  if (isLegacyDescriptor(descA)) {
    const legacyLabel = isV3Descriptor(descA) ? 'v3' : 'v2.6';
    const preHealth = await readHealth(descA, {
      fetchImpl,
      timeoutMs: healthTimeoutMs,
      expectedVersion,
    });
    if (preHealth.ok || preHealth.code === 'SIDECAR_NOT_READY') {
      const readiness = evaluateLegacyIdleForTakeover(preHealth.health, legacyLabel);
      if (!readiness.ok) {
        return {
          ok: false,
          initialMissing: false,
          code: 'BUSY',
          exitCode: CTL_EXIT_CODES.BUSY,
          step: 'preflight',
          reloadState: 'not_attempted',
          remoteCode: 'BUSY',
          reason: readiness.reason,
          message: readiness.message,
        };
      }
    } else if (preHealth.code === 'SIDECAR_OFFLINE' && allowInitialOffline) {
      return {
        ok: true,
        initialMissing: false,
        reloadState: 'offline_idle',
        instanceId: null,
        version: null,
        versionMatches: true,
        versionWarning: null,
        offlinePendingLazyStart: true,
        message: 'Sidecar 描述文件残留但旧代实例已离线，将在首次 MCP 业务调用时按需懒拉起。',
      };
    } else {
      return {
        ok: false,
        initialMissing: false,
        code: preHealth.code,
        exitCode: preHealth.exitCode,
        step: 'preflight',
        reloadState: 'not_attempted',
        httpStatus: preHealth.httpStatus,
        remoteCode: preHealth.remoteCode,
        message: preHealth.message,
      };
    }
  }

  const submitRes = await requestReload(descA, {
    fetchImpl,
    timeoutMs: submitTimeoutMs,
    expectedVersion,
  });
  if (!submitRes.ok) {
    if (allowInitialOffline && submitRes.code === 'SIDECAR_OFFLINE') {
      const probe = await readHealth(descA, {
        fetchImpl,
        timeoutMs: Math.min(healthTimeoutMs, 1_000),
        expectedVersion,
      });
      if (!probe.ok && probe.code === 'SIDECAR_OFFLINE') {
        return {
          ok: true,
          initialMissing: false,
          reloadState: 'offline_idle',
          instanceId: null,
          version: null,
          versionMatches: true,
          versionWarning: null,
          offlinePendingLazyStart: true,
          message: 'Sidecar 描述文件残留但目标实例已离线，将在首次 MCP 业务调用时按需懒拉起。',
        };
      }
    }
    return {
      ok: false,
      initialMissing: false,
      code: submitRes.code,
      exitCode: submitRes.exitCode,
      step: submitRes.step ?? 'submit',
      reloadState: submitRes.reloadState,
      httpStatus: submitRes.httpStatus,
      remoteCode: submitRes.remoteCode,
      message: submitRes.message,
    };
  }

  const deadline = nowMs() + reloadTimeoutMs;
  const timeoutFailure = () => ({
    ok: false,
    initialMissing: false,
    code: 'ROTATION_TIMEOUT',
    exitCode: CTL_EXIT_CODES.ROTATION_TIMEOUT,
    step: 'rotate',
    reloadState: 'accepted',
    message: allowOfflineAfterDrain
      ? '已受理排空但超时未确认旧 Sidecar 退出撤除描述文件。'
      : '等待新 Sidecar 实例健康就绪超时。',
  });

  while (true) {
    const remainBeforeSleep = deadline - nowMs();
    if (remainBeforeSleep <= 0) {
      return timeoutFailure();
    }

    await sleep(Math.min(pollIntervalMs, Math.max(0, remainBeforeSleep)));

    const remainAfterSleep = deadline - nowMs();
    if (remainAfterSleep <= 0) {
      return timeoutFailure();
    }

    const step = await probeDescriptorHealthStep({
      userHome,
      dataDirOverride,
      platform,
      fsImpl,
      fetchImpl,
      inRotation: true,
      avoidInstanceId: descA.instanceId,
      requireV4: false,
      timeoutMs: healthTimeoutMs,
      deadlineMs: deadline,
      nowMono: nowMs,
      expectedVersion,
    });

    if (step.status === 'timeout') {
      return timeoutFailure();
    }
    if (step.status === 'descriptor_unavailable') {
      const nextRead = step.descRes;
      if (nextRead.missing) {
        if (allowOfflineAfterDrain) {
          return {
            ok: true,
            initialMissing: false,
            reloadState: 'drained_offline',
            previousInstanceId: descA.instanceId,
            instanceId: null,
            version: null,
            versionMatches: true,
            versionWarning: null,
            offlinePendingLazyStart: true,
          };
        }
        continue;
      }
      return {
        ok: false,
        initialMissing: false,
        code: nextRead.error.code,
        exitCode: nextRead.error.exitCode,
        step: 'rotate',
        reloadState: 'accepted',
        errno: nextRead.error.errno,
        artifact: nextRead.error.artifact,
        message: nextRead.error.message,
      };
    }
    if (step.status === 'same_instance') {
      continue;
    }

    const descB = step.descriptor;
    const healthRes = step.healthRes;
    if (step.status === 'health_fatal') {
      return {
        ok: false,
        initialMissing: false,
        code: healthRes.code,
        exitCode: healthRes.exitCode,
        step: 'rotate',
        reloadState: 'accepted',
        httpStatus: healthRes.httpStatus,
        remoteCode: healthRes.remoteCode,
        message: healthRes.message,
      };
    }
    if (step.status === 'health_retryable') {
      continue;
    }

    if (healthRes.health.ipcMajor !== IPC_MAJOR) {
      return {
        ok: false,
        initialMissing: false,
        code: 'SIDECAR_PROTOCOL',
        exitCode: CTL_EXIT_CODES.SIDECAR_PROTOCOL,
        step: 'rotate',
        reloadState: 'rotated',
        observedRotation: true,
        previousInstanceId: descA.instanceId,
        instanceId: descB.instanceId,
        message: '轮换后观测到的新 Sidecar 不是 ipcMajor: 4 实例。',
      };
    }

    const reportedVersion = healthRes.health.version;
    const versionMatches = healthRes.health.versionMatches;
    if (!versionMatches) {
      const versionWarning = reportedVersion
        ? `新 Sidecar 实例已就绪，但运行版本（${reportedVersion}）与当前版本（${expectedVersion}）不一致。`
        : `新 Sidecar 实例已就绪，但未回报版本号（待核实，期望 ${expectedVersion}）。`;
      if (requireVersionMatch) {
        return {
          ok: false,
          initialMissing: false,
          code: 'SIDECAR_VERSION',
          exitCode: CTL_EXIT_CODES.SIDECAR_VERSION,
          step: 'version',
          reloadState: 'rotated',
          observedRotation: true,
          previousInstanceId: descA.instanceId,
          instanceId: descB.instanceId,
          version: reportedVersion ?? undefined,
          workersStatus: healthRes.health.workersStatus,
          workersRevision: healthRes.health.workersRevision,
          workerWarnings: healthRes.health.workerWarnings,
          message: versionWarning,
        };
      }
      return {
        ok: true,
        initialMissing: false,
        reloadState: 'rotated',
        previousInstanceId: descA.instanceId,
        instanceId: descB.instanceId,
        version: reportedVersion,
        versionMatches: false,
        versionWarning,
        workersStatus: healthRes.health.workersStatus,
        workersRevision: healthRes.health.workersRevision,
        workerWarnings: healthRes.health.workerWarnings,
      };
    }

    return {
      ok: true,
      initialMissing: false,
      reloadState: 'rotated',
      previousInstanceId: descA.instanceId,
      instanceId: descB.instanceId,
      version: reportedVersion,
      versionMatches: true,
      versionWarning: null,
      workersStatus: healthRes.health.workersStatus,
      workersRevision: healthRes.health.workersRevision,
      workerWarnings: healthRes.health.workerWarnings,
    };
  }
}

/**
 * L2 只读验收：重读描述并核验运行中 Sidecar 健康、协议代际与版本。
 * allowOffline=true 时适配 v3.0 按需懒起语义（未启动视为合法离线待拉起）。
 */
export async function verifySidecar({
  userHome = defaultUserHome(),
  dataDirOverride = undefined,
  platform = process.platform,
  fsImpl = fs,
  fetchImpl = fetch,
  healthTimeoutMs = 2_000,
  expectedVersion = OVERSEER_VERSION,
  expectedInstanceId = null,
  allowOffline = false,
} = {}) {
  const descRes = readTrustedDescriptor({
    userHome,
    dataDirOverride,
    platform,
    fsImpl,
    inRotation: false,
  });
  if (!descRes.ok) {
    if (allowOffline && descRes.missing) {
      return {
        ok: true,
        offline: true,
        instanceId: null,
        version: null,
        ipcMajor: null,
        ready: false,
        draining: false,
      };
    }
    throw descRes.error;
  }

  if (expectedInstanceId !== null && descRes.descriptor.instanceId !== expectedInstanceId) {
    throw new CtlError('STALE_CONTROL', '末检发现描述文件中的 Sidecar 实例已变更，与本次轮换实例不一致。');
  }

  const healthRes = await readHealth(descRes.descriptor, {
    fetchImpl,
    timeoutMs: healthTimeoutMs,
    expectedVersion,
  });
  if (!healthRes.ok) {
    if (allowOffline && expectedInstanceId === null && healthRes.code === 'SIDECAR_OFFLINE') {
      return {
        ok: true,
        offline: true,
        instanceId: null,
        version: null,
        ipcMajor: null,
        ready: false,
        draining: false,
      };
    }
    throw new CtlError(healthRes.code, healthRes.message, {
      httpStatus: healthRes.httpStatus,
      remoteCode: healthRes.remoteCode,
    });
  }

  if (healthRes.health.ipcMajor !== IPC_MAJOR) {
    throw new CtlError('SIDECAR_PROTOCOL', `运行中 Sidecar 不是 ipcMajor: ${IPC_MAJOR} 实例（检测到旧代 ${healthRes.health.ipcMajor === 3 ? 'v3' : 'v2.6'}）。`);
  }

  if (!healthRes.health.versionMatches) {
    if (!healthRes.health.rawVersionPresent) {
      throw new CtlError('SIDECAR_VERSION', '运行中 Sidecar 未回报版本号（待核实）。');
    }
    throw new CtlError('SIDECAR_VERSION', '运行中 Sidecar 版本与当前版本不一致。', {
      version: healthRes.health.version ?? undefined,
    });
  }

  return {
    ok: true,
    offline: false,
    ipcMajor: healthRes.health.ipcMajor,
    features: healthRes.health.features,
    instanceId: descRes.descriptor.instanceId,
    version: healthRes.health.version,
    ready: true,
    draining: false,
    workerWarnings: healthRes.health.workerWarnings,
  };
}
