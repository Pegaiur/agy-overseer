// packages/drivers/src/index.ts — @ovsr/drivers 主入口

export {
  DRIVER_IDS,
  DriverRegistry,
  createDefaultDriverRegistry,
  type DriverDescriptor,
  type DriverId,
} from './registry.ts';

export {
  createDriverDoctorProbe,
  probeDriver,
  type DriverProbeResult,
} from './probe.ts';

export {
  FakeDriver,
  FakeRunController,
  createFakeDriver,
  type FakeDriverOptions,
  type FakeRunScript,
} from './fake-driver.ts';

export type {
  DriverAdapter,
  DriverCapabilities,
  DriverRunHandle,
  DriverRunOutcome,
  DriverStartContext,
  DriverStartHooks,
  DriverStopCapability,
} from './types.ts';
