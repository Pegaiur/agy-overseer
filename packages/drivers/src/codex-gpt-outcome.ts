// packages/drivers/src/codex-gpt-outcome.ts — Codex 终态规范化、严格完成态边界、报告写盘与停稳收尾

import fs from 'node:fs';
import path from 'node:path';
import {
  mergeRunLiveness,
  resolveUnsettledStopReason,
  stripTopLevelOvsrActionFences,
  type DriverRunOutcomePort,
  type InteractionBreakerLimitKind,
  type InteractionSummary,
  type RunLiveness,
  type StopEvidence,
} from '@ovsr/protocol';
import { isStopEvidenceSettled, writeFileAtomicSync } from '@ovsr/platform';
import { ensureAnchoredRunArchiveDir, isValidArchiveRunId } from './run-archive-path.ts';
import {
  CODEX_PREVIEW_MAX_CHARS,
  buildCodexInteractionLimitOutcome,
  collectCodexFinalReport,
  extractThreadIdFromPayload,
  extractTurnOutcomeFromThread,
  nonEmptyString,
  trimCodexReportEdges,
  type CodexAgentItemRecord,
} from './codex-gpt-protocol.ts';

export function isSafeSingleRunSegment(runId: string): boolean {
  return isValidArchiveRunId(runId);
}

/** 规范化 Codex 轮次状态码（去空白并小写化），空值返回 null。 */
export function normalizeCodexTerminalStatus(status: string | null | undefined): string | null {
  if (typeof status !== 'string') return null;
  const normalized = status.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/** 判断规范化后的 Codex 状态是否属于已确认终态（严禁将 unknown 或未知状态视为终态）。 */
export function isConfirmedCodexTerminalStatus(status: string | null | undefined): boolean {
  const normalized = normalizeCodexTerminalStatus(status);
  return (
    normalized === 'completed' ||
    normalized === 'interrupted' ||
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'failed' ||
    normalized === 'error'
  );
}

export function buildCodexDisposedOutcome(
  bindingPatch: Readonly<Record<string, unknown>>,
): DriverRunOutcomePort {
  return {
    status: 'unknown',
    reason: 'connection_lost',
    message: '驱动停机已释放本地连接。',
    bindingPatch,
  };
}

export function buildCodexCompletedOutcome(params: {
  readonly runId: string;
  readonly runsDir?: string;
  /** 为 true 时跳过驱动侧 report.md 落盘，由 Sidecar 唯一归档。 */
  readonly skipReportWrite?: boolean;
  readonly reportText: string;
  readonly effectiveEphemeral: boolean;
  readonly threadId: string | null;
  readonly bindingPatch: Record<string, unknown>;
  readonly platform?: NodeJS.Platform;
}): DriverRunOutcomePort {
  const reportContent = trimCodexReportEdges(params.reportText);
  // 保留首行水平缩进以对齐 report.md、reportText 动作解析与顶层围栏剥离口径
  const stripped = stripTopLevelOvsrActionFences(reportContent);
  const resultPreview = stripped.slice(0, CODEX_PREVIEW_MAX_CHARS);
  const summary = resultPreview || undefined;
  const preview = stripped.length > 0 ? stripped : undefined;
  const bytes = Buffer.byteLength(reportContent, 'utf8');
  const evidence: Record<string, unknown>[] = [];
  if (!params.effectiveEphemeral && params.threadId) {
    evidence.push({ kind: 'codex_thread', uri: `codex://threads/${params.threadId}` });
  }

  let reportPath: string | undefined;
  if (params.skipReportWrite !== true && nonEmptyString(params.runsDir)) {
    try {
      const anchored = ensureAnchoredRunArchiveDir(
        params.runsDir!,
        params.runId,
        params.platform ?? process.platform,
      );
      if (!anchored.ok) {
        throw new Error(`拒绝写入越界报告产物：${anchored.message}`);
      }
      reportPath = path.join(anchored.runDir, 'report.md');
      try {
        if (fs.lstatSync(reportPath).isSymbolicLink()) {
          throw new Error('report.md 不得为符号链接。');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      writeFileAtomicSync(reportPath, reportContent, { encoding: 'utf8' });
    } catch (err) {
      return {
        status: 'failed',
        reason: 'artifact_write_failed',
        message: `远端已完成，但本地写入 Codex 报告（report.md）失败：${err instanceof Error ? err.message : String(err)}`,
        ...(preview !== undefined ? { preview } : {}),
        endTurnReceived: true,
        bindingPatch: params.bindingPatch,
        result: {
          bytes,
          preview: resultPreview,
          evidence,
          originalStatus: 'completed',
          originalReason: 'completed',
        },
      };
    }
  }

  return {
    status: 'completed',
    reason: 'completed',
    reportText: reportContent,
    summary,
    ...(preview !== undefined ? { preview } : {}),
    endTurnReceived: true,
    bindingPatch: params.bindingPatch,
    result: {
      bytes,
      preview: resultPreview,
      ...(reportPath ? { reportPath } : {}),
      evidence,
    },
  };
}

/** 汇总 Codex 会话退出证据、告警、活性快照与交互拒收摘要；主进程或回读进程任一未确认停稳时强制按 residualRisk 降级为 unknown 保留占位。 */
export function finalizeCodexSessionOutcome(params: {
  readonly baseOutcome: DriverRunOutcomePort;
  readonly mainEvidence: StopEvidence;
  readonly readbackStopEvidence: StopEvidence | null;
  readonly warnings: readonly string[];
  readonly liveness?: RunLiveness;
  readonly interaction?: InteractionSummary;
}): DriverRunOutcomePort {
  const { baseOutcome, mainEvidence, readbackStopEvidence, warnings, liveness, interaction } = params;
  const mainSettled = isStopEvidenceSettled(mainEvidence);
  const readbackSettled = readbackStopEvidence ? isStopEvidenceSettled(readbackStopEvidence) : true;
  const mergedLiveness = mergeRunLiveness(liveness, baseOutcome.result?.['liveness']);
  const mergedResult: Record<string, unknown> = {
    ...(baseOutcome.result ?? {}),
    ...(warnings.length > 0 ? { warnings: [...new Set(warnings)] } : {}),
    ...(mergedLiveness ? { liveness: mergedLiveness } : {}),
    ...(interaction && baseOutcome.result?.['interaction'] === undefined
      ? { interaction }
      : {}),
  };

  if (!mainSettled || !readbackSettled) {
    const unsettledEvidence = !mainSettled ? mainEvidence : readbackStopEvidence!;
    return {
      ...baseOutcome,
      status: 'unknown',
      reason: resolveUnsettledStopReason({ residualRisk: unsettledEvidence.residualRisk }),
      preStartBlocked: undefined,
      stopEvidence: unsettledEvidence,
      result: {
        ...mergedResult,
        originalStatus: mergedResult['originalStatus'] ?? baseOutcome.status,
        originalReason: mergedResult['originalReason'] ?? baseOutcome.reason,
      },
    };
  }
  return { ...baseOutcome, stopEvidence: mainEvidence, result: mergedResult };
}

/** 构造发送前即超过执行截止时间的标准阻断结果（preStartBlocked: true）。 */
export function buildCodexPreStartDeadlineOutcome(
  bindingPatch: Readonly<Record<string, unknown>>,
): DriverRunOutcomePort {
  return {
    status: 'blocked',
    reason: 'deadline_exceeded',
    message: 'Codex 运行在发送前已超过执行截止时间。',
    preStartBlocked: true,
    bindingPatch,
  };
}

/** 归拢 Codex 会话顶层 catch 异常的终态结果与停止原因（发送前取消 / 未知断连 / 启动失败）。 */
export function resolveCodexCaughtSessionOutcome(params: {
  readonly err: unknown;
  readonly sentTurnStart: boolean;
  readonly bindingPatch: Readonly<Record<string, unknown>>;
}): { readonly outcome: DriverRunOutcomePort; readonly stopCause: string } {
  const { err, sentTurnStart, bindingPatch } = params;
  const message = err instanceof Error ? err.message : String(err);
  if (!sentTurnStart && err instanceof Error && err.name === 'CancelledBeforeSendAbort') {
    return {
      outcome: {
        status: 'cancelled',
        reason: 'cancelled_before_send',
        message,
        bindingPatch,
      },
      stopCause: 'cancelled',
    };
  }
  return {
    outcome: {
      status: sentTurnStart ? 'unknown' : 'failed',
      reason: sentTurnStart ? 'connection_lost' : 'codex_session_error',
      message,
      preStartBlocked: !sentTurnStart ? true : undefined,
      bindingPatch,
    },
    stopCause: 'error',
  };
}

/**
 * 归拢 Codex 轮次非完成态收口：
 * - 严格限定仅规范化后的 completed 返回 null（允许进入成功报告写盘路径）；
 * - null、外部中断、执行失败以及 unknown/未知远端状态均在此收口，绝不滑入报告写盘或释放锁。
 */
export function resolveCodexNonCompletedOutcome(params: {
  readonly turnTerminalStatus: string | null;
  readonly turnTerminalError: string | null;
  readonly interactionLoopBroken: boolean;
  readonly interactionSummary?: InteractionSummary;
  readonly interactionLimitKind?: InteractionBreakerLimitKind | null;
  readonly maxConsecutiveDenials?: number;
  readonly maxTotalDenials?: number;
  readonly consecutiveInteractionDenials?: number;
  readonly maxInteractionDenials?: number;
  readonly liveness?: RunLiveness;
  readonly bindingPatch: Readonly<Record<string, unknown>>;
}): { readonly outcome: DriverRunOutcomePort; readonly stopCause: string } | null {
  const { turnTerminalStatus, turnTerminalError, interactionLoopBroken, bindingPatch } = params;
  const normalizedStatus = normalizeCodexTerminalStatus(turnTerminalStatus);
  if (normalizedStatus === null) {
    if (interactionLoopBroken) {
      const maxConsecutive = params.maxConsecutiveDenials ?? params.maxInteractionDenials ?? 5;
      const maxTotal = params.maxTotalDenials ?? 15;
      const fallbackCount = params.consecutiveInteractionDenials ?? maxConsecutive + 1;
      const summary: InteractionSummary = params.interactionSummary ?? {
        consecutiveDenied: fallbackCount,
        totalDenied: fallbackCount,
        writeDenied: 0,
        tripped: true,
      };
      return {
        outcome: buildCodexInteractionLimitOutcome({
          summary,
          limitKind: params.interactionLimitKind ?? 'consecutive',
          maxConsecutive,
          maxTotal,
          bindingPatch,
          liveness: params.liveness,
        }),
        stopCause: 'interaction_unavailable',
      };
    }
    return {
      outcome: {
        status: 'unknown',
        reason: 'turn_timeout',
        message: '达到 Codex 硬时间上限且未观测到终态。',
        bindingPatch,
      },
      stopCause: 'turn_timeout',
    };
  }
  if (normalizedStatus === 'completed') {
    return null;
  }
  if (
    normalizedStatus === 'interrupted' ||
    normalizedStatus === 'cancelled' ||
    normalizedStatus === 'canceled'
  ) {
    return {
      outcome: {
        status: 'cancelled',
        reason: 'interrupted_in_desktop',
        message: 'Codex 轮次在外部桌面端被中断。',
        bindingPatch,
      },
      stopCause: 'interrupted',
    };
  }
  if (normalizedStatus === 'failed' || normalizedStatus === 'error') {
    return {
      outcome: {
        status: 'failed',
        reason: 'turn_failed',
        message: turnTerminalError ?? 'Codex 轮次执行失败。',
        bindingPatch,
      },
      stopCause: 'turn_failed',
    };
  }
  return {
    outcome: {
      status: 'unknown',
      reason: 'turn_status_unknown',
      message: `Codex 轮次返回无法确认完成的状态（${turnTerminalStatus}），保留占位待核实。`,
      bindingPatch,
    },
    stopCause: 'turn_status_unknown',
  };
}

/** 校验只读回读结果的 threadId 一致性并提取目标 turn 的终态文本与已确认终态标记（unknown 绝不标为终态）。 */
export function extractMatchedCodexTurnReadback(params: {
  readonly rawRead: unknown;
  readonly expectedThreadId: string | null;
  readonly targetTurnId: string;
}): { readonly status: string | null; readonly finalText: string; readonly isTerminal: boolean } | null {
  const readTid = extractThreadIdFromPayload(params.rawRead);
  if (readTid && params.expectedThreadId && readTid !== params.expectedThreadId) {
    return null;
  }
  const extracted = extractTurnOutcomeFromThread(params.rawRead, params.targetTurnId);
  if (!extracted.found) return null;
  const normalizedStatus = normalizeCodexTerminalStatus(extracted.status);
  const isTerminal = !extracted.isActive && isConfirmedCodexTerminalStatus(normalizedStatus);
  return {
    status: normalizedStatus ?? extracted.status,
    finalText: extracted.finalText,
    isTerminal,
  };
}

/** 轮次循环退出后的统一终态分流：仅规范化后的 completed 可进入报告写盘，其余按严格边界收口。 */
export async function settleCodexTurnAfterLoop(params: {
  readonly runId: string;
  readonly runsDir?: string;
  /** 为 true 时跳过驱动侧 report.md 落盘，由 Sidecar 唯一归档。 */
  readonly skipReportWrite?: boolean;
  readonly effectiveEphemeral: boolean;
  readonly threadId: string | null;
  readonly turnTerminalStatus: string | null;
  readonly turnTerminalError: string | null;
  readonly interactionLoopBroken: boolean;
  readonly interactionSummary?: InteractionSummary;
  readonly interactionLimitKind?: InteractionBreakerLimitKind | null;
  readonly maxConsecutiveDenials?: number;
  readonly maxTotalDenials?: number;
  readonly consecutiveInteractionDenials?: number;
  readonly maxInteractionDenials?: number;
  readonly liveness?: RunLiveness;
  readonly agentItems: readonly CodexAgentItemRecord[];
  readonly turnFallbackOutputText: string | null;
  readonly bindingPatch: Record<string, unknown>;
  readonly readFallbackFinalText?: () => Promise<string | null>;
  readonly platform?: NodeJS.Platform;
}): Promise<{ readonly outcome: DriverRunOutcomePort; readonly stopCause: string }> {
  const nonCompleted = resolveCodexNonCompletedOutcome({
    turnTerminalStatus: params.turnTerminalStatus,
    turnTerminalError: params.turnTerminalError,
    interactionLoopBroken: params.interactionLoopBroken,
    interactionSummary: params.interactionSummary,
    interactionLimitKind: params.interactionLimitKind,
    maxConsecutiveDenials: params.maxConsecutiveDenials,
    maxTotalDenials: params.maxTotalDenials,
    consecutiveInteractionDenials: params.consecutiveInteractionDenials,
    maxInteractionDenials: params.maxInteractionDenials,
    liveness: params.liveness,
    bindingPatch: params.bindingPatch,
  });
  if (nonCompleted) {
    return nonCompleted;
  }

  let finalReport = collectCodexFinalReport(params.agentItems, params.turnFallbackOutputText);
  if (finalReport.length === 0 && params.readFallbackFinalText) {
    const fallbackText = await params.readFallbackFinalText();
    if (fallbackText && fallbackText.length > 0) {
      finalReport = fallbackText;
    }
  }
  if (finalReport.length === 0) {
    return {
      outcome: {
        status: 'unknown',
        reason: 'empty_output',
        message: 'Codex 轮次完成但未产出有效终稿。',
        bindingPatch: params.bindingPatch,
      },
      stopCause: 'empty_output',
    };
  }

  return {
    outcome: buildCodexCompletedOutcome({
      runId: params.runId,
      runsDir: params.runsDir,
      skipReportWrite: params.skipReportWrite,
      reportText: finalReport,
      effectiveEphemeral: params.effectiveEphemeral,
      threadId: params.threadId,
      bindingPatch: params.bindingPatch,
      platform: params.platform,
    }),
    stopCause: 'completed',
  };
}
