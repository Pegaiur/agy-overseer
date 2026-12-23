// packages/protocol/src/ui.ts — 浏览器安全只读白名单（零 node:*、零 DOM、零主持工具名）

import {
  PLUGIN_IDENTITY,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginIdentity,
  type PluginProfile,
} from './identity.ts';
import { OVERSEER_VERSION } from './version.ts';

export { PLUGIN_IDENTITY, OVERSEER_VERSION, isPluginProfile, resolvePluginIdentity };
export type { PluginIdentity, PluginProfile };

export type EphemeralTriState = 'ephemeral' | 'persistent' | 'unspecified';

export interface EphemeralRunLike {
  readonly ephemeral?: boolean | null;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly binding?: {
    readonly ephemeral?: boolean | null;
    readonly sessionMode?: string | null;
  } | null;
  readonly input?: {
    readonly ephemeral?: boolean | null;
  } | null;
}

/**
 * 纯函数判定某次运行是否属于临时隔离运行（ephemeral）：
 * 优先认 binding.ephemeral === false 为持久，
 * 其后依次检查 binding.ephemeral === true、binding.sessionMode === 'ephemeral'、
 * input.ephemeral === true、显式 ephemeralTriState、顶层 ephemeral === true。
 */
export function isEphemeralRun(run: EphemeralRunLike | null | undefined): boolean {
  if (!run) return false;
  if (run.binding && typeof run.binding === 'object') {
    if (run.binding.ephemeral === false) return false;
    if (run.binding.ephemeral === true) return true;
    if (run.binding.sessionMode === 'ephemeral') return true;
  }
  if (run.input && typeof run.input === 'object') {
    if (run.input.ephemeral === true) return true;
  }
  if (run.ephemeralTriState === 'ephemeral') return true;
  if (run.ephemeralTriState === 'persistent') return false;
  return run.ephemeral === true;
}

export type BoardExitClass = 'completed' | 'stopped' | 'failed' | 'unknown';

export type BoardRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'unknown';

export interface BoardRunSummary {
  readonly runId: string;
  readonly workerId: string;
  readonly status: BoardRunStatus;
  readonly exitClass?: BoardExitClass;
  readonly ephemeral?: boolean | null;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly summary?: string;
}

export interface BoardSnapshot {
  readonly profile: PluginProfile;
  readonly version: string;
  readonly caseId?: string;
  readonly title: string;
  readonly runs: readonly BoardRunSummary[];
  readonly unresolvedRunIds: readonly string[];
  readonly generatedAt: string;
}
