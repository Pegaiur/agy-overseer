// packages/platform/src/kernel-mutex.ts — 单源 Sidecar OS 内核级排他互斥原语

import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { realpathSafe, type RealpathResolver } from './layout.ts';
import { foldPathKey, normalizeWinPath } from './path-lexical.ts';

export interface KernelMutexHandle {
  release(): Promise<void>;
}

export type KernelMutexAcquireResult =
  | { readonly acquired: true; readonly handle: KernelMutexHandle }
  | {
      readonly acquired: false;
      readonly errorCode: 'EADDRINUSE' | 'EACCES';
      readonly message: string;
    };

/** 计算与 targetDir 真实路径及命名空间绑定的 OS 内核排他锁端点（可选注入 resolveReal 供跨平台确定性回归）。 */
export function resolveKernelMutexPath(
  targetDir: string,
  prefix: string = 'ovsr-sidecar-lock',
  unixSocketName: string = 'sidecar-mutex.sock',
  resolveReal?: RealpathResolver,
): string {
  const realDir = realpathSafe(targetDir, resolveReal);
  const normalized = foldPathKey(normalizeWinPath(realDir), process.platform);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${prefix}-${hash}`;
  }
  if (process.platform === 'linux') {
    return `\0${prefix}-${hash}`;
  }
  return path.join(realDir, unixSocketName);
}

/** 计算与 pluginDataDir 真实路径一一绑定的 OS 内核排他单飞锁端点。 */
export function resolveSidecarKernelMutexPath(pluginDataDir: string): string {
  return resolveKernelMutexPath(pluginDataDir, 'ovsr-sidecar-lock', 'sidecar-mutex.sock');
}

/**
 * 尝试独占获取指定 targetDir 与命名空间的 OS 内核排他锁：
 * - 成功返回 { acquired: true, handle }（句柄调用 unref()，不阻滞正常退出）；
 * - 遇 EADDRINUSE / EACCES 返回 { acquired: false, errorCode, message }（Windows 命名管道无法可靠区分权限拒绝与真实持锁）；
 * - 其他非锁错误原样 reject。
 */
export function tryAcquireKernelMutex(
  targetDir: string,
  prefix: string = 'ovsr-sidecar-lock',
  unixSocketName: string = 'sidecar-mutex.sock',
): Promise<KernelMutexAcquireResult> {
  const mutexPath = resolveKernelMutexPath(targetDir, prefix, unixSocketName);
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
        resolve({
          acquired: false,
          errorCode: err.code,
          message: err.message,
        });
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
        acquired: true,
        handle: {
          async release() {
            if (released) return;
            released = true;
            await new Promise<void>((done) => {
              server.close(() => done());
            });
          },
        },
      });
    });
  });
}

/** 尝试独占获取指定 pluginDataDir 的 Sidecar OS 内核排他单飞锁。 */
export function tryAcquireSidecarKernelMutex(
  pluginDataDir: string,
): Promise<KernelMutexAcquireResult> {
  return tryAcquireKernelMutex(pluginDataDir, 'ovsr-sidecar-lock', 'sidecar-mutex.sock');
}
