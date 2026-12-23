// packages/protocol/src/index.ts — @ovsr/protocol 主入口（零 node:*、零 DOM）

export {
  PLUGIN_IDENTITY,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginIdentity,
  type PluginProfile,
} from './identity.ts';

export { IPC_MAJOR, OVERSEER_VERSION } from './version.ts';

export {
  ContractError,
  ERROR_CODES,
  isContractError,
  type ContractErrorOptions,
  type ErrorCode,
} from './errors.ts';

export {
  isEphemeralRun,
  type BoardExitClass,
  type BoardRunStatus,
  type BoardRunSummary,
  type BoardSnapshot,
  type EphemeralRunLike,
  type EphemeralTriState,
} from './ui.ts';
