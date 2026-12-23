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
