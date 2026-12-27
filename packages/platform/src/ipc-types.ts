// packages/platform/src/ipc-types.ts — Sidecar HTTP IPC 客户端纯类型声明（零运行时代码）

import type { PluginProfile, SidecarUnresolvedSettlementFault } from '@ovsr/protocol';

export type IpcDeliveryDisposition =
  | 'delivered'
  | 'not_delivered_offline'
  | 'not_delivered_stale'
  | 'uncertain';

export type IpcReconnectReason = 'not_delivered_offline' | 'not_delivered_stale';

export interface IpcReconnectTarget {
  readonly host?: string;
  readonly port: number;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
}

export type IpcReconnectHandler = (
  reason: IpcReconnectReason,
) => Promise<IpcReconnectTarget | null>;

export interface SidecarRuntimeInfo {
  readonly host: string;
  readonly port: number;
  readonly pid: number;
  readonly instanceId: string;
  readonly ipcMajor: number;
  readonly profile: PluginProfile;
  readonly version: string;
  readonly startedAt: string;
}

export interface SidecarDiagnosticEntry {
  readonly source: string;
  readonly reason: string;
  readonly count: number;
  readonly lastAt: string;
}

export interface SidecarHealthPayload {
  readonly ok: boolean;
  readonly ready?: boolean;
  readonly draining?: boolean;
  readonly activeRuns?: number;
  readonly activeCases?: number;
  readonly waitingCases?: number;
  readonly features?: readonly string[];
  readonly diagnostics?: readonly SidecarDiagnosticEntry[];
  readonly degraded?: boolean;
  readonly unresolvedSettlementFaults?: readonly SidecarUnresolvedSettlementFault[];
  readonly instanceId: string;
  readonly ipcMajor: number;
  readonly profile: PluginProfile;
  readonly version: string;
  readonly pid: number;
  readonly port?: number;
  readonly startedAt: string;
}

export interface IpcClientOptions {
  readonly host?: string;
  readonly port: number;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly reconnect?: IpcReconnectHandler;
}

export interface IpcRequestOptions {
  readonly method?: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly isWrite?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly reconnect?: IpcReconnectHandler;
}

export interface IpcReloadOptions {
  readonly ifInstanceId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface IpcReloadResult {
  readonly ok: boolean;
  readonly attempted: boolean;
  readonly aborted?: boolean;
  readonly reloadState: 'accepted' | 'not_attempted' | 'rejected' | 'unknown';
  readonly statusCode?: number;
  readonly body?: unknown;
  readonly message: string;
}

export interface IpcResponse<T = unknown> {
  readonly statusCode: number;
  readonly body: T;
}
