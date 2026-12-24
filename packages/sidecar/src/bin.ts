// packages/sidecar/src/bin.ts — Sidecar 唯一 CLI 自启入口（由 scripts/build.ts 直打为 runtime/run-sidecar.mjs）

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginProfile } from '@ovsr/protocol';
import {
  STARTUP_GUARD_CODES,
  assertRuntimeStartupGuards,
  formatStartupGuardMessage,
  type RuntimeMode,
} from '@ovsr/platform';
import { runSidecarCli } from './entry.ts';

declare const __OVSR_BUILD_PROFILE__: PluginProfile | undefined;
declare const __OVSR_BUILD_MODE__: RuntimeMode | undefined;

function resolveDefaultProfile(): PluginProfile {
  return typeof __OVSR_BUILD_PROFILE__ !== 'undefined' ? __OVSR_BUILD_PROFILE__ : 'next';
}

function resolveDefaultMode(): RuntimeMode {
  if (typeof __OVSR_BUILD_MODE__ !== 'undefined') return __OVSR_BUILD_MODE__;
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  return path.basename(selfDir) === 'runtime' ? 'bundle' : 'dev';
}

function resolveDefaultRootDir(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(selfDir) === 'runtime') {
    return path.resolve(selfDir, '..');
  }
  return path.resolve(selfDir, '..', '..', '..');
}

void STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE;
void formatStartupGuardMessage;
assertRuntimeStartupGuards({ allowWorkerContext: false });

const handle = await runSidecarCli(process.argv.slice(2), {
  profile: resolveDefaultProfile(),
  mode: resolveDefaultMode(),
  rootDir: resolveDefaultRootDir(),
  onShutdown: () => {
    process.exit(0);
  },
});

if (handle.reused) {
  // 已有健康实例在线，严禁双启动，当前进程直接功成退出
  process.exit(0);
}

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};

process.once('SIGINT', () => {
  void shutdown();
});
process.once('SIGTERM', () => {
  void shutdown();
});
