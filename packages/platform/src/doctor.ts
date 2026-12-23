// packages/platform/src/doctor.ts — 纯环境/配置/IPC 只读诊断占位（严禁反向依赖 @ovsr/drivers）

import fs from 'node:fs';
import { ContractError, ERROR_CODES, IPC_MAJOR, OVERSEER_VERSION } from '@ovsr/protocol';
import { IpcClient, readRuntimeState } from './ipc.ts';
import type { RuntimeLayout } from './layout.ts';

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface DoctorCheckItem {
  readonly name: string;
  readonly status: DoctorCheckStatus;
  readonly detail: string;
}

export interface DoctorProbe {
  readonly name: string;
  run(): Promise<DoctorCheckItem>;
}

export interface DoctorOptions {
  readonly layout: RuntimeLayout;
  readonly probes?: readonly DoctorProbe[];
  readonly nodeVersion?: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly version: string;
  readonly ipcMajor: number;
  readonly profile: RuntimeLayout['profile'];
  readonly nodeVersion: string;
  readonly checks: readonly DoctorCheckItem[];
}

function parseNodeVersion(versionText: string): readonly [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(versionText.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean {
  if (actual[0] !== min[0]) return actual[0] > min[0];
  if (actual[1] !== min[1]) return actual[1] > min[1];
  return actual[2] >= min[2];
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const checks: DoctorCheckItem[] = [];

  const parsedNode = parseNodeVersion(nodeVersion);
  if (!parsedNode || !isVersionAtLeast(parsedNode, [22, 13, 0])) {
    checks.push({
      name: 'node-runtime',
      status: 'fail',
      detail: `当前 Node.js ${nodeVersion} 低于终端用户最低运行基线 >=22.13.0。`,
    });
  } else if (!isVersionAtLeast(parsedNode, [22, 18, 0])) {
    checks.push({
      name: 'node-runtime',
      status: 'warn',
      detail: `当前 Node.js ${nodeVersion} 满足运行基线 >=22.13.0，但低于开发直跑 .ts 基线 >=22.18.0。`,
    });
  } else {
    checks.push({
      name: 'node-runtime',
      status: 'ok',
      detail: `Node.js ${nodeVersion} 满足开发与运行基线。`,
    });
  }

  checks.push({
    name: 'plugin-data-dir',
    status: fs.existsSync(options.layout.pluginDataDir) ? 'ok' : 'warn',
    detail: fs.existsSync(options.layout.pluginDataDir)
      ? `PLUGIN_DATA 已就绪：${options.layout.pluginDataDir}`
      : `PLUGIN_DATA 尚未初始化（首次启动时按需创建）：${options.layout.pluginDataDir}`,
  });

  try {
    const state = readRuntimeState(options.layout.runtimeStatePath);
    if (!state) {
      checks.push({
        name: 'sidecar-ipc',
        status: 'skipped',
        detail: '当前未发现活跃 Sidecar 运行态文件。',
      });
    } else {
      const client = new IpcClient({
        host: state.host,
        port: state.port,
        expectedInstanceId: state.instanceId,
        expectedProfile: options.layout.profile,
        timeoutMs: 1500,
      });
      const health = await client.health();
      checks.push({
        name: 'sidecar-ipc',
        status: 'ok',
        detail: `Sidecar 健康在线（pid=${health.pid}, instanceId=${health.instanceId}, ipcMajor=${health.ipcMajor}）。`,
      });
    }
  } catch (err) {
    const isFailClosed =
      err instanceof ContractError &&
      (err.code === ERROR_CODES.SIDECAR_PROTOCOL || err.code === ERROR_CODES.INSTANCE_MISMATCH);
    checks.push({
      name: 'sidecar-ipc',
      status: isFailClosed ? 'fail' : 'warn',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  for (const probe of options.probes ?? []) {
    checks.push(await probe.run());
  }

  return {
    ok: checks.every((item) => item.status !== 'fail'),
    version: OVERSEER_VERSION,
    ipcMajor: IPC_MAJOR,
    profile: options.layout.profile,
    nodeVersion,
    checks,
  };
}
