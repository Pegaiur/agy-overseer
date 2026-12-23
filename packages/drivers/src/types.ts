// packages/drivers/src/types.ts — 驱动适配器与运行句柄契约（支持 single 垂直闭环与后续三驱动）

import type {
  DriverCapabilitiesPort,
  DriverPort,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  DriverStartHooksPort,
  DriverStopCapability,
} from '@ovsr/protocol';

export type {
  DriverCapabilitiesPort as DriverCapabilities,
  DriverRunOutcomePort as DriverRunOutcome,
  DriverStartContextPort as DriverStartContext,
  DriverStartHooksPort as DriverStartHooks,
  DriverStopCapability,
};

export interface DriverRunHandle extends DriverRunHandlePort {}

export interface DriverAdapter extends DriverPort {
  readonly id: string;
  readonly label: string;
  readonly transport: 'acp' | 'stdio' | 'fake';
  readonly implemented: boolean;
  readonly capabilities: DriverCapabilitiesPort;
  start(context: DriverStartContextPort): Promise<DriverRunHandle>;
  dispose?(): Promise<void> | void;
}
