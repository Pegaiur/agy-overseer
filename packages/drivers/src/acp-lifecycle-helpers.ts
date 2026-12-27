// packages/drivers/src/acp-lifecycle-helpers.ts — ACP 生命周期辅助（工具事件合并与终态仲裁）

import {
  resolveUnsettledStopReason,
  stripTopLevelOvsrActionFences,
  type DeliveredContextMetadata,
  type DriverRunOutcomePort,
  type PeerToolApprovalRule,
  type StopEvidence,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';
import {
  JsonRpcError,
  type JsonRpcRequestMessage,
  type JsonRpcTransport,
} from './json-rpc-transport.ts';
import { getAcpConfigSnapshot, type AcpSessionState } from './acp-session.ts';
import {
  evaluateAcpPermissionRequest,
  type AcpPermissionDenialTracker,
  type AcpToolCallMeta,
} from './acp-permission.ts';
import { sendBoundedPermissionCancelReply } from './acp-stop-budget.ts';

export {
  hasInjectedPeerMcpServer,
  matchNarrowPermissionApproval,
} from './acp-permission.ts';

export const MAX_TOOL_EVENTS = 64;
export const MAX_TOOL_EVENT_ID_CHARS = 128;
export const MAX_TOOL_EVENT_TITLE_CHARS = 160;
export const MAX_TOOL_EVENT_STATUS_CHARS = 64;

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
  if (typeof meta.deliveredPeerGuide === 'boolean') {
    patch['deliveredPeerGuide'] = meta.deliveredPeerGuide;
  }
  if (
    Array.isArray(meta.deliveredOmittedImagePaths) &&
    meta.deliveredOmittedImagePaths.length > 0
  ) {
    patch['deliveredOmittedImagePaths'] = [...meta.deliveredOmittedImagePaths];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** 构造 ACP 会话绑定补丁（仅在 includeDeliveredMeta=true 时写入投递后元数据）。 */
export function buildAcpSessionBinding(params: {
  readonly baseBinding?: Readonly<Record<string, unknown>>;
  readonly sessionState: AcpSessionState;
  readonly sessionKey?: string;
  readonly pendingDeliveryMeta?: DeliveredContextMetadata;
  readonly includeDeliveredMeta: boolean;
}): Record<string, unknown> {
  const binding: Record<string, unknown> = { ...(params.baseBinding ?? {}) };
  if (params.sessionState.sessionId) {
    binding['sessionId'] = params.sessionState.sessionId;
    binding['acpSessionId'] = params.sessionState.sessionId;
    binding['sessionResumed'] = params.sessionState.sessionResumed;
    if (typeof params.sessionKey === 'string' && params.sessionKey.length > 0) {
      binding['sessionKey'] = params.sessionKey;
    }
  }
  const cfg = getAcpConfigSnapshot(params.sessionState);
  if (Object.keys(cfg.requested).length > 0 || Object.keys(cfg.observed).length > 0) {
    binding['config'] = cfg;
  }
  if (params.includeDeliveredMeta) {
    const metaPatch = buildDeliveredMetaBindingPatch(params.pendingDeliveryMeta);
    if (metaPatch) Object.assign(binding, metaPatch);
  }
  return binding;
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

export interface ArbitrateAcpOutcomeInput {
  readonly promptWriteState: PromptWriteState;
  readonly firstStopCause: string | null;
  readonly endTurnReceived: boolean;
  readonly promptStopReason: string | null;
  /** 是否已收到 session/prompt 正常 JSON-RPC 响应体（区分空对象 {} 与进程无响应崩退）。 */
  readonly promptRpcResponded?: boolean;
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
  /** 仅隔离工作树写轮延后空回判定至 Sidecar 权威冻结依据，防止绕过 missing_baseline_commit 或截断无文本代码改动。 */
  readonly deferEmptyOutputCheck?: boolean;
}

/** AGY / Hermes 共享：隔离 attached worktree 缺基线时将正常完成降级为 unknown/missing_baseline_commit 并保留原始诊断。 */
export function applyMissingIsolatedBaselineOutcome(
  outcome: DriverRunOutcomePort,
  patchedResult: Readonly<Record<string, unknown>>,
  extras?: Partial<Pick<DriverRunOutcomePort, 'usageSummary' | 'beforeImages' | 'bindingPatch'>>,
): DriverRunOutcomePort {
  return {
    ...outcome,
    ...(extras ?? {}),
    status: 'unknown',
    reason: 'missing_baseline_commit',
    message: '隔离 worktree 缺少基线提交（baseline.commitRef），无法建立可信变更依据。',
    result: withOriginalDiagnostics(
      patchedResult,
      'completed',
      outcome.reason ?? 'end_turn',
    ),
  };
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

function isServerAcpRpcError(err: Error | null): boolean {
  return err instanceof JsonRpcError && typeof err.code === 'number';
}

function getMeaningfulStopCause(cause: string | null): string | null {
  if (!cause || cause === 'cleanup' || cause === 'completed') return null;
  return cause;
}

function withOriginalDiagnostics(
  resultExtras: Readonly<Record<string, unknown>> | undefined,
  originalStatus: string,
  originalReason: string,
  extra?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    ...(resultExtras ?? {}),
    ...(extra ?? {}),
  };
  if (typeof base['originalStatus'] !== 'string' || base['originalStatus'].trim().length === 0) {
    base['originalStatus'] = originalStatus;
  }
  if (typeof base['originalReason'] !== 'string' || base['originalReason'].trim().length === 0) {
    base['originalReason'] = originalReason;
  }
  return base;
}

function deriveDegradedOriginalPair(input: {
  readonly promptStopReason: string | null;
  readonly promptError: Error | null;
  readonly firstStopCause: string | null;
  readonly fallbackReason: string;
}): { readonly status: string; readonly reason: string } {
  if (input.promptStopReason && input.promptStopReason !== 'cancelled' && !input.promptError) {
    return { status: 'completed', reason: input.promptStopReason };
  }
  if (input.promptStopReason === 'cancelled') {
    return { status: 'failed', reason: 'unexpected_cancelled' };
  }
  const cause = getMeaningfulStopCause(input.firstStopCause);
  if (cause) {
    return { status: 'unknown', reason: cause };
  }
  if (input.promptError) {
    return { status: 'failed', reason: 'prompt_failed' };
  }
  return { status: 'unknown', reason: input.fallbackReason };
}

/**
 * ACP 终态仲裁：
 * 1. 先处理首因 stdin_error；
 * 2. 显式阻断（如 interaction_unavailable / start_record_failed / resume_failed）不被后续 end_turn 吞没；
 * 3. 保护无阻断且无 promptError 的已锁存 end_turn（晚到 stop 不覆盖正常产物，但残留风险转 unknown）；
 * 4. 取消须首因 cancelled + 协议 stopReason==='cancelled' + 干净停稳，未请求停止收到 cancelled 严禁伪造取消成功；
 * 5. 区分“已收到空 RPC 响应体 {} -> failed/missing_stop_reason”与“确认送达后无 RPC 响应崩退 -> unknown/missing_terminal_frame”；
 * 6. 所有未停稳/强杀/异常降级为 unknown 的路径统一记录 originalStatus / originalReason（不虚构 cancelled）。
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
  const meaningfulStopCause = getMeaningfulStopCause(firstStopCause);
  const summarySource = selectAcpSummarySource(reportText, finalSegmentText);
  const summaryText = summarySource.slice(0, 180) || undefined;
  const previewText =
    summarySource.length > 0 && summarySource !== reportText.trim()
      ? summarySource
      : undefined;
  const missingNormalRpcResponse =
    input.promptRpcResponded === false ||
    (input.promptRpcResponded === undefined &&
      (promptError !== null || meaningfulStopCause !== null));
  const isConfirmedMissingTerminal =
    promptWriteState === 'confirmed' &&
    !promptStopReason &&
    !endTurnReceived &&
    !isServerAcpRpcError(promptError) &&
    missingNormalRpcResponse;

  if (firstStopCause === 'stdin_error') {
    if (!settled) {
      return {
        status: 'unknown',
        reason: stopEvidence.residualRisk ?? 'stdin_error',
        message: message ?? promptError?.message ?? 'ACP stdin 写入失败。',
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'failed', 'stdin_error'),
      };
    }
    if (input.gatewayEvidence === true && promptWriteState !== 'not_called') {
      return {
        status: 'unknown',
        reason: 'gateway_quiescence_unverified',
        message: message ?? promptError?.message ?? '检测到外部 Gateway 且投递后发生 stdin 异常，无法确认远端静默。',
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'failed', 'stdin_error'),
      };
    }
    if (isConfirmedMissingTerminal) {
      return {
        status: 'unknown',
        reason: 'missing_terminal_frame',
        message: message ?? promptError?.message ?? '已确认送达后发生 stdin 异常且缺少协议终帧，保留占位待核实。',
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'failed', 'stdin_error'),
      };
    }
    return {
      status: 'failed',
      reason: 'stdin_error',
      message: message ?? promptError?.message ?? 'ACP stdin 写入失败。',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 显式阻断（仅限 PRE_START_BLOCKED_REASONS；绝不被随后到达的 end_turn 覆写）
  // 优先级：未停稳风险（如 descendants_unverified） > Gateway 未静默 > 送达后非受控退出缺终帧 > 受控阻断 blocked
  if (blockedReason) {
    if (!settled) {
      return {
        status: 'unknown',
        reason: stopEvidence.residualRisk ?? blockedReason,
        message: message ?? `ACP 运行受阻：${blockedReason}`,
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'blocked', blockedReason),
      };
    }
    if (input.gatewayEvidence === true && promptWriteState !== 'not_called' && !endTurnReceived) {
      return {
        status: 'unknown',
        reason: 'gateway_quiescence_unverified',
        message: message ?? `检测到外部 Gateway 且投递后受阻（${blockedReason}）缺少终帧，无法确认远端静默。`,
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'blocked', blockedReason, {
          blockedReason,
        }),
      };
    }
    if (isConfirmedMissingTerminal && stopEvidence.protocolStop !== true) {
      return {
        status: 'unknown',
        reason: 'missing_terminal_frame',
        message:
          message ??
          `已确认送达后受阻（${blockedReason}）且进程未经受控协议停止即异常退出、缺少终帧，保留占位待核实。`,
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'blocked', blockedReason),
      };
    }
    const preStartBlocked =
      PRE_START_BLOCKED_REASONS.has(blockedReason) && promptWriteState === 'not_called';
    return {
      status: 'blocked',
      reason: blockedReason,
      message: message ?? `ACP 运行受阻：${blockedReason}`,
      stopEvidence,
      endTurnReceived,
      preStartBlocked: preStartBlocked ? true : undefined,
      bindingPatch,
      result: resultExtras,
    };
  }

  // 保护已锁存的 end_turn（无阻断且无 promptError 时晚到 stop 绝不覆盖正常产物；但残留风险须转 unknown）
  if (endTurnReceived && !promptError) {
    if (!settled) {
      return {
        status: 'unknown',
        reason: resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk }),
        reportText,
        summary: summaryText,
        ...(previewText !== undefined ? { preview: previewText } : {}),
        stopEvidence,
        endTurnReceived: true,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'completed', 'end_turn'),
      };
    }
    const isEmptyReport = reportText.trim().length === 0;
    if (isEmptyReport && input.deferEmptyOutputCheck !== true) {
      return {
        status: 'failed',
        reason: 'empty_output',
        message: message ?? 'ACP 正常结束但未产出有效正文。',
        reportText,
        stopEvidence,
        endTurnReceived: true,
        bindingPatch,
        result: withOriginalDiagnostics(resultExtras, 'completed', 'end_turn'),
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
      ...(isEmptyReport && input.deferEmptyOutputCheck === true
        ? { deferredEmptyOutputCheck: true }
        : {}),
      bindingPatch,
      result: resultExtras,
    };
  }

  // 取消路径（仅有停止请求而无取消终帧时记录 firstStopCause，绝不虚构 originalStatus: 'cancelled'）
  if (isUserCancelCause(firstStopCause)) {
    if (promptWriteState === 'not_called') {
      return {
        status: settled ? 'cancelled' : 'unknown',
        reason: settled
          ? 'cancelled_before_send'
          : resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk }),
        stopEvidence,
        endTurnReceived: false,
        bindingPatch,
        result: settled
          ? resultExtras
          : withOriginalDiagnostics(resultExtras, 'cancelled', 'cancelled_before_send'),
      };
    }
    if (deliveryUnconfirmed) {
      const hasResidualRisk =
        typeof stopEvidence.residualRisk === 'string' && stopEvidence.residualRisk.trim().length > 0;
      return {
        status: 'unknown',
        reason: hasResidualRisk
          ? resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk })
          : 'prompt_delivery_unconfirmed',
        stopEvidence,
        endTurnReceived,
        bindingPatch,
        result: withOriginalDiagnostics(
          resultExtras,
          'unknown',
          hasResidualRisk ? 'prompt_delivery_unconfirmed' : firstStopCause!,
        ),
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
    const cancelOrig =
      promptStopReason === 'cancelled'
        ? { status: 'cancelled', reason: 'cancelled' }
        : { status: 'unknown', reason: firstStopCause! };
    const hasResidualRisk =
      typeof stopEvidence.residualRisk === 'string' && stopEvidence.residualRisk.trim().length > 0;
    return {
      status: 'unknown',
      reason: !settled
        ? hasResidualRisk
          ? resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk })
          : stopEvidence.forced
            ? 'forced_stop'
            : resolveUnsettledStopReason({ residualRisk: null })
        : input.gatewayEvidence === true
          ? 'gateway_quiescence_unverified'
          : 'stop_without_terminal_frame',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(resultExtras, cancelOrig.status, cancelOrig.reason),
    };
  }

  // 无完整终帧的异常/强停/超时
  if (deliveryUnconfirmed) {
    const hasResidualRisk =
      typeof stopEvidence.residualRisk === 'string' && stopEvidence.residualRisk.trim().length > 0;
    const origReason =
      hasResidualRisk
        ? 'prompt_delivery_unconfirmed'
        : (meaningfulStopCause ?? (promptError ? 'prompt_failed' : 'prompt_delivery_unconfirmed'));
    return {
      status: 'unknown',
      reason: hasResidualRisk
        ? resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk })
        : 'prompt_delivery_unconfirmed',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(
        resultExtras,
        promptError && !meaningfulStopCause && !hasResidualRisk ? 'failed' : 'unknown',
        origReason,
      ),
    };
  }

  if (firstStopCause === 'deadline_exceeded') {
    const hasResidualRisk =
      typeof stopEvidence.residualRisk === 'string' && stopEvidence.residualRisk.trim().length > 0;
    return {
      status: 'unknown',
      reason: hasResidualRisk
        ? resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk })
        : 'deadline_exceeded',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(resultExtras, 'unknown', 'deadline_exceeded'),
    };
  }

  if (stopEvidence.forced) {
    const orig = deriveDegradedOriginalPair({
      promptStopReason,
      promptError,
      firstStopCause,
      fallbackReason: 'forced_stop',
    });
    const hasResidualRisk =
      typeof stopEvidence.residualRisk === 'string' && stopEvidence.residualRisk.trim().length > 0;
    return {
      status: 'unknown',
      reason: hasResidualRisk
        ? resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk })
        : 'forced_stop',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(resultExtras, orig.status, orig.reason),
    };
  }

  if (!settled) {
    const orig = deriveDegradedOriginalPair({
      promptStopReason,
      promptError,
      firstStopCause,
      fallbackReason: 'stop_proof_incomplete',
    });
    return {
      status: 'unknown',
      reason: resolveUnsettledStopReason({ residualRisk: stopEvidence.residualRisk }),
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(resultExtras, orig.status, orig.reason),
    };
  }

  // 已尝试投递且存在 Gateway 证据但无完整终帧：即使本地进程已干净退出也必须落 unknown/gateway_quiescence_unverified
  if (input.gatewayEvidence === true && promptWriteState !== 'not_called' && !promptStopReason) {
    const origReason =
      meaningfulStopCause ?? (promptError ? 'prompt_failed' : 'missing_terminal_frame');
    return {
      status: 'unknown',
      reason: 'gateway_quiescence_unverified',
      message: message ?? '检测到外部 Gateway / 后台代理证据且缺少协议终帧，无法确认远端静默。',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(
        resultExtras,
        promptError ? 'failed' : 'unknown',
        origReason,
      ),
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

  // P0-2：已确认送达 session/prompt，但未收到正常 JSON-RPC 响应且非服务端 RPC 错误 -> 强制落 unknown/missing_terminal_frame 留锁
  if (isConfirmedMissingTerminal) {
    const origReason =
      meaningfulStopCause ?? (promptError ? 'prompt_failed' : 'missing_terminal_frame');
    return {
      status: 'unknown',
      reason: 'missing_terminal_frame',
      message:
        message ??
        promptError?.message ??
        '已确认发送 session/prompt，但进程在返回协议终帧前退出或中断，保留占位待核实。',
      stopEvidence,
      endTurnReceived,
      bindingPatch,
      result: withOriginalDiagnostics(resultExtras, 'failed', origReason),
    };
  }

  const effectiveFailReason =
    meaningfulStopCause ?? (promptError ? 'prompt_failed' : 'missing_stop_reason');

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

export interface DispatchAcpServerRequestInput {
  readonly transport: JsonRpcTransport;
  readonly req: JsonRpcRequestMessage;
  readonly expectedSessionId: string | null;
  readonly sessionId: string | null;
  readonly endTurnLatched: boolean;
  readonly promptWriteState: PromptWriteState;
  readonly firstStopCause: string | null;
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly injectedMcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly toolCallMetaById: ReadonlyMap<string, AcpToolCallMeta>;
  readonly tracker: AcpPermissionDenialTracker;
  readonly maxDenials?: number;
  readonly maxTotalDenials?: number;
  readonly remainingStopBudget: () => number;
  readonly onRejectOnceActivity: (activityLabel: string) => void;
  readonly onBlockedCancel: (message: string) => void;
  readonly onRequestStop: (cause: string) => void;
}

/**
 * 统一分派 ACP 服务端入站请求：
 * - 先校验 sessionId 一致性；
 * - 若已同步锁存终帧（endTurnLatched），晚到 session/request_permission 在求值前直接走有界取消回复，
 *   绝不返回 allow_once，亦绝不写入 blockedReason/firstStopCause 或触发强停；
 * - 回合进行中（!endTurnLatched）保持既有窄放行 / 工具级 reject_once / fail-closed 强停语义。
 */
export async function dispatchAcpServerRequest(
  input: DispatchAcpServerRequestInput,
): Promise<void> {
  const { transport, req } = input;
  const params =
    req.params && typeof req.params === 'object' && !Array.isArray(req.params)
      ? (req.params as Record<string, unknown>)
      : {};
  const reqSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : null;

  if (reqSessionId && input.expectedSessionId && reqSessionId !== input.expectedSessionId) {
    await transport.sendError(req.id, -32602, 'Invalid params: sessionId mismatch').catch(() => {});
    return;
  }

  if (req.method === 'session/request_permission') {
    if (input.endTurnLatched) {
      await sendBoundedPermissionCancelReply({
        transport,
        requestId: req.id,
        remainingBudgetMs: input.remainingStopBudget(),
      });
      return;
    }

    // 在首次 await 前同步完成权限分流与拒绝计数原子占用，杜绝并发穿透熔断上限
    const decision = evaluateAcpPermissionRequest({
      params,
      sessionId: input.sessionId,
      promptWriteState: input.promptWriteState,
      firstStopCause: input.firstStopCause,
      peerToolApproval: input.peerToolApproval,
      injectedMcpServers: input.injectedMcpServers,
      toolCallMetaById: input.toolCallMetaById,
      tracker: input.tracker,
      maxDenials: input.maxDenials,
      maxTotalDenials: input.maxTotalDenials,
    });

    if (decision.action === 'allow_once') {
      await transport
        .sendResponse(req.id, { outcome: { outcome: 'selected', optionId: decision.optionId } })
        .catch(() => {});
      return;
    }

    if (decision.action === 'reject_once') {
      input.onRejectOnceActivity(decision.activityLabel);
      await transport
        .sendResponse(req.id, { outcome: { outcome: 'selected', optionId: decision.optionId } })
        .catch(() => {});
      return;
    }

    const wasStoppedBefore = input.firstStopCause !== null;
    if (!wasStoppedBefore) {
      // 同步锁存首因并立即建立唯一单调总停止截止，后续回复切片与停稳共享同一截止
      input.onBlockedCancel(decision.message);
    }
    await sendBoundedPermissionCancelReply({
      transport,
      requestId: req.id,
      remainingBudgetMs: input.remainingStopBudget(),
    });
    if (!wasStoppedBefore) {
      input.onRequestStop('interaction_unavailable');
    }
    return;
  }

  await transport.sendError(req.id, -32601, `Method not found: ${req.method}`).catch(() => {});
}
