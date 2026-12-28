// packages/platform/src/runtime-state.ts — Sidecar 运行态文件单源 6 态诊断与 Fail-Closed 读取

import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  isPluginProfile,
} from '@ovsr/protocol';
import type { SidecarRuntimeInfo } from './ipc-types.ts';

export interface RuntimeStateFsLike {
  readFileSync(filePath: string, encoding: 'utf8'): string;
}

export type RuntimeStateInspection =
  | { readonly status: 'absent' }
  | {
      readonly status: 'unreadable';
      readonly errorCode: 'EPERM' | 'EACCES';
      readonly message: string;
    }
  | {
      readonly status: 'io_error';
      readonly errorCode: string | null;
      readonly message: string;
    }
  | { readonly status: 'corrupt'; readonly message: string }
  | {
      readonly status: 'incompatible';
      readonly expected: number;
      readonly actual: number;
      readonly message: string;
    }
  | { readonly status: 'present'; readonly runtime: SidecarRuntimeInfo };

function extractErrnoCode(err: unknown): string | null {
  if (!err || typeof err !== 'object' || !('code' in err)) return null;
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

/**
 * 直接读取并结构校验磁盘上的 Sidecar 运行态文件，按 6 态精确分流：
 * - 取消前置 existsSync 探测，杜绝吞掉 EPERM/EACCES/ENOTDIR 等磁盘异常或引入 TOCTOU 竞态。
 */
export function inspectRuntimeState(
  runtimeStatePath: string,
  fsLike: RuntimeStateFsLike = fs,
): RuntimeStateInspection {
  let rawText: string;
  try {
    rawText = fsLike.readFileSync(runtimeStatePath, 'utf8');
  } catch (err) {
    const errorCode = extractErrnoCode(err);
    const detail = err instanceof Error ? err.message : String(err);
    if (errorCode === 'ENOENT') {
      return { status: 'absent' };
    }
    if (errorCode === 'EPERM' || errorCode === 'EACCES') {
      return {
        status: 'unreadable',
        errorCode,
        message: `无法读取 Sidecar 运行态文件（${errorCode}）：${detail}`,
      };
    }
    return {
      status: 'io_error',
      errorCode,
      message: `读取 Sidecar 运行态文件失败（${errorCode ?? 'UNKNOWN'}）：${detail}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      status: 'corrupt',
      message: 'Sidecar 运行态文件 JSON 解析失败。',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      status: 'corrupt',
      message: 'Sidecar 运行态文件格式非法。',
    };
  }

  const raw = parsed as Record<string, unknown>;
  const ipcMajor = raw['ipcMajor'];
  if (typeof ipcMajor !== 'number' || !Number.isFinite(ipcMajor)) {
    return {
      status: 'corrupt',
      message: 'Sidecar 运行态文件缺少合法数字 ipcMajor。',
    };
  }

  if (ipcMajor !== IPC_MAJOR) {
    return {
      status: 'incompatible',
      expected: IPC_MAJOR,
      actual: ipcMajor,
      message: `不兼容的 Sidecar ipcMajor：期望 ${IPC_MAJOR}，实际 ${ipcMajor}。`,
    };
  }

  if (
    typeof raw['host'] !== 'string' ||
    typeof raw['port'] !== 'number' ||
    !Number.isInteger(raw['port']) ||
    raw['port'] <= 0 ||
    raw['port'] > 65535 ||
    typeof raw['pid'] !== 'number' ||
    typeof raw['instanceId'] !== 'string' ||
    raw['instanceId'].length === 0 ||
    !isPluginProfile(raw['profile']) ||
    typeof raw['version'] !== 'string' ||
    typeof raw['startedAt'] !== 'string'
  ) {
    return {
      status: 'corrupt',
      message: 'Sidecar 运行态文件缺少必需字段。',
    };
  }

  return {
    status: 'present',
    runtime: {
      host: raw['host'],
      port: raw['port'],
      pid: raw['pid'],
      instanceId: raw['instanceId'],
      ipcMajor,
      profile: raw['profile'],
      version: raw['version'],
      startedAt: raw['startedAt'],
    },
  };
}

/** 读取并结构校验磁盘上的 Sidecar 运行态文件；仅 ENOENT 返回 null，其余异常一律 Fail-Closed。 */
export function readRuntimeState(
  runtimeStatePath: string,
  fsLike?: RuntimeStateFsLike,
): SidecarRuntimeInfo | null {
  const res = inspectRuntimeState(runtimeStatePath, fsLike);
  switch (res.status) {
    case 'absent':
      return null;
    case 'unreadable':
    case 'io_error':
      throw new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, res.message, {
        details: { errorCode: res.errorCode },
      });
    case 'corrupt':
      throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, res.message);
    case 'incompatible':
      throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, res.message, {
        details: { expected: res.expected, actual: res.actual },
      });
    case 'present':
      return res.runtime;
  }
}
