// packages/drivers/src/types.ts — 驱动适配器与运行句柄契约

import type {
  DriverCapabilitiesPort,
  DriverPort,
  DriverProbeResult,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  DriverStartHooksPort,
  DriverStaticCapabilities,
  DriverStopCapability,
  PartialDriverCapabilities,
} from '@ovsr/protocol';

export type {
  DriverCapabilitiesPort as DriverCapabilities,
  DriverProbeResult,
  DriverRunOutcomePort as DriverRunOutcome,
  DriverStartContextPort as DriverStartContext,
  DriverStartHooksPort as DriverStartHooks,
  DriverStaticCapabilities,
  DriverStopCapability,
  PartialDriverCapabilities,
};

export interface DriverRunHandle extends DriverRunHandlePort {}

export interface DriverAdapterProbeOptions {
  readonly timeoutMs?: number;
}

export interface DriverAdapter extends DriverPort {
  readonly id: string;
  readonly label: string;
  readonly transport: 'acp' | 'stdio' | 'fake';
  readonly implemented: boolean;
  readonly capabilities: DriverCapabilitiesPort & PartialDriverCapabilities;
  probe?(
    options?: DriverAdapterProbeOptions,
  ): Promise<Partial<DriverProbeResult> & { readonly available: boolean }> | (Partial<DriverProbeResult> & { readonly available: boolean });
  start(context: DriverStartContextPort): Promise<DriverRunHandle>;
  dispose?(): Promise<void> | void;
}
