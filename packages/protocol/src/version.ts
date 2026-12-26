// packages/protocol/src/version.ts — 协议与插件版本常量单一权威源

export const OVERSEER_VERSION = '5.3.0' as const;

/** 本地 Sidecar IPC 协议主版本号；遇 ipcMajor !== 4 一律 Fail-Closed。 */
export const IPC_MAJOR = 4 as const;
