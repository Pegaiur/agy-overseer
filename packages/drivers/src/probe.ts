// packages/drivers/src/probe.ts — 驱动层探测入口（支持三平级驱动离线注入 env/PATH/执行器并外挂至 @ovsr/platform/doctor）

import type { DriverProbeResult } from '@ovsr/protocol';
import type { HermesProbeExecutor } from '@ovsr/platform';
import type { DoctorProbe } from '@ovsr/platform/doctor';
import type { CodexProbeExecutor } from './codex-gpt.ts';
import {
  DriverRegistry,
  createDefaultDriverRegistry,
  type DriverId,
} from './registry.ts';

export type { DriverProbeResult };

export interface ProbeDriverOptions {
  readonly registry?: DriverRegistry;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly baseTempDir?: string;
  readonly homeDir?: string;
  readonly commonPaths?: readonly string[];
  readonly hermesHome?: string;
  readonly resolveExe?: (cmd: string) => string | null;
  readonly execCodexProbe?: CodexProbeExecutor;
  readonly execHermesProbe?: HermesProbeExecutor;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
}

function buildProbeRegistry(
  registryOrOptions?: DriverRegistry | ProbeDriverOptions,
): { readonly registry: DriverRegistry; readonly bypassCache?: boolean } {
  if (registryOrOptions === undefined) {
    return { registry: createDefaultDriverRegistry({ includeAdapters: true }) };
  }
  if (registryOrOptions instanceof DriverRegistry) {
    return { registry: registryOrOptions };
  }
  if (registryOrOptions.registry) {
    return {
      registry: registryOrOptions.registry,
      bypassCache: registryOrOptions.bypassCache,
    };
  }
  const resolveExe = registryOrOptions.resolveExe;
  const registry = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: registryOrOptions.baseTempDir,
    baseEnv: registryOrOptions.env,
    platform: registryOrOptions.platform,
    agy: resolveExe ? { resolveExe } : undefined,
    codex: {
      ...(resolveExe ? { resolveExe } : {}),
      homeDir: registryOrOptions.homeDir,
      commonPaths: registryOrOptions.commonPaths,
      probeTimeoutMs: registryOrOptions.timeoutMs,
      execProbe: registryOrOptions.execCodexProbe,
    },
    hermes: {
      hermesHome: registryOrOptions.hermesHome,
      homeDir: registryOrOptions.homeDir,
      commonPaths: registryOrOptions.commonPaths,
      probeTimeoutMs: registryOrOptions.timeoutMs,
      execProbe: registryOrOptions.execHermesProbe,
      ...(resolveExe ? { resolveExe: () => resolveExe('hermes') } : {}),
    },
  });
  return { registry, bypassCache: registryOrOptions.bypassCache };
}

export async function probeDriver(
  driverId: DriverId,
  registryOrOptions?: DriverRegistry | ProbeDriverOptions,
): Promise<DriverProbeResult> {
  const { registry, bypassCache } = buildProbeRegistry(registryOrOptions);
  return await registry.probe(driverId, { bypassCache });
}

export function createDriverDoctorProbe(
  driverId: DriverId,
  registryOrOptions?: DriverRegistry | ProbeDriverOptions,
): DoctorProbe {
  return {
    name: `driver:${driverId}`,
    async run() {
      const result = await probeDriver(driverId, registryOrOptions);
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
