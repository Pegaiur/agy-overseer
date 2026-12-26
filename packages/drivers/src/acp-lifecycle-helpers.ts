// packages/drivers/src/acp-lifecycle-helpers.ts — ACP 生命周期辅助（权限窄放行、工具事件合并与终态仲裁）

import {
  stripTopLevelOvsrActionFences,
  type DeliveredContextMetadata,
  type DriverRunOutcomePort,
  type PeerToolApprovalRule,
  type StopEvidence,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';

export const MAX_TOOL_EVENTS = 64;
export const MAX_TOOL_EVENT_ID_CHARS = 128;
export const MAX_TOOL_EVENT_TITLE_CHARS = 160;
export const MAX_TOOL_EVENT_STATUS_CHARS = 64;

const ALLOWED_PEER_SERVER = 'ovsr-peer';
const ALLOWED_PEER_TOOL = 'ask_peer';

/** 仅当命中此集合且 promptWriteState === 'not_called' 时才允许附带 preStartBlocked: true。 */
export const PRE_START_BLOCKED_REASONS: ReadonlySet<string> = new Set([
  'interaction_unavailable',
  'image_unsupported',
  'invalid_image',
  'start_record_failed',
  'resume_failed',
  'readonly_policy_downgrade_failed',
  'model_unavailable',
]);

export type PromptWriteState = 'not_called' | 'pending' | 'confirmed' | 'failed';

export interface AcpToolEvent {
  readonly id: string;
  readonly title: string;
  readonly status: string;
}

export function createUnstartedStopEvidence(): StopEvidence {
  return {
    protocolStop: null,
    forced: false,
    killExit: null,
    exitSeen: null,
    closeSeen: null,
    residualRisk: null,
  };
}

/** 从待投递候选构造实际投递后才允许落账的 binding 补丁（空则返回 null）。 */
export function buildDeliveredMetaBindingPatch(
  meta: DeliveredContextMetadata | undefined,
): Record<string, unknown> | null {
  if (!meta) return null;
  const patch: Record<string, unknown> = {};
  if (Array.isArray(meta.deliveredReplyPostIds) && meta.deliveredReplyPostIds.length > 0) {
    patch['deliveredReplyPostIds'] = [...meta.deliveredReplyPostIds];
  }
  if (typeof meta.deliveredSourceRunId === 'string' && meta.deliveredSourceRunId.length > 0) {
    patch['deliveredSourceRunId'] = meta.deliveredSourceRunId;
  }
  if (meta.deliveredSourceMode === 'default' || meta.deliveredSourceMode === 'changes') {
    patch['deliveredSourceMode'] = meta.deliveredSourceMode;
  }
  if (Array.isArray(meta.deliveredEntryPaths)) {
    patch['deliveredEntryPaths'] = [...meta.deliveredEntryPaths];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

function clipBoundedInlineField(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 合并工具事件（入口统一裁剪单条字段长度并按 ID 覆盖，最多保留最近 64 项有界安全快照）。 */
export function upsertToolEvent(
  events: AcpToolEvent[],
  incoming: { readonly id?: unknown; readonly title?: unknown; readonly status?: unknown },
): void {
  const id = clipBoundedInlineField(incoming.id, MAX_TOOL_EVENT_ID_CHARS);
  if (id.length === 0) return;
  const title = clipBoundedInlineField(incoming.title, MAX_TOOL_EVENT_TITLE_CHARS);
  const status = clipBoundedInlineField(incoming.status, MAX_TOOL_EVENT_STATUS_CHARS);

  const existingIdx = events.findIndex((item) => item.id === id);
  if (existingIdx !== -1) {
    const prev = events[existingIdx]!;
    events[existingIdx] = {
      id,
      title: title.length > 0 ? title : prev.title,
      status: status.length > 0 ? status : prev.status,
    };
  } else {
    events.push({ id, title, status: status.length > 0 ? status : 'running' });
  }
  while (events.length > MAX_TOOL_EVENTS) {
    events.shift();
  }
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).sort();
    const keysB = Object.keys(recB).sort();
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k, i) => k === keysB[i] && deepEqualJson(recA[k], recB[k]));
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 核验实际传入 session/new 或 session/resume 的 mcpServers 是否有效注入了 ovsr-peer 服务。 */
export function hasInjectedPeerMcpServer(
  mcpServers: readonly Readonly<Record<string, unknown>>[] | undefined,
): boolean {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return false;
  return mcpServers.some((srv) => {
    if (!isPlainObject(srv)) return false;
    const name = srv['name'] ?? srv['id'] ?? srv['serverName'];
    return name === ALLOWED_PEER_SERVER;
  });
}

function isValidInlineAskArgs(
  rawArgs: unknown,
  allowedTargets: readonly string[],
): boolean {
  if (!isPlainObject(rawArgs)) return false;
  const allowedKeys = new Set(['to', 'question', 'refs']);
  for (const key of Object.keys(rawArgs)) {
    if (!allowedKeys.has(key)) return false;
  }
  const to = rawArgs['to'];
  if (typeof to !== 'string' || to.length === 0 || to.length > 64 || !allowedTargets.includes(to)) {
    return false;
  }
  const question = rawArgs['question'];
  if (typeof question !== 'string' || question.trim().length < 1 || question.length > 4000) {
    return false;
  }
  if (rawArgs['refs'] !== undefined) {
    if (!Array.isArray(rawArgs['refs']) || rawArgs['refs'].length > 16) return false;
    for (const ref of rawArgs['refs']) {
      if (typeof ref !== 'string' || ref.length === 0 || ref.length > 512) return false;
    }
  }
  return true;
}

/**
 * 权限请求窄放行判定（严格收口）：
 * 仅当同时满足以下全部条件时返回 allow_once 的 optionId，其余一律返回 null：
 * 1. 已实际向会话注入 ovsr-peer MCP 服务；
 * 2. 规则目标严格限定为 ovsr-peer/ask_peer（拒绝任意其他工具）；
 * 3. 规则明确提供非空对象 expectedArgs（完全深度一致）或非空 allowedTargets（严格校验封闭入参）；
 * 4. 权限候选列表存在 kind === 'allow_once' 且含非空 optionId。
 */
export function matchNarrowPermissionApproval(
  params: Readonly<Record<string, unknown>>,
  rule: PeerToolApprovalRule | undefined,
  injectedMcpServers?: readonly Readonly<Record<string, unknown>>[],
): string | null {
  if (!rule) return null;
  if (rule.serverName !== ALLOWED_PEER_SERVER || rule.toolName !== ALLOWED_PEER_TOOL) {
    return null;
  }
  if (!hasInjectedPeerMcpServer(injectedMcpServers)) {
    return null;
  }
  const hasExpectedArgs = isPlainObject(rule.expectedArgs);
  const hasAllowedTargets =
    Array.isArray(rule.allowedTargets) &&
    rule.allowedTargets.length > 0 &&
    rule.allowedTargets.every((t) => typeof t === 'string' && t.length > 0);
  if (!hasExpectedArgs && !hasAllowedTargets) {
    return null;
  }

  const toolCall = isPlainObject(params['toolCall']) ? params['toolCall'] : null;
  const options = Array.isArray(params['options']) ? params['options'] : [];
  if (!toolCall || options.length === 0) return null;

  const expectedFull = `${ALLOWED_PEER_SERVER}/${ALLOWED_PEER_TOOL}`;
  const rawName =
    typeof toolCall['title'] === 'string'
      ? toolCall['title']
      : typeof toolCall['name'] === 'string'
        ? toolCall['name']
        : typeof toolCall['toolName'] === 'string'
          ? toolCall['toolName']
          : '';
  const serverName =
    typeof toolCall['serverName'] === 'string' ? toolCall['serverName'] : undefined;

  const nameMatches =
    rawName === expectedFull ||
    (serverName === ALLOWED_PEER_SERVER && rawName === ALLOWED_PEER_TOOL) ||
    rawName === `mcp__${ALLOWED_PEER_SERVER}__${ALLOWED_PEER_TOOL}`;
  if (!nameMatches) return null;

  const rawArgs = toolCall['rawInput'] ?? toolCall['arguments'] ?? toolCall['input'];
  if (hasExpectedArgs) {
    if (!deepEqualJson(rawArgs, rule.expectedArgs)) {
      return null;
    }
  } else if (!isValidInlineAskArgs(rawArgs, rule.allowedTargets!)) {
    return null;
  }

  for (const item of options) {
    if (!isPlainObject(item)) continue;
    if (
      item['kind'] === 'allow_once' &&
      typeof item['optionId'] === 'string' &&
      item['optionId'].length > 0
    ) {
      return item['optionId'];
    }
  }
  return null;
}

export interface ArbitrateAcpOutcomeInput {
  readonly promptWriteState: PromptWriteState;
  readonly firstStopCause: string | null;
  readonly endTurnReceived: boolean;
  readonly promptStopReason: string | null;
  readonly promptError: Error | null;
  readonly deliveryUnconfirmed: boolean;
  readonly blockedReason: string | null;
  readonly stopEvidence: StopEvidence;
  readonly reportText: string;
  /** 末次工具调用后收到的文本片段（用于避免多步运行首行进度提示遮蔽最终结论）。 */
  readonly finalSegmentText?: string;
  readonly bindingPatch: Readonly<Record<string, unknown>>;
  readonly resultExtras?: Readonly<Record<string, unknown>>;
  readonly message?: string;
  /** 检测到外部 Gateway / 后台代理证据时，已尝试投递但缺完整终帧即使本地退出仍落 unknown/gateway_quiescence_unverified。 */
  readonly gatewayEvidence?: boolean;
}

/**
 * 优先取末次工具调用后的收尾正文作为 summary/preview 来源（共享协议层围栏识别并剥离顶层 ovsr-action 围栏）；
 * 若末段为空或仅含顶层 ovsr-action 围栏，则回落至完整报告文本（reportText 本身始终无损保留）。
 */
export function selectAcpSummarySource(reportText: string, finalSegmentText?: string): string {
  const fullStripped = stripTopLevelOvsrActionFences(reportText);
  const fullFallback = fullStripped.length > 0 ? fullStripped : reportText.trim();
  if (typeof finalSegmentText !== 'string') return fullFallback;
  const tailStripped = stripTopLevelOvsrActionFences(finalSegmentText);
  return tailStripped.length > 0 ? tailStripped : fullFallback;
}

function isUserCancelCause(cause: string | null): boolean {
  return cause === 'cancelled' || cause === 'user_stop' || cause === 'stop_requested';
}

/**
 * ACP 终态仲裁：
 * 1. 先处理首因 stdin_error；
 * 2. 显式阻断（如 interaction_unavailable / start_record_failed / resume_failed）不被后续 end_turn 吞没；
 * 3. 保护无阻断且无 promptError 的已锁存 end_turn（晚到 stop 不覆盖正常产物，但残留风险转 unknown）；
 * 4. 取消须首因 cancelled + 协议 stopReason==='cancelled' + 干净停稳，未请求停止收到 cancelled 严禁伪造取消成功；
 * 5. 缺失 stopReason 严禁伪造 completed/end_turn。
 */
export function arbitrateAcpOutcome(input: ArbitrateAcpOutcomeInput): DriverRunOutcomePort {
  const {
    promptWriteState,
    firstStopCause,
    endTurnReceived,
    promptStopReason,
    promptError,
    deliveryUnconfirmed,
    blockedReason,
    stopEvidence,
    reportText,
    finalSegmentText,
    bindingPatch,
    resultExtras,
    message,
  } = input;

  const settled = isStopEvidenceSettled(stopEvidence);
  const summarySource = selectAcpSummarySource(reportText, finalSegmentText);
  const summaryText = summarySource.slice(0, 180) || undefined;
  const previewText =
    summarySource.length > 0 && summarySource !== reportText.trim()
      ? summarySource
      : undefined;

  if (firstStopCause === 'stdin_error') {
    if (input.gatewayEvidence === true && promptWriteState !== 'not_called') {
      return {
        status: 'unknown',
        reason: 'gateway_quiescence_unverified',
        message: message ?? promptError?.message ?? '检测到外部 Gateway 且投递后发生 stdin 异常，无法确认远端静默。',
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: resultExtras,
      };
    }
    return {
      status: settled ? 'failed' : 'unknown',
      reason: settled ? 'stdin_error' : (stopEvidence.residualRisk ?? 'stdin_error'),
      message: message ?? promptError?.message ?? 'ACP stdin 写入失败。',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 显式阻断（仅限 PRE_START_BLOCKED_REASONS；绝不被随后到达的 end_turn 覆写）
  // 若已尝试投递且存在 Gateway 证据但无完整终帧，严禁退化为 blocked 提前放锁，必须保持 unknown 占位
  if (blockedReason) {
    if (input.gatewayEvidence === true && promptWriteState !== 'not_called' && !endTurnReceived) {
      return {
        status: 'unknown',
        reason: 'gateway_quiescence_unverified',
        message: message ?? `检测到外部 Gateway 且投递后受阻（${blockedReason}）缺少终帧，无法确认远端静默。`,
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: {
          ...(resultExtras ?? {}),
          blockedReason,
        },
      };
    }
    const preStartBlocked =
      PRE_START_BLOCKED_REASONS.has(blockedReason) && promptWriteState === 'not_called';
    return {
      status: settled ? 'blocked' : 'unknown',
      reason: settled ? blockedReason : (stopEvidence.residualRisk ?? blockedReason),
      message: message ?? `ACP 运行受阻：${blockedReason}`,
      stopEvidence,
      endTurnReceived,
      preStartBlocked: settled && preStartBlocked ? true : undefined,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 保护已锁存的 end_turn（无阻断且无 promptError 时晚到 stop 绝不覆盖正常产物；但残留风险须转 unknown）
  if (endTurnReceived && !promptError) {
    if (!settled) {
      return {
        status: 'unknown',
        reason: stopEvidence.residualRisk ?? 'stop_proof_incomplete',
        reportText,
        summary: summaryText,
        ...(previewText !== undefined ? { preview: previewText } : {}),
        stopEvidence,
        endTurnReceived: true,
        bindingPatch,
        result: resultExtras,
      };
    }
    return {
      status: 'completed',
      reason: 'end_turn',
      reportText,
      summary: summaryText,
      ...(previewText !== undefined ? { preview: previewText } : {}),
      stopEvidence,
      endTurnReceived: true,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 取消路径
  if (isUserCancelCause(firstStopCause)) {
    if (promptWriteState === 'not_called') {
      return {
        status: settled ? 'cancelled' : 'unknown',
        reason: settled
          ? 'cancelled_before_send'
          : (stopEvidence.residualRisk ?? 'stop_proof_incomplete'),
        stopEvidence,
        endTurnReceived: false,
        bindingPatch,
        result: resultExtras,
      };
    }
    if (deliveryUnconfirmed) {
      return {
        status: 'unknown',
        reason: 'prompt_delivery_unconfirmed',
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: resultExtras,
      };
    }
    if (promptStopReason === 'cancelled' && settled) {
      return {
        status: 'cancelled',
        reason: 'cancelled',
        stopEvidence,
        endTurnReceived: false,
        bindingPatch,
        result: resultExtras,
      };
    }
    return {
      status: 'unknown',
      reason: !settled
        ? (stopEvidence.forced ? 'forced_stop' : 'stop_proof_incomplete')
        : input.gatewayEvidence === true
          ? 'gateway_quiescence_unverified'
          : 'stop_without_terminal_frame',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 无完整终帧的异常/强停/超时
  if (deliveryUnconfirmed) {
    return {
      status: 'unknown',
      reason: 'prompt_delivery_unconfirmed',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  if (firstStopCause === 'deadline_exceeded') {
    return {
      status: 'unknown',
      reason: 'deadline_exceeded',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  if (stopEvidence.forced) {
    return {
      status: 'unknown',
      reason: 'forced_stop',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  if (!settled) {
    return {
      status: 'unknown',
      reason: 'stop_proof_incomplete',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 已尝试投递且存在 Gateway 证据但无完整终帧：即使本地进程已干净退出也必须落 unknown/gateway_quiescence_unverified
  if (input.gatewayEvidence === true && promptWriteState !== 'not_called' && !promptStopReason) {
    return {
      status: 'unknown',
      reason: 'gateway_quiescence_unverified',
      message: message ?? '检测到外部 Gateway / 后台代理证据且缺少协议终帧，无法确认远端静默。',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 未请求取消却收到 stopReason: 'cancelled'，严禁伪造正常取消，归为 failed
  if (promptStopReason === 'cancelled') {
    return {
      status: 'failed',
      reason: 'unexpected_cancelled',
      message: message ?? '未请求取消却收到协议 cancelled 终帧。',
      stopEvidence,
      endTurnReceived: false,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 明确的非空终帧（如 refusal / max_tokens）才可结为 completed；缺 stopReason 严禁伪造完成
  if (promptStopReason && !promptError) {
    return {
      status: 'completed',
      reason: promptStopReason,
      reportText,
      summary: summaryText,
      ...(previewText !== undefined ? { preview: previewText } : {}),
      stopEvidence,
      endTurnReceived: false,
      bindingPatch,
      result: resultExtras,
    };
  }

  const effectiveFailReason =
    firstStopCause && firstStopCause !== 'cleanup' && firstStopCause !== 'completed'
      ? firstStopCause
      : promptError
        ? 'prompt_failed'
        : 'missing_stop_reason';

  return {
    status: 'failed',
    reason: effectiveFailReason,
    message: message ?? promptError?.message ?? 'ACP 运行失败或缺少协议终帧 stopReason。',
    stopEvidence,
    endTurnReceived,
    bindingPatch,
    result: resultExtras,
  };
}

/** 合并并去重驱动扩展告警与 ACP 配置协商告警（空则返回 undefined，保持零告警原结构）。 */
export function mergeAcpResultWarnings(
  extrasWarnings: unknown,
  configWarnings: readonly string[],
): readonly string[] | undefined {
  const seen = new Set<string>();
  const merged: string[] = [];
  const pushList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
  };
  pushList(extrasWarnings);
  pushList(configWarnings);
  return merged.length > 0 ? merged : undefined;
}
