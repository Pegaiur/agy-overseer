// src/ctl/doctor.mjs — 只读脱敏环境与安装诊断（严禁修改配置、创建目录、打开 SQLite 账本或输出敏感值）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IPC_MAJOR, OVERSEER_VERSION } from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { normalizeLocalDataDir } from '../platform/fs-security.mjs';
import { probeCodexExe } from '../platform/codex-exe.mjs';
import { probeHermesExeSync } from '../platform/hermes-exe.mjs';
import {
  PLUGIN_NAME,
  hasWorkerRoleMarker,
  isReadableNonEmptyRegularFile,
  sanitizeVersion,
} from './errors.mjs';
import { WORKERS_FILENAME, readExistingWorkersStrict, resolveConfiguredAgyExe } from './workers.mjs';
import { readHealth, readTrustedDescriptor } from './sidecar-client.mjs';

function checkNodeSqliteAvailable() {
  try {
    // 仅探测内建模块是否可解析（Node 22.3+ 提供 getBuiltinModule），绝不打开或创建任何数据库文件。
    return typeof process.getBuiltinModule === 'function'
      ? Boolean(process.getBuiltinModule('node:sqlite'))
      : false;
  } catch {
    return false;
  }
}

const REQUIRED_STATIC_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
  'rules/AGENTS.md',
  'skills/overseer/SKILL.md',
  'skills/overseer/workers-config.md',
]);

const FORBIDDEN_RESIDUE_PATHS = Object.freeze([
  'sidecars',
  'src',
  'node_modules',
  'runtime/repo-root.json',
  'runtime/setup.mjs',
  'runtime/wait-run.mjs',
  'runtime/release-manifest.json',
]);

function probeDoctorPathPresent(targetPath, fsImpl) {
  try {
    fsImpl.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return false;
    }
    return true;
  }
}

/**
 * 执行只读脱敏诊断，输出阶段/组件/状态/版本/错误码/下一步（绝不输出凭据、配置原文或项目路径）。
 */
export async function runDoctor({
  pluginRoot,
  userHome = process.env?.USERPROFILE || os.homedir(),
  dataDirOverride = undefined,
  expectedVersion = OVERSEER_VERSION,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fsImpl = fs,
  fetchImpl = fetch,
  executorCheck = null,
} = {}) {
  const checks = [];
  const add = (id, status, detail = {}) => {
    checks.push({ id, status, ...detail });
  };

  // 1. 平台与 Worker 隔离（取消 x64 硬锁；首发仅正式支持 Windows Antigravity Desktop）
  const isWorker = hasWorkerRoleMarker(env);
  const envOk = !isWorker;
  const envCode = isWorker ? 'WORKER_CONTEXT' : null;
  add('environment', envOk ? 'ok' : 'error', {
    platform,
    arch,
    nodeVersion: process.version,
    workerIsolated: isWorker,
    code: envCode,
  });

  const isSupportedPlatform = platform === 'win32';
  add('platform_support', isSupportedPlatform ? 'ok' : 'error', {
    platform,
    supported: isSupportedPlatform,
    code: isSupportedPlatform ? null : 'UNSUPPORTED_PLATFORM',
    ...(isSupportedPlatform
      ? {}
      : {
          next: '当前首发仅正式支持并实机验证了 Windows Antigravity Desktop App；非 Windows 平台尚未实机验证，正式运行入口将拒绝非 Windows 启动。',
        }),
  });

  // 2. node:sqlite 能力（零数据库打开）
  const sqliteAvailable = checkNodeSqliteAvailable();
  add('node_sqlite', sqliteAvailable ? 'ok' : 'error', {
    code: sqliteAvailable ? null : 'SQLITE_UNAVAILABLE',
    next: sqliteAvailable ? null : '请使用支持 node:sqlite 的 Node.js 22.13+（推荐 22 LTS）。',
  });

  // 3. 统一静态插件目录与清单检查（移除双轨 dev/release 与 repo-root.json 判断；兼容遗留 release-manifest.json）
  let manifestVersion = null;
  if (typeof pluginRoot === 'string' && pluginRoot.trim().length > 0) {
    const pluginJsonPath = path.join(pluginRoot, 'plugin.json');
    const boardPath = path.join(pluginRoot, 'dist', 'board.html');
    let okRoot = true;
    try {
      const m = JSON.parse(fsImpl.readFileSync(pluginJsonPath, 'utf8'));
      if (isPlainObject(m) && m.name === PLUGIN_NAME && !Object.hasOwn(m, 'disabled')) {
        manifestVersion = sanitizeVersion(m.version);
      } else {
        okRoot = false;
      }
    } catch {
      okRoot = false;
    }

    const missingFiles = [];
    for (const rel of REQUIRED_STATIC_PLUGIN_FILES) {
      const fullPath = path.join(pluginRoot, ...rel.split('/'));
      if (!isReadableNonEmptyRegularFile(fullPath, { fsImpl })) {
        missingFiles.push(rel);
      }
    }
    const boardOk = !missingFiles.includes('dist/board.html') && isReadableNonEmptyRegularFile(boardPath, { fsImpl });
    const forbiddenResidue = [];
    for (const rel of FORBIDDEN_RESIDUE_PATHS) {
      const fullPath = path.join(pluginRoot, ...rel.split('/'));
      if (probeDoctorPathPresent(fullPath, fsImpl)) {
        forbiddenResidue.push(rel);
      }
    }
    const legacyReleaseManifestPresent = forbiddenResidue.includes('runtime/release-manifest.json');
    const versionMatches = manifestVersion === expectedVersion;
    const installCode = !okRoot
      ? 'INSTALLED_INVALID'
      : !versionMatches
        ? 'VERSION_MISMATCH'
        : !boardOk
          ? 'BOARD_MISSING'
          : missingFiles.length > 0
            ? 'INSTALLED_INVALID'
            : null;
    add('install_root', installCode === null ? 'ok' : 'error', {
      mode: 'static',
      version: manifestVersion,
      expectedVersion,
      versionMatch: versionMatches,
      boardReady: boardOk,
      missingFiles,
      legacyReleaseManifestPresent,
      forbiddenResidue,
      ...(forbiddenResidue.length > 0 && installCode === null
        ? { next: `检测到遗留或禁止残留项（${forbiddenResidue.join(', ')}），建议以新版静态包整目录替换清理。` }
        : {}),
      code: installCode,
    });
  } else {
    add('install_root', 'warn', { code: 'ROOT_NOT_PROVIDED' });
  }

  // 4. 只读探测数据目录与磁盘 workers.json（零 ACL / win-acl-check / host-policy / projects.json 检查）
  const rawDataDir = dataDirOverride ?? path.join(userHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
  let resolvedDataDir = null;
  let dataDirReady = false;
  let dataDirCheck = null;
  let v4DbExists = false;
  let legacyV2DbExists = false;
  try {
    resolvedDataDir = normalizeLocalDataDir(rawDataDir, { ensureDir: false, platform, fsImpl });
    const dirSt = fsImpl.statSync(resolvedDataDir);
    if (!dirSt.isDirectory()) {
      dataDirCheck = { status: 'error', detail: { code: 'DATA_DIR_INVALID' } };
    } else {
      dataDirReady = true;
      v4DbExists = probeDoctorPathPresent(path.join(resolvedDataDir, 'overseer-v4.sqlite'), fsImpl);
      legacyV2DbExists = probeDoctorPathPresent(path.join(resolvedDataDir, 'overseer-v2.sqlite'), fsImpl);
      dataDirCheck = {
        status: 'ok',
        detail: {
          exists: true,
          dbFile: 'overseer-v4.sqlite',
          v4DbExists,
          legacyV2DbExists,
          code: null,
        },
      };
    }
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      dataDirCheck = {
        status: 'warn',
        detail: {
          exists: false,
          code: 'DATA_DIR_MISSING',
          next: '数据目录尚未创建；首次在 Antigravity Desktop 中调用插件工具时将自动初始化。',
        },
      };
    } else {
      dataDirCheck = { status: 'error', detail: { code: 'DATA_DIR_INVALID' } };
    }
  }

  let diskWorkers = null;
  let gptEnabled = null;
  let enabledAdapters = null;
  if (resolvedDataDir && dataDirReady) {
    const workersPath = path.join(resolvedDataDir, WORKERS_FILENAME);
    try {
      diskWorkers = readExistingWorkersStrict(resolvedDataDir, workersPath, { fsImpl });
      const gptEntry = diskWorkers?.registry?.byId?.['gpt-expert'];
      gptEnabled = typeof gptEntry?.enabled === 'boolean' ? gptEntry.enabled : null;
      enabledAdapters = [...new Set(
        diskWorkers.registry.workers
          .filter((w) => w.enabled)
          .map((w) => w.adapter),
      )];
    } catch (err) {
      diskWorkers = { errorCode: err?.code || 'WORKERS_INVALID' };
      gptEnabled = null;
      enabledAdapters = null;
    }
  }

  // 5. 执行器探测（只读提示，按有效启用槽位与三驱动实际可用性诚实判定）
  const hasInjectedExecutorCheck = typeof executorCheck === 'function';
  const codexProbe = hasInjectedExecutorCheck
    ? { exe: executorCheck('codex') ? 'injected' : null, indeterminate: false, timedOut: false, error: null }
    : await probeCodexExe({ env, platform, fsImpl });
  const codexAvailable = Boolean(codexProbe.exe);
  const agyAvailable = hasInjectedExecutorCheck
    ? Boolean(executorCheck('agy'))
    : Boolean(resolveConfiguredAgyExe(env, fsImpl));
  const hermesProbe = hasInjectedExecutorCheck
    ? {
        available: Boolean(executorCheck('hermes')),
        reason: executorCheck('hermes') ? null : 'executable_not_found',
      }
    : probeHermesExeSync({ env, platform, fsImpl });
  const hermesAvailable = Boolean(hermesProbe.available);

  const availableByAdapter = {
    'codex-gpt': codexAvailable,
    'agy-acp': agyAvailable,
    'hermes-acp': hermesAvailable,
  };
  const missingAdapterHint = (adapter) => {
    if (adapter === 'codex-gpt') {
      return codexProbe.indeterminate
        ? '已启用 codex-gpt 槽位，但探测本机 codex.exe 超时或异常未能确认；请确认 Codex 安装（或设置 CODEX_EXE）。'
        : '已启用 codex-gpt 槽位，但未发现本机 codex.exe；请安装 Codex（或设置 CODEX_EXE）。';
    }
    if (adapter === 'agy-acp') {
      return '已启用 agy-acp 槽位，但未发现本机 agy.exe；请安装 AGY CLI（或设置 AGY_EXE）。';
    }
    return `已启用 hermes-acp 槽位，但未发现可用 Hermes CLI（${hermesProbe.reason || 'executable_not_found'}）；请安装 Hermes CLI。`;
  };

  let executorsStatus;
  let executorsNext = null;
  if (enabledAdapters?.length > 0) {
    const missingAdapters = enabledAdapters.filter((a) => !availableByAdapter[a]);
    if (missingAdapters.length === 0) {
      executorsStatus = 'ok';
    } else {
      executorsStatus = 'warn';
      executorsNext = missingAdapters.map(missingAdapterHint).join(' ');
    }
  } else {
    executorsStatus = codexAvailable || agyAvailable || hermesAvailable ? 'ok' : 'warn';
    if (executorsStatus === 'warn') {
      executorsNext = '未发现可用的 agy / codex / hermes 可执行文件；请至少安装其中一个执行器后重试。';
    }
  }
  add('executors', executorsStatus, {
    codex: codexAvailable,
    agy: agyAvailable,
    hermes: hermesAvailable,
    hermesReason: hermesAvailable ? null : (hermesProbe.reason || 'executable_not_found'),
    gptEnabled,
    ...(executorsNext ? { next: executorsNext } : {}),
  });

  add('data_dir', dataDirCheck.status, dataDirCheck.detail);

  // 6. Sidecar IPC 与 L2 就绪
  let sidecarHealth = null;
  const descRes = readTrustedDescriptor({
    userHome,
    dataDirOverride: resolvedDataDir ?? undefined,
    platform,
    fsImpl,
  });
  if (!descRes.ok) {
    add('sidecar_l2', descRes.missing ? 'warn' : 'error', {
      ready: false,
      code: descRes.error.code,
      next: descRes.missing
        ? 'Sidecar 尚未启动（按需懒拉起）；首次在宿主中发起业务 MCP 调用时将自动启动。'
        : 'sidecar-ipc.json 损坏或格式异常。',
    });
  } else {
    const healthRes = await readHealth(descRes.descriptor, {
      fetchImpl,
      timeoutMs: 2_000,
      expectedVersion,
    });
    if (!healthRes.ok) {
      add('sidecar_l2', 'error', {
        ready: false,
        code: healthRes.code,
      });
    } else {
      sidecarHealth = healthRes.health;
      const isV4 = healthRes.health.ipcMajor === IPC_MAJOR && healthRes.health.legacy !== true;
      const isHealthyV4 = isV4 && healthRes.health.versionMatches;
      const legacyLabel = healthRes.health.ipcMajor === 3 ? 'v3' : 'v2.6';
      add('sidecar_l2', isHealthyV4 ? 'ok' : 'error', {
        ready: true,
        ipcMajor: healthRes.health.ipcMajor ?? null,
        legacy: Boolean(healthRes.health.legacy),
        features: Array.isArray(healthRes.health.features) ? healthRes.health.features : [],
        activeRuns: healthRes.health.activeRuns ?? null,
        activeCases: healthRes.health.activeCases ?? null,
        waitingCases: healthRes.health.waitingCases ?? null,
        ...(healthRes.health.activeSalons !== null && healthRes.health.activeSalons !== undefined
          ? { activeSalons: healthRes.health.activeSalons }
          : {}),
        ...(healthRes.health.awaitingSalons !== null && healthRes.health.awaitingSalons !== undefined
          ? { awaitingSalons: healthRes.health.awaitingSalons }
          : {}),
        version: healthRes.health.version,
        expectedVersion,
        versionMatch: healthRes.health.versionMatches,
        workersStatus: healthRes.health.workersStatus,
        workersRevision: healthRes.health.workersRevision,
        workerWarnings: Array.isArray(healthRes.health.workerWarnings) ? healthRes.health.workerWarnings : [],
        code: !isV4 ? 'SIDECAR_PROTOCOL' : (healthRes.health.versionMatches ? null : 'SIDECAR_VERSION'),
        ...(!isV4
          ? { next: `检测到旧代 ${legacyLabel} Sidecar；旧任务结束后首次 v4 MCP 调用将自动接管切换至 ipcMajor: ${IPC_MAJOR}。` }
          : {}),
      });
    }
  }

  // 7. Worker 注册表只读脱敏诊断
  if (!resolvedDataDir || !dataDirReady) {
    add('workers', 'skipped', { code: 'DATA_DIR_UNREADY' });
  } else if (diskWorkers?.errorCode) {
    add('workers', 'error', {
      source: 'file',
      revision: null,
      activeCount: 0,
      sidecarWorkersStatus: sidecarHealth?.workersStatus ?? null,
      sidecarWorkersRevision: sidecarHealth?.workersRevision ?? null,
      code: diskWorkers.errorCode,
      next: 'workers.json 校验失败，请修复配置或删除 workers.json 恢复默认四档。',
    });
  } else {
    const reg = diskWorkers.registry;
    const activeCount = reg.workers.filter((w) => w.enabled === true).length;
    const sidecarStatus = sidecarHealth?.workersStatus ?? null;
    const sidecarRev = sidecarHealth?.workersRevision ?? null;
    const hasSidecarRev = sidecarHealth !== null && sidecarRev !== null;
    const revisionMismatch = hasSidecarRev && sidecarRev !== reg.revision;
    const sidecarError = sidecarStatus === 'error';
    const workersStatus = sidecarError ? 'error' : revisionMismatch ? 'warn' : 'ok';
    const workersCode = sidecarError
      ? 'SIDECAR_WORKERS_ERROR'
      : revisionMismatch
        ? 'WORKERS_RELOAD_PENDING'
        : null;
    add('workers', workersStatus, {
      source: reg.source,
      revision: reg.revision,
      activeCount,
      sidecarWorkersStatus: sidecarStatus,
      sidecarWorkersRevision: sidecarRev,
      sidecarWorkerWarnings: Array.isArray(sidecarHealth?.workerWarnings) ? sidecarHealth.workerWarnings : [],
      checkScope: 'revision',
      ...(hasSidecarRev ? { sidecarRevisionMatch: !revisionMismatch } : {}),
      code: workersCode,
      ...(revisionMismatch
        ? { next: '磁盘 workers.json revision 与在线 Sidecar 不一致，下次新派发或空闲重载时将生效。' }
        : sidecarError
          ? { next: '运行中 Sidecar 的 workers.json 处于错误态，请检查配置。' }
          : {}),
    });
  }

  // 8. ACP worktree 只读容量盘点诊断（仅消费 health 缓存摘要，零 SQLite/扫描/Git 副作用）
  const retentionNotice = '仅盘点，不自动清理';
  if (!sidecarHealth) {
    add('worktree_retention', 'skipped', {
      code: 'SIDECAR_OFFLINE',
      note: retentionNotice,
      next: `Sidecar 离线或不可用，无法读取容量盘点摘要（${retentionNotice}）。`,
    });
  } else if (!sidecarHealth.versionMatches) {
    add('worktree_retention', 'skipped', {
      code: 'SIDECAR_VERSION',
      note: retentionNotice,
      next: `在线 Sidecar 版本不匹配，已跳过容量盘点诊断（${retentionNotice}）。`,
    });
  } else if (
    sidecarHealth.worktreeRetentionStatus === 'absent' ||
    (!sidecarHealth.worktreeRetentionStatus && !sidecarHealth.worktreeRetention)
  ) {
    add('worktree_retention', 'skipped', {
      code: 'RETENTION_UNSUPPORTED',
      note: retentionNotice,
      next: `运行中 Sidecar 未返回容量盘点摘要（可能为旧版端，${retentionNotice}）。`,
    });
  } else if (sidecarHealth.worktreeRetentionStatus === 'invalid' || !sidecarHealth.worktreeRetention) {
    add('worktree_retention', 'warn', {
      code: 'RETENTION_INVALID',
      note: retentionNotice,
      next: `Sidecar 返回的容量盘点摘要无效或计数矛盾，已丢弃该扩展（${retentionNotice}）。`,
    });
  } else {
    const wr = sidecarHealth.worktreeRetention;
    if (wr.coverage === 'not_scanned') {
      add('worktree_retention', 'warn', {
        code: 'RETENTION_NOT_SCANNED',
        coverage: wr.coverage,
        capacity: wr.capacity,
        note: retentionNotice,
        next: `尚未盘点（${retentionNotice}）。`,
      });
    } else if (wr.coverage === 'unavailable') {
      add('worktree_retention', 'warn', {
        code: wr.reason === 'git_unavailable' ? 'RETENTION_GIT_UNAVAILABLE' : 'RETENTION_UNAVAILABLE',
        coverage: wr.coverage,
        capacity: wr.capacity,
        reason: wr.reason,
        note: retentionNotice,
        next: wr.reason === 'git_unavailable'
          ? `未检测到受信任的 Git 可执行文件，容量盘点不可用（${retentionNotice}）。`
          : `容量盘点暂不可用（${retentionNotice}）。`,
      });
    } else if (wr.coverage === 'partial') {
      const obs = wr.observed ?? null;
      const obsText = obs
        ? `已完整盘点 ${obs.buckets} 仓，其中 ${obs.fullBuckets} 仓满载，全域结果待核实`
        : '容量盘点仅部分完成，全域结果待核实';
      add('worktree_retention', 'warn', {
        code: 'RETENTION_PARTIAL',
        coverage: wr.coverage,
        capacity: wr.capacity,
        reason: wr.reason,
        summary: wr,
        note: retentionNotice,
        next: `${obsText}（${retentionNotice}）。`,
      });
    } else {
      const otherTotal =
        wr.other.metadataOnly +
        wr.other.missingOnly +
        wr.other.directoryOnly +
        wr.other.unbound +
        wr.other.unattributed;
      const hasIssue =
        wr.fullBuckets > 0 || wr.overflow > 0 || wr.aboveCapacity > 0 || otherTotal > 0;
      const code = wr.fullBuckets > 0
        ? 'RETENTION_FULL'
        : wr.overflow > 0 || wr.aboveCapacity > 0
          ? 'RETENTION_OVERFLOW'
          : otherTotal > 0
            ? 'RETENTION_OTHER'
            : null;
      add('worktree_retention', hasIssue ? 'warn' : 'ok', {
        code,
        coverage: wr.coverage,
        capacity: wr.capacity,
        summary: wr,
        note: retentionNotice,
        next: hasIssue
          ? `存在满载仓、逻辑溢出/在盘超量或归属疑点，请人工核查（${retentionNotice}）。`
          : `容量盘点完整，无满载或异常疑点（${retentionNotice}）。`,
      });
    }
  }

  const hasError = checks.some((c) => c.status === 'error');
  return {
    ok: !hasError,
    expectedVersion,
    checks,
  };
}
