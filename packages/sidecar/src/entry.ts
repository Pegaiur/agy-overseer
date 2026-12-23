// packages/sidecar/src/entry.ts — Sidecar 纯库入口（导入零自启、OS 内核级单飞互斥锁、HTTP /health 与 instanceId/profile 双向校验）

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  type PluginProfile,
} from '@ovsr/protocol';
import {
  INSTANCE_ID_HEADER,
  IpcClient,
  PROFILE_HEADER,
  createRuntimeLayout,
  parseProfileFlag,
  readRuntimeState,
  type RuntimeLayout,
  type RuntimeMode,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import { STORE_SCHEMA_VERSION } from '@ovsr/store';
import { createDefaultDriverRegistry } from '@ovsr/drivers';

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
}

export interface SidecarServerHandle {
  readonly reused: boolean;
  readonly runtime: SidecarRuntimeInfo;
  readonly layout: RuntimeLayout;
  close(): Promise<void>;
}

interface LockFilePayload {
  readonly pid: number;
  readonly instanceId: string;
  readonly profile?: PluginProfile;
  readonly createdAt: string;
}

interface KernelMutexHandle {
  release(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLockFile(lockPath: string): LockFilePayload | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockFilePayload>;
    if (
      typeof raw.pid === 'number' &&
      typeof raw.instanceId === 'string' &&
      typeof raw.createdAt === 'string'
    ) {
      return {
        pid: raw.pid,
        instanceId: raw.instanceId,
        profile: raw.profile,
        createdAt: raw.createdAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * 强校验磁盘既有运行态文件：
 * - 遇 ipcMajor !== 4 或损坏文件一律 Fail-Closed 抛 SIDECAR_PROTOCOL（严禁静默覆盖）；
 * - 遇跨 profile 通道运行态一律 Fail-Closed 抛 INSTANCE_MISMATCH（严禁跨通道串台或覆写）。
 */
function readValidatedRuntimeState(layout: RuntimeLayout): SidecarRuntimeInfo | null {
  const state = readRuntimeState(layout.runtimeStatePath);
  if (!state) return null;
  if (state.profile !== layout.profile) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      `运行态目录属于 ${state.profile} 通道，禁止由 ${layout.profile} 通道复用或覆盖。`,
      { details: { expectedProfile: layout.profile, actualProfile: state.profile } },
    );
  }
  return state;
}

async function probeExistingSidecar(layout: RuntimeLayout): Promise<SidecarRuntimeInfo | null> {
  const state = readValidatedRuntimeState(layout);
  if (!state) return null;
  try {
    const client = new IpcClient({
      host: state.host,
      port: state.port,
      expectedInstanceId: state.instanceId,
      expectedProfile: layout.profile,
      timeoutMs: 1_500,
    });
    const health = await client.health();
    if (
      health.ok &&
      health.instanceId === state.instanceId &&
      health.ipcMajor === IPC_MAJOR &&
      health.profile === layout.profile
    ) {
      return state;
    }
    return null;
  } catch (err) {
    if (
      err instanceof ContractError &&
      (err.code === ERROR_CODES.SIDECAR_PROTOCOL || err.code === ERROR_CODES.INSTANCE_MISMATCH)
    ) {
      throw err;
    }
    return null;
  }
}

/**
 * 计算按 pluginDataDir 派生的内核互斥端点名（不区分 profile，确保跨 profile 指向同目录时同锁互斥）：
 * - Windows：Named Pipe（\\.\pipe\ovsr-sidecar-lock-<hash>），进程退出或崩溃由内核瞬时回收；
 * - Linux：Abstract Unix Domain Socket（\0ovsr-sidecar-lock-<hash>），同样零文件残留、崩溃自动回收。
 */
function resolveKernelMutexPath(pluginDataDir: string): string {
  const normalized =
    process.platform === 'win32'
      ? path.resolve(pluginDataDir).replaceAll('\\', '/').toLowerCase()
      : path.resolve(pluginDataDir);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\ovsr-sidecar-lock-${hash}`;
  }
  if (process.platform === 'linux') {
    return `\0ovsr-sidecar-lock-${hash}`;
  }
  return path.join(pluginDataDir, 'sidecar-mutex.sock');
}

function tryAcquireKernelMutex(mutexPath: string): Promise<KernelMutexHandle | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;

    const onError = (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      try {
        server.close();
      } catch {
        // 忽略关闭错误
      }
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        resolve(null);
        return;
      }
      reject(err);
    };

    server.once('error', onError);
    server.listen({ path: mutexPath, exclusive: true }, () => {
      if (settled) return;
      settled = true;
      server.off('error', onError);
      server.unref();

      let released = false;
      resolve({
        async release() {
          if (released) return;
          released = true;
          await new Promise<void>((done) => {
            server.close(() => done());
          });
        },
      });
    });
  });
}

/**
 * OS 内核级原子单飞锁获取：
 * 彻底消除按共享路径名删除失效锁（TOCTOU）的双启动竞态；
 * 持有者崩溃/被强杀时由 OS 内核自动回收端点，无需竞争者删除磁盘锁文件。
 */
async function acquireSingleFlightLock(
  layout: RuntimeLayout,
  instanceId: string,
  waitLockTimeoutMs: number,
): Promise<
  | { acquired: true; mutex: KernelMutexHandle }
  | { acquired: false; existing: SidecarRuntimeInfo }
> {
  fs.mkdirSync(layout.pluginDataDir, { recursive: true });
  const mutexPath = resolveKernelMutexPath(layout.pluginDataDir);
  const deadline = Date.now() + waitLockTimeoutMs;

  while (true) {
    // 获锁前先校验已有运行态（遇 ipcMajor !== 4 或跨 profile 立即 Fail-Closed）
    readValidatedRuntimeState(layout);

    const mutex = await tryAcquireKernelMutex(mutexPath);
    if (mutex) {
      try {
        // 获锁后再次确认未出现越代或跨 profile 运行态文件，严禁静默覆写
        readValidatedRuntimeState(layout);
        const lockPayload: LockFilePayload = {
          pid: process.pid,
          instanceId,
          profile: layout.profile,
          createdAt: new Date().toISOString(),
        };
        writeJsonAtomic(layout.lockPath, lockPayload);
        return { acquired: true, mutex };
      } catch (err) {
        await mutex.release();
        throw err;
      }
    }

    // 未获得内核锁：说明已有另一活进程正在启动或运行中，绝不删除任何锁文件
    const existing = await probeExistingSidecar(layout);
    if (existing) {
      return { acquired: false, existing };
    }

    const lockInfo = readLockFile(layout.lockPath);
    if (lockInfo && lockInfo.profile !== undefined && lockInfo.profile !== layout.profile) {
      throw new ContractError(
        ERROR_CODES.INSTANCE_MISMATCH,
        `单飞锁属于 ${lockInfo.profile} 通道，禁止由 ${layout.profile} 通道争用。`,
        { details: { expectedProfile: layout.profile, actualProfile: lockInfo.profile } },
      );
    }

    if (Date.now() >= deadline) {
      const latest = await probeExistingSidecar(layout);
      if (latest) {
        return { acquired: false, existing: latest };
      }
      throw new ContractError(
        ERROR_CODES.BUSY,
        `获取 Sidecar 单飞锁超时：${layout.lockPath}`,
        { retryable: true },
      );
    }

    await sleep(25);
  }
}

function cleanupOwnedFiles(layout: RuntimeLayout, instanceId: string): void {
  try {
    const state = readRuntimeState(layout.runtimeStatePath);
    if (state?.instanceId === instanceId) {
      fs.unlinkSync(layout.runtimeStatePath);
    }
  } catch {
    // 忽略已清理或非本实例文件
  }
  try {
    const lock = readLockFile(layout.lockPath);
    if (lock?.instanceId === instanceId) {
      fs.unlinkSync(layout.lockPath);
    }
  } catch {
    // 忽略已清理锁文件
  }
}

export async function startSidecar(options: StartSidecarOptions = {}): Promise<SidecarServerHandle> {
  const layout =
    options.layout ??
    createRuntimeLayout({
      profile: options.profile,
      mode: options.mode,
      rootDir: options.rootDir,
      pluginDataDir: options.pluginDataDir,
    });
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const instanceId = options.instanceId ?? `sc-${crypto.randomUUID()}`;
  const onExisting = options.onExisting ?? 'error';
  const waitLockTimeoutMs = options.waitLockTimeoutMs ?? 5_000;

  // 启动前 Fail-Closed 校验既有运行态（绝不覆盖 ipcMajor !== 4 或跨 profile 文件）
  readValidatedRuntimeState(layout);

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
  const registry = createDefaultDriverRegistry();
  const driverIds = registry.list().map((driver) => driver.id);

  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const headerInstance = req.headers[INSTANCE_ID_HEADER];
    const requestedInstanceId = Array.isArray(headerInstance) ? headerInstance[0] : headerInstance;
    const headerProfile = req.headers[PROFILE_HEADER];
    const requestedProfile = Array.isArray(headerProfile) ? headerProfile[0] : headerProfile;

    if (requestedInstanceId !== undefined && requestedInstanceId !== instanceId) {
      const body = JSON.stringify({
        ok: false,
        instanceId,
        profile: layout.profile,
        ipcMajor: IPC_MAJOR,
        error: {
          code: ERROR_CODES.INSTANCE_MISMATCH,
          message: `instanceId 不匹配：期望 ${instanceId}，收到 ${requestedInstanceId}。`,
        },
      });
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (requestedProfile !== undefined && requestedProfile !== layout.profile) {
      const body = JSON.stringify({
        ok: false,
        instanceId,
        profile: layout.profile,
        ipcMajor: IPC_MAJOR,
        error: {
          code: ERROR_CODES.INSTANCE_MISMATCH,
          message: `profile 通道不匹配：当前为 ${layout.profile}，收到 ${requestedProfile}。`,
        },
      });
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && urlPath === '/health') {
      const body = JSON.stringify({
        ok: true,
        instanceId,
        ipcMajor: IPC_MAJOR,
        profile: layout.profile,
        version: OVERSEER_VERSION,
        pid: process.pid,
        startedAt,
        schemaVersion: STORE_SCHEMA_VERSION,
        drivers: driverIds,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    const notFoundBody = JSON.stringify({
      ok: false,
      instanceId,
      profile: layout.profile,
      ipcMajor: IPC_MAJOR,
      error: {
        code: ERROR_CODES.NOT_FOUND,
        message: `未知路由：${req.method ?? 'UNKNOWN'} ${urlPath}`,
      },
    });
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(notFoundBody);
  });

  try {
    readValidatedRuntimeState(layout);

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new ContractError(ERROR_CODES.INTERNAL_ERROR, '无法获取 Sidecar HTTP 监听端口。');
    }

    const runtime: SidecarRuntimeInfo = Object.freeze({
      host,
      port: address.port,
      pid: process.pid,
      instanceId,
      ipcMajor: IPC_MAJOR,
      profile: layout.profile,
      version: OVERSEER_VERSION,
      startedAt,
    });

    writeJsonAtomic(layout.runtimeStatePath, runtime);

    let closed = false;
    return {
      reused: false,
      runtime,
      layout,
      async close() {
        if (closed) return;
        closed = true;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        cleanupOwnedFiles(layout, instanceId);
        await mutex.release();
      },
    };
  } catch (err) {
    try {
      server.close();
    } catch {
      // 忽略关闭错误
    }
    cleanupOwnedFiles(layout, instanceId);
    await mutex.release();
    throw err;
  }
}

function readFlagValue(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === name && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

export async function runSidecarCli(
  argv: readonly string[],
  defaults: {
    readonly profile?: PluginProfile;
    readonly mode?: RuntimeMode;
    readonly rootDir?: string;
  } = {},
): Promise<SidecarServerHandle> {
  const profile = parseProfileFlag(argv, defaults.profile ?? 'next');
  const pluginDataDir = readFlagValue(argv, '--plugin-data');
  const portRaw = readFlagValue(argv, '--port');
  const instanceId = readFlagValue(argv, '--instance-id');
  const port = portRaw !== undefined ? Number(portRaw) : 0;

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `无效的 --port 值：${String(portRaw)}`);
  }

  return await startSidecar({
    profile,
    mode: defaults.mode,
    rootDir: defaults.rootDir,
    pluginDataDir,
    port,
    instanceId,
    onExisting: 'reuse',
  });
}
