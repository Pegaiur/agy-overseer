// packages/sidecar/src/entry.ts — Sidecar 纯库入口（导入零自启、防递归拦截、先 recover 后发布 IPC、按序关停）

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  type PluginProfile,
  type SignalsPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  STARTUP_GUARD_CODES,
  assertNoActiveLegacySidecar,
  createRuntimeLayout,
  createSignalsStore,
  formatStartupGuardMessage,
  hasWorkerRoleEnv,
  parsePluginCliPaths,
  parseProfileFlag,
  readCliFlag,
  type RuntimeLayout,
  type RuntimeMode,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import {
  acquireLegacySidecarLockGuard,
  openStore,
  type LegacySidecarLockGuard,
  type StoreHandle,
  type WorktreeRetentionVerifier,
} from '@ovsr/store';
import {
  DriverRegistry,
  createDefaultDriverRegistry,
  createWorktreeManager,
  type ReconcileCodexOptions,
  type SourceRunRecordLike,
} from '@ovsr/drivers';
import { CaseEngine } from './case-engine.ts';
import { SidecarDiagnosticsRing, type SidecarDiagnosticEntry } from './diagnostics-ring.ts';
import {
  resolveSourceRunFromStore,
  type WorktreeManager,
} from './dispatch-context.ts';
import { SHUTDOWN_SIGNAL_WAIT_MS } from './engine-helpers.ts';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  createSidecarHttpServer,
  type SidecarHttpServerHandle,
} from './http-server.ts';
import {
  acquireSingleFlightLock,
  cleanupOwnedLockFile,
  cleanupOwnedRuntimeFile,
  readValidatedRuntimeState,
  writeJsonAtomic,
} from './lock.ts';
import { SidecarService } from './service.ts';
import type { OpenTargetExecutor } from './scene.ts';
import { WorkersConfigLoader } from './workers.ts';

export interface StartSidecarOptions {
  readonly layout?: RuntimeLayout;
  readonly profile?: PluginProfile;
  readonly mode?: RuntimeMode;
  readonly rootDir?: string;
  readonly pluginDataDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly instanceId?: string;
  readonly onExisting?: 'reuse' | 'error';
  readonly waitLockTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly driverRegistry?: DriverRegistry;
  readonly worktreeManager?: WorktreeManager;
  readonly signals?: SignalsPort;
  readonly probeWorkspaceFn?: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly reconcileOptions?: ReconcileCodexOptions;
  readonly openTarget?: OpenTargetExecutor;
  readonly retentionVerifier?: WorktreeRetentionVerifier;
  readonly onDiagnostic?: (entry: SidecarDiagnosticEntry) => void;
  readonly onShutdown?: () => void;
}

export interface SidecarServerHandle {
  readonly reused: boolean;
  readonly runtime: SidecarRuntimeInfo;
  readonly layout: RuntimeLayout;
  readonly store?: StoreHandle;
  readonly engine?: CaseEngine;
  readonly diagnostics?: SidecarDiagnosticsRing;
  readonly pendingWakeFlush?: Promise<{ readonly emitted: number; readonly failed: number }>;
  close(): Promise<void>;
}

function buildDefaultDriverRegistryForSidecar(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly baseTempDir: string;
  readonly resolveSourceRun: (sourceRunId: string) => SourceRunRecordLike | null;
}): DriverRegistry {
  const { env, baseTempDir, resolveSourceRun } = params;
  // 注册全部三平级真实驱动（agy-acp / codex-gpt / hermes-acp），保持生产零测试后门
  return createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir,
    baseEnv: env,
    resolveSourceRun,
  });
}

export async function startSidecar(options: StartSidecarOptions = {}): Promise<SidecarServerHandle> {
  const env = options.env ?? process.env;

  // Worker 防递归：命中非空非空白 AGY_OVERSEER_WORKER_ROLE 立即拒绝启动
  if (hasWorkerRoleEnv(env)) {
    throw new ContractError(
      ERROR_CODES.RECURSION_BLOCKED,
      '检测到非空 AGY_OVERSEER_WORKER_ROLE 环境变量，禁止 Worker 子进程递归启动 Sidecar。',
      { reason: 'worker_recursion_blocked' },
    );
  }

  const layout =
    options.layout ??
    createRuntimeLayout({
      profile: options.profile,
      mode: options.mode,
      rootDir: options.rootDir,
      pluginDataDir: options.pluginDataDir,
      env,
    });
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const instanceId = options.instanceId ?? `sc-${crypto.randomUUID()}`;
  const onExisting = options.onExisting ?? 'error';
  const waitLockTimeoutMs = options.waitLockTimeoutMs ?? 5_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  readValidatedRuntimeState(layout);
  await assertNoActiveLegacySidecar(layout.pluginDataDir);

  const lockResult = await acquireSingleFlightLock(layout, instanceId, waitLockTimeoutMs);
  if (!lockResult.acquired) {
    if (onExisting === 'reuse') {
      return {
        reused: true,
        runtime: lockResult.existing,
        layout,
        async close() {
          // 复用已有实例，不关闭对方服务
        },
      };
    }
    throw new ContractError(
      ERROR_CODES.BUSY,
      `Sidecar 实例已在运行（pid=${lockResult.existing.pid}, instanceId=${lockResult.existing.instanceId}），禁止双启动。`,
      { details: { existing: lockResult.existing } },
    );
  }

  const { mutex } = lockResult;
  const startedAt = new Date().toISOString();
  const diagnostics = new SidecarDiagnosticsRing({ onRecord: options.onDiagnostic });
  const signals = options.signals ?? createSignalsStore(layout.signalsDir);
  const worktreeManager =
    options.worktreeManager ??
    createWorktreeManager({
      baseTempDir: layout.worktreesDir,
      runsDir: layout.runsDir,
    });

  let store: StoreHandle | null = null;
  let legacyLockGuard: LegacySidecarLockGuard | null = null;
  let httpHandle: SidecarHttpServerHandle | null = null;
  let engine: CaseEngine | null = null;
  let closePromise: Promise<void> | null = null;

  const registry =
    options.driverRegistry ??
    buildDefaultDriverRegistryForSidecar({
      env,
      baseTempDir: layout.worktreesDir,
      resolveSourceRun: (sourceRunId) =>
        store ? resolveSourceRunFromStore(store, layout.runsDir, sourceRunId) : null,
    });
  const driverIds = registry.list().map((driver) => driver.id);

  const performOrderedShutdown = async (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      // 按序关停：先排空轮内 /v1/peer-ask -> 关闭 IPC -> disposeAll -> signals.flush -> Store -> 内核锁
      if (engine) {
        try {
          engine.disposeInlinePeerAsks();
        } catch {
          diagnostics.record('shutdown', 'dispose_peer_asks_failed');
        }
      }
      if (httpHandle) {
        try {
          await httpHandle.close();
        } catch {
          diagnostics.record('shutdown', 'http_close_failed');
        }
      }
      cleanupOwnedRuntimeFile(layout, instanceId);

      if (engine) {
        try {
          await engine.disposeAll();
        } catch {
          diagnostics.record('shutdown', 'dispose_all_failed');
        }
        try {
          await engine.flushSignals(SHUTDOWN_SIGNAL_WAIT_MS);
        } catch {
          diagnostics.record('shutdown', 'flush_signals_failed');
        }
      }

      if (store) {
        try {
          store.close();
        } catch {
          diagnostics.record('shutdown', 'store_close_failed');
        }
        store = null;
      }

      if (legacyLockGuard) {
        try {
          legacyLockGuard.release();
        } catch {
          diagnostics.record('shutdown', 'legacy_lock_release_failed');
        }
        legacyLockGuard = null;
      }

      cleanupOwnedLockFile(layout, instanceId);
      await mutex.release();
      options.onShutdown?.();
    })();
    return closePromise;
  };

  try {
    readValidatedRuntimeState(layout);
    await assertNoActiveLegacySidecar(layout.pluginDataDir);
    legacyLockGuard = await acquireLegacySidecarLockGuard(layout.pluginDataDir, {
      createIfMissing: layout.profile === 'release',
    });
    try {
      store = await openStore(layout.dbPath);
    } catch (openErr) {
      if (
        openErr instanceof ContractError &&
        openErr.reason === STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE
      ) {
        throw new ContractError(
          ERROR_CODES.UNSUPPORTED,
          formatStartupGuardMessage(STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE, openErr.message),
          { cause: openErr, reason: STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE },
        );
      }
      throw openErr;
    }

    engine = new CaseEngine({
      instanceId,
      store,
      drivers: registry,
      signals,
      runsDir: layout.runsDir,
      worktreesDir: layout.worktreesDir,
      worktreeManager,
      diagnostics,
    });

    // 启动先执行 recover({ instanceId }) 再对外发布 HTTP IPC
    engine.recoverOnStartup();

    const workersLoader = new WorkersConfigLoader(layout.workersConfigPath);
    const service = new SidecarService({
      engine,
      store,
      drivers: registry,
      workersLoader,
      reconcileOptions: options.reconcileOptions ?? { baseEnv: env },
      worktreeManager,
      runsDir: layout.runsDir,
      openTarget: options.openTarget,
      retentionVerifier: options.retentionVerifier,
      probeWorkspaceFn: options.probeWorkspaceFn,
      isDraining: () => httpHandle?.isDraining() === true,
    });

    httpHandle = await createSidecarHttpServer({
      host,
      port: requestedPort,
      instanceId,
      profile: layout.profile,
      startedAt,
      driverIds,
      service,
      getActivityCounts: () => engine!.getActivityCounts(),
      getDiagnostics: () => diagnostics.snapshot(),
      getUnresolvedSettlementFaults: () => engine!.getUnresolvedSettlementFaults(),
      onPeerAsk: (body, ctx) =>
        engine!.handleInlinePeerAsk(body, {
          isDraining: () => httpHandle?.isDraining() === true,
          signal: ctx.signal,
        }),
      idleTimeoutMs,
      onDrainShutdown: performOrderedShutdown,
    });

    engine.setPeerServerEndpoint({
      port: httpHandle.port,
      mcpEntryPath: layout.mcpEntryPath,
      profile: layout.profile,
    });

    const runtime: SidecarRuntimeInfo = Object.freeze({
      host,
      port: httpHandle.port,
      pid: process.pid,
      instanceId,
      ipcMajor: IPC_MAJOR,
      profile: layout.profile,
      version: OVERSEER_VERSION,
      startedAt,
    });

    writeJsonAtomic(layout.runtimeStatePath, runtime);

    // 发布后后台异步补发 pendingWakes .done 信号（不阻塞返回 close 句柄与 CLI 信号注册；已计入 inFlightTasks 与关停 200ms 有界等待）
    const pendingWakeFlush = engine.flushPendingWakes().catch(() => {
      diagnostics.record('pending_wakes', 'wake_flush_failed');
      return { emitted: 0, failed: 0 };
    });

    return {
      reused: false,
      runtime,
      layout,
      store,
      engine,
      diagnostics,
      pendingWakeFlush,
      close: performOrderedShutdown,
    };
  } catch (err) {
    await performOrderedShutdown();
    throw err;
  }
}

export async function runSidecarCli(
  argv: readonly string[],
  defaults: {
    readonly profile?: PluginProfile;
    readonly mode?: RuntimeMode;
    readonly rootDir?: string;
    readonly onShutdown?: () => void;
  } = {},
): Promise<SidecarServerHandle> {
  const profile = parseProfileFlag(argv, defaults.profile ?? 'next');
  const { pluginRoot, pluginData } = parsePluginCliPaths(argv);
  const portRaw = readCliFlag(argv, '--port');
  const instanceId = readCliFlag(argv, '--instance-id');
  const idleRaw = readCliFlag(argv, '--idle-timeout-ms');
  const port = portRaw !== undefined ? Number(portRaw) : 0;
  const idleTimeoutMs = idleRaw !== undefined ? Number(idleRaw) : undefined;

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `无效的 --port 值：${String(portRaw)}`);
  }
  if (idleTimeoutMs !== undefined && !Number.isFinite(idleTimeoutMs)) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `无效的 --idle-timeout-ms 值：${String(idleRaw)}`,
    );
  }

  return await startSidecar({
    profile,
    mode: defaults.mode,
    rootDir: pluginRoot ?? defaults.rootDir,
    pluginDataDir: pluginData,
    port,
    instanceId,
    idleTimeoutMs,
    onExisting: 'reuse',
    onShutdown: defaults.onShutdown,
  });
}
