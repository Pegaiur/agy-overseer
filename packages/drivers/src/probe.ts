// packages/drivers/src/probe.ts — 驱动层 ACP/Stdio 握手探活占位（供外部注入到 @ovsr/platform/doctor）

import type { DoctorProbe } from '@ovsr/platform/doctor';
import { createDefaultDriverRegistry, type DriverId, type DriverRegistry } from './registry.ts';

export interface DriverProbeResult {
  readonly driverId: DriverId;
  readonly status: 'ok' | 'unavailable' | 'not_implemented';
  readonly detail: string;
}

export async function probeDriver(
  driverId: DriverId,
  registry: DriverRegistry = createDefaultDriverRegistry(),
): Promise<DriverProbeResult> {
  if (!registry.has(driverId)) {
    return {
      driverId,
      status: 'unavailable',
      detail: `驱动 ${driverId} 未在注册表中声明。`,
    };
  }
  const descriptor = registry.get(driverId);
  if (!descriptor.implemented) {
    return {
      driverId,
      status: 'not_implemented',
      detail: `驱动 ${driverId}（${descriptor.transport}）握手探活将在 Wave 2/4 落地，当前不伪造健康状态。`,
    };
  }
  return {
    driverId,
    status: 'ok',
    detail: `驱动 ${driverId} 就绪。`,
  };
}

export function createDriverDoctorProbe(
  driverId: DriverId,
  registry: DriverRegistry = createDefaultDriverRegistry(),
): DoctorProbe {
  return {
    name: `driver:${driverId}`,
    async run() {
      const result = await probeDriver(driverId, registry);
      return {
        name: `driver:${driverId}`,
        status:
          result.status === 'ok'
            ? 'ok'
            : result.status === 'not_implemented'
              ? 'skipped'
              : 'warn',
        detail: result.detail,
      };
    },
  };
}
