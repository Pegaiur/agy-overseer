// scripts/lib/reload-pipeline.mjs — Layer 2：reload-sidecar / reload-dev 七阶段编排与安全诊断输出。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import {
  ALLOWED_REMOTE_CODES,
  DEFAULT_MCP_SERVER,
  EXIT_CODES,
  LiveStageError,
  REPO_ROOT,
  SAFE_ERRNO_RE,
  elapsedMs,
  getUserHome,
  parseReloadArgs,
  sanitizeVersion,
} from './common.mjs';
import { checkBuild, installPlugin, verifyInstall } from './plugin-install.mjs';
import { reloadSidecar, verifySidecar } from './sidecar-control.mjs';
import { probeInstalledMcp, refreshMcp } from './ls-and-mcp.mjs';

export const RELOAD_DEV_STAGES = Object.freeze([
  'check-build',
  'install-plugin',
  'reload-sidecar',
  'refresh-mcp',
  'verify-install',
  'verify-sidecar',
  'verify-mcp',
]);

export const RELOAD_SIDECAR_STAGES = Object.freeze(['reload-sidecar']);

function buildStageEntry({ name, status, durationMs, code = null, meta = {} }) {
  const entry = { name, status, durationMs, code };
  if (meta.step !== undefined) entry.step = meta.step;
  if (Number.isSafeInteger(meta.httpStatus) && meta.httpStatus > 0) entry.httpStatus = meta.httpStatus;
  if (typeof meta.remoteCode === 'string' && ALLOWED_REMOTE_CODES.has(meta.remoteCode)) {
    entry.remoteCode = meta.remoteCode;
  }
  if (typeof meta.errno === 'string' && SAFE_ERRNO_RE.test(meta.errno)) {
    entry.errno = meta.errno;
  }
  const safeVer = sanitizeVersion(meta.version);
  if (safeVer !== null) {
    entry.version = safeVer;
  }
  if (typeof meta.artifact === 'string' && meta.artifact.length > 0 && meta.artifact.length <= 128) {
    entry.artifact = meta.artifact;
  }
  return entry;
}

/**
 * 编排 reload-sidecar 或 reload-dev：固定阶段顺序、单调计时、首错即停、无副作用打印。
 */
export async function runReload(command, deps = {}) {
  const nowMs = deps.nowMs ?? (() => performance.now());
  const totalStart = nowMs();

  try {
    parseReloadArgs([command, ...(deps.extraArgs ?? [])], { env: deps.env ?? process.env });
  } catch (err) {
    const stageErr = err instanceof LiveStageError
      ? err
      : new LiveStageError('INTERNAL', '入口参数校验异常。');
    return {
      command: typeof command === 'string' ? command : '',
      ok: false,
      exitCode: stageErr.exitCode,
      code: stageErr.code,
      durationMs: elapsedMs(nowMs, totalStart),
      stages: [],
      reload: 'not_attempted',
      refresh: 'not_attempted',
      hostContract: 'unverified',
    };
  }

  const stageNames = command === 'reload-dev' ? RELOAD_DEV_STAGES : RELOAD_SIDECAR_STAGES;
  const stages = [];
  let reloadState = 'not_attempted';
  let refreshState = 'not_attempted';
  let exitCode = EXIT_CODES.OK;
  let rotatedInstanceId = null;
  let installedDir = undefined;

  const checkBuildFn = deps.checkBuildImpl ?? checkBuild;
  const installPluginFn = deps.installPluginImpl ?? installPlugin;
  const reloadSidecarFn = deps.reloadSidecarImpl ?? reloadSidecar;
  const refreshMcpFn = deps.refreshMcpImpl ?? refreshMcp;
  const verifyInstallFn = deps.verifyInstallImpl ?? verifyInstall;
  const verifySidecarFn = deps.verifySidecarImpl ?? verifySidecar;
  const probeInstalledMcpFn = deps.probeInstalledMcpImpl ?? probeInstalledMcp;

  const baseFsOpts = {
    repoRoot: deps.repoRoot ?? REPO_ROOT,
    userHome: deps.userHome ?? getUserHome(deps.env ?? process.env),
    platform: deps.platform ?? process.platform,
    fsImpl: deps.fsImpl ?? fs,
    expectedVersion: deps.expectedVersion ?? OVERSEER_VERSION,
  };

  let failed = false;

  for (const stageName of stageNames) {
    if (failed) {
      stages.push(buildStageEntry({ name: stageName, status: 'skipped', durationMs: 0, code: null }));
      continue;
    }

    const stageStart = nowMs();
    try {
      if (stageName === 'check-build') {
        const res = await checkBuildFn({
          repoRoot: baseFsOpts.repoRoot,
          expectedVersion: baseFsOpts.expectedVersion,
          fsImpl: baseFsOpts.fsImpl,
        });
        stages.push(buildStageEntry({
          name: stageName,
          status: 'ok',
          durationMs: elapsedMs(nowMs, stageStart),
          code: null,
          meta: { version: res?.version },
        }));
      } else if (stageName === 'install-plugin') {
        await installPluginFn({
          repoRoot: baseFsOpts.repoRoot,
          userHome: baseFsOpts.userHome,
          platform: baseFsOpts.platform,
          fsImpl: baseFsOpts.fsImpl,
          nowIso: deps.nowIso ?? (() => new Date().toISOString()),
        });
        stages.push(buildStageEntry({
          name: stageName,
          status: 'ok',
          durationMs: elapsedMs(nowMs, stageStart),
          code: null,
        }));
      } else if (stageName === 'reload-sidecar') {
        const res = await reloadSidecarFn({
          userHome: baseFsOpts.userHome,
          dataDirOverride: deps.dataDirOverride,
          platform: baseFsOpts.platform,
          fsImpl: baseFsOpts.fsImpl,
          fetchImpl: deps.fetchImpl ?? fetch,
          nowMs,
          sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
          submitTimeoutMs: deps.submitTimeoutMs ?? 5_000,
          reloadTimeoutMs: deps.reloadTimeoutMs ?? 40_000,
          pollIntervalMs: deps.pollIntervalMs ?? 200,
          healthTimeoutMs: deps.healthTimeoutMs ?? 1_000,
          expectedVersion: baseFsOpts.expectedVersion,
          requireVersionMatch: true,
          allowInitialOffline: true,
          allowOfflineAfterDrain: true,
        });
        reloadState = res.reloadState ?? reloadState;
        if (!res.ok) {
          exitCode = res.exitCode ?? EXIT_CODES.INTERNAL;
          failed = true;
          stages.push(buildStageEntry({
            name: stageName,
            status: 'failed',
            durationMs: elapsedMs(nowMs, stageStart),
            code: res.code ?? 'INTERNAL',
            meta: {
              step: res.step,
              httpStatus: res.httpStatus,
              remoteCode: res.remoteCode,
              errno: res.errno,
              version: res.version,
              artifact: res.artifact,
            },
          }));
        } else {
          rotatedInstanceId = res.instanceId ?? null;
          stages.push(buildStageEntry({
            name: stageName,
            status: 'ok',
            durationMs: elapsedMs(nowMs, stageStart),
            code: null,
            meta: { version: res.version },
          }));
        }
      } else if (stageName === 'refresh-mcp') {
        const res = await refreshMcpFn({
          serverName: DEFAULT_MCP_SERVER,
          env: deps.env ?? process.env,
          fetchImpl: deps.fetchImpl ?? fetch,
          timeoutMs: deps.lsTimeoutMs ?? 15_000,
        });
        refreshState = res.refreshState ?? 'acknowledged';
        stages.push(buildStageEntry({
          name: stageName,
          status: 'ok',
          durationMs: elapsedMs(nowMs, stageStart),
          code: null,
          meta: { httpStatus: res.httpStatus },
        }));
      } else if (stageName === 'verify-install') {
        const res = await verifyInstallFn({
          userHome: baseFsOpts.userHome,
          repoRoot: baseFsOpts.repoRoot,
          expectedVersion: baseFsOpts.expectedVersion,
          platform: baseFsOpts.platform,
          fsImpl: baseFsOpts.fsImpl,
        });
        installedDir = res?.installedDir;
        stages.push(buildStageEntry({
          name: stageName,
          status: 'ok',
          durationMs: elapsedMs(nowMs, stageStart),
          code: null,
          meta: { version: res?.version },
        }));
      } else if (stageName === 'verify-sidecar') {
        const res = await verifySidecarFn({
          userHome: baseFsOpts.userHome,
          dataDirOverride: deps.dataDirOverride,
          platform: baseFsOpts.platform,
          fsImpl: baseFsOpts.fsImpl,
          fetchImpl: deps.fetchImpl ?? fetch,
          healthTimeoutMs: deps.verifyHealthTimeoutMs ?? 2_000,
          expectedVersion: baseFsOpts.expectedVersion,
          expectedInstanceId: rotatedInstanceId,
          allowOffline: true,
        });
        stages.push(buildStageEntry({
          name: stageName,
          status: 'ok',
          durationMs: elapsedMs(nowMs, stageStart),
          code: null,
          meta: { version: res?.version },
        }));
      } else if (stageName === 'verify-mcp') {
        const res = await probeInstalledMcpFn({
          userHome: baseFsOpts.userHome,
          installedDirOverride: installedDir,
          env: deps.env ?? process.env,
          tmpBaseDir: deps.tmpBaseDir ?? os.tmpdir(),
          execPath: deps.execPath ?? process.execPath,
          spawnImpl: deps.spawnImpl ?? spawn,
          fsImpl: baseFsOpts.fsImpl,
          nowMs,
          expectedVersion: baseFsOpts.expectedVersion,
          probeTimeoutMs: deps.probeTimeoutMs ?? 10_000,
          probeExitWaitMs: deps.probeExitWaitMs ?? 2_000,
          probeKillWaitMs: deps.probeKillWaitMs ?? 2_000,
        });
        stages.push(buildStageEntry({
          name: stageName,
          status: 'ok',
          durationMs: elapsedMs(nowMs, stageStart),
          code: null,
          meta: { version: res?.version },
        }));
      }
    } catch (err) {
      failed = true;
      const stageErr = err instanceof LiveStageError
        ? err
        : new LiveStageError('INTERNAL', '阶段执行出现未分类异常。');
      if (stageName === 'reload-sidecar' && stageErr.reloadState !== undefined) {
        reloadState = stageErr.reloadState;
      }
      if (stageName === 'refresh-mcp' && stageErr.refreshState !== undefined) {
        refreshState = stageErr.refreshState;
      }
      exitCode = stageErr.exitCode;
      stages.push(buildStageEntry({
        name: stageName,
        status: 'failed',
        durationMs: elapsedMs(nowMs, stageStart),
        code: stageErr.code,
        meta: {
          step: stageErr.step,
          httpStatus: stageErr.httpStatus,
          remoteCode: stageErr.remoteCode,
          errno: stageErr.errno,
          version: stageErr.version,
          artifact: stageErr.artifact,
        },
      }));
    }
  }

  return {
    command,
    ok: exitCode === EXIT_CODES.OK,
    exitCode,
    durationMs: elapsedMs(nowMs, totalStart),
    stages,
    reload: reloadState,
    refresh: refreshState,
    hostContract: 'unverified',
  };
}

function describeImpact(result, failedStage) {
  if (!failedStage) {
    if (result.stages.length === 0) {
      return '尚未触碰插件安装目录、Sidecar 或 Language Server。';
    }
    return null;
  }
  const { name, code } = failedStage;
  if (name === 'check-build') {
    return '尚未触碰插件安装目录、Sidecar 或 MCP。';
  }
  if (name === 'install-plugin') {
    return '安装阶段已中止（同卷改名切换失败时自动回滚旧目录）；已禁止继续重载 Sidecar 与刷新 MCP。';
  }
  if (name === 'reload-sidecar') {
    if (result.command === 'reload-dev') {
      if (code === 'BUSY') {
        return '已安装插件磁盘文件，Sidecar 因存在在途任务拒绝重载（旧进程仍在运行），未请求 MCP 刷新，后续 L1–L3 验收未执行。';
      }
      if (code === 'SIDECAR_VERSION' && result.reload === 'rotated') {
        return '已安装插件并观察到 Sidecar 换代，但新实例版本不匹配；已停止 MCP 刷新与后续 L1–L3 验收。';
      }
      return '插件磁盘文件已更新，旧 Sidecar 进程可能仍在运行；已禁止继续刷新 MCP 与后续 L1–L3 验收。';
    }
    if (code === 'SIDECAR_VERSION' && result.reload === 'rotated') {
      return '已观察到 Sidecar 换代，但新实例版本不匹配；未执行安装、LS 刷新或冷启探针。';
    }
    return '仅执行独立 Sidecar 重载；未触碰安装目录、LS 或 MCP 探针。';
  }
  if (name === 'refresh-mcp') {
    return `插件已安装且 Sidecar 已完成轮换；Language Server 刷新状态=${result.refresh}，后续 L1–L3 验收已跳过。`;
  }
  if (name === 'verify-install') {
    return '安装、Sidecar 轮换与 MCP 刷新已执行；L1 磁盘安装核验未通过，已禁止启动冷启探针。';
  }
  if (name === 'verify-sidecar') {
    return '安装、Sidecar 轮换与 MCP 刷新已执行；L2 运行中 Sidecar 一致性未证实，L3 冷启探针已跳过。';
  }
  if (name === 'verify-mcp') {
    return '安装、Sidecar 轮换与 MCP 刷新已执行；L3 已安装入口 MCP 冷启验收未通过。';
  }
  return '执行已中止。';
}

function describeNextStep(command, code, failedStage) {
  switch (code) {
    case 'USAGE':
      return '请检查命令参数；reload-sidecar 与 reload-dev 均为零参数命令，不接受任何额外参数或选项。';
    case 'WORKER_CONTEXT':
      return '检测到 Worker 隔离标记，请回到 Coordinator 宿主机执行维护重载。';
    case 'BUILD_NOT_READY':
      return failedStage?.artifact
        ? `请先执行 pnpm run build 或修复 ${failedStage.artifact} 后重试。`
        : '请先执行 pnpm run build 或修复源插件清单后重试。';
    case 'INSTALL_DENIED':
      return '写入安装目录被拒绝，请检查安装目录权限与当前执行授权后重试。';
    case 'INSTALL_FAILED':
      return '请检查插件源目录与安装目录路径（确认无越界、网络路径或符号链接重定向）后重试。';
    case 'INSTALLED_INVALID':
      return '请检查已安装清单、mcp_config.json、dist/board.html、runtime/run-mcp.mjs、runtime/run-sidecar.mjs、rules/AGENTS.md、skills/overseer/SKILL.md 及 skills/overseer/workers-config.md 后重新执行安装。';
    case 'SIDECAR_OFFLINE':
      return 'Sidecar 当前不可达；默认按需懒拉起，请通过 MCP 业务调用或核查数据目录 sidecar-ipc.json 后重试。';
    case 'IPC_UNTRUSTED':
      return '请检查插件数据目录及 sidecar-ipc.json 的路径与 JSON 内容是否有效。';
    case 'BUSY':
      return command === 'reload-dev'
        ? '请等待在途任务自然结束后重新执行 node scripts/live.mjs reload-dev（幂等补全轮换、LS 刷新与 L1–L3 验收）。'
        : '请等待在途任务自然结束后手动重新执行 node scripts/live.mjs reload-sidecar。';
    case 'STALE_CONTROL':
      return 'Sidecar 实例代次已变化，请重新核实当前运行实例后手动重试。';
    case 'ROTATION_TIMEOUT':
      return '已受理排空但超时未观察到旧实例退场或新实例就绪，请检查本机 Sidecar 进程状态后重试。';
    case 'SIDECAR_VERSION':
      return '新 Sidecar 实例版本缺失或不匹配，请核实已安装静态包 runtime/run-sidecar.mjs 为目标版本，待空闲后重新轮换。';
    case 'SIDECAR_PROTOCOL':
    case 'SIDECAR_NOT_READY':
      return '请检查本机 Sidecar 健康状态与服务响应后重试。';
    case 'LS_UNREACHABLE':
    case 'LS_TIMEOUT':
    case 'MCP_REFRESH_FAILED':
      return '请确认本机 Antigravity Language Server 正在运行且回环地址配置正确后重试。';
    case 'MCP_PROBE_FAILED':
    case 'MCP_VERSION':
    case 'MCP_CONTRACT':
      return '请检查已安装 runtime/run-mcp.mjs 静态包完整性及目标版本工具契约后重试。';
    default:
      return '请核对运行环境与构建产物后重试。';
  }
}

/**
 * 将安全诊断对象投影为单行 stdout JSON 与同源中文 stderr 摘要（绝不输出原始异常或凭据）。
 */
export function formatDiagnostic(result) {
  const safeStages = Array.isArray(result?.stages)
    ? result.stages.map((s) =>
        buildStageEntry({
          name: String(s.name || ''),
          status: s.status === 'ok' || s.status === 'failed' || s.status === 'skipped' ? s.status : 'failed',
          durationMs: Number.isSafeInteger(s.durationMs) && s.durationMs >= 0 ? s.durationMs : 0,
          code: s.status === 'failed' && typeof s.code === 'string' ? s.code : null,
          meta: s,
        }),
      )
    : [];

  const safe = {
    command: typeof result?.command === 'string' ? result.command : '',
    ok: result?.ok === true,
    exitCode: Number.isSafeInteger(result?.exitCode) ? result.exitCode : EXIT_CODES.INTERNAL,
    ...(safeStages.length === 0 && typeof result?.code === 'string' ? { code: result.code } : {}),
    durationMs: Number.isSafeInteger(result?.durationMs) && result.durationMs >= 0 ? result.durationMs : 0,
    stages: safeStages,
    reload: typeof result?.reload === 'string' ? result.reload : 'not_attempted',
    refresh: typeof result?.refresh === 'string' ? result.refresh : 'not_attempted',
    hostContract: 'unverified',
  };

  const jsonLine = JSON.stringify(safe);
  const statusLabel = safe.ok ? '成功' : '失败';
  const lines = [
    `[live.mjs] ${safe.command || 'reload'} ${statusLabel}（exitCode=${safe.exitCode}，总耗时 ${safe.durationMs} ms，reload=${safe.reload}，refresh=${safe.refresh}）`,
  ];

  if (safe.stages.length === 0 && safe.code) {
    lines.push(`- 入口拒绝：code=${safe.code}`);
  } else {
    for (const st of safe.stages) {
      const tag = st.status === 'ok' ? '成功' : st.status === 'skipped' ? '跳过' : '失败';
      const extras = [];
      if (st.code) extras.push(`code=${st.code}`);
      if (st.step) extras.push(`step=${st.step}`);
      if (st.httpStatus !== undefined) extras.push(`http=${st.httpStatus}`);
      if (st.remoteCode) extras.push(`remote=${st.remoteCode}`);
      if (st.errno) extras.push(`errno=${st.errno}`);
      if (st.artifact) extras.push(`artifact=${st.artifact}`);
      if (st.version) {
        extras.push(`version=${st.version}`);
      } else if (st.code === 'SIDECAR_VERSION' || st.code === 'MCP_VERSION') {
        extras.push('version=待核实');
      }
      const detail = extras.length > 0 ? `（${extras.join('，')}）` : '';
      lines.push(`- [${tag}] ${st.name}：${st.durationMs} ms${detail}`);
    }
  }

  const failedStage = safe.stages.find((s) => s.status === 'failed') ?? null;
  const failCode = failedStage?.code ?? safe.code ?? null;
  if (!safe.ok && failCode) {
    const impact = describeImpact(safe, failedStage);
    if (impact) {
      lines.push(`已知影响：${impact}`);
    }
    lines.push(`下一步建议：${describeNextStep(safe.command, failCode, failedStage)}`);
  }

  lines.push('宿主契约状态：AGY 当前会话工具契约待核实（hostContract=unverified）。');

  return {
    jsonLine,
    summaryText: lines.join('\n'),
  };
}
