// MCP Server 统一启动入口：解析参数、检查 Worker 隔离（仅完整 --mode=peer 分流放行）与 node:sqlite，静态导入 src/mcp/entry.mjs（可直接仓内运行或作为 esbuild 打包输入）。
import os from 'node:os';
import {
  hasWorkerRoleEnv,
  parseEntryArgs,
  parseStrictPeerModeArgs,
  startMcpEntry,
} from '../../src/mcp/entry.mjs';

// 尽早拦截非 Windows 平台以避免后续 normalizeWinPath 造成 POSIX 路径错写；
// AGY_OVERSEER_TEST_PLATFORM 仅用于 Windows 自动化测试触发拒绝分支，无法绕过真实非 Windows 拦截。
const testPlatformOverride =
  process.platform === 'win32' && typeof process.env.AGY_OVERSEER_TEST_PLATFORM === 'string'
    ? process.env.AGY_OVERSEER_TEST_PLATFORM.trim()
    : '';
const runtimePlatform = testPlatformOverride || process.platform;
if (runtimePlatform !== 'win32') {
  const safePlatform = /^[a-z0-9_-]{1,24}$/i.test(runtimePlatform) ? runtimePlatform : 'unknown';
  process.stderr.write(
    `[mcp] 启动拒绝（stage=preflight, code=PLATFORM_UNSUPPORTED, platform=${safePlatform}）：当前版本仅支持 Windows（win32）；非 Windows 平台尚未适配并已快速退出，以避免路径错写。\n` +
      `[mcp] Startup rejected (stage=preflight, code=PLATFORM_UNSUPPORTED, platform=${safePlatform}): Only Windows (win32) is currently supported. Exiting early on non-Windows platforms to prevent incorrect path handling.\n`,
  );
  process.exit(1);
}

const rawArgs = process.argv.slice(2);
const peerMode = parseStrictPeerModeArgs(rawArgs);
const hasWorkerRole = hasWorkerRoleEnv(process.env);

if (!peerMode.valid) {
  if (hasWorkerRole) {
    process.stderr.write('[mcp] 启动拒绝（stage=worker_guard, code=WORKER_CONTEXT）。\n');
    process.exit(1);
  }
  if (peerMode.requested) {
    process.stderr.write('[mcp] 启动拒绝（stage=peer_guard, code=PEER_CONFIG_INVALID）。\n');
    process.exit(1);
  }
  const { pluginRootArg, pluginDataArg } = parseEntryArgs(rawArgs);
  if (typeof pluginRootArg === 'string' && pluginRootArg.trim().length > 0) {
    process.env.PLUGIN_ROOT = pluginRootArg.trim();
  }
  if (typeof pluginDataArg === 'string' && pluginDataArg.trim().length > 0) {
    process.env.PLUGIN_DATA = pluginDataArg.trim();
  }
}

const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
  process.stderr.write('[mcp] 启动拒绝（stage=preflight, code=NODE_UNSUPPORTED）。\n');
  process.exit(1);
}

try {
  const hasSqlite = typeof process.getBuiltinModule === 'function' && Boolean(process.getBuiltinModule('node:sqlite'));
  if (!hasSqlite) {
    process.stderr.write('[mcp] 启动拒绝（stage=preflight, code=SQLITE_UNAVAILABLE）。\n');
    process.exit(1);
  }
} catch {
  process.stderr.write('[mcp] 启动拒绝（stage=preflight, code=SQLITE_UNAVAILABLE）。\n');
  process.exit(1);
}

try {
  // 脱离插件目录作为当前工作目录，避免 Windows 持目录句柄阻断后续原地升级或整目录替换
  try {
    process.chdir(os.tmpdir());
  } catch {}
  startMcpEntry({
    argv: rawArgs,
    env: process.env,
    strictRelease: true,
  });
} catch (err) {
  const code = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code)
    ? err.code
    : 'START_FAILED';
  process.stderr.write(`[mcp] 启动失败（stage=wrapper, code=${code}）。\n`);
  process.exit(1);
}
