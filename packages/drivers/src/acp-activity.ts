// packages/drivers/src/acp-activity.ts — ACP 运行期非工具流式活性提取、工具写类分类、复位判定与通知分发

import {
  DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
  InteractionBreaker,
  mergeRunLiveness,
  type DriverStartHooksPort,
  type InteractionSummary,
  type RunLiveness,
} from '@ovsr/protocol';
import {
  MAX_TOOL_EVENTS,
  upsertToolEvent,
  type AcpToolEvent,
} from './acp-lifecycle-helpers.ts';
import type { JsonRpcNotificationMessage } from './json-rpc-transport.ts';
import {
  extractAcpAgentMessageText,
  upsertToolCallMeta,
  type AcpPermissionDenialTracker,
  type AcpToolCallMeta,
} from './acp-permission.ts';

const USAGE_PROGRESS_KEYS = [
  'used',
  'inputTokens',
  'cachedReadTokens',
  'cachedWriteTokens',
  'outputTokens',
  'thoughtTokens',
  'totalTokens',
] as const;

type UsageProgressKey = (typeof USAGE_PROGRESS_KEYS)[number];

const USAGE_KEY_ALIASES: Readonly<Record<UsageProgressKey, readonly string[]>> = {
  used: ['used'],
  inputTokens: ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'],
  cachedReadTokens: [
    'cachedReadTokens',
    'cached_read_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
  ],
  cachedWriteTokens: [
    'cachedWriteTokens',
    'cached_write_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
  ],
  outputTokens: ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'],
  thoughtTokens: ['thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens'],
  totalTokens: ['totalTokens', 'total_tokens'],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

/** 创建带共享 InteractionBreaker 的 ACP 权限拒收追踪器。 */
export function createAcpPermissionTracker(options?: {
  readonly maxDenials?: number;
  readonly maxTotalDenials?: number;
  readonly now?: () => number;
}): AcpPermissionDenialTracker {
  return {
    consecutiveDenials: 0,
    totalDenials: 0,
    writeDenied: 0,
    breaker: new InteractionBreaker({
      maxConsecutive: options?.maxDenials ?? DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
      maxTotal: options?.maxTotalDenials ?? DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
      now: options?.now,
    }),
    warnings: [],
  };
}

/** 仅在发生可识别且明确成功的工具执行时复位连续拒收计数（永不清零累计/写类计数）。 */
export function resetAcpPermissionConsecutiveDenials(
  tracker: AcpPermissionDenialTracker,
): void {
  if (tracker.breaker) {
    tracker.breaker.resetConsecutiveOnToolSuccess();
    tracker.consecutiveDenials = tracker.breaker.consecutiveDenied;
  } else if (!tracker.tripped) {
    tracker.consecutiveDenials = 0;
  }
}

/** 获取 ACP 权限拒收与拦截只读摘要（无任何权限事件返回 undefined；仅含晚到/停机事件时保持零拒收计数并保留脱敏诊断）。 */
export function getAcpInteractionSummary(
  tracker: AcpPermissionDenialTracker,
): InteractionSummary | undefined {
  const hasBreakerActivity = tracker.breaker
    ? tracker.breaker.hasActivity()
    : tracker.totalDenials > 0 || tracker.tripped === true;
  const lateCount = tracker.lateAfterEndTurnCount ?? 0;
  const stopCount = tracker.stopInProgressCount ?? 0;
  const hasDiagActivity =
    tracker.lastDiagnostic !== undefined || lateCount > 0 || stopCount > 0;
  if (!hasBreakerActivity && !hasDiagActivity) return undefined;

  const base = tracker.breaker
    ? tracker.breaker.snapshot()
    : {
        consecutiveDenied: tracker.consecutiveDenials,
        totalDenied: tracker.totalDenials,
        writeDenied: tracker.writeDenied ?? 0,
        ...(tracker.lastDeniedTool ? { lastDeniedTool: tracker.lastDeniedTool } : {}),
        ...(tracker.lastDeniedAt ? { lastDeniedAt: tracker.lastDeniedAt } : {}),
        ...(tracker.tripped ? { tripped: true } : {}),
      };
  return Object.freeze({
    ...base,
    ...(tracker.lastDiagnostic !== undefined ? { lastDiagnostic: tracker.lastDiagnostic } : {}),
    ...(lateCount > 0 ? { lateAfterEndTurnCount: lateCount } : {}),
    ...(stopCount > 0 ? { stopInProgressCount: stopCount } : {}),
  });
}

/**
 * 判定 ACP session/update 事件是否代表可识别且明确成功的工具执行，仅此情况允许清零连续权限拒绝计数（永不清零累计总计数）：
 * - 严禁 agent_message_chunk 纯正文、agent_thought_chunk 思考块、usage_update 或 tool_call 初始发起清零；
 * - 仅放行 tool_call_update 且 status 精确为 'completed'、无错误/拒收/取消标记、且具备可识别工具身份。
 */
export function shouldResetAcpPermissionDenials(
  updateType: string,
  update: Readonly<Record<string, unknown>>,
  toolCallMetaById?: ReadonlyMap<string, AcpToolCallMeta>,
): boolean {
  if (updateType !== 'tool_call_update') return false;
  if (update['status'] !== 'completed') return false;
  if (
    update['error'] !== undefined ||
    update['isError'] === true ||
    update['failed'] === true ||
    update['declined'] === true ||
    update['rejected'] === true ||
    update['denied'] === true ||
    update['cancelled'] === true ||
    update['canceled'] === true
  ) {
    return false;
  }
  const id = nonEmptyString(update['toolCallId']) ?? nonEmptyString(update['id']);
  const name =
    nonEmptyString(update['name']) ??
    nonEmptyString(update['toolName']) ??
    nonEmptyString(update['title']);
  const knownToolCall = id !== null && (toolCallMetaById ? toolCallMetaById.has(id) : true);
  return knownToolCall || name !== null;
}

/** 判定 ACP session/update 是否属于配置项更新（兼容数组态与平铺态，排除工具调用更新）。 */
export function isAcpConfigOptionUpdate(
  updateType: string,
  update: Readonly<Record<string, unknown>>,
): boolean {
  const isToolEventUpdate =
    updateType === 'tool_call' ||
    updateType === 'tool_call_update' ||
    typeof update['toolCallId'] === 'string';
  const isFlatConfigUpdate =
    !isToolEventUpdate &&
    (typeof update['configId'] === 'string' || typeof update['id'] === 'string') &&
    (update['value'] !== undefined ||
      update['currentValue'] !== undefined ||
      Array.isArray(update['options']));
  return (
    updateType === 'config_option_update' ||
    Array.isArray(update['configOptions']) ||
    isFlatConfigUpdate
  );
}

function hasNonEmptyThoughtPayload(update: Readonly<Record<string, unknown>>): boolean {
  const content = asRecord(update['content']);
  if (content && typeof content['text'] === 'string' && content['text'].trim().length > 0) {
    return true;
  }
  if (typeof update['text'] === 'string' && update['text'].trim().length > 0) {
    return true;
  }
  if (typeof update['delta'] === 'string' && update['delta'].trim().length > 0) {
    return true;
  }
  return false;
}

function extractUsageCounters(
  update: Readonly<Record<string, unknown>>,
): Partial<Record<UsageProgressKey, number>> {
  const out: Partial<Record<UsageProgressKey, number>> = {};
  const meta = asRecord(update['_meta']);
  const antigravity = asRecord(meta?.['antigravity']);
  const turnUsage = asRecord(antigravity?.['turnUsage']);
  const nestedUsage = asRecord(update['usage']);
  const sources = [turnUsage, nestedUsage, update];

  for (const key of USAGE_PROGRESS_KEYS) {
    for (const src of sources) {
      if (!src) continue;
      let found: number | undefined;
      for (const alias of USAGE_KEY_ALIASES[key]) {
        const parsed = toNonNegativeInt(src[alias]);
        if (parsed !== undefined) {
          found = parsed;
          break;
        }
      }
      if (found !== undefined) {
        out[key] = found;
        break;
      }
    }
  }
  return out;
}

export interface AcpActivityController {
  reset(): void;
  recordMessageChunk(update: Readonly<Record<string, unknown>>): string | null;
  recordThoughtChunk(update: Readonly<Record<string, unknown>>): void;
  recordUsageUpdate(update: Readonly<Record<string, unknown>>): boolean;
  recordToolEvent(
    updateType: string,
    update: Readonly<Record<string, unknown>>,
    toolEvents: readonly AcpToolEvent[],
  ): void;
  recordPermissionDenied(activityLabel: string, toolEvents: readonly AcpToolEvent[]): void;
  getLiveness(): RunLiveness | undefined;
}

/**
 * 维护单次 ACP 会话的轻量活性快照并上报 hooks.onActivity：
 * - 覆盖 agent_message_chunk、agent_thought_chunk、可信增长 usage_update 与 tool_call / tool_call_update；
 * - 严禁将正文文本、思考内容或工具原始载荷写入 activityText 或 RunLiveness；
 * - 仅上报结构化短标签与白名单时间戳。
 */
export function createAcpActivityController(options: {
  readonly now: () => number;
  readonly onActivity?: DriverStartHooksPort['onActivity'];
}): AcpActivityController {
  let liveness: RunLiveness | undefined;
  let usageBaseline: Partial<Record<UsageProgressKey, number>> = {};
  let hasUsageBaseline = false;

  const isoNow = (): string => new Date(options.now()).toISOString();

  const patchLiveness = (patch: RunLiveness): RunLiveness | undefined => {
    liveness = mergeRunLiveness(liveness, patch);
    return liveness;
  };

  return {
    reset(): void {
      liveness = undefined;
      usageBaseline = {};
      hasUsageBaseline = false;
    },

    recordMessageChunk(update: Readonly<Record<string, unknown>>): string | null {
      const text = extractAcpAgentMessageText(update);
      const hasProgress = text !== null && text.trim().length > 0;
      const ts = isoNow();
      const next = patchLiveness({
        phase: 'streaming',
        lastFrameAt: ts,
        ...(hasProgress ? { lastProgressAt: ts } : {}),
        lastKind: 'agent_message_chunk',
      });
      if (hasProgress) {
        options.onActivity?.('streaming', undefined, 'agent_message_chunk', {
          ...(next ? { liveness: next } : {}),
        });
      }
      return text;
    },

    recordThoughtChunk(update: Readonly<Record<string, unknown>>): void {
      const hasProgress = hasNonEmptyThoughtPayload(update);
      const ts = isoNow();
      const next = patchLiveness({
        phase: 'thinking',
        lastFrameAt: ts,
        ...(hasProgress ? { lastProgressAt: ts } : {}),
        lastKind: 'agent_thought_chunk',
      });
      if (hasProgress) {
        options.onActivity?.('thinking', undefined, 'agent_thought_chunk', {
          ...(next ? { liveness: next } : {}),
        });
      }
    },

    recordUsageUpdate(update: Readonly<Record<string, unknown>>): boolean {
      const incoming = extractUsageCounters(update);
      const presentKeys = USAGE_PROGRESS_KEYS.filter((k) => incoming[k] !== undefined);
      if (presentKeys.length === 0) return false;

      if (hasUsageBaseline) {
        const regressed = presentKeys.some(
          (k) => usageBaseline[k] !== undefined && incoming[k]! < usageBaseline[k]!,
        );
        if (regressed) {
          usageBaseline = { ...incoming };
          return false;
        }
      }

      const grew = presentKeys.some((k) => {
        const nextVal = incoming[k]!;
        const prevVal = hasUsageBaseline ? (usageBaseline[k] ?? 0) : 0;
        return nextVal > prevVal;
      });

      usageBaseline = { ...usageBaseline, ...incoming };
      hasUsageBaseline = true;
      if (!grew) return false;

      const ts = isoNow();
      const next = patchLiveness({
        phase: 'streaming',
        lastFrameAt: ts,
        lastProgressAt: ts,
        lastKind: 'usage_update',
      });
      options.onActivity?.('usage_update', undefined, 'usage_update', {
        ...(next ? { liveness: next } : {}),
      });
      return true;
    },

    recordToolEvent(
      updateType: string,
      update: Readonly<Record<string, unknown>>,
      toolEvents: readonly AcpToolEvent[],
    ): void {
      const ts = isoNow();
      const next = patchLiveness({
        phase: 'tool',
        lastFrameAt: ts,
        lastProgressAt: ts,
        lastKind: updateType,
      });
      const actLabel =
        typeof update['title'] === 'string' && update['title'].trim().length > 0
          ? update['title']
          : typeof update['name'] === 'string' && update['name'].trim().length > 0
            ? update['name']
            : 'tool_call';
      options.onActivity?.(actLabel, undefined, updateType, {
        toolEvents: toolEvents.map((ev) => ({ ...ev })),
        ...(next ? { liveness: next } : {}),
      });
    },

    recordPermissionDenied(activityLabel: string, toolEvents: readonly AcpToolEvent[]): void {
      const ts = isoNow();
      const next = patchLiveness({
        phase: 'permission_denied',
        lastFrameAt: ts,
        lastKind: 'permission_denied',
      });
      options.onActivity?.(activityLabel, undefined, 'permission_denied', {
        toolEvents: toolEvents.map((ev) => ({ ...ev })),
        ...(next ? { liveness: next } : {}),
      });
    },

    getLiveness(): RunLiveness | undefined {
      return liveness ? { ...liveness } : undefined;
    },
  };
}

/** 统一分派 ACP session/update 通知（配置更新、流式文本/思考/用量活性与工具完成复位）。 */
export function dispatchAcpSessionNotification(params: {
  readonly msg: JsonRpcNotificationMessage;
  readonly expectedSessionId: string | null;
  readonly promptAcceptingUpdates: boolean;
  readonly activity: AcpActivityController;
  readonly toolEvents: AcpToolEvent[];
  readonly toolCallMetaById: Map<string, AcpToolCallMeta>;
  readonly permissionTracker: AcpPermissionDenialTracker;
  readonly onConfigUpdate: (update: Readonly<Record<string, unknown>>) => void;
  readonly onTextChunk: (text: string) => void;
  readonly onToolCallBoundary: () => void;
  readonly onSessionUpdate?: (update: Readonly<Record<string, unknown>>, accepting: boolean) => void;
}): void {
  if (params.msg.method !== 'session/update') return;
  const payload = asRecord(params.msg.params);
  if (!payload) return;

  const notifSessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
  if (notifSessionId && params.expectedSessionId && notifSessionId !== params.expectedSessionId) {
    return;
  }

  const update = asRecord(payload['update']) ?? payload;
  const updateType =
    typeof update['sessionUpdate'] === 'string'
      ? update['sessionUpdate']
      : typeof update['type'] === 'string'
        ? update['type']
        : '';

  if (isAcpConfigOptionUpdate(updateType, update)) {
    params.onConfigUpdate(update);
    params.onSessionUpdate?.(update, false);
    return;
  }

  if (!params.promptAcceptingUpdates) {
    params.onSessionUpdate?.(update, false);
    return;
  }

  if (updateType === 'agent_message_chunk') {
    const text = params.activity.recordMessageChunk(update);
    if (text !== null) params.onTextChunk(text);
  } else if (updateType === 'agent_thought_chunk') {
    params.activity.recordThoughtChunk(update);
  } else if (updateType === 'usage_update') {
    params.activity.recordUsageUpdate(update);
  } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
    params.onToolCallBoundary();
    upsertToolEvent(params.toolEvents, {
      id: update['toolCallId'] ?? update['id'],
      title: update['title'] ?? update['name'],
      status: update['status'],
    });
    // 须在 upsertToolCallMeta 之前判定，避免未知孤儿 tool_call_update 自写入后误清零连续拒绝计数
    const shouldReset =
      params.expectedSessionId !== null &&
      notifSessionId === params.expectedSessionId &&
      shouldResetAcpPermissionDenials(updateType, update, params.toolCallMetaById);
    upsertToolCallMeta(params.toolCallMetaById, update, MAX_TOOL_EVENTS, payload['_meta']);
    if (shouldReset) {
      resetAcpPermissionConsecutiveDenials(params.permissionTracker);
    }
    params.activity.recordToolEvent(updateType, update, params.toolEvents);
  }

  params.onSessionUpdate?.(update, true);
}
