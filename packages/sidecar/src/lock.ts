// packages/sidecar/src/lock.ts — OS 内核级排他单飞互斥锁与运行态 Fail-Closed 校验

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  type PluginProfile,
} from '@ovsr/protocol';
import {
  IpcClient,
  readRuntimeState,
  type RuntimeLayout,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';

export interface LockFilePayload {
  readonly pid: number;
  readonly instanceId: string;
  readonly profile?: PluginProfile;
  readonly createdAt: string;
}

export interface KernelMutexHandle {
  release(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readLockFile(lockPath: string): LockFilePayload | null {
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

const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
}

export function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const maxAttempts = process.platform === 'win32' ? 8 : 1;
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (attempt + 1 < maxAttempts && code !== undefined && RETRYABLE_WIN_RENAME_CODES.has(code)) {
          sleepSync(10 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略残余临时文件清理错误
    }
    throw err;
  }
}

/**
 * 强校验磁盘既有运行态文件：
 * - 遇 ipcMajor !== 4 或损坏文件一律 Fail-Closed 抛 SIDECAR_PROTOCOL（严禁静默覆盖）；
 * - 遇跨 profile 通道运行态一律 Fail-Closed 抛 INSTANCE_MISMATCH（严禁跨通道串台或覆写）。
 */
export function readValidatedRuntimeState(layout: RuntimeLayout): SidecarRuntimeInfo | null {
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
      health.ready !== false &&
      health.draining !== true &&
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

export async function acquireSingleFlightLock(
  layout: RuntimeLayout,
  instanceId: string,
  waitLockTimeoutMs: number,
): Promise<
  | { readonly acquired: true; readonly mutex: KernelMutexHandle }
  | { readonly acquired: false; readonly existing: SidecarRuntimeInfo }
> {
  fs.mkdirSync(layout.pluginDataDir, { recursive: true });
  const mutexPath = resolveKernelMutexPath(layout.pluginDataDir);
  const deadline = Date.now() + waitLockTimeoutMs;

  while (true) {
    readValidatedRuntimeState(layout);

    const mutex = await tryAcquireKernelMutex(mutexPath);
    if (mutex) {
      try {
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

export function cleanupOwnedRuntimeFile(layout: RuntimeLayout, instanceId: string): void {
  try {
    const state = readRuntimeState(layout.runtimeStatePath);
    if (state?.instanceId === instanceId) {
      fs.unlinkSync(layout.runtimeStatePath);
    }
  } catch {
    // 忽略已清理或非本实例文件
  }
}

export function cleanupOwnedLockFile(layout: RuntimeLayout, instanceId: string): void {
  try {
    const lock = readLockFile(layout.lockPath);
    if (lock?.instanceId === instanceId) {
      fs.unlinkSync(layout.lockPath);
    }
  } catch {
    // 忽略已清理锁文件
  }
}
