// 实机联调与插件同步统一入口（Node 22，零第三方依赖）。
// 所有需要越出终端沙盒的检查、安装、重载、探针与实机测试均经本脚本固定前缀调用。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSpawnSpec } from '../src/platform/discovery.mjs';
import {
  DEFAULT_MCP_SERVER,
  EXIT_CODES,
  LiveStageError,
  PLUGIN_NAME,
  REPO_ROOT,
  assertInside,
  buildWorkspaceUri,
  getAgyExePath,
  getPluginsDir,
  getUserHome,
  isDirectCliExecution,
  parseReloadArgs,
} from './lib/common.mjs';
import {
  checkBuild,
  installPlugin,
  uninstallPlugin,
  verifyInstall,
} from './lib/plugin-install.mjs';
import {
  decodeReloadReply,
  parseDescriptor,
  readHealth,
  readTrustedDescriptor,
  reloadSidecar,
  verifySidecar,
} from './lib/sidecar-control.mjs';
import {
  cmdSidecarLogs,
  collectSidecarLogs,
  sanitizeSidecarLogText,
} from './lib/sidecar-logs.mjs';
import {
  callLsRpc,
  checkMcpContract,
  probeInstalledMcp,
  projectPlugins,
  refreshMcp,
} from './lib/ls-and-mcp.mjs';
import {
  formatDiagnostic,
  runReload,
} from './lib/reload-pipeline.mjs';
import {
  cmdConfigureWorkers,
  cmdWorkersCheck,
  cmdWorkersList,
  cmdWorkersProbe,
} from './lib/workers-ctl.mjs';

export {
  EXIT_CODES,
  LiveStageError,
  isDirectCliExecution,
  parseReloadArgs,
  parseDescriptor,
  decodeReloadReply,
  checkMcpContract,
  readTrustedDescriptor,
  readHealth,
  reloadSidecar,
  checkBuild,
  installPlugin,
  refreshMcp,
  verifyInstall,
  verifySidecar,
  probeInstalledMcp,
  runReload,
  formatDiagnostic,
  buildWorkspaceUri,
  uninstallPlugin,
  sanitizeSidecarLogText,
  collectSidecarLogs,
};

async function cmdLsPlugins() {
  const workspaceUri = buildWorkspaceUri(REPO_ROOT);
  const { body } = await callLsRpc('GetAllPlugins', { workspaceUris: [workspaceUri] });
  const projected = projectPlugins(body);
  process.stdout.write(`${JSON.stringify(projected, null, 2)}\n`);
}

async function cmdPreflight() {
  const agyPath = getAgyExePath();
  const agySpec = agyPath ? resolveSpawnSpec(agyPath, ['--version']) : null;
  const agyVer = agySpec
    ? spawnSync(agySpec.exe, agySpec.args, {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      ...(agySpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })
    : null;
  const pluginsRoot = getPluginsDir();
  let diskPlugins = [];
  if (fs.existsSync(pluginsRoot)) {
    diskPlugins = fs.readdirSync(pluginsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  }
  const codexDir = path.join(getUserHome(), '.codex');
  let lsPlugins = null;
  let lsError = null;
  try {
    const { body } = await callLsRpc('GetAllPlugins', { workspaceUris: [buildWorkspaceUri(REPO_ROOT)] });
    lsPlugins = projectPlugins(body);
  } catch (err) {
    lsError = err instanceof LiveStageError ? err.code : 'LS_UNREACHABLE';
  }

  const out = {
    node: process.version,
    repoRoot: REPO_ROOT,
    agy: {
      path: agyPath,
      ok: Boolean(agyVer && agyVer.status === 0 && !agyVer.error),
      version: agyVer ? (agyVer.stdout || '').trim() : '',
      error: !agyPath
        ? 'AGY_NOT_FOUND'
        : (agyVer.error ? 'SPAWN_FAILED' : (agyVer.status !== 0 ? `EXIT_${agyVer.status}` : null)),
      ...(!agyPath ? { message: '未能定位本机 agy.exe 绝对路径，可通过 AGY_EXE 指定。' } : {}),
    },
    ls: {
      addressConfigured: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      csrfConfigured: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      ok: lsError === null,
      error: lsError,
      pluginCount: Array.isArray(lsPlugins) ? lsPlugins.length : null,
      overseerEntry: Array.isArray(lsPlugins)
        ? lsPlugins.find((p) => p.dir === PLUGIN_NAME || p.name === PLUGIN_NAME) || null
        : null,
    },
    diskPlugins,
    hasCodexHome: fs.existsSync(codexDir),
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

async function cmdInstallPlugin() {
  const res = installPlugin();
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

async function cmdUninstallPlugin() {
  const res = uninstallPlugin();
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

async function cmdRefreshMcp(serverName = DEFAULT_MCP_SERVER) {
  const target = serverName || DEFAULT_MCP_SERVER;
  const res = await refreshMcp({ serverName: target });
  process.stdout.write(`${JSON.stringify({
    refreshed: target,
    refresh: res.refreshState,
    httpStatus: res.httpStatus,
    hostContract: 'unverified',
  }, null, 2)}\n`);
}

function runNodeChild(args) {
  const r = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exitCode = r.status ?? 1;
}

async function cmdProbeScript(relPath, extraArgs) {
  if (!relPath) throw new LiveStageError('USAGE', '用法：node scripts/live.mjs probe-script <tests/live/...> [args...]');
  const resolved = path.resolve(REPO_ROOT, relPath);
  const probesDir = path.join(REPO_ROOT, 'scripts', 'probes');
  const liveTestsDir = path.join(REPO_ROOT, 'tests', 'live');
  let valid = false;
  try { assertInside(resolved, probesDir, 'probe'); valid = true; } catch {}
  if (!valid) {
    assertInside(resolved, liveTestsDir, 'live script');
  }
  if (!fs.existsSync(resolved)) {
    throw new LiveStageError('USAGE', '未找到指定的探针脚本文件。');
  }
  runNodeChild([resolved, ...extraArgs]);
}

async function cmdTestLive(relPath) {
  const liveDir = path.join(REPO_ROOT, 'tests', 'live');
  if (!fs.existsSync(liveDir)) {
    throw new LiveStageError('USAGE', '未找到实机测试目录 tests/live。');
  }
  if (relPath) {
    const resolved = assertInside(path.resolve(REPO_ROOT, relPath), liveDir, 'live test');
    runNodeChild(['--test', resolved]);
    return;
  }
  const files = fs.readdirSync(liveDir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join(liveDir, f));
  if (files.length === 0) {
    process.stdout.write('tests/live 暂无 .test.mjs 文件。\n');
    return;
  }
  runNodeChild(['--test', ...files]);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'preflight':
      await cmdPreflight();
      break;
    case 'ls-plugins':
      await cmdLsPlugins();
      break;
    case 'install-plugin':
      await cmdInstallPlugin();
      break;
    case 'uninstall-plugin':
      await cmdUninstallPlugin();
      break;
    case 'reload-sidecar':
    case 'reload-dev': {
      const result = await runReload(cmd, { extraArgs: rest, env: process.env });
      const { jsonLine, summaryText } = formatDiagnostic(result);
      process.stdout.write(`${jsonLine}\n`);
      process.stderr.write(`${summaryText}\n`);
      process.exitCode = result.exitCode;
      break;
    }
    case 'refresh-mcp':
      await cmdRefreshMcp(rest[0]);
      break;
    case 'sidecar-logs':
      await cmdSidecarLogs();
      break;
    case 'probe-script':
      await cmdProbeScript(rest[0], rest.slice(1));
      break;
    case 'test-live':
      await cmdTestLive(rest[0]);
      break;
    case 'workers-list':
      await cmdWorkersList();
      break;
    case 'workers-check':
      await cmdWorkersCheck();
      break;
    case 'workers-probe':
      await cmdWorkersProbe(rest);
      break;
    case 'configure-workers':
      await cmdConfigureWorkers(rest);
      break;
    default:
      throw new LiveStageError(
        'USAGE',
        '未知子命令。可用：preflight | ls-plugins | install-plugin | uninstall-plugin | reload-sidecar | reload-dev | refresh-mcp | sidecar-logs | probe-script | test-live | workers-list | workers-check | workers-probe | configure-workers',
      );
  }
}

if (isDirectCliExecution(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    if (err instanceof LiveStageError) {
      process.stderr.write(`[live.mjs] 错误（${err.code}）：${err.message}\n`);
    } else {
      process.stderr.write('[live.mjs] 错误（INTERNAL）：执行失败。\n');
    }
    process.exitCode = 1;
  });
}
