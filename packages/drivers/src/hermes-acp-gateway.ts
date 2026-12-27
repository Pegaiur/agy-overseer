// packages/drivers/src/hermes-acp-gateway.ts — Hermes ACP Gateway 三态证据分类与合并（零环叶模块）

import {
  isHermesGatewayState,
  type HermesGatewayState,
} from '@ovsr/protocol';

export type HermesGatewayEvidenceSource = 'capabilities' | 'session' | 'update' | 'config';

const HERMES_GATEWAY_STATE_RANK: Readonly<Record<HermesGatewayState, number>> = {
  capabilityDeclared: 1,
  activityUnknown: 2,
  confirmedActive: 3,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 合并 Hermes 三态 Gateway 证据（强证据不可被弱证据降级：confirmedActive > activityUnknown > capabilityDeclared > null）。 */
export function mergeHermesGatewayState(
  current: HermesGatewayState | null,
  next: HermesGatewayState | null,
): HermesGatewayState | null {
  if (!next) return current;
  if (!current) return next;
  return HERMES_GATEWAY_STATE_RANK[next] > HERMES_GATEWAY_STATE_RANK[current] ? next : current;
}

function classifyGatewayFieldValue(
  val: unknown,
  fieldKind: 'background' | 'gateway',
  source: HermesGatewayEvidenceSource,
): HermesGatewayState | null {
  if (val === false || val === null || val === undefined) return null;
  if (val === true) {
    if (fieldKind === 'background') {
      return source === 'capabilities' ? 'capabilityDeclared' : 'confirmedActive';
    }
    return source === 'config' ? 'confirmedActive' : 'capabilityDeclared';
  }
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (
      lower.length === 0 ||
      lower === 'false' ||
      lower === 'none' ||
      lower === 'inactive' ||
      lower === 'idle' ||
      lower === 'disabled' ||
      lower === 'off' ||
      lower === 'stopped'
    ) {
      return null;
    }
    if (
      lower === 'active' ||
      lower === 'running' ||
      lower === 'busy' ||
      lower === 'confirmedactive' ||
      lower === 'confirmed_active'
    ) {
      return 'confirmedActive';
    }
    if (
      lower === 'unknown' ||
      lower === 'activityunknown' ||
      lower === 'activity_unknown' ||
      lower === 'unverified' ||
      lower === 'indeterminate'
    ) {
      return 'activityUnknown';
    }
    if (
      lower === 'declared' ||
      lower === 'supported' ||
      lower === 'available' ||
      lower === 'enabled' ||
      lower === 'capabilitydeclared' ||
      lower === 'capability_declared'
    ) {
      return 'capabilityDeclared';
    }
    if (source === 'capabilities') return 'capabilityDeclared';
    return 'activityUnknown';
  }
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    if (obj['enabled'] === false || obj['active'] === false || obj['running'] === false) {
      return null;
    }
    if (isHermesGatewayState(obj['gatewayState'])) {
      return obj['gatewayState'];
    }
    const statusStr = nonEmpty(obj['status'])?.toLowerCase() ?? nonEmpty(obj['state'])?.toLowerCase();
    const activityStr = nonEmpty(obj['activity'])?.toLowerCase();
    if (
      statusStr === 'none' ||
      statusStr === 'false' ||
      statusStr === 'idle' ||
      statusStr === 'inactive' ||
      statusStr === 'disabled' ||
      statusStr === 'off' ||
      statusStr === 'stopped' ||
      activityStr === 'none' ||
      activityStr === 'false' ||
      activityStr === 'idle' ||
      activityStr === 'inactive' ||
      activityStr === 'stopped'
    ) {
      return null;
    }
    if (
      obj['active'] === true ||
      obj['running'] === true ||
      obj['backgroundActive'] === true ||
      statusStr === 'active' ||
      statusStr === 'running' ||
      statusStr === 'busy' ||
      activityStr === 'active' ||
      activityStr === 'running'
    ) {
      return 'confirmedActive';
    }
    if (
      obj['active'] === 'unknown' ||
      statusStr === 'unknown' ||
      statusStr === 'unverified' ||
      activityStr === 'unknown'
    ) {
      return 'activityUnknown';
    }
    if (
      obj['supported'] === true ||
      obj['available'] === true ||
      statusStr === 'declared' ||
      statusStr === 'supported' ||
      statusStr === 'available' ||
      statusStr === 'enabled'
    ) {
      return 'capabilityDeclared';
    }
    if (Object.keys(obj).length === 0) return null;
    return source === 'capabilities' ? 'capabilityDeclared' : 'activityUnknown';
  }
  return null;
}

/**
 * 分类 initialize 能力、session 响应或 session/update 中的 Hermes Gateway 三态证据：
 * - `capabilityDeclared`：仅能力宣告（如 agentCapabilities.gateway: true），不触发留锁；
 * - `confirmedActive`：明确后台/外部网关活动证据（如 backgroundActive: true），触发留锁/阻断；
 * - `activityUnknown`：存在网关但活跃状态不明，记录供观测、不触发无据留锁。
 */
export function classifyHermesGatewayEvidence(
  payload: unknown,
  source: HermesGatewayEvidenceSource = 'session',
): HermesGatewayState | null {
  const rec = asRecord(payload);
  if (!rec) return null;

  let state: HermesGatewayState | null = null;
  if (isHermesGatewayState(rec['gatewayState'])) {
    state = mergeHermesGatewayState(state, rec['gatewayState']);
  }

  for (const bgKey of ['backgroundActive', 'background'] as const) {
    if (Object.prototype.hasOwnProperty.call(rec, bgKey)) {
      state = mergeHermesGatewayState(
        state,
        classifyGatewayFieldValue(rec[bgKey], 'background', source),
      );
    }
  }
  for (const gwKey of ['externalGateway', 'gateway'] as const) {
    if (Object.prototype.hasOwnProperty.call(rec, gwKey)) {
      state = mergeHermesGatewayState(
        state,
        classifyGatewayFieldValue(rec[gwKey], 'gateway', source),
      );
    }
  }

  for (const capKey of ['agentCapabilities', 'capabilities'] as const) {
    const nested = asRecord(rec[capKey]);
    if (nested) {
      state = mergeHermesGatewayState(
        state,
        classifyHermesGatewayEvidence(nested, 'capabilities'),
      );
    }
  }
  for (const nestedKey of ['session', 'meta', '_meta'] as const) {
    const nested = asRecord(rec[nestedKey]);
    if (nested) {
      state = mergeHermesGatewayState(state, classifyHermesGatewayEvidence(nested, source));
    }
  }
  return state;
}

/** 兼容入口：仅当存在已确认活跃后台/网关证据（confirmedActive）时返回 true。 */
export function detectHermesGatewayEvidence(payload: unknown): boolean {
  return classifyHermesGatewayEvidence(payload) === 'confirmedActive';
}
