// packages/platform/src/doctor.ts — 纯环境/配置/IPC 只读诊断占位（严禁反向依赖 @ovsr/drivers）

import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  parseWorkersConfig,
} from '@ovsr/protocol';
import { IpcClient, inspectRuntimeState } from './ipc.ts';
import type { RuntimeLayout } from './layout.ts';

const MAX_WORKERS_CONFIG_BYTES = 1024 * 1024;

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
  /** 可选：只读校验指定 workers.json 路径（绝不写回磁盘）。 */
  readonly workersConfigPath?: string;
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

  const inspection = inspectRuntimeState(options.layout.runtimeStatePath);
  if (inspection.status === 'absent') {
    checks.push({
      name: 'sidecar-ipc',
      status: 'skipped',
      detail: '当前未发现活跃 Sidecar 运行态文件。',
    });
  } else if (
    inspection.status === 'unreadable' ||
    inspection.status === 'io_error' ||
    inspection.status === 'corrupt' ||
    inspection.status === 'incompatible'
  ) {
    checks.push({
      name: 'sidecar-ipc',
      status: 'fail',
      detail: inspection.message,
    });
  } else if (inspection.runtime.profile !== options.layout.profile) {
    checks.push({
      name: 'sidecar-ipc',
      status: 'fail',
      detail: `运行态文件属于 ${inspection.runtime.profile} 通道，与当前诊断通道 ${options.layout.profile} 不匹配，已拒绝跨通道探测。`,
    });
  } else {
    const state = inspection.runtime;
    try {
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
  }

  if (typeof options.workersConfigPath === 'string' && options.workersConfigPath.trim().length > 0) {
    const cfgPath = options.workersConfigPath.trim();
    try {
      if (!fs.existsSync(cfgPath)) {
        checks.push({
          name: 'workers-config',
          status: 'ok',
          detail: `未配置自定义 workers.json（使用内置四槽默认配置）：${cfgPath}`,
        });
      } else {
        const st = fs.lstatSync(cfgPath);
        if (!st.isFile()) {
          checks.push({
            name: 'workers-config',
            status: 'warn',
            detail: `workers.json 不是普通文件，已回退内置默认：${cfgPath}`,
          });
        } else if (st.size > MAX_WORKERS_CONFIG_BYTES) {
          checks.push({
            name: 'workers-config',
            status: 'warn',
            detail: `workers.json 体积 ${st.size} B 超过 1 MiB 上限，已回退内置默认。`,
          });
        } else {
          const parsedJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
          const snapshot = parseWorkersConfig(parsedJson);
          if (snapshot.workerWarnings.length > 0) {
            checks.push({
              name: 'workers-config',
              status: 'warn',
              detail: `workers.json（rev=${snapshot.revision}${snapshot.normalizedFromV1 ? ', v1->v2 内存归一化' : ''}）存在告警：${snapshot.workerWarnings.join(', ')}`,
            });
          } else {
            checks.push({
              name: 'workers-config',
              status: 'ok',
              detail: `workers.json 校验通过（schemaVersion=2, rev=${snapshot.revision}${snapshot.normalizedFromV1 ? ', v1->v2 内存归一化' : ''}, presets=${snapshot.presets.length}）。`,
            });
          }
        }
      }
    } catch (err) {
      checks.push({
        name: 'workers-config',
        status: 'warn',
        detail: `workers.json 读取或解析失败（已回退内置默认）：${err instanceof Error ? err.message : String(err)}`,
      });
    }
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
