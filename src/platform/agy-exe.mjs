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

function locateAgyExeAsync({ env, fsImpl, spawnSyncFn, execFileFn, platform }) {
  return discoverExecutableAsync({
    names: ['agy'],
    envVar: 'AGY_EXE',
    extraCandidates: buildAgyExtraCandidates(env, platform),
    env,
    fsImpl,
    spawnSyncFn,
    execFileFn,
    platform,
  });
}

/**
 * 同步定位本机 agy 可执行文件路径（兼容 Scoop/Winget/WindowsApps/symlink/8.3 短名；未找到返回 null）。
 */
export function resolveAgyExeSync({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  platform = process.platform,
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
  });
}

/**
 * 异步定位本机 agy 可执行文件路径（默认宿主环境启用并发单飞缓存，未找到按 throwOnMissing 决定抛错或返回 null）。
 */
export function resolveAgyExe({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  execFileFn = defaultExecFile,
  platform = process.platform,
  useCache = true,
  throwOnMissing = true,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const canUseSharedCache =
    useCache === true &&
    safeEnv === process.env &&
    fsImpl === fs &&
    spawnSyncFn === defaultSpawnSync &&
    execFileFn === defaultExecFile &&
    platform === process.platform;

  const finalize = (exe) => {
    if (exe) return exe;
    if (throwOnMissing) {
      throw new Error(AGY_NOT_FOUND_MESSAGE);
    }
    return null;
  };

  if (!canUseSharedCache) {
    return locateAgyExeAsync({ env: safeEnv, fsImpl, spawnSyncFn, execFileFn, platform }).then(finalize);
  }

  if (!agyLookupPromise) {
    const lookup = (async () => {
      const envExe = readEnvValueCaseInsensitive(safeEnv, 'AGY_EXE');
      if (envExe) {
        if (await isRunnableCandidateAsync(envExe, { fsImpl, platform })) {
          cachedAgyExe = envExe;
          return envExe;
        }
        // 裸命令名（如 agy.cmd）走完整发现链，不得回退到过期默认缓存
        const resolvedEnvExe = await locateAgyExeAsync({
          env: safeEnv,
          fsImpl,
          spawnSyncFn,
          execFileFn,
          platform,
        });
        if (resolvedEnvExe) {
          cachedAgyExe = resolvedEnvExe;
        }
        return resolvedEnvExe;
      }
      if (cachedAgyExe && (await isRunnableCandidateAsync(cachedAgyExe, { fsImpl, platform }))) {
        return cachedAgyExe;
      }
      cachedAgyExe = null;
      const exe = await locateAgyExeAsync({
        env: safeEnv,
        fsImpl,
        spawnSyncFn,
        execFileFn,
        platform,
      });
      if (exe) {
        cachedAgyExe = exe;
      }
      return exe;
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
