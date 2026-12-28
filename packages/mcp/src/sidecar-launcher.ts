// packages/mcp/src/sidecar-launcher.ts — MCP 侧单飞懒拉起 Sidecar 控制器（仅依赖 protocol + platform，严禁跨 profile 复用）

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContractError, ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import {
  IpcClient,
  assertNoActiveLegacySidecar,
  buildSidecarEnv,
  readRuntimeState,
  type RuntimeLayout,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';

export interface SidecarLauncherOptions {
  readonly layout: RuntimeLayout;
  readonly sidecarEntryPath?: string;
  readonly startTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawnSidecar?: (entryPath: string, args: readonly string[]) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeAbortedLaunchError(): ContractError {
  return new ContractError(ERROR_CODES.CANCELLED, '等待 Sidecar 启动已取消。', {
    reason: 'aborted',
    retryable: false,
    details: { aborted: true, attempted: false },
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortedLaunchError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(makeAbortedLaunchError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function probeRuntime(
  layout: RuntimeLayout,
  signal?: AbortSignal,
): Promise<SidecarRuntimeInfo | null> {
  if (signal?.aborted) throw makeAbortedLaunchError();
  let state: SidecarRuntimeInfo | null;
  try {
    state = readRuntimeState(layout.runtimeStatePath);
  } catch (err) {
    // 遇越代 ipcMajor !== 4 或运行态损坏，必须 Fail-Closed 向上抛错，绝不静默覆盖
    if (err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL) {
      throw err;
    }
    return null;
  }
  if (!state) return null;

  if (state.profile !== layout.profile) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      `检测到 ${state.profile} 通道运行态，禁止由 ${layout.profile} 通道复用。`,
      { details: { expectedProfile: layout.profile, actualProfile: state.profile } },
    );
  }

  const client = new IpcClient({
    host: state.host,
    port: state.port,
    expectedInstanceId: state.instanceId,
    expectedProfile: layout.profile,
    timeoutMs: 1_500,
  });
  try {
    const health = await client.health(undefined, signal);
    if (
      health.ok &&
      health.ready !== false &&
      health.draining !== true &&
      health.ipcMajor === IPC_MAJOR &&
      health.instanceId === state.instanceId &&
      health.profile === layout.profile
    ) {
      return state;
    }
    return null;
  } catch (err) {
    if (err instanceof ContractError && (err.code === ERROR_CODES.CANCELLED || err.reason === 'aborted')) {
      throw err;
    }
    if (
      err instanceof ContractError &&
      (err.code === ERROR_CODES.SIDECAR_PROTOCOL || err.code === ERROR_CODES.INSTANCE_MISMATCH)
    ) {
      throw err;
    }
    return null;
  }
}

export class SidecarLauncher {
  readonly #layout: RuntimeLayout;
  readonly #sidecarEntryPath: string;
  readonly #startTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #env?: Readonly<Record<string, string | undefined>>;
  readonly #customSpawnSidecar?: (entryPath: string, args: readonly string[]) => void;
  #inFlight: Promise<SidecarRuntimeInfo> | null = null;

  constructor(options: SidecarLauncherOptions) {
    this.#layout = options.layout;
    const rawEntry = options.sidecarEntryPath ?? options.layout.sidecarEntryPath;
    // 在切至 os.tmpdir() 前按调用方原工作目录绝对化入口路径，同时禁止空串/纯空白静默解析为 process.cwd()
    this.#sidecarEntryPath = rawEntry.trim().length > 0 ? path.resolve(rawEntry) : '';
    this.#startTimeoutMs = options.startTimeoutMs ?? 8_000;
    this.#pollIntervalMs = options.pollIntervalMs ?? 60;
    this.#env = options.env;
    this.#customSpawnSidecar = options.spawnSidecar;
  }

  /** 单飞互斥：并发调用共享同一个拉起 Promise；调用方传入 signal 时支持取消自身等待而不破坏其他并发调用。 */
  ensureSidecar(signal?: AbortSignal): Promise<SidecarRuntimeInfo> {
    if (signal?.aborted) return Promise.reject(makeAbortedLaunchError());
    if (!this.#inFlight) {
      const task = this.#ensureSidecarInternal().finally(() => {
        this.#inFlight = null;
      });
      this.#inFlight = task;
    }
    return raceWithAbort(this.#inFlight, signal);
  }

  async #ensureSidecarInternal(): Promise<SidecarRuntimeInfo> {
    const existing = await probeRuntime(this.#layout);
    if (existing) return existing;

    // 防止在现役 v4.3.0 Sidecar 仍在线运行于同一数据目录时拉起新版双写 SQLite
    await assertNoActiveLegacySidecar(this.#layout.pluginDataDir);

    if (!this.#sidecarEntryPath || !fs.existsSync(this.#sidecarEntryPath)) {
      throw new ContractError(
        ERROR_CODES.SIDECAR_UNAVAILABLE,
        `找不到 Sidecar 入口文件：${this.#sidecarEntryPath}`,
      );
    }

    fs.mkdirSync(this.#layout.pluginDataDir, { recursive: true });
    const args = [
      `--profile=${this.#layout.profile}`,
      `--plugin-root=${this.#layout.rootDir}`,
      `--plugin-data=${this.#layout.pluginDataDir}`,
    ];

    let spawnError: Error | null = null;
    const throwIfSpawnFailed = (): void => {
      if (!spawnError) return;
      throw new ContractError(
        ERROR_CODES.SIDECAR_UNAVAILABLE,
        `懒拉起 Sidecar 失败（${this.#sidecarEntryPath}）：${spawnError.message}`,
        { reason: 'spawn_failed' },
      );
    };

    if (this.#customSpawnSidecar) {
      this.#customSpawnSidecar(this.#sidecarEntryPath, args);
    } else {
      try {
        const child = spawn(process.execPath, [this.#sidecarEntryPath, ...args], {
          stdio: 'ignore',
          detached: true,
          windowsHide: true,
          cwd: os.tmpdir(),
          env: buildSidecarEnv(this.#env ?? process.env),
        });
        child.once('error', (err) => {
          spawnError = err;
        });
        child.unref();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ContractError(
          ERROR_CODES.SIDECAR_UNAVAILABLE,
          `懒拉起 Sidecar 失败（${this.#sidecarEntryPath}）：${msg}`,
          { reason: 'spawn_failed' },
        );
      }
    }

    const deadline = Date.now() + this.#startTimeoutMs;
    while (Date.now() < deadline) {
      throwIfSpawnFailed();
      const ready = await probeRuntime(this.#layout);
      if (ready) return ready;
      throwIfSpawnFailed();
      await sleep(this.#pollIntervalMs);
    }
    throwIfSpawnFailed();

    throw new ContractError(
      ERROR_CODES.SIDECAR_UNAVAILABLE,
      `懒拉起 Sidecar 超时（${this.#startTimeoutMs}ms）：${this.#sidecarEntryPath}`,
      { retryable: true },
    );
  }
}
