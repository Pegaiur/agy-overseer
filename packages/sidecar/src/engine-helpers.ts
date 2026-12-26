// packages/sidecar/src/engine-helpers.ts — CaseEngine 辅助模块（产物落盘、证据合并、.done 信号与 pendingWakes 补发）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeliveredContextMetadata,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  DriverStartHooksPort,
  EphemeralTriState,
  ImageAttachmentSpec,
  PeerToolApprovalRule,
  PendingWake,
  ReviewBasis,
  RunAccess,
  RunStatusSnapshotPort,
  SignalsPort,
  StopEvidence,
  StoreSettlementPortInput,
  StoreSettlementPortResult,
  WorktreeAttachment,
  WorktreeFreezeResult,
} from '@ovsr/protocol';
import { isActiveRunStatus, parseOvsrAction } from '@ovsr/protocol';
import { foldPathKey, isStopEvidenceSettled, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import type { StoreHandle } from '@ovsr/store';
import {
  DIAGNOSTIC_MESSAGE_MAX_CHARS,
  SETTLEMENT_REPORT_PREVIEW_LIMIT,
  SETTLEMENT_SUMMARY_PREVIEW_LIMIT,
  buildEarlyExitSettlementInput,
  isUnstartedBoundRun,
  mergeStopEvidence,
  resolveOutcomeSettlement,
  sanitizeDiagnosticMessage,
  truncateSettlementText,
} from './settlement-diagnostics.ts';

export const SUMMARY_PREVIEW_LIMIT = SETTLEMENT_SUMMARY_PREVIEW_LIMIT;
export const REPORT_PREVIEW_LIMIT = SETTLEMENT_REPORT_PREVIEW_LIMIT;
export const STOP_SETTLEMENT_WAIT_MS = 500;
export const SHUTDOWN_SIGNAL_WAIT_MS = 200;

export {
  DIAGNOSTIC_MESSAGE_MAX_CHARS,
  buildEarlyExitSettlementInput,
  isUnstartedBoundRun,
  mergeStopEvidence,
  resolveOutcomeSettlement,
  sanitizeDiagnosticMessage,
};

export class CancelledBeforeSendAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CancelledBeforeSendAbort';
  }
}

export interface RunArtifactWriter {
  writeReport(runId: string, content: string): Promise<string | null> | string | null;
}

export interface EngineActivityCounts {
  readonly activeRuns: number;
  readonly activeCases: number;
  readonly waitingCases: number;
  readonly inFlightTasks: number;
}

export interface EngineRuntimeCounts {
  readonly activeHandles: number;
  readonly runTasks: number;
  readonly runQueues: number;
  readonly pendingHandovers: number;
  readonly peerGrants: number;
  readonly peerChildWaiters: number;
  readonly peerChildToParent: number;
}

export interface MultiSettlementExtras {
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly freezeResult: WorktreeFreezeResult | null;
  readonly reviewBasis: ReviewBasis | null;
  readonly rawReport: string | undefined;
  readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
}

export function truncateText(text: string | undefined, maxChars: number): string | undefined {
  return truncateSettlementText(text, maxChars);
}

export function isValidDriverHandle(value: unknown): value is DriverRunHandlePort {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj['runId'] === 'string' &&
    typeof obj['stop'] === 'function' &&
    typeof obj['wait'] === 'function' &&
    obj['capabilities'] !== null &&
    typeof obj['capabilities'] === 'object'
  );
}

export function raceWithTimeout(
  tasks: readonly Promise<unknown>[],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve();
    }, timeoutMs);
    void Promise.allSettled(tasks).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createFsArtifactWriter(runsDir: string): RunArtifactWriter {
  const realRunsRoot = realpathSafe(runsDir);
  return {
    writeReport(runId: string, content: string): string {
      if (
        typeof runId !== 'string' ||
        runId.length === 0 ||
        runId === '.' ||
        runId === '..' ||
        /[\\/\x00-\x1f\x7f]/.test(runId)
      ) {
        throw new Error(`非法 runId，拒绝越界写入报告：${JSON.stringify(runId)}`);
      }
      const expectedDir = path.join(realRunsRoot, runId);
      if (
        !isWithinRootWin(expectedDir, realRunsRoot) ||
        foldPathKey(expectedDir) === foldPathKey(realRunsRoot)
      ) {
        throw new Error('报告目录超出 runsDir 边界，已拒绝写入。');
      }
      if (fs.existsSync(expectedDir) && fs.lstatSync(expectedDir).isSymbolicLink()) {
        throw new Error('报告目录不得为符号链接或 Junction。');
      }
      fs.mkdirSync(expectedDir, { recursive: true });
      const dir = realpathSafe(expectedDir);
      if (foldPathKey(dir) !== foldPathKey(expectedDir)) {
        throw new Error('报告目录真实路径偏离预期 runsDir 边界，已拒绝写入。');
      }
      const filePath = path.join(dir, 'report.md');
      if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
        throw new Error('report.md 不得为符号链接。');
      }
      const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
      return filePath;
    },
  };
}

export interface ArtifactWriteOutcome {
  readonly artifactPath: string | null;
  readonly failed: boolean;
  readonly errorMessage?: string;
}

/** 事务外写冻结产物报告；失败返回显式错误，严禁静默降级为成功。 */
export async function writeFrozenReportArtifact(
  writer: RunArtifactWriter | undefined,
  runId: string,
  rawReport: string | undefined,
): Promise<ArtifactWriteOutcome> {
  if (!rawReport || !writer) {
    return { artifactPath: null, failed: false };
  }
  try {
    const written = await writer.writeReport(runId, rawReport);
    if (typeof written === 'string' && written.length > 0) {
      return { artifactPath: written, failed: false };
    }
    return { artifactPath: null, failed: true, errorMessage: '冻结产物写入器未返回有效路径。' };
  } catch (err) {
    return {
      artifactPath: null,
      failed: true,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

async function emitSingleWake(signals: SignalsPort, wake: PendingWake): Promise<void> {
  if (wake.scope === 'run') {
    await signals.writeDone(wake.runId, {
      v: 1,
      runId: wake.runId,
      status: wake.status,
      endedAt: wake.createdAt,
    });
    return;
  }
  await signals.writeDone(wake.waitId, {
    v: 1,
    runId: wake.caseId,
    status: wake.status,
    endedAt: wake.createdAt,
  });
}

/** 补发全部未清除 pendingWakes，仅对发射成功的条目按 caseId 清除。 */
export async function flushStorePendingWakes(
  store: StoreHandle,
  signals: SignalsPort,
): Promise<{ readonly emitted: number; readonly failed: number }> {
  const entries = store.listPendingWakes();
  if (entries.length === 0) return { emitted: 0, failed: 0 };

  const clearedByCase = new Map<string, string[]>();
  const seenKeys = new Set<string>();
  let emitted = 0;
  let failed = 0;

  for (const entry of entries) {
    if (seenKeys.has(entry.wake.key)) continue;
    seenKeys.add(entry.wake.key);
    try {
      await emitSingleWake(signals, entry.wake);
      const list = clearedByCase.get(entry.caseId) ?? [];
      list.push(entry.wake.key);
      clearedByCase.set(entry.caseId, list);
      emitted += 1;
    } catch {
      failed += 1;
    }
  }

  for (const [caseId, wakeKeys] of clearedByCase.entries()) {
    try {
      store.clearPendingWakes({ caseId, wakeKeys });
    } catch {
      // 忽略清除失败，留待下次启动重试
    }
  }

  return { emitted, failed };
}

/** 发射结算后 Run 级与 Case 段级 .done 信号。 */
export function buildSettlementSignalTasks(
  signals: SignalsPort,
  settled: StoreSettlementPortResult,
  segment: number,
): Promise<unknown> {
  const endedAt = new Date().toISOString();
  const tasks: Array<Promise<unknown>> = [
    signals
      .writeDone(settled.runId, {
        v: 1,
        runId: settled.runId,
        status: settled.runStatus,
        endedAt,
      })
      .catch(() => {}),
  ];

  const caseSignalStatus =
    settled.caseState === 'closed'
      ? 'completed'
      : settled.caseState === 'waiting'
        ? 'awaiting_human'
        : null;
  if (caseSignalStatus) {
    tasks.push(
      signals
        .writeDone(`${settled.caseId}.s${segment}`, {
          v: 1,
          runId: settled.runId,
          status: caseSignalStatus,
          endedAt,
        })
        .catch(() => {}),
    );
  }
  return Promise.all(tasks);
}

/** 构造 single Run 终态结算事务载荷（复用 settlement-diagnostics.ts，保留单发显式 ovsrAction 与 deliveryPayload）。 */
export function buildOutcomeSettlementInput(params: {
  readonly runId: string;
  readonly instanceId: string;
  readonly current: RunStatusSnapshotPort;
  readonly outcome: DriverRunOutcomePort;
  readonly recordedStopEvidence: StopEvidence | undefined;
  readonly stopErrored?: boolean;
  readonly stopError?: string | null;
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly freezeResult?: WorktreeFreezeResult | null;
  readonly reviewBasis?: ReviewBasis | null;
  readonly summary: string | undefined;
  readonly preview: string | undefined;
  readonly rawReport?: string;
  readonly stoppedDuringSettlement: boolean;
  readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
}): StoreSettlementPortInput {
  const {
    runId,
    instanceId,
    current,
    outcome,
    recordedStopEvidence,
    stopErrored,
    stopError,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    summary,
    preview,
    rawReport,
    stoppedDuringSettlement,
    fallbackToolEvents,
  } = params;

  const resolved = resolveOutcomeSettlement({
    current,
    outcome,
    recordedStopEvidence,
    stopErrored,
    stopError,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    summary,
    preview,
    includeReportPathAlias: false,
    fallbackToolEvents,
  });

  // single 模板统一基于完整报告解析 ovsr-action（保留显式 outcome.ovsrAction 以兼容单测注入；endTurnReceived=false 严禁按完整报告裁决）
  let resolvedOvsrAction: StoreSettlementPortInput['ovsrAction'] = null;
  if (!artifactWriteFailed && !resolved.hasUnsettledEvidence && resolved.effectiveStatus === 'completed') {
    if (outcome.endTurnReceived === false) {
      resolvedOvsrAction = { valid: false };
    } else if (outcome.ovsrAction !== undefined) {
      resolvedOvsrAction = outcome.ovsrAction;
    } else if (rawReport !== undefined) {
      const parsed = parseOvsrAction(rawReport, {
        completeConfirmed: true,
        turnContext: { stage: 'single' },
      });
      if (!parsed.ok) {
        resolvedOvsrAction = { valid: false };
      } else if (parsed.action) {
        resolvedOvsrAction = {
          action: parsed.action.action,
          ...(parsed.action.action === 'complete' && parsed.action.outcome
            ? { outcome: parsed.action.outcome }
            : {}),
          ...(parsed.action.action === 'ask_human'
            ? {
                question: parsed.action.question,
                ...(parsed.action.options ? { options: parsed.action.options } : {}),
              }
            : {}),
          valid: true,
        };
      }
    }
  }

  return {
    runId,
    instanceId,
    status: resolved.effectiveStatus,
    reason: resolved.effectiveReason,
    bindingPatch: outcome.bindingPatch,
    result: resolved.resultPayload,
    stopEvidence: resolved.mergedEvidence,
    ovsrAction: resolvedOvsrAction,
    stoppedDuringSettlement,
    preStartBlocked: resolved.isPreStartBlocked,
    refundBudget: resolved.refundBudget,
    deliveryPayload:
      resolved.isCancelledBeforeSend || resolved.isPreStartBlocked
        ? null
        : {
            runId,
            status: resolved.effectiveStatus,
            ...(resolved.effectiveReason !== null ? { reason: resolved.effectiveReason } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(preview !== undefined ? { preview } : {}),
            ...(artifactPath !== null ? { artifactPath } : {}),
            ...(reviewBasis ? { reviewBasis } : {}),
            ...(freezeResult
              ? {
                  filesPath: freezeResult.filesPath,
                  diffPath: freezeResult.diffPath,
                  outOfScope: freezeResult.manifest.outOfScope,
                  ...(freezeResult.manifest.scopeGaps && freezeResult.manifest.scopeGaps.length > 0
                    ? { scopeGaps: freezeResult.manifest.scopeGaps }
                    : {}),
                }
              : {}),
          },
  };
}

/**
 * 重读账本并严格按最终真实状态划分 stoppedRunIds / unresolvedRunIds：
 * - 未具备本地停止能力（external）且未由本地执行停稳的 Run 严禁列入 stoppedRunIds；
 * - 仍在途、unknown 未释放、未停稳证据或未核实外部停稳的 Run 归入 unresolvedRunIds；
 * - external 驱动在等待窗口内自然完成时如实披露 runStates，绝不伪造本地停止成功。
 */
export function buildFinalStopReceipt(params: {
  readonly store: StoreHandle;
  readonly requestId: string;
  readonly caseId: string;
  readonly targetRunIds: readonly string[];
  readonly fallbackRevision: number;
  readonly externalBlockedRuns: ReadonlySet<string>;
  readonly isAdapterExternal?: (adapterId: string) => boolean;
  readonly getRecordedStopEvidence: (runId: string) => StopEvidence | undefined;
}): Record<string, unknown> {
  const {
    store,
    requestId,
    caseId,
    targetRunIds,
    fallbackRevision,
    externalBlockedRuns,
    isAdapterExternal,
    getRecordedStopEvidence,
  } = params;

  const stoppedRunIds: string[] = [];
  const unresolvedRunIds: string[] = [];
  const runStates: Record<string, string> = {};

  for (const targetRunId of targetRunIds) {
    const latest = store.queryRunStatus(targetRunId);
    if (!latest) continue;
    runStates[targetRunId] = latest.status;

    const recordedEv = getRecordedStopEvidence(targetRunId) ?? latest.stopEvidence;
    const isCancelledBeforeSend =
      latest.status === 'cancelled' && latest.reason === 'cancelled_before_send';
    const hasUnsettled = recordedEv != null && !isStopEvidenceSettled(recordedEv);
    const isExternalOnly =
      !isCancelledBeforeSend &&
      (externalBlockedRuns.has(targetRunId) ||
        (isAdapterExternal ? isAdapterExternal(latest.adapter) : false));
    const isUnresolved =
      isActiveRunStatus(latest.status) ||
      latest.isUnresolvedUnknown ||
      hasUnsettled ||
      (!isCancelledBeforeSend && latest.status === 'cancelled' && recordedEv == null);

    if (isUnresolved) {
      unresolvedRunIds.push(targetRunId);
    } else if (!isExternalOnly) {
      stoppedRunIds.push(targetRunId);
    }
  }

  const latestCase = store.queryCaseStatus(caseId);
  return {
    accepted: true,
    requestId,
    caseId,
    targetRunIds: [...targetRunIds],
    stoppedRunIds,
    unresolvedRunIds,
    runStates,
    revision: latestCase?.revision ?? fallbackRevision,
    ...(latestCase ? { state: latestCase.state, segment: latestCase.segment } : {}),
  };
}

export interface StartContextLaunchMeta {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly brief: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly ephemeral?: boolean;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly independentBlind?: boolean;
  readonly checkoutKey?: string;
  readonly workerId?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly sessionDir?: string;
  readonly keepSessionDir?: boolean;
  readonly memberSlot?: number;
  readonly threadId?: string;
  readonly expectedLastTurnId?: string;
  readonly expectEmptyThreadHistory?: boolean;
  readonly projectName?: string;
  readonly fallbackProjectName?: string;
  readonly threadTitle?: string;
  readonly sessionMeta?: Readonly<Record<string, unknown>> | null;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly inlinePeerActive?: boolean;
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
}

export interface PreparedPromptBundle {
  readonly rawPrompt: string;
  readonly caseContextEmbeddedInRawPrompt: true;
  readonly pendingDeliveryMeta: DeliveredContextMetadata;
  readonly entryPaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly images?: readonly ImageAttachmentSpec[];
  readonly skipCaseSourceRun?: boolean;
}

/** 构造驱动启动上下文及 bound / beforeSend / started / assertCurrent 生命周期回调。 */
export function buildDriverStartContext(params: {
  readonly req: StartContextLaunchMeta;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly runsDir?: string;
  readonly worktree?: WorktreeAttachment;
  readonly preparedPrompt?: PreparedPromptBundle;
  readonly enqueueRunOp: <T>(runId: string, op: () => Promise<T> | T) => Promise<T>;
  readonly assertEligible: (runId: string, caseId: string, segment: number) => void;
  readonly onActivity?: DriverStartHooksPort['onActivity'];
  readonly onAfterStarted?: (runId: string, startedActivityText?: string) => void;
}): DriverStartContextPort {
  const {
    req,
    instanceId,
    store,
    runsDir,
    worktree,
    preparedPrompt,
    enqueueRunOp,
    assertEligible,
    onActivity,
    onAfterStarted,
  } = params;
  const { runId, caseId, segment } = req;

  return {
    runId,
    instanceId,
    caseId,
    segment,
    memberId: req.memberId,
    role: req.role,
    adapter: req.adapter,
    purpose: req.purpose,
    access: req.access,
    brief: req.brief,
    ephemeralTriState: req.ephemeralTriState,
    cwd: worktree?.worktreeCwd ?? req.cwd,
    cwdRel: worktree?.cwdRel ?? req.cwdRel,
    ...(runsDir ? { runsDir } : {}),
    ...(worktree ? { worktree } : {}),
    ...(preparedPrompt
      ? {
          rawPrompt: preparedPrompt.rawPrompt,
          caseContextEmbeddedInRawPrompt: preparedPrompt.caseContextEmbeddedInRawPrompt,
          pendingDeliveryMeta: preparedPrompt.pendingDeliveryMeta,
          ...(preparedPrompt.entryPaths ? { entryPaths: preparedPrompt.entryPaths } : {}),
          ...(preparedPrompt.scope ? { scope: preparedPrompt.scope } : {}),
          ...(preparedPrompt.imagePaths ? { imagePaths: preparedPrompt.imagePaths } : {}),
          ...(preparedPrompt.images ? { images: preparedPrompt.images } : {}),
        }
      : {
          ...(req.entryPaths ? { entryPaths: req.entryPaths } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.imagePaths ? { imagePaths: req.imagePaths } : {}),
        }),
    ...(!preparedPrompt?.skipCaseSourceRun && req.sourceRunId ? { sourceRunId: req.sourceRunId } : {}),
    ...(!preparedPrompt?.skipCaseSourceRun && req.sourceMode ? { sourceMode: req.sourceMode } : {}),
    ...(req.resumeSessionId ? { resumeSessionId: req.resumeSessionId } : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    ...(req.sessionKey ? { sessionKey: req.sessionKey } : {}),
    ...(req.sessionDir ? { sessionDir: req.sessionDir } : {}),
    ...(req.keepSessionDir !== undefined ? { keepSessionDir: req.keepSessionDir } : {}),
    ...(req.memberSlot !== undefined ? { memberSlot: req.memberSlot } : {}),
    ...(req.threadId ? { threadId: req.threadId } : {}),
    ...(req.expectedLastTurnId ? { expectedLastTurnId: req.expectedLastTurnId } : {}),
    ...(req.expectEmptyThreadHistory ? { expectEmptyThreadHistory: true } : {}),
    ...(req.ephemeral !== undefined ? { ephemeral: req.ephemeral } : {}),
    ...(req.projectName ? { projectName: req.projectName } : {}),
    ...(req.fallbackProjectName ? { fallbackProjectName: req.fallbackProjectName } : {}),
    ...(req.threadTitle ? { threadTitle: req.threadTitle } : {}),
    ...(req.sessionMeta ? { sessionMeta: req.sessionMeta } : {}),
    ...(req.workerId ? { workerId: req.workerId } : {}),
    ...(req.memoryKey ? { memoryKey: req.memoryKey } : {}),
    ...(req.memoryScope !== undefined ? { memoryScope: req.memoryScope } : {}),
    ...(req.hermesHome ? { hermesHome: req.hermesHome } : {}),
    ...(req.independentBlind !== undefined ? { independentBlind: req.independentBlind } : {}),
    ...(req.checkoutKey ? { checkoutKey: req.checkoutKey } : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.thoughtLevel ? { thoughtLevel: req.thoughtLevel } : {}),
    ...(req.mode ? { mode: req.mode } : {}),
    ...(req.mcpServers && req.mcpServers.length > 0 ? { mcpServers: req.mcpServers } : {}),
    ...(req.peerToolApproval ? { peerToolApproval: req.peerToolApproval } : {}),
    ...(req.adapter !== 'codex-gpt' && req.deadlineAt !== undefined ? { deadlineAt: req.deadlineAt } : {}),
    hooks: {
      assertCurrent: async () => {
        await enqueueRunOp(runId, () => {
          assertEligible(runId, caseId, segment);
        });
      },
      onBound: async (binding) => {
        await enqueueRunOp(runId, () => {
          const current = store.queryRunStatus(runId);
          if (!current || !isActiveRunStatus(current.status)) return;
          // 仅落基础会话绑定，严禁修改 send_state 或写入 delivered* 元数据
          store.updateRunBinding({
            runId,
            instanceId,
            binding,
          });
        });
      },
      onBeforeSend: async (patch) => {
        // 严禁在 onBeforeSend 钩子内直接提交 cancelled_before_send 结算：
        // 若驱动已拉起真实子进程（如 agy-acp），仅抛出 CancelledBeforeSendAbort 让驱动/引擎先完成 8s 停稳再按真实停稳证据结算，
        // 避免子进程未停稳即提前放锁关案并吞弃 unknown 证据。
        await enqueueRunOp(runId, () => {
          assertEligible(runId, caseId, segment);
          if (patch?.sessionKey || patch?.memoryKey) {
            store.reserveKeys({
              runId,
              instanceId,
              sessionKey: patch.sessionKey,
              memoryKey: patch.memoryKey,
            });
          }
          store.markBeforeSend({
            runId,
            instanceId,
            binding: patch?.binding,
            turnId: patch?.turnId,
          });
        });
      },
      onStarted: async (patch) => {
        await enqueueRunOp(runId, () => {
          const current = store.queryRunStatus(runId);
          if (!current || !isActiveRunStatus(current.status)) return;
          const mergedExec: Record<string, unknown> = {
            ...(patch?.execution ?? {}),
            ...(req.inlinePeerActive !== undefined
              ? { inlinePeerActive: req.inlinePeerActive }
              : {}),
          };
          const bindingTurnId =
            typeof patch?.binding?.['turnId'] === 'string' &&
            (patch.binding['turnId'] as string).trim().length > 0
              ? (patch.binding['turnId'] as string).trim()
              : undefined;
          store.markStarted({
            runId,
            instanceId,
            activityText: patch?.activityText,
            execution: Object.keys(mergedExec).length > 0 ? mergedExec : patch?.execution,
            binding: patch?.binding,
            ...(bindingTurnId ? { turnId: bindingTurnId } : {}),
          });
          onAfterStarted?.(runId, patch?.activityText);
        });
      },
      ...(onActivity ? { onActivity } : {}),
    },
  };
}
