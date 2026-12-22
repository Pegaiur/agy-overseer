// 公共 ACP 进程生命周期与诚实终态仲裁层：供 agy-acp 与 hermes-acp 共用。
import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  extractTextPreview,
} from '../shared/contract.mjs';
import { normalizeWinPath } from '../shared/paths.mjs';
import { redactSensitiveText, truncateHeadTail } from '../shared/primitives.mjs';
import { makeStopEvidence } from '../platform/process-tree.mjs';
import {
  attachAcpLineReader,
  createAcpLineHandler,
  createAcpTransport,
  snapshotToolEvents,
} from './acp-transport.mjs';
import {
  closeAcpSession,
  initializeAcpSession,
  sendAcpCancel,
  startAcpPrompt,
} from './acp-session.mjs';
import { resolveUnifiedContext } from './source-context.mjs';

export function sanitizeShortText(raw, maxLen = 240) {
  const cleaned = redactSensitiveText(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return truncateHeadTail(cleaned, maxLen);
}

export function sanitizeErrorCode(raw, fallback = 'acp_start_failed') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/\0/g, '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

export function verifyDirectDir(projectRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim() || projectRoot.includes('\0')) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '主工作区项目根目录不存在或为空。');
  }
  const trimmed = projectRoot.trim();
  let st;
  try {
    st = fs.statSync(trimmed);
  } catch {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '主工作区项目根目录不存在或不可访问。');
  }
  if (!st.isDirectory()) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '主工作区项目根目录不是目录。');
  }
  const directRoot =
    process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(trimmed)
      ? normalizeWinPath(trimmed)
      : path.resolve(trimmed);
  return { dirtyScopedFiles: [], worktreePath: null, baseline: null, directRoot };
}

export function isStopClean(stopEvidence) {
  if (!stopEvidence) return false;
  if (stopEvidence.exitSeen === null && stopEvidence.closeSeen === null) return true;
  return (
    stopEvidence.exitSeen === true &&
    stopEvidence.closeSeen === true &&
    !stopEvidence.residualRisk
  );
}

export function raceWithTimeout(promises, timeoutMs, timeoutValue = false) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timeoutValue), Math.max(1, timeoutMs));
  });
  return Promise.race([...promises, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

/**
 * 冻结 direct 模式报告：优先委托 worktrees.freezeReport；否则要求显式有效 runsDir，拒绝回退至系统临时目录。
 */
export async function writeDirectReport(
  spec,
  worktrees,
  agentText,
  { beforeImages = [], driverLabel = 'acp' } = {},
) {
  if (worktrees && typeof worktrees.freezeReport === 'function') {
    return worktrees.freezeReport({
      runId: spec.runId,
      runsDir: spec.runsDir,
      reportText: agentText,
      beforeImages,
    });
  }
  if (typeof spec.runsDir !== 'string' || !spec.runsDir.trim()) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `[${driverLabel}] 缺少有效 runsDir，拒绝回退至系统临时目录写入报告。`,
    );
  }
  const runsRoot = spec.runsDir.trim();
  const rawDir = path.join(runsRoot, spec.runId);
  const runDir =
    process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(rawDir)
      ? normalizeWinPath(rawDir)
      : path.resolve(rawDir);
  await fs.promises.mkdir(runDir, { recursive: true });
  const rawReport = path.join(runDir, 'report.md');
  const reportPath =
    process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(rawReport)
      ? normalizeWinPath(rawReport)
      : path.resolve(rawReport);
  await fs.promises.writeFile(reportPath, agentText, 'utf8');
  return { reportPath, reportBytes: Buffer.byteLength(agentText, 'utf8'), beforeEvidences: [] };
}

function attachStopEvidence(resultObj, stopEvidence) {
  return {
    ...(resultObj && typeof resultObj === 'object' ? resultObj : {}),
    stopEvidence,
  };
}

function buildPreverifiedPrepared(workspaceAttach, ws, spec) {
  const worktreePath = workspaceAttach.worktreePath;
  const worktreeCwd = workspaceAttach.worktreeCwd || worktreePath;
  const cwdRel = workspaceAttach.cwdRel ?? ws?.cwdRel ?? '';
  const checkoutRoot = workspaceAttach.expectedCheckoutRoot ?? ws?.checkoutRoot ?? spec.project?.root ?? null;
  const commitRef = workspaceAttach.baselineCommit ?? ws?.plannedBaselineCommit ?? null;
  return {
    attached: true,
    kind: workspaceAttach.kind || 'worktree',
    worktreePath,
    worktreeCwd,
    cwdRel,
    checkoutRoot,
    repoKey: workspaceAttach.repoKey ?? ws?.repoKey ?? null,
    scope: workspaceAttach.scope ?? spec.input?.scope ?? [],
    dirtyScopedFiles: [],
    baseline: {
      projectRoot: checkoutRoot,
      cwd: worktreeCwd,
      cwdRel,
      commitRef,
      worktreePath,
      worktreeCwd,
    },
  };
}

const DEFAULT_EVIDENCE_LABELS = Object.freeze({
  worktree: '隔离工作树目录',
  diff: '完整 Diff (diff.patch)',
  files: '变更清单 (files.json)',
  report: (workerLabel) => `${workerLabel} 说明 (report.md)`,
  directReport: (workerLabel) => `${workerLabel} 报告 (report.md)`,
  summaryFallback: (changes) => `改 ${changes.changed.length} / 增 ${changes.added.length} / 删 ${changes.deleted.length} 个文件`,
});

/**
 * 按诚实停机证据与 end_turn 锁存保护仲裁 ACP 终态（供 agy-acp 与 hermes-acp 共用）。
 */
export async function settleAcpFromStopEvidence({
  stopEvidence,
  extraError = null,
  extraMessage = null,
  driverId,
  driverName,
  errorPrefix,
  blockedReasons,
  spec,
  worktrees,
  isDirect,
  workerLabel,
  state,
  agentTextChunks,
  toolEvents,
  warnings,
  addWarning,
  buildBaseBinding,
  buildPartialResult,
  settle,
  buildPreview = (agentText) => extractTextPreview(agentText, 180),
  buildUsageSummary = null,
  beforeSettle = null,
  checkExtraUnknownBeforeStopProof = null,
  formatForcedStop = null,
  evidenceLabels = DEFAULT_EVIDENCE_LABELS,
  treatConfirmedNonRpcErrorAsUnknown = false,
  includeArtifactsOnMissingReport = true,
  treatUnexpectedExitAsReason = false,
  missingTerminalMessage = false,
  preStartMessageInActivity = false,
}) {
  void preStartMessageInActivity;
  const safeEvidence = makeStopEvidence(stopEvidence || {});
  const binding = buildBaseBinding();
  const cleanStop = isStopClean(safeEvidence);
  const usageSummary = typeof buildUsageSummary === 'function' ? buildUsageSummary(state) : null;
  const finish = (outcome) => settle(outcome, { stopVerified: cleanStop });
  const partialWithEvidence = (extra = {}) =>
    attachStopEvidence(
      {
        ...buildPartialResult(extra),
        ...(usageSummary ? { usageSummary } : {}),
      },
      safeEvidence,
    );

  beforeSettle?.({ state, safeEvidence, cleanStop, addWarning });

  // ① stdin_error 必须在 end_turn 之前收敛为 failed / stdin_error
  if (state.firstCause === 'stdin_error') {
    finish({
      status: 'failed',
      reason: 'stdin_error',
      activityText: `${driverName} 标准输入管道异常中断`,
      message: state.promptError?.message || `${driverName} stdin 写入或管道错误导致会话中止。`,
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  // ② 已完成保护：endTurnReceived 锁存且无 promptError 时按产物结算，晚到 stop 不覆写为 unknown / forced_stop
  if (state.endTurnReceived === true && !state.promptError) {
    const agentText = agentTextChunks.join('').replace(/\0/g, '').trim();
    if (state.attachedWorkspace && state.prepared?.kind === 'worktree' && !isDirect && !state.prepared?.baseline?.commitRef) {
      finish({
        status: 'unknown',
        reason: 'missing_baseline_commit',
        activityText: `${workerLabel} 挂接工作树缺少基线提交，无法核验 diff`,
        message: '挂接的工作树（kind=worktree）缺少 baselineCommit，无法生成可信 diff，已诚实标记待核实。',
        binding,
        result: partialWithEvidence(),
      });
      return;
    }
    if (isDirect || (state.attachedWorkspace && !state.prepared?.baseline?.commitRef)) {
      if (!agentText) {
        finish({
          status: 'unknown',
          reason: 'missing_report',
          activityText: `${workerLabel} 任务已结束，但未返回有效报告`,
          binding,
          result: partialWithEvidence(),
        });
        return;
      }
      let frozenReport;
      try {
        frozenReport = await writeDirectReport(spec, worktrees, agentText, {
          beforeImages: Array.isArray(state.validatedImages) ? state.validatedImages : [],
          driverLabel: driverId,
        });
      } catch (artErr) {
        finish({
          status: 'unknown',
          reason: 'artifact_freeze_failed',
          message: `冻结报告失败：${artErr.message}`,
          binding,
          result: partialWithEvidence(),
        });
        return;
      }
      finish({
        status: 'completed',
        reason: 'completed',
        activityText: `${workerLabel} 执行完成`,
        message: `${workerLabel} 报告已冻结`,
        binding,
        result: {
          preview: buildPreview(agentText, agentTextChunks, state.afterToolIndex),
          reportPath: frozenReport.reportPath,
          reportBytes: frozenReport.reportBytes,
          toolEvents: snapshotToolEvents(toolEvents),
          warnings: [...warnings],
          evidence: [
            {
              id: `ev-report-${spec.runId}`,
              kind: 'report',
              label: evidenceLabels.directReport(workerLabel),
              locator: frozenReport.reportPath,
              note: `${frozenReport.reportBytes} bytes`,
            },
            ...(Array.isArray(frozenReport.beforeEvidences) ? frozenReport.beforeEvidences : []),
          ],
          ...(usageSummary ? { usageSummary } : {}),
          stopEvidence: safeEvidence,
        },
      });
      return;
    }

    let changes;
    try {
      changes = await worktrees.inspectChanges({
        worktreePath: state.prepared.worktreePath,
        baselineCommit: state.prepared.baseline.commitRef,
        scope: spec.input?.scope || [],
        cwdRel: spec.workspace?.cwdRel || state.prepared?.cwdRel || '',
      });
    } catch (inspectErr) {
      finish({
        status: 'unknown',
        reason: 'workspace_inspect_failed',
        message: `盘点工作树变更失败：${inspectErr.message}`,
        binding,
        result: partialWithEvidence(),
      });
      return;
    }

    let frozen;
    try {
      frozen = await worktrees.freezeArtifacts({
        runId: spec.runId,
        runsDir: spec.runsDir,
        worktreePath: state.prepared.worktreePath,
        changes,
        scope: spec.input?.scope || [],
        cwdRel: spec.workspace?.cwdRel || state.prepared?.cwdRel || '',
        reportText: agentText,
        beforeImages: Array.isArray(state.validatedImages) ? state.validatedImages : [],
      });
    } catch (artErr) {
      finish({
        status: 'unknown',
        reason: 'artifact_freeze_failed',
        message: `冻结工作树产物失败：${artErr.message}`,
        binding,
        result: partialWithEvidence({ changes }),
      });
      return;
    }

    const summary = `执行完成（改 ${changes.changed.length} / 增 ${changes.added.length} / 删 ${changes.deleted.length}）`;
    const worktreeResult = {
      preview: buildPreview(agentText, agentTextChunks, state.afterToolIndex) || evidenceLabels.summaryFallback(changes, summary),
      reportPath: frozen.reportPath,
      reportBytes: frozen.reportBytes,
      diffPath: frozen.diffPath,
      filesPath: frozen.filesPath,
      changed: changes.changed,
      added: changes.added,
      deleted: changes.deleted,
      outOfScope: Array.isArray(changes.outOfScope) ? changes.outOfScope : [],
      toolEvents: snapshotToolEvents(toolEvents),
      warnings: [...warnings],
      evidence: [
        { id: `ev-worktree-${spec.runId}`, kind: 'worktree', label: evidenceLabels.worktree, locator: state.prepared.worktreePath },
        { id: `ev-diff-${spec.runId}`, kind: 'diff', label: evidenceLabels.diff, locator: frozen.diffPath },
        { id: `ev-files-${spec.runId}`, kind: 'file', label: evidenceLabels.files, locator: frozen.filesPath },
        ...(frozen.reportPath
          ? [{
              id: `ev-report-${spec.runId}`,
              kind: 'report',
              label: evidenceLabels.report(workerLabel),
              locator: frozen.reportPath,
              note: `${frozen.reportBytes} bytes`,
            }]
          : []),
        ...(Array.isArray(frozen.beforeEvidences) ? frozen.beforeEvidences : []),
        ...(Array.isArray(frozen.afterEvidences) ? frozen.afterEvidences : []),
      ],
      ...(usageSummary ? { usageSummary } : {}),
      stopEvidence: safeEvidence,
    };

    const hasMaterialDeliverable =
      String(changes.rawDiff || '').trim().length > 0 ||
      (Array.isArray(frozen.addedFiles) && frozen.addedFiles.length > 0) ||
      (Array.isArray(changes.deleted) && changes.deleted.length > 0);
    if (!agentText && !hasMaterialDeliverable) {
      finish({
        status: 'unknown',
        reason: 'missing_report',
        activityText: '工作树任务已结束，但既无有效报告也无实际代码变更',
        ...(includeArtifactsOnMissingReport
          ? { message: '未收到有效报告文本，且工作树内无可信交付变更，请人工核查。' }
          : {}),
        binding,
        result: includeArtifactsOnMissingReport ? worktreeResult : partialWithEvidence({ changes }),
      });
      return;
    }

    finish({
      status: 'completed',
      reason: 'completed',
      activityText: summary,
      message: summary,
      binding,
      result: worktreeResult,
    });
    return;
  }

  // ③ 未收到 end_turn 时的强停 / 未停稳诚实落 unknown
  if (safeEvidence.forced === true) {
    const forcedCopy = typeof formatForcedStop === 'function'
      ? formatForcedStop({ isDirect, firstCause: state.firstCause, killExit: safeEvidence.killExit })
      : {
          activityText: `已强停 ${driverName} 进程树，后台或工作区停稳待核查`,
        };
    finish({
      status: 'unknown',
      reason: 'forced_stop',
      activityText: forcedCopy.activityText,
      ...(forcedCopy.message ? { message: forcedCopy.message } : {}),
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (state.promptDeliveryUnconfirmed || state.promptWriteState === 'pending') {
    finish({
      status: 'unknown',
      reason: 'prompt_delivery_unconfirmed',
      activityText: `${workerLabel} 提示词写入确认状态不明，已诚实标记待核实`,
      message: '停止发生在 session/prompt 写入待确认期间，无法确认是否已投递，已诚实标记待核实。',
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (typeof checkExtraUnknownBeforeStopProof === 'function') {
    const extraUnknown = checkExtraUnknownBeforeStopProof({ state, safeEvidence, binding, addWarning });
    if (extraUnknown) {
      finish({
        ...extraUnknown,
        binding,
        result: partialWithEvidence(),
      });
      return;
    }
  }

  if (!cleanStop) {
    finish({
      status: 'unknown',
      reason: 'stop_proof_incomplete',
      activityText: isDirect
        ? `${driverName} 进程树停稳证据不足，请检查主工作区与进程`
        : `${driverName} 进程树停稳证据不足，请检查工作树与进程`,
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (state.firstCause === 'deadline_exceeded') {
    finish({
      status: 'unknown',
      reason: 'deadline_exceeded',
      activityText: `${workerLabel} 执行已达截止时间，已停止，请核查现场`,
      message: '执行达到截止时间（deadline_exceeded），未确认完整终帧，已诚实标记待核实。',
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (state.firstCause && blockedReasons.has(state.firstCause)) {
    const safeMsg = sanitizeShortText(extraMessage, 240);
    finish({
      status: 'blocked',
      reason: state.firstCause,
      activityText: `执行已阻断（${state.firstCause}）`,
      ...(safeMsg ? { message: safeMsg } : {}),
      ...(state.promptWriteState === 'not_called' ? { preStartBlocked: true } : {}),
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (
    state.promptError &&
    (!treatConfirmedNonRpcErrorAsUnknown || state.promptError.rpcError || state.promptWriteState !== 'confirmed')
  ) {
    const fallbackReason = state.promptWriteState === 'failed'
      ? 'stdin_error'
      : sanitizeErrorCode(extraError, `${errorPrefix}_failed`);
    finish({
      status: 'failed',
      reason: state.promptError?.rpcError?.code ? `rpc_${state.promptError.rpcError.code}` : fallbackReason,
      message: state.promptError.message,
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (
    (state.promptWriteState === 'not_called' &&
      (state.firstCause === 'cancelled' ||
        state.firstCause === 'disposed' ||
        state.firstCause === 'STALE_CONTROL' ||
        extraError === 'STALE_CONTROL')) ||
    (state.firstCause === 'cancelled' && state.promptResult?.stopReason === 'cancelled' && cleanStop)
  ) {
    finish({
      status: 'cancelled',
      reason: state.promptWriteState === 'not_called' ? 'cancelled_before_send' : 'cancelled',
      activityText:
        state.firstCause === 'disposed'
          ? `宿主关闭前已取消未投递的 ${workerLabel} 执行`
          : `已安全停止 ${workerLabel} 执行`,
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  if (state.promptWriteState === 'confirmed') {
    const unknownReason =
      state.firstCause === 'disposed'
        ? 'disposed'
        : state.firstCause === 'cancelled'
          ? 'stop_without_terminal_frame'
          : (treatUnexpectedExitAsReason && extraError === 'unexpected_exit'
              ? 'unexpected_exit'
              : 'missing_terminal_frame');
    const unknownActivity =
      unknownReason === 'disposed'
        ? `宿主关停期间 ${workerLabel} 进程已退出，请核查现场`
        : unknownReason === 'stop_without_terminal_frame'
          ? `已请求停止 ${workerLabel} 但未收到协议 cancelled 终帧，请核查现场`
          : `${workerLabel} 提示词已送达但未确认完整终帧，请核查现场`;
    const msg = missingTerminalMessage
      ? unknownActivity
      : state.promptError?.message;
    finish({
      status: 'unknown',
      reason: unknownReason,
      activityText: unknownActivity,
      ...(msg ? { message: msg } : {}),
      binding,
      result: partialWithEvidence(),
    });
    return;
  }

  const fallbackMsg = sanitizeShortText(extraMessage, 240);
  finish({
    status: 'failed',
    reason: sanitizeErrorCode(extraError || state.firstCause, `${errorPrefix}_failed`),
    ...(fallbackMsg ? { message: fallbackMsg } : {}),
    binding,
    result: partialWithEvidence(),
  });
}

/**
 * 执行单入口 8s 四阶段有界停止（复用 src/platform/process-tree.mjs）。
 */
export async function runAcpFinalizeAndStop({
  sendCancel = false,
  errorCode = null,
  errorMessage = null,
  cancelGraceMs,
  closeGraceMs,
  forceKillBudgetMs,
  cleanupBudgetMs,
  totalStopBudgetMs,
  blockedReasons,
  errorPrefix,
  preStartMessageInActivity = false,
  state,
  clearTimers,
  rpcChannel,
  promptDonePromise,
  buildBaseBinding,
  buildPartialResult,
  settle,
  settleArgs,
}) {
  clearTimers();
  const stopDeadlineMonoMs = performance.now() + totalStopBudgetMs;
  const remaining = () => Math.max(0, Math.floor(stopDeadlineMonoMs - performance.now()));
  const defaultStopEvidence = makeStopEvidence();
  const partialWithDefault = () => attachStopEvidence(buildPartialResult(), defaultStopEvidence);

  // 若正处于 prepareWorktree / attachExistingWorktree 异步阶段，有界等待其结束后再清理并终结。
  if (!state.proc && state.preparePromise) {
    const prepWaitMs = Math.min(closeGraceMs, remaining());
    const prepDone = prepWaitMs > 0
      ? await raceWithTimeout([state.preparePromise.then(() => true, () => true)], prepWaitMs, false)
      : false;
    if (!prepDone) {
      settle({
        status: 'unknown',
        reason: 'prepare_stop_timeout',
        activityText: '停止时工作树仍在准备中，请核查临时工作树目录',
        binding: buildBaseBinding(),
        result: partialWithDefault(),
      });
      return;
    }
  }

  if (!state.proc) {
    const blockedReason = blockedReasons.has(state.firstCause)
      ? state.firstCause
      : blockedReasons.has(errorCode)
        ? errorCode
        : null;
    if (
      state.firstCause === 'cancelled' ||
      state.firstCause === 'disposed' ||
      state.firstCause === 'STALE_CONTROL' ||
      errorCode === 'STALE_CONTROL'
    ) {
      settle({
        status: 'cancelled',
        reason: 'cancelled_before_send',
        binding: buildBaseBinding(),
        result: partialWithDefault(),
      });
    } else if (state.firstCause === 'deadline_exceeded' || errorCode === 'deadline_exceeded') {
      settle({
        status: 'unknown',
        reason: 'deadline_exceeded',
        ...(preStartMessageInActivity ? { activityText: '执行在启动阶段达到截止时间，已停止' } : {}),
        binding: buildBaseBinding(),
        result: partialWithDefault(),
      });
    } else if (blockedReason) {
      const safeMsg = sanitizeShortText(errorMessage, 240);
      settle({
        status: 'blocked',
        reason: blockedReason,
        ...(state.promptWriteState === 'not_called' ? { preStartBlocked: true } : {}),
        ...(safeMsg
          ? {
              message: safeMsg,
              ...(preStartMessageInActivity ? { activityText: truncateHeadTail(safeMsg, 120) } : {}),
            }
          : (preStartMessageInActivity ? { activityText: `执行已阻断（${blockedReason}）` } : {})),
        binding: buildBaseBinding(),
        result: partialWithDefault(),
      });
    } else {
      const safeCode = sanitizeErrorCode(errorCode || state.firstCause, `${errorPrefix}_start_failed`);
      const safeMsg = sanitizeShortText(errorMessage, 240);
      settle({
        status: 'failed',
        reason: safeCode,
        ...(safeMsg
          ? {
              message: safeMsg,
              ...(preStartMessageInActivity ? { activityText: truncateHeadTail(safeMsg, 120) } : {}),
            }
          : {}),
        binding: buildBaseBinding(),
        result: partialWithDefault(),
      });
    }
    return;
  }

  const proc = state.proc;
  let skipGracefulWait = false;

  if (state.promptWriteState === 'pending' && state.promptWritePromise && !state.promptSettled) {
    const writeWaitMs = Math.min(cancelGraceMs, remaining());
    if (writeWaitMs > 0) {
      await raceWithTimeout(
        [
          state.promptWritePromise.then(() => true, () => true),
          promptDonePromise.then(() => true),
        ],
        writeWaitMs,
        false,
      );
      await Promise.resolve();
    }
    if (state.promptWriteState === 'pending' && !state.promptSettled && !state.endTurnReceived) {
      state.promptDeliveryUnconfirmed = true;
      if (!proc.isExitSeen()) skipGracefulWait = true;
    }
  }

  const stopEvidence = await proc.stop({
    cause: state.firstCause || errorCode || 'stop',
    totalBudgetMs: Math.max(1, remaining()),
    gracefulBudgetMs: skipGracefulWait ? 0 : cancelGraceMs,
    forceKillBudgetMs,
    cleanupBudgetMs,
    skipGracefulWait,
    sendProtocolCancel: () => {
      if (
        state.endTurnReceived ||
        proc.isExitSeen() ||
        !sendCancel ||
        !(state.promptInFlight || state.promptWriteState === 'confirmed') ||
        !state.sessionId ||
        state.promptSettled
      ) {
        return false;
      }
      sendAcpCancel({ rpcChannel, sessionId: state.sessionId });
      return true;
    },
    waitProtocolStop: (ms) => raceWithTimeout([promptDonePromise.then(() => true)], Math.max(1, ms), false),
    closeGraceful: async (ms) => {
      if (!proc.isExitSeen() && state.sessionId && ms > 0 && !state.promptDeliveryUnconfirmed) {
        const closeRpcMs = Math.min(closeGraceMs, ms);
        if (closeRpcMs > 0) {
          await closeAcpSession({ rpcChannel, sessionId: state.sessionId, timeoutMs: closeRpcMs });
        }
      }
      try { proc.child?.stdin?.end?.(); } catch {}
    },
  });

  await settleAcpFromStopEvidence({
    stopEvidence,
    extraError: errorCode,
    extraMessage: errorMessage,
    ...settleArgs,
  });
}

/**
 * 执行完整的 ACP 单次运行生命周期（上下文解析 -> 探测/目录准备 -> 进程拉起与通道绑定 -> 握手 -> prompt -> 停稳仲裁）。
 */
export function runAcpLifecycle({
  driverId,
  driverName,
  errorPrefix,
  blockedReasons,
  spec,
  ctx = {},
  worktrees,
  spawnProcess,
  clock = () => Date.now(),
  rpcTimeoutMs,
  cancelGraceMs,
  closeGraceMs,
  forceKillBudgetMs,
  cleanupBudgetMs,
  totalStopBudgetMs,
  workerLabel,
  isDirect,
  workspaceAttach,
  ws,
  resumeSessionId,
  mcpServers,
  requestedConfig,
  initialObservedConfig = null,
  extraInitialState = {},
  beforePrepareWorkspace = null,
  afterPrepareWorkspace = null,
  resolveSpawn,
  buildBaseBinding: buildBaseBindingFn,
  buildPartialResult: buildPartialResultFn,
  onCleanupResources = null,
  onConfigUpdate = null,
  onSessionUpdate = null,
  approvePermission = null,
  onInitialized = null,
  onSessionOpened = null,
  buildPrompt,
  buildPreview = (agentText) => extractTextPreview(agentText, 180),
  buildUsageSummary = null,
  beforeSettle = null,
  checkExtraUnknownBeforeStopProof = null,
  formatForcedStop = null,
  evidenceLabels = DEFAULT_EVIDENCE_LABELS,
  treatConfirmedNonRpcErrorAsUnknown = false,
  includeArtifactsOnMissingReport = true,
  treatUnexpectedExitAsReason = false,
  missingTerminalMessage = false,
  preStartMessageInActivity = false,
  onStartError = null,
  startedActivityText = null,
}) {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  let rlHandle = null;
  let deadlineTimer = null;
  let exitDrainTimer = null;
  let lastProgressAt = 0;
  const warnings = [];
  const agentTextChunks = [];
  const toolEvents = [];
  const toolById = new Map();

  const state = {
    settled: false,
    prepared: null,
    attachedWorkspace: false,
    preparePromise: null,
    workspaceDir: null,
    proc: null,
    sessionId: null,
    sessionResumed: false,
    pendingResumeSessionId: null,
    currentOptions: [],
    requestedConfig,
    observedConfig: initialObservedConfig,
    promptWriteState: 'not_called',
    promptWritePromise: null,
    promptDeliveryUnconfirmed: false,
    promptInFlight: false,
    promptSettled: false,
    promptAcceptingUpdates: false,
    promptRpcId: null,
    promptResponseSeen: false,
    endTurnReceived: false,
    promptResult: null,
    promptError: null,
    firstCause: null,
    stopRequested: false,
    finalizePromise: null,
    promptOutcome: null,
    deliveredSourceRunId: null,
    deliveredSourceMode: null,
    ...extraInitialState,
  };

  let resolvePromptDone;
  const promptDonePromise = new Promise((resolve) => { resolvePromptDone = resolve; });

  function addWarning(code) {
    if (code && !warnings.includes(code)) warnings.push(code);
  }

  function markPromptFinished(result, err) {
    if (state.promptSettled) return;
    if (result?.stopReason === 'end_turn') {
      state.endTurnReceived = true;
      state.proc?.markEndTurnReceived?.();
    } else if (result?.stopReason === 'cancelled') {
      state.proc?.markProtocolCancelled?.();
    }
    state.promptSettled = true;
    state.promptInFlight = false;
    state.promptResult = result || null;
    state.promptError = err || null;
    resolvePromptDone();
  }

  function reportProgress(activityText, message = null, kind = 'tool', { force = false } = {}) {
    const nowMs = clock();
    if (!force && nowMs - lastProgressAt < 400 && !message) return;
    lastProgressAt = nowMs;
    ctx.progress?.(activityText, message, kind);
  }

  function clearTimers() {
    if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
    if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
  }

  const rpcChannel = createAcpTransport({
    getStdin: () => state.proc?.child?.stdin,
    rpcTimeoutMs,
    label: driverId,
  });

  function cleanupResources({ stopVerified = false, recordNotice = false } = {}) {
    clearTimers();
    try { rlHandle?.close(); } catch {}
    rlHandle = null;
    rpcChannel.rejectAllPending(`[${driverId}] 会话已关闭`);
    return onCleanupResources?.({ state, stopVerified, recordNotice, reportProgress }) ?? null;
  }

  const buildBaseBinding = (opts) => buildBaseBindingFn(state, opts);
  const buildPartialResult = (opts) => buildPartialResultFn(state, { warnings, toolEvents }, opts);

  function settle(outcome, { stopVerified = false } = {}) {
    if (state.settled) return;
    state.settled = true;
    const retainedNotice = cleanupResources({ stopVerified, recordNotice: true });
    resolveDone(
      retainedNotice
        ? { ...outcome, message: outcome.message ? `${outcome.message} ${retainedNotice}` : retainedNotice }
        : outcome,
    );
  }

  function isEnding() {
    return state.settled || state.stopRequested || Boolean(state.finalizePromise);
  }

  function bailIfEnding() {
    if (!isEnding()) return false;
    if (!state.proc) cleanupResources();
    return true;
  }

  function finalizeAndStop({ cause = null, sendCancel = false, errorCode = null, errorMessage = null } = {}) {
    if (!state.firstCause && cause && !state.endTurnReceived) {
      state.firstCause = cause;
    }
    if (state.finalizePromise) return state.finalizePromise;
    state.finalizePromise = runAcpFinalizeAndStop({
      sendCancel,
      errorCode,
      errorMessage,
      cancelGraceMs,
      closeGraceMs,
      forceKillBudgetMs,
      cleanupBudgetMs,
      totalStopBudgetMs,
      blockedReasons,
      errorPrefix,
      preStartMessageInActivity,
      state,
      clearTimers,
      rpcChannel,
      promptDonePromise,
      buildBaseBinding,
      buildPartialResult,
      settle,
      settleArgs: {
        driverId,
        driverName,
        errorPrefix,
        blockedReasons,
        spec,
        worktrees,
        isDirect,
        workerLabel,
        state,
        agentTextChunks,
        toolEvents,
        warnings,
        addWarning,
        buildBaseBinding,
        buildPartialResult,
        settle,
        buildPreview,
        buildUsageSummary,
        beforeSettle,
        checkExtraUnknownBeforeStopProof,
        formatForcedStop,
        evidenceLabels,
        treatConfirmedNonRpcErrorAsUnknown,
        includeArtifactsOnMissingReport,
        treatUnexpectedExitAsReason,
        missingTerminalMessage,
        preStartMessageInActivity,
      },
    });
    return state.finalizePromise;
  }

  function triggerFinalize(args) {
    void finalizeAndStop(args).catch((err) => {
      if (state.settled) return;
      settle({
        status: 'unknown',
        reason: 'stop_failed',
        message: `停止或收尾失败：${err?.message || 'unknown'}`,
        binding: buildBaseBinding(),
        result: attachStopEvidence(
          buildPartialResult(),
          state.proc?.getStopEvidence?.() ?? makeStopEvidence(),
        ),
      });
    });
  }

  const handleIncomingLine = createAcpLineHandler({
    state,
    rpcChannel,
    agentTextChunks,
    toolEvents,
    toolById,
    reportProgress,
    addWarning,
    markPromptFinished,
    triggerFinalize,
    onConfigUpdate,
    onSessionUpdate,
    approvePermission,
  });

  (async () => {
    try {
      const sourceContext = await resolveUnifiedContext(spec, { adapter: driverId });
      if (bailIfEnding()) return;
      if (!sourceContext.ok) {
        settle({
          status: 'blocked',
          reason: sourceContext.reason,
          preStartBlocked: true,
          activityText: sourceContext.message,
          message: sourceContext.message,
          binding: buildBaseBinding(),
        });
        return;
      }
      if (typeof sourceContext.deliveredSourceRunId === 'string' && sourceContext.deliveredSourceRunId.trim()) {
        state.deliveredSourceRunId = sourceContext.deliveredSourceRunId.trim();
        state.deliveredSourceMode = sourceContext.deliveredSourceMode === 'changes' ? 'changes' : 'default';
      }

      let prepResult = null;
      if (typeof beforePrepareWorkspace === 'function') {
        prepResult = await beforePrepareWorkspace({
          state,
          spec,
          ws,
          addWarning,
          settle,
          bailIfEnding,
          buildBaseBinding,
          buildPartialResult,
        });
        if (prepResult === false || bailIfEnding()) return;
      }

      if (workspaceAttach) {
        state.attachedWorkspace = true;
        if (workspaceAttach.preverified === true && typeof workspaceAttach.worktreePath === 'string' && workspaceAttach.worktreePath.trim()) {
          state.prepared = buildPreverifiedPrepared(workspaceAttach, ws, spec);
        } else {
          if (!worktrees || typeof worktrees.attachExistingWorktree !== 'function') {
            throw new Error(`[${driverId}] worktrees 缺少 attachExistingWorktree 能力`);
          }
          state.preparePromise = Promise.resolve().then(() => worktrees.attachExistingWorktree({
            ...workspaceAttach,
            expectedCheckoutRoot: workspaceAttach.expectedCheckoutRoot ?? ws?.checkoutRoot ?? spec.project?.root ?? null,
            cwdRel: workspaceAttach.cwdRel ?? ws?.cwdRel ?? '',
            baselineCommit: workspaceAttach.baselineCommit ?? ws?.plannedBaselineCommit ?? null,
            scope: workspaceAttach.scope ?? spec.input?.scope ?? [],
          }));
          state.prepared = await state.preparePromise;
          state.preparePromise = null;
        }
      } else if (isDirect) {
        state.preparePromise = Promise.resolve().then(() => verifyDirectDir(ws?.cwd || spec.project?.root));
        state.prepared = await state.preparePromise;
        state.preparePromise = null;
      } else {
        if (!worktrees || typeof worktrees.prepareWorktree !== 'function') {
          throw new Error(`[${driverId}] worktrees 缺少 prepareWorktree 能力`);
        }
        state.preparePromise = Promise.resolve().then(() => worktrees.prepareWorktree({
          projectRoot: ws?.checkoutRoot || spec.project?.root,
          cwd: ws?.cwd || spec.project?.root,
          cwdRel: ws?.cwdRel || '',
          repoKey: ws?.repoKey || null,
          plannedBaselineCommit: ws?.plannedBaselineCommit || null,
          plannedWorktreePath: ws?.plannedWorktreePath || null,
          runId: spec.runId,
          scope: spec.input?.scope || [],
        }));
        state.prepared = await state.preparePromise;
        state.preparePromise = null;
      }

      if (typeof afterPrepareWorkspace === 'function') {
        const cont = await afterPrepareWorkspace({
          state,
          spec,
          ws,
          isDirect,
          addWarning,
          reportProgress,
          bailIfEnding,
          finalizeAndStop,
          buildBaseBinding,
        });
        if (cont === false || bailIfEnding()) return;
      } else {
        if (bailIfEnding()) return;
        ctx.assertCurrent?.();
        state.workspaceDir = state.attachedWorkspace
          ? (state.prepared.worktreeCwd || state.prepared.worktreePath)
          : (isDirect ? state.prepared.directRoot : (state.prepared.worktreeCwd || state.prepared.worktreePath));
      }

      const spawnSpec = await resolveSpawn({ state, prepResult });
      if (bailIfEnding()) return;

      state.proc = spawnProcess({
        exe: spawnSpec.exe,
        args: spawnSpec.args,
        cwd: state.workspaceDir,
        env: spawnSpec.env,
        windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
      });

      if (!state.proc?.child) {
        throw state.proc?.getSpawnError?.() || new Error(`[${driverId}] 启动 ${driverName} 子进程失败`);
      }

      state.proc.child.once?.('error', (err) => {
        if (state.settled || state.finalizePromise) return;
        const spawnErr = err instanceof Error ? err : new Error(String(err || 'spawn_error'));
        const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'spawn_error';
        rpcChannel.rejectAllPending(spawnErr);
        if (state.promptWriteState === 'pending') state.promptWriteState = 'failed';
        if ((state.promptInFlight || state.promptWriteState === 'failed') && !state.promptSettled) {
          markPromptFinished(null, spawnErr);
        }
        triggerFinalize({
          cause: state.firstCause || code,
          sendCancel: false,
          errorCode: code,
          errorMessage: spawnErr.message,
        });
      });

      state.proc.child.stderr?.resume?.();

      state.proc.child.stdin?.on('error', (err) => {
        if (state.settled || state.finalizePromise) return;
        const stdinErr = err instanceof Error ? err : new Error(String(err || 'stdin error'));
        if (state.promptWriteState === 'pending') state.promptWriteState = 'failed';
        if ((state.promptInFlight || state.promptWriteState === 'failed') && !state.promptSettled) {
          markPromptFinished(null, stdinErr);
        }
        triggerFinalize({
          cause: state.firstCause || 'stdin_error',
          sendCancel: false,
          errorCode: 'stdin_error',
        });
      });

      rlHandle = attachAcpLineReader({
        stdout: state.proc.child.stdout,
        onLine: handleIncomingLine,
        rpcChannel,
        // 握手/控制 RPC 在 EOF 时立即失败；session/prompt 交由 exit 排空与停止仲裁处理，避免覆盖 unexpected_exit 或 stop_without_terminal_frame
        rejectOnCloseFilter: (entry) => entry.method !== 'session/prompt',
      });
      const rlClosedPromise = rlHandle.closedPromise;

      state.proc.child.once('exit', () => {
        if (state.settled || state.finalizePromise || state.promptSettled || state.promptOutcome?.ok) return;
        const drainMs = Math.max(50, Math.min(closeGraceMs, 250));
        void Promise.race([
          rlClosedPromise,
          promptDonePromise,
          new Promise((resolve) => {
            exitDrainTimer = setTimeout(() => {
              exitDrainTimer = null;
              resolve();
            }, drainMs);
          }),
        ])
          .then(() => Promise.resolve())
          .then(() => {
            if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
            if (state.settled || state.finalizePromise || state.promptSettled || state.promptOutcome?.ok) return;
            markPromptFinished(null, new Error(`${driverName} 进程意外退出`));
            triggerFinalize({ cause: state.firstCause, sendCancel: false, errorCode: 'unexpected_exit' });
          });
      });

      const earlySpawnErr = state.proc.getSpawnError?.();
      if (earlySpawnErr) {
        const code = typeof earlySpawnErr?.code === 'string' && earlySpawnErr.code.trim()
          ? earlySpawnErr.code.trim()
          : 'spawn_error';
        await finalizeAndStop({
          cause: state.firstCause || code,
          sendCancel: false,
          errorCode: code,
          errorMessage: earlySpawnErr.message || String(earlySpawnErr),
        });
        return;
      }

      if (bailIfEnding()) return;
      await ctx.record?.({
        type: 'bound',
        binding: buildBaseBinding(),
        activityText: `${workerLabel} ACP 进程已启动，正在握手…`,
      });
      if (bailIfEnding()) return;

      if (Number.isSafeInteger(spec.deadlineAt)) {
        deadlineTimer = setTimeout(() => {
          triggerFinalize({ cause: 'deadline_exceeded', sendCancel: true });
        }, Math.max(1, spec.deadlineAt - clock()));
      }

      const sessionOutcome = await initializeAcpSession({
        rpc: rpcChannel.rpc,
        workspaceDir: state.workspaceDir,
        resumeSessionId,
        mcpServers,
        protocolVersion: 1,
        clientInfo: { name: 'agy-overseer', version: OVERSEER_VERSION },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        bailIfEnding,
        finalizeAndStop,
        state,
        onInitialized,
        onSessionOpened,
      });
      if (!sessionOutcome || bailIfEnding()) return;

      const startedBinding = buildBaseBinding();
      await ctx.beforeSend?.(startedBinding);
      if (bailIfEnding()) return;

      const promptText = buildPrompt(spec, sourceContext);
      if (bailIfEnding()) return;
      ctx.assertCurrent?.();

      state.proc.markSending?.();
      const imageBlocks = Array.isArray(sessionOutcome.imageBlocks) ? sessionOutcome.imageBlocks : [];
      const startedPrompt = startAcpPrompt({
        rpcChannel,
        sessionId: state.sessionId,
        promptBlocks: [{ type: 'text', text: promptText }, ...imageBlocks],
        onBeforeSend: (id) => {
          // 在 stdin.write 前同步清空历史回放缓冲并开启本轮 session/update 接收门控
          agentTextChunks.length = 0;
          toolEvents.length = 0;
          toolById.clear();
          state.afterToolIndex = null;
          state.promptAcceptingUpdates = true;
          state.promptRpcId = id;
        },
      });
      if (!startedPrompt.sent) {
        state.promptAcceptingUpdates = false;
        state.promptRpcId = null;
        startedPrompt.promise.catch(() => {});
        state.promptWriteState = 'failed';
        if (!state.firstCause) state.firstCause = 'stdin_error';
        throw startedPrompt.error;
      }
      state.promptRpcId = startedPrompt.id ?? state.promptRpcId;
      state.promptWriteState = 'pending';
      state.promptWritePromise = startedPrompt.writePromise;
      state.promptOutcome = null;
      const promptTracked = startedPrompt.promise.then(
        (res) => {
          state.promptOutcome = { ok: true, res };
          markPromptFinished(res, null);
        },
        (err) => {
          state.promptOutcome = { ok: false, err };
          if (err?.rpcError) {
            markPromptFinished(null, err);
            return;
          }
          if (!state.promptDeliveryUnconfirmed && (state.promptWriteState === 'confirmed' || state.promptWriteState === 'pending')) {
            markPromptFinished(null, err);
          }
        },
      );
      startedPrompt.writePromise.then(
        () => {
          if (state.promptWriteState === 'pending') {
            state.promptWriteState = 'confirmed';
            if (!state.promptSettled) state.promptInFlight = true;
          }
        },
        (writeErr) => {
          if (state.promptWriteState === 'pending' && !state.promptDeliveryUnconfirmed) {
            state.promptWriteState = 'failed';
            if (!state.promptSettled) markPromptFinished(null, writeErr);
          }
        },
      );

      try {
        await startedPrompt.writePromise;
      } catch (writeErr) {
        if (!state.firstCause) state.firstCause = 'stdin_error';
        throw writeErr;
      }
      if (bailIfEnding()) return;

      try {
        await ctx.record?.({
          type: 'started',
          binding: startedBinding,
          activityText: startedActivityText || `${workerLabel} 正在执行…`,
          message: `${workerLabel} 会话已启动`,
        });
      } catch (err) {
        if (!state.firstCause) state.firstCause = 'start_record_failed';
        throw err;
      }
      if (bailIfEnding()) return;

      await promptTracked;
      if (bailIfEnding()) return;
      await finalizeAndStop({ cause: null, sendCancel: false });
    } catch (err) {
      onStartError?.(err, state);
      if (!state.promptSettled && !state.promptInFlight && state.promptWriteState !== 'pending') {
        markPromptFinished(null, err);
      }
      const errCode = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : null;
      const cause = state.firstCause || errCode || `${errorPrefix}_error`;
      try {
        await finalizeAndStop({
          cause,
          sendCancel: (state.promptInFlight || state.promptWriteState === 'pending') && !state.promptSettled,
          errorCode: cause === 'start_record_failed' ? cause : (errCode || `${errorPrefix}_error`),
          errorMessage: err?.message || String(err || ''),
        });
      } catch (finalizeErr) {
        if (!state.settled) {
          settle({
            status: 'unknown',
            reason: 'stop_failed',
            message: `适配器收尾失败：${finalizeErr?.message || 'unknown'}`,
            binding: buildBaseBinding(),
            result: attachStopEvidence(
              buildPartialResult(),
              state.proc?.getStopEvidence?.() ?? makeStopEvidence(),
            ),
          });
        }
      }
    }
  })();

  return {
    done,
    async stop() {
      state.stopRequested = true;
      if (state.settled) return;
      await finalizeAndStop({ cause: 'cancelled', sendCancel: true });
    },
    async dispose() {
      state.stopRequested = true;
      if (!state.settled) {
        await finalizeAndStop({ cause: 'disposed', sendCancel: true });
      } else {
        cleanupResources();
      }
    },
  };
}
