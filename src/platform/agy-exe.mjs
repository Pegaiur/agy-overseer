// agy 可执行文件常规探测模块（平台层）：复用 discovery.mjs，兼容 Scoop/Winget/WindowsApps/symlink/8.3 短名；并再导出通用 ACP configOptions 解析辅助。
import { execFile as defaultExecFile, spawnSync as defaultSpawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  discoverExecutableAsync,
  discoverExecutableSync,
  isRunnableCandidateAsync,
  resolveLocalAppDataDir,
} from './discovery.mjs';
import { readEnvValueCaseInsensitive } from './fs-security.mjs';

const AGY_NOT_FOUND_MESSAGE =
  '[agy-acp] 未能定位本机 agy 可执行文件，可通过环境变量 AGY_EXE 指定路径。';

let cachedAgyExe = null;
let agyLookupPromise = null;

function buildAgyExtraCandidates(env, platform) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const localAppData = resolveLocalAppDataDir(env, {
    platform,
    fallbackToHomedir: env === process.env,
  });
  if (!localAppData) return [];
  return [
    pathJoin(localAppData, 'agy', 'bin', platform === 'win32' ? 'agy.exe' : 'agy'),
  ];
}

async function locateAgyExeAsync({
  env,
  fsImpl,
  spawnSyncFn,
  execFileFn,
  platform,
  totalTimeoutMs = null,
  signal = null,
}) {
  let stopInfo = null;
  const exe = await discoverExecutableAsync({
    names: ['agy'],
    envVar: 'AGY_EXE',
    extraCandidates: buildAgyExtraCandidates(env, platform),
    env,
    fsImpl,
    spawnSyncFn,
    execFileFn,
    platform,
    totalTimeoutMs,
    signal,
    onTimeout: (info) => {
      if (!stopInfo) {
        stopInfo = info?.aborted ? { timedOut: false, aborted: true } : { timedOut: true, aborted: false };
      }
    },
  });
  return { exe: exe || null, stopInfo };
}

/**
 * 同步定位本机 agy 可执行文件路径（兼容 Scoop/Winget/WindowsApps/symlink/8.3 短名；未找到返回 null）。
 */
export function resolveAgyExeSync({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  platform = process.platform,
  onTimeout = null,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  return discoverExecutableSync({
    names: ['agy'],
    envVar: 'AGY_EXE',
    extraCandidates: buildAgyExtraCandidates(safeEnv, platform),
    env: safeEnv,
    fsImpl,
    spawnSyncFn,
    platform,
    onTimeout,
  });
}

/**
 * 异步定位本机 agy 可执行文件路径（默认宿主环境启用并发单飞缓存，透传超时/中止信号，未找到按 throwOnMissing 决定抛错或返回 null）。
 */
export function resolveAgyExe({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  execFileFn = defaultExecFile,
  platform = process.platform,
  useCache = true,
  throwOnMissing = true,
  totalTimeoutMs = null,
  signal = null,
  onTimeout = null,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const canUseSharedCache =
    useCache === true &&
    safeEnv === process.env &&
    fsImpl === fs &&
    spawnSyncFn === defaultSpawnSync &&
    execFileFn === defaultExecFile &&
    platform === process.platform &&
    totalTimeoutMs === null &&
    signal === null;

  const finalize = ({ exe, stopInfo }) => {
    if (exe) return exe;
    if (stopInfo) {
      onTimeout?.(stopInfo);
      if (throwOnMissing) {
        const code = stopInfo.aborted ? 'ABORTED' : 'ETIMEDOUT';
        const err = new Error(`[agy-acp] 探测本机 agy 可执行文件超时或中止（${code}），可通过环境变量 AGY_EXE 指定路径。`);
        err.code = code;
        throw err;
      }
      return null;
    }
    if (throwOnMissing) {
      throw new Error(AGY_NOT_FOUND_MESSAGE);
    }
    return null;
  };

  if (!canUseSharedCache) {
    return locateAgyExeAsync({
      env: safeEnv,
      fsImpl,
      spawnSyncFn,
      execFileFn,
      platform,
      totalTimeoutMs,
      signal,
    }).then(finalize);
  }

  if (!agyLookupPromise) {
    const lookup = (async () => {
      const envExe = readEnvValueCaseInsensitive(safeEnv, 'AGY_EXE');
      if (envExe) {
        let envStop = null;
        if (await isRunnableCandidateAsync(envExe, {
          fsImpl,
          platform,
          onTimeout: (info) => {
            if (!envStop) {
              envStop = info?.aborted ? { timedOut: false, aborted: true } : { timedOut: true, aborted: false };
            }
          },
        })) {
          cachedAgyExe = envExe;
          return { exe: envExe, stopInfo: null };
        }
        if (envStop) {
          return { exe: null, stopInfo: envStop };
        }
        // 裸命令名（如 agy.cmd）走完整发现链，不得回退到过期默认缓存
        const resolved = await locateAgyExeAsync({
          env: safeEnv,
          fsImpl,
          spawnSyncFn,
          execFileFn,
          platform,
        });
        if (resolved.exe) {
          cachedAgyExe = resolved.exe;
        }
        return resolved;
      }
      if (cachedAgyExe) {
        let cacheStop = null;
        if (await isRunnableCandidateAsync(cachedAgyExe, {
          fsImpl,
          platform,
          onTimeout: (info) => {
            if (!cacheStop) {
              cacheStop = info?.aborted ? { timedOut: false, aborted: true } : { timedOut: true, aborted: false };
            }
          },
        })) {
          return { exe: cachedAgyExe, stopInfo: null };
        }
        if (cacheStop) {
          return { exe: null, stopInfo: cacheStop };
        }
      }
      cachedAgyExe = null;
      const located = await locateAgyExeAsync({
        env: safeEnv,
        fsImpl,
        spawnSyncFn,
        execFileFn,
        platform,
      });
      if (located.exe) {
        cachedAgyExe = located.exe;
      }
      return located;
    })();
    agyLookupPromise = lookup;
    lookup.then(
      () => {
        if (agyLookupPromise === lookup) agyLookupPromise = null;
      },
      () => {
        if (agyLookupPromise === lookup) agyLookupPromise = null;
      },
    );
  }
  return agyLookupPromise.then(finalize);
}

/**
 * 清理默认宿主的 agy 路径缓存（供测试隔离使用）。
 */
export function clearAgyExeCache() {
  cachedAgyExe = null;
  agyLookupPromise = null;
}

export { findConfigOption, flattenOptionChoices } from './acp-options.mjs';
