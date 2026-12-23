// packages/protocol/src/identity.ts — 插件单一身份配置源（next / release 双 profile 物理隔离）

export type PluginProfile = 'next' | 'release';

export interface PluginIdentity {
  readonly profile: PluginProfile;
  readonly pluginName: string;
  readonly displayName: string;
  readonly mcpServerName: string;
  readonly boardResourceUri: string;
  readonly worktreeDirName: string;
}

export const PLUGIN_IDENTITY: Readonly<Record<PluginProfile, PluginIdentity>> = Object.freeze({
  next: Object.freeze({
    profile: 'next',
    pluginName: 'agy-overseer-next',
    displayName: 'AGY Overseer (Next)',
    mcpServerName: 'overseer-next',
    boardResourceUri: 'ui://agy-overseer-next/board.html',
    worktreeDirName: 'agy-overseer-next-worktrees',
  }),
  release: Object.freeze({
    profile: 'release',
    pluginName: 'agy-overseer',
    displayName: 'AGY Overseer',
    mcpServerName: 'overseer',
    boardResourceUri: 'ui://agy-overseer/board.html',
    worktreeDirName: 'agy-overseer-worktrees',
  }),
});

export function isPluginProfile(value: unknown): value is PluginProfile {
  return value === 'next' || value === 'release';
}

export function resolvePluginIdentity(profile: PluginProfile = 'next'): PluginIdentity {
  return PLUGIN_IDENTITY[profile];
}
