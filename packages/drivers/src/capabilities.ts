// packages/drivers/src/capabilities.ts — 三平级驱动静态能力基线表（无环叶模块）

import {
  CANONICAL_DRIVER_IDS,
  type CanonicalDriverId,
  type DriverStaticCapabilities,
} from '@ovsr/protocol';

export const DRIVER_IDS = CANONICAL_DRIVER_IDS;

export type DriverId = CanonicalDriverId;

/** 三平级驱动静态能力基线表（严禁跨驱动静默降档替换）。 */
export const STATIC_DRIVER_CAPABILITIES: Readonly<Record<DriverId, DriverStaticCapabilities>> =
  Object.freeze({
    'agy-acp': Object.freeze({
      adapter: 'agy-acp',
      role: 'acp',
      stop: 'process',
      inlinePeer: true,
      resumeSession: true,
      supportsImages: true,
      supportsWorktree: true,
      memoryIsolation: 'none',
      defaultMemoryScope: null,
    }),
    'codex-gpt': Object.freeze({
      adapter: 'codex-gpt',
      role: 'gpt',
      stop: 'external',
      inlinePeer: false,
      resumeSession: true,
      supportsImages: false,
      supportsWorktree: true,
      memoryIsolation: 'none',
      defaultMemoryScope: null,
    }),
    'hermes-acp': Object.freeze({
      adapter: 'hermes-acp',
      role: 'hermes',
      stop: 'protocol',
      inlinePeer: true,
      resumeSession: true,
      supportsImages: false,
      supportsWorktree: true,
      memoryIsolation: 'session_rules',
      defaultMemoryScope: 'case',
    }),
  });
