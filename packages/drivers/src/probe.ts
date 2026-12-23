// packages/drivers/src/probe.ts — 驱动层探测入口（供外部注入到 @ovsr/platform/doctor）

import type { DriverProbeResult } from '@ovsr/protocol';
import type { DoctorProbe } from '@ovsr/platform/doctor';
import { createDefaultDriverRegistry, type DriverId, type DriverRegistry } from './registry.ts';

export type { DriverProbeResult };

export async function probeDriver(
  driverId: DriverId,
  registry: DriverRegistry = createDefaultDriverRegistry(),
): Promise<DriverProbeResult> {
  return await registry.probe(driverId);
}

export function createDriverDoctorProbe(
  driverId: DriverId,
  registry: DriverRegistry = createDefaultDriverRegistry(),
): DoctorProbe {
  return {
    name: `driver:${driverId}`,
    async run() {
      const result = await probeDriver(driverId, registry);
      if (result.available) {
        return {
          name: `driver:${driverId}`,
          status: 'ok',
          detail: result.exe
            ? `驱动 ${driverId} 就绪（${result.exe}）。`
            : `驱动 ${driverId} 就绪。`,
        };
      }
      if (result.reason === 'not_implemented') {
        return {
          name: `driver:${driverId}`,
          status: 'skipped',
          detail: `驱动 ${driverId} 尚未接入此注册表，不伪造健康状态。`,
        };
      }
      return {
        name: `driver:${driverId}`,
        status: 'warn',
        detail: `驱动 ${driverId} 不可用：${result.reason ?? 'unknown'}`,
      };
    },
  };
}
