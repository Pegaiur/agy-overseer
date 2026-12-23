// packages/mcp/src/bin.ts — MCP Server 唯一 CLI 自启入口（由 scripts/build.ts 直打为 runtime/run-mcp.mjs）

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginProfile } from '@ovsr/protocol';
import {
  STARTUP_GUARD_CODES,
  assertRuntimeStartupGuards,
  formatStartupGuardMessage,
  type RuntimeMode,
} from '@ovsr/platform';
import { runMcpCli } from './entry.ts';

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

// 保留规范启动守卫诊断表并校验平台与 Node 基线（Worker 防递归由主工具层返回 -32001，--mode=peer 合法运行于 Worker 上下文）
void STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE;
void formatStartupGuardMessage;
assertRuntimeStartupGuards({ allowWorkerContext: true });

const transport = runMcpCli(process.argv.slice(2), {
  profile: resolveDefaultProfile(),
  mode: resolveDefaultMode(),
  rootDir: resolveDefaultRootDir(),
});

process.stdin.once('end', () => {
  transport.close();
});
