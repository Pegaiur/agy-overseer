// packages/sidecar/src/index.ts — @ovsr/sidecar 主入口（纯库重导，零自启）

export {
  runSidecarCli,
  startSidecar,
  type SidecarServerHandle,
  type StartSidecarOptions,
} from './entry.ts';
