// scripts/lib/sidecar-control.mjs — Layer 1：委派复用 src/ctl/sidecar-client.mjs 并保持 LiveStageError 契约。
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import {
  compareSemverLite,
  decodeReloadReply as ctlDecodeReloadReply,
  evaluateLegacyIdleForTakeover,
  isLegacyDescriptor,
  isV3Descriptor,
  isV4Descriptor,
  parseDescriptor as ctlParseDescriptor,
  parseLiteSemver,
  readHealth as ctlReadHealth,
  readTrustedDescriptor as ctlReadTrustedDescriptor,
  reloadSidecar as ctlReloadSidecar,
  requestReload as ctlRequestReload,
  verifySidecar as ctlVerifySidecar,
} from '../../src/ctl/sidecar-client.mjs';
import {
  getUserHome,
  wrapCtlError,
} from './common.mjs';

export {
  compareSemverLite,
  evaluateLegacyIdleForTakeover,
  isLegacyDescriptor,
  isV3Descriptor,
  isV4Descriptor,
  parseLiteSemver,
};

/**
 * 纯解析 sidecar-ipc.json 描述文件内容（严禁向外部拼接原始 JSON.parse 错误或凭据）。
 */
export function parseDescriptor(text) {
  try {
    return ctlParseDescriptor(text);
  } catch (err) {
    throw wrapCtlError(err);
  }
}

/**
 * 纯解码 Sidecar POST /v1/admin/reload 响应（绝不从 message 猜码，绝不回显原始响应体）。
 */
export function decodeReloadReply(status, body, expectedId) {
  return ctlDecodeReloadReply(status, body, expectedId);
}

/**
 * 常规有界读取 sidecar-ipc.json（支持轮换期缺失重试，不缓存）。
 */
export function readTrustedDescriptor({
  userHome = getUserHome(),
  dataDirOverride = undefined,
  platform = process.platform,
  fsImpl = fs,
  inRotation = false,
} = {}) {
  const res = ctlReadTrustedDescriptor({
    userHome,
    dataDirOverride,
    platform,
    fsImpl,
    inRotation,
  });
  if (!res.ok) {
    return {
      ok: false,
      missing: res.missing,
      error: wrapCtlError(res.error),
    };
  }
  return res;
}

/**
 * 使用给定描述向 127.0.0.1:<port>/v1/health 发起一次 GET（v4 ipcMajor:4 免 Bearer，保留旧代 v3 ipcMajor:3 与 v2.6 兼容识别，解析 activeCases/waitingCases）。
 */
export async function readHealth(
  descriptor,
  {
    fetchImpl = fetch,
    timeoutMs = 1_000,
    expectedVersion = OVERSEER_VERSION,
  } = {},
) {
  return ctlReadHealth(descriptor, {
    fetchImpl,
    timeoutMs,
    expectedVersion,
  });
}

/**
 * 向目标 Sidecar 发起一次 POST /v1/admin/reload({ ifInstanceId })。
 */
export async function requestReload(
  descriptor,
  {
    fetchImpl = fetch,
    timeoutMs = 5_000,
    expectedVersion = OVERSEER_VERSION,
  } = {},
) {
  return ctlRequestReload(descriptor, {
    fetchImpl,
    timeoutMs,
    expectedVersion,
  });
}

/**
 * 单一共享 Sidecar 重载与轮换实现（绝不重发 POST，不向外返回凭据）。
 */
export async function reloadSidecar({
  userHome = getUserHome(),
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
  return ctlReloadSidecar({
    userHome,
    dataDirOverride,
    platform,
    fsImpl,
    fetchImpl,
    nowMs,
    sleep,
    submitTimeoutMs,
    reloadTimeoutMs,
    pollIntervalMs,
    healthTimeoutMs,
    expectedVersion,
    requireVersionMatch,
    allowInitialOffline,
    allowOfflineAfterDrain,
  });
}

/**
 * 阶段 6（L2 只读验收）：重读描述并核验运行中 Sidecar 健康、协议代际与版本（支持 allowOffline 懒起语义）。
 */
export async function verifySidecar({
  userHome = getUserHome(),
  dataDirOverride = undefined,
  platform = process.platform,
  fsImpl = fs,
  fetchImpl = fetch,
  healthTimeoutMs = 2_000,
  expectedVersion = OVERSEER_VERSION,
  expectedInstanceId = null,
  allowOffline = false,
} = {}) {
  try {
    return await ctlVerifySidecar({
      userHome,
      dataDirOverride,
      platform,
      fsImpl,
      fetchImpl,
      healthTimeoutMs,
      expectedVersion,
      expectedInstanceId,
      allowOffline,
    });
  } catch (err) {
    throw wrapCtlError(err);
  }
}
