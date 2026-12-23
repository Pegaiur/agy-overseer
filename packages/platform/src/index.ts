// packages/platform/src/index.ts — @ovsr/platform 主入口（仅依赖 @ovsr/protocol + node:*）

export {
  assertIsolatedNextDataDir,
  createRuntimeLayout,
  parseProfileFlag,
  realpathSafe,
  type RuntimeLayout,
  type RuntimeLayoutOptions,
  type RuntimeMode,
} from './layout.ts';

export {
  INSTANCE_ID_HEADER,
  IpcClient,
  PROFILE_HEADER,
  readRuntimeState,
  type IpcClientOptions,
  type IpcRequestOptions,
  type IpcResponse,
  type SidecarHealthPayload,
  type SidecarRuntimeInfo,
} from './ipc.ts';

export {
  runDoctor,
  type DoctorCheckItem,
  type DoctorCheckStatus,
  type DoctorOptions,
  type DoctorProbe,
  type DoctorReport,
} from './doctor.ts';
