// Sidecar 守护进程组合根（v4.0）：overseer-v4.sqlite + runs-v4 + ipcMajor: 4 + 统一 Case 编排器 + 回环 peer-ask。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasWorkerRoleEnv } from '../shared/primitives.mjs';
import { normalizeLocalDataDir } from '../platform/fs-security.mjs';
import { spawnManagedProcess } from '../platform/process-tree.mjs';
import { createCaseEngine } from './case-engine.mjs';
import { startIpc } from './ipc.mjs';
import { acquireSidecarLock } from './lock.mjs';
import { createSceneOpener } from './scene.mjs';
import { createService } from './service.mjs';
import { createRunSignalEmitter } from './signals.mjs';
import { createWorkersStateView, loadSidecarWorkersState } from './workers.mjs';

const MIN_DISPOSE_ALL_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

function sanitizeSidecarStageError(err) {
  const rawCode = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code)
    ? err.code
    : 'UNKNOWN';
  return rawCode;
}

function resolvePeerMcpScriptPath() {
  // 优先基于模块自身所在目录解析同级 run-mcp.mjs，避免 process.chdir(os.tmpdir()) 后相对 argv[1] 错拼
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const selfSibling = path.join(selfDir, 'run-mcp.mjs');
  if (fs.existsSync(selfSibling)) return selfSibling;
  const argv1 = process.argv[1];
  if (typeof argv1 === 'string' && argv1.trim()) {
    const sibling = path.join(path.dirname(path.resolve(argv1)), 'run-mcp.mjs');
    if (fs.existsSync(sibling)) return sibling;
  }
  const bundled = path.resolve(selfDir, '..', '..', 'plugin', 'runtime', 'run-mcp.mjs');
  if (fs.existsSync(bundled)) return bundled;
  return path.resolve(selfDir, '..', 'mcp', 'entry.mjs');
}

/**
 * 显式启动 v4 Sidecar 守护进程（无顶层导入副作用）。
 * 沿用 sidecar-lock.sqlite 与 sidecar-ipc.json；业务库切换为 overseer-v4.sqlite，产物目录切换为 runs-v4。
 */
export async function startSidecarEntry({
  env = process.env,
  stderr = process.stderr,
  exit = (code) => process.exit(code),
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  disposeTimeoutMs = MIN_DISPOSE_ALL_TIMEOUT_MS,
} = {}) {
  const effectiveDisposeTimeoutMs =
    Number.isFinite(disposeTimeoutMs) && disposeTimeoutMs >= MIN_DISPOSE_ALL_TIMEOUT_MS
      ? disposeTimeoutMs
      : MIN_DISPOSE_ALL_TIMEOUT_MS;
  let stage = 'init';
  let lock;
  let signals;
  let store;
  let service;
  let ipc;
  let shuttingDown = false;
  let storeClosed = false;
  const startupReplayTasks = new Set();

  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    try { if (ipc) await ipc.close(); } catch {}
    try { if (service) service.disposeWorktreeRetention?.(); } catch {}
    try { if (service) await service.disposeAll({ timeoutMs: effectiveDisposeTimeoutMs }); } catch {}
    try { if (signals) await signals.flush(2000); } catch {}
    if (startupReplayTasks.size > 0) {
      let timer = null;
      try {
        await Promise.race([
          Promise.allSettled(Array.from(startupReplayTasks)),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 200);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    storeClosed = true;
    try { if (store) store.close(); } catch {}
    try { if (lock) lock.release(); } catch {}
    exit(exitCode);
  }

  try {
    stage = 'worker_guard';
    if (hasWorkerRoleEnv(env)) {
      stderr.write('[sidecar] 启动拒绝（stage=worker_guard, code=WORKER_CONTEXT）。\n');
      exit(1);
      return;
    }

    stage = 'data_dir';
    const dataDir = normalizeLocalDataDir(env?.PLUGIN_DATA, { ensureDir: true });
    const runsDir = path.join(dataDir, 'runs-v4');
    const instanceId = crypto.randomUUID();

    process.once('SIGINT', () => { void shutdown(0); });
    process.once('SIGTERM', () => { void shutdown(0); });

    stage = 'lock';
    lock = await acquireSidecarLock(dataDir, { instanceId });
    if (!lock.acquired) {
      await shutdown(0);
      return;
    }

    const openScene = createSceneOpener();
    signals = createRunSignalEmitter();

    stage = 'store';
    // 静态字面量延迟导入 store（node:sqlite），避免顶层触发静态导入
    const { openStore } = await import('../store/index.mjs');
    store = openStore({
      dbPath: path.join(dataDir, 'overseer-v4.sqlite'),
      runsDir,
      instanceId,
    });
    const recovered = store.recover({ instanceId });
    if (recovered.recoveredRunCount > 0 || recovered.recoveredCaseCount > 0) {
      stderr.write(
        `[sidecar] info stage=recover runs=${recovered.recoveredRunCount} cases=${recovered.recoveredCaseCount} waits=${recovered.recoveredWaitIds?.length ?? 0}。\n`,
      );
    }

    stage = 'workers';
    const workersState = loadSidecarWorkersState({ dataDir });
    if (Array.isArray(workersState.warnings) && workersState.warnings.length > 0) {
      stderr.write(`[sidecar] warn stage=workers count=${workersState.warnings.length}（已保留有效槽位或回退默认）。\n`);
    }

    stage = 'adapters';
    const [
      { createDriverRegistry },
      { prepareCaseContext, wrapSourceContextSections },
      { createWorktreeManager },
      { createCodexGpt },
      { createAgyAcp },
      { createHermesAcp },
    ] = await Promise.all([
      import('../adapters/driver-registry.mjs'),
      import('../adapters/source-context.mjs'),
      import('../adapters/worktrees.mjs'),
      import('../adapters/codex-gpt.mjs'),
      import('../adapters/agy-acp.mjs'),
      import('../adapters/hermes-acp.mjs'),
    ]);

    const worktrees = createWorktreeManager({ runsDir });
    const agyAcp = createAgyAcp({ spawnProcess: spawnManagedProcess, worktrees });
    const codexGpt = createCodexGpt({});
    const hermesAcp = createHermesAcp({ spawnProcess: spawnManagedProcess, worktrees, dataDir, baseEnv: env });
    const driverRegistry = createDriverRegistry({
      defaultsOptions: { agyAcp, codexGpt, hermesAcp, worktrees, dataDir },
    });

    const peerServerConfig = {
      command: process.execPath,
      args: [resolvePeerMcpScriptPath(), '--mode=peer'],
      port: null,
      instanceId,
    };

    stage = 'service';
    let serviceRef = null;
    const liveWorkersView = createWorkersStateView(() => (serviceRef ? serviceRef.getWorkersState() : workersState));

    const caseEngine = createCaseEngine({
      store,
      driverRegistry,
      worktreeManager: worktrees,
      contextBuilder: { prepareCaseContext, wrapSourceContextSections },
      signals,
      runsDir,
      dataDir,
      instanceId,
      workersState: liveWorkersView,
      peerServerConfig,
    });

    service = createService({
      store,
      caseEngine,
      driverRegistry,
      openScene,
      instanceId,
      runsDir,
      dataDir,
      workersState,
      codexEnv: env,
    });
    serviceRef = service;

    stage = 'ipc';
    ipc = await startIpc({
      dataDir,
      instanceId,
      service,
      idleTimeoutMs,
      onDrainComplete: () => {
        void shutdown(0);
      },
    });
    peerServerConfig.port = ipc.port;

    // 同步补发恢复期登记的 Run 级与段级（<caseId>.s<segment>）待补发 .done 唤醒信号，避免等待中的 Coordinator 挂起
    for (const wake of store.listPendingWakes()) {
      const task = signals.emitSettled({
        runId: wake.waitId,
        status: wake.status,
        endedAt: wake.endedAt ?? Date.now(),
      }).then((res) => {
        if (res?.ok === true && !storeClosed) {
          try {
            store.clearPendingWake({ caseId: wake.caseId, waitId: wake.waitId });
          } catch {}
        }
      });
      startupReplayTasks.add(task);
      void task.finally(() => {
        startupReplayTasks.delete(task);
      });
    }
    void signals.prune();

    void service.probeCodexAvailability()
      .then((codexProbe) => {
        if (shuttingDown || codexProbe.codexAvailable) return;
        stderr.write(
          codexProbe.codexProbeIndeterminate
            ? `[sidecar] warn stage=codex_probe status=indeterminate code=${codexProbe.codexProbeError || 'PROBE_ERROR'}（仅影响 GPT 派发，ACP 不受影响）。\n`
            : '[sidecar] info stage=codex_probe status=missing（未发现本机 codex，仅影响 GPT 派发，ACP 不受影响）。\n',
        );
      })
      .catch(() => {});

    void service.probeHermesAvailability()
      .then((hermesProbe) => {
        if (shuttingDown || hermesProbe.hermesAvailable) return;
        const failed =
          Array.isArray(hermesProbe.hermesWarnings) &&
          hermesProbe.hermesWarnings.includes('hermes_probe_failed');
        stderr.write(
          failed
            ? `[sidecar] warn stage=hermes_probe status=probe_failed reason=${hermesProbe.hermesReason || 'probe_error'}。\n`
            : `[sidecar] info stage=hermes_probe status=missing reason=${hermesProbe.hermesReason || 'executable_not_found'}。\n`,
        );
      })
      .catch(() => {});

    if (startupReplayTasks.size === 0) {
      if (!shuttingDown && !storeClosed) {
        void service.scheduleInitialWorktreeRetentionScan?.();
      }
    } else {
      void Promise.allSettled(Array.from(startupReplayTasks)).finally(() => {
        if (!shuttingDown && !storeClosed) {
          void service.scheduleInitialWorktreeRetentionScan?.();
        }
      });
    }
  } catch (err) {
    const code = sanitizeSidecarStageError(err);
    stderr.write(`[sidecar] 启动失败（stage=${stage}, code=${code}）。\n`);
    await shutdown(1);
  }
}

function isDirectSidecarExecution(argv1, selfPath = fileURLToPath(import.meta.url), platform = process.platform) {
  if (typeof argv1 !== 'string' || argv1.trim().length === 0) return false;
  const resolvedArg = path.resolve(argv1);
  const resolvedSelf = path.resolve(selfPath);
  return platform === 'win32'
    ? resolvedArg.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedArg === resolvedSelf;
}

if (isDirectSidecarExecution(process.argv[1])) {
  void startSidecarEntry();
}
