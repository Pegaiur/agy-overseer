// Codex GPT 适配器会话层：短连 RPC 会话复用（archive/reconcile/补读）、线程准备、投递核验与活跃度等待循环。
import { OVERSEER_VERSION, extractTextPreview } from '../shared/contract.mjs';
import { pickNonEmptyString } from '../shared/primitives.mjs';
import { resolveCodexExe } from '../platform/codex-exe.mjs';
import { connectCodexStdio, rejectHeadlessServerRequest } from '../platform/codex-stdio.mjs';
import {
  DEFAULT_ARCHIVE_TIMEOUT_MS,
  DEFAULT_RECONCILE_TIMEOUT_MS,
  RECONCILE_EXCERPT_MAX_BYTES,
  TERMINAL_TURN_STATUSES,
  buildNaturalPrompt,
  checkThreadContinuity,
  extractObservedCodexPolicy,
  extractTurnText,
  findTargetTurn,
  formatReconcileFallbackPreview,
  formatThreadStatus,
  hasExplicitNullField,
  isActiveWriterError,
  isThreadBusy,
  isTurnConfirmedActive,
  parseThreadRead,
  readOptionalBindingScalar,
  resolveDesktopProject,
  sanitizeText,
  truncateUtf8Bytes,
} from './codex-gpt-protocol.mjs';

/** 关闭 Codex app-server 连接并标准化返回退出核实结果（透传 stopEvidence）。 */
export async function closeConnectionAndVerify(targetConn, label = 'GPT app-server') {
  if (!targetConn) return { ok: true, exited: true, stopEvidence: null };
  try {
    const res = await targetConn.close?.();
    const stopEvidence = res && typeof res === 'object' && res.stopEvidence ? res.stopEvidence : null;
    if (res && typeof res === 'object' && (res.ok === false || res.exited === false)) {
      return {
        ok: false,
        exited: false,
        stopEvidence,
        reason: typeof res.reason === 'string' && res.reason ? res.reason : 'process_exit_unverified',
        message: typeof res.message === 'string' && res.message ? res.message : `${label} 进程退出未核实`,
      };
    }
    return { ok: true, exited: true, stopEvidence };
  } catch (err) {
    return {
      ok: false,
      exited: false,
      stopEvidence: null,
      reason: 'process_exit_unverified',
      message: `关闭 ${label} 连接失败：${sanitizeText(err?.message || err || 'unknown', 160)}`,
    };
  }
}

/**
 * 复用短连 Codex app-server RPC 会话样板：
 * 统一总预算/可选关闭预算预留、resolveExe → connect → 无头 serverRequest 拒答 →
 * initialize(experimentalApi:true) → notify('initialized')、迟到连接回收与退出核验。
 */
export async function withCodexRpcSession({
  timeoutMs,
  reserveCloseBudget = false,
  clientName = 'agy-overseer-reconcile',
  connect = connectCodexStdio,
  resolveExe = resolveCodexExe,
  cwd = process.cwd(),
  clock = () => Date.now(),
  shouldAbort = null,
  onTimeoutLabel = 'codexRpc',
  closeLabel = 'GPT app-server',
  buildConnectOpts = null,
  run,
}) {
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_RECONCILE_TIMEOUT_MS;
  const deadline = clock() + safeTimeoutMs;
  const closeReserveMs = reserveCloseBudget ? Math.min(1500, Math.floor(safeTimeoutMs * 0.25)) : 0;
  const rpcDeadline = deadline - closeReserveMs;
  let timedOut = false;
  let aborted = false;
  let conn = null;
  let connPromise = null;

  function remainingBudget() {
    return Math.max(0, rpcDeadline - clock());
  }

  function withBudget(fn, stage) {
    const rem = remainingBudget();
    if (rem <= 0) {
      timedOut = true;
      const err = new Error('[codex-gpt] ' + onTimeoutLabel + ' 超时 (' + safeTimeoutMs + 'ms): ' + stage);
      err.code = 'ETIMEDOUT';
      return Promise.reject(err);
    }
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error('[codex-gpt] ' + onTimeoutLabel + ' 超时 (' + safeTimeoutMs + 'ms): ' + stage);
        err.code = 'ETIMEDOUT';
        reject(err);
      }, rem);
    });
    return Promise.race([Promise.resolve().then(() => fn(rem)), timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  let hasError = false;
  let error = null;
  let value = undefined;
  try {
    const exe = await withBudget(() => resolveExe(), 'resolveExe');
    if (shouldAbort?.()) {
      aborted = true;
    } else {
      const safeCwd = pickNonEmptyString(cwd) || process.cwd();
      const connectOpts = buildConnectOpts
        ? buildConnectOpts({ exe, cwd: safeCwd, safeTimeoutMs, closeReserveMs })
        : { exe, cwd: safeCwd };
      connPromise = Promise.resolve().then(() => connect(connectOpts));
      conn = await withBudget(() => connPromise, 'connect');
      if (shouldAbort?.()) {
        aborted = true;
      } else {
        conn.onRequest?.(rejectHeadlessServerRequest);
        await withBudget(
          (rem) =>
            conn.request(
              'initialize',
              {
                clientInfo: { name: clientName, version: OVERSEER_VERSION },
                capabilities: { experimentalApi: true },
              },
              rem,
            ),
          'initialize',
        );
        conn.notify?.('initialized');
        if (shouldAbort?.()) {
          aborted = true;
        } else {
          value = await run({ conn, withBudget, remainingBudget });
        }
      }
    }
  } catch (err) {
    hasError = true;
    error = err;
  }

  let closeRes = { ok: true, exited: true };
  let closeWarning = null;
  if (conn) {
    if (reserveCloseBudget) {
      const closeBudgetMs = Math.max(1, deadline - clock());
      let closeTimer = null;
      let closeTimedOut = false;
      try {
        const closePromise = Promise.resolve().then(() => conn.close?.());
        closePromise.catch(() => {});
        const rawCloseRes = await Promise.race([
          closePromise,
          new Promise((resolve) => {
            closeTimer = setTimeout(() => {
              closeTimedOut = true;
              resolve({ ok: false, exited: false, reason: 'close_timeout' });
            }, closeBudgetMs);
          }),
        ]);
        closeRes = rawCloseRes ?? { ok: true, exited: true };
        if (closeTimedOut) {
          closeWarning = sanitizeText(`${closeLabel}关闭超时（>${safeTimeoutMs}ms 总预算），请检查本机残留进程`);
        } else if (rawCloseRes && typeof rawCloseRes === 'object' && (rawCloseRes.ok === false || rawCloseRes.exited === false)) {
          closeWarning = sanitizeText(
            typeof rawCloseRes.message === 'string' && rawCloseRes.message.trim()
              ? rawCloseRes.message
              : `${closeLabel}关闭后进程退出未核实，请检查本机残留进程`,
          );
        }
      } catch (closeErr) {
        closeRes = { ok: false, exited: false, reason: 'close_error', message: String(closeErr?.message || closeErr || 'unknown') };
        closeWarning = sanitizeText(`${closeLabel}关闭异常：${String(closeErr?.message || closeErr || 'unknown')}`);
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
    } else {
      closeRes = await closeConnectionAndVerify(conn, closeLabel);
    }
  } else if (connPromise) {
    connPromise.then((lateConn) => lateConn?.close?.()).catch(() => {});
  }

  return {
    ok: !aborted && !hasError,
    aborted,
    value,
    error,
    timedOut: timedOut || error?.code === 'ETIMEDOUT',
    closeRes,
    closeWarning,
  };
}

/** 严格有界归档指定 Codex 线程（移出活跃列表，保留只读 thread/read 核查；不抛未捕获异常）。 */
export async function archiveCodexThread(
  threadId,
  {
    timeoutMs = DEFAULT_ARCHIVE_TIMEOUT_MS,
    connect = connectCodexStdio,
    resolveExe = resolveCodexExe,
    cwd = process.cwd(),
    clock = () => Date.now(),
  } = {},
) {
  const safeThreadId = pickNonEmptyString(threadId);
  if (!safeThreadId) {
    return { ok: false, error: '缺少有效的 threadId，无法归档 Codex 线程。' };
  }
  const safeTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_ARCHIVE_TIMEOUT_MS;
  const session = await withCodexRpcSession({
    timeoutMs: safeTimeoutMs,
    reserveCloseBudget: true,
    clientName: 'agy-overseer-archive',
    connect,
    resolveExe,
    cwd,
    clock,
    onTimeoutLabel: 'archiveCodexThread',
    closeLabel: '归档连接',
    buildConnectOpts: ({ exe, cwd: safeCwd, closeReserveMs }) => {
      const closePhaseMs = Math.max(10, Math.floor(closeReserveMs * 0.45));
      return {
        exe,
        cwd: safeCwd,
        rpcTimeoutMs: Math.max(1, safeTimeoutMs - closeReserveMs),
        closeGraceMs: closePhaseMs,
        killWaitMs: closePhaseMs,
      };
    },
    run: async ({ conn, withBudget }) => {
      await withBudget(
        (rem) => conn.request('thread/archive', { threadId: safeThreadId }, rem),
        'thread/archive',
      );
      return { ok: true };
    },
  });

  const result = session.ok
    ? session.value
    : session.timedOut
      ? { ok: false, error: sanitizeText('归档 Codex 线程超时（>' + safeTimeoutMs + 'ms）') }
      : { ok: false, error: sanitizeText(session.error?.rpcError?.message || session.error?.message || '归档 Codex 线程失败') };

  if (session.closeWarning) {
    return { ...result, warning: session.closeWarning };
  }
  return result;
}

/** 对已有 Codex 线程执行严格有界只读核查（不调用 thread/resume，不写状态）。 */
export async function reconcileCodexRun(
  {
    runId = null,
    project = null,
    threadId,
    turnId = null,
    timeoutMs = DEFAULT_RECONCILE_TIMEOUT_MS,
  } = {},
  { connector, resolveExe, clock },
) {
  const safeThreadId = pickNonEmptyString(threadId);
  const safeTurnId = pickNonEmptyString(turnId);
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_RECONCILE_TIMEOUT_MS;
  if (!safeThreadId) {
    return {
      runId,
      threadId: null,
      turnId: safeTurnId,
      observedStatus: 'thread_unbound',
      hasFinalReply: false,
      preview: '',
      replyExcerpt: '',
      replyTruncated: false,
      message: '缺少 threadId，无法向 Codex 核对线程状态。',
    };
  }

  const session = await withCodexRpcSession({
    timeoutMs: safeTimeoutMs,
    reserveCloseBudget: false,
    clientName: 'agy-overseer-reconcile',
    connect: connector,
    resolveExe,
    cwd: project?.workspace?.cwd || project?.root || process.cwd(),
    clock,
    onTimeoutLabel: 'reconcileRun',
    closeLabel: 'GPT 对账只读 app-server',
    run: async ({ conn, withBudget }) => {
      const readRes = await withBudget(
        (rem) => conn.request('thread/read', { threadId: safeThreadId, includeTurns: true }, rem),
        'thread/read',
      );
      const parsed = parseThreadRead(readRes, safeThreadId);
      if (!parsed) {
        return {
          runId,
          threadId: safeThreadId,
          turnId: safeTurnId,
          observedStatus: 'thread_mismatch',
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: 'Codex 返回的线程标识与目标 threadId 不一致或响应为空。',
        };
      }

      const { thread, turns } = parsed;
      const threadStatus = formatThreadStatus(thread);

      if (!safeTurnId) {
        const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
        const latestText = latestTurn ? extractTurnText(latestTurn, latestTurn.items) : '';
        const latestPreview = formatReconcileFallbackPreview(latestText, 140);
        const summary = latestTurn
          ? '未绑定 turnId；线程状态=' +
            threadStatus +
            '，共 ' +
            turns.length +
            ' 轮，最新轮次=' +
            String(latestTurn.id || 'unknown') +
            '（' +
            String(latestTurn.status || 'unknown') +
            '）' +
            (latestPreview ? '：' + latestPreview : '')
          : '未绑定 turnId；线程状态=' + threadStatus + '，当前无历史轮次。';
        return {
          runId,
          threadId: safeThreadId,
          turnId: null,
          observedStatus: 'turn_unbound',
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: summary,
        };
      }

      const targetTurn = findTargetTurn(turns, safeTurnId);
      if (!targetTurn) {
        if (thread?.activeTurnId === safeTurnId) {
          return {
            runId,
            threadId: safeThreadId,
            turnId: safeTurnId,
            observedStatus: 'inProgress',
            hasFinalReply: false,
            preview: '',
            replyExcerpt: '',
            replyTruncated: false,
            message: '目标轮次仍为线程当前活跃轮次（activeTurnId 匹配），尚未落盘终态。',
          };
        }
        return {
          runId,
          threadId: safeThreadId,
          turnId: safeTurnId,
          observedStatus: 'turn_not_found',
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: '在线程 ' + safeThreadId + ' 中未找到轮次 ' + safeTurnId + '（线程状态=' + threadStatus + '，共 ' + turns.length + ' 轮）。',
        };
      }

      const observedStatus = pickNonEmptyString(targetTurn.status) || 'unknown';
      if (!TERMINAL_TURN_STATUSES.has(observedStatus)) {
        return {
          runId,
          threadId: safeThreadId,
          turnId: safeTurnId,
          observedStatus,
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: '目标轮次仍在进行中（status=' + observedStatus + '，线程状态=' + threadStatus + '）。',
        };
      }

      const rawText = extractTurnText(targetTurn, targetTurn.items);
      if (rawText.trim()) {
        const { excerpt, truncated } = truncateUtf8Bytes(rawText, RECONCILE_EXCERPT_MAX_BYTES);
        const preview = extractTextPreview(rawText, 180);
        const totalBytes = Buffer.byteLength(rawText, 'utf8');
        const msg =
          observedStatus === 'completed'
            ? '目标轮次已完成并产出最终回复（' + totalBytes + ' bytes' + (truncated ? '，摘录已截断至 4096 字节' : '') + '）。'
            : '目标轮次已结束（status=' + observedStatus + '），附带已产出回复摘录。';
        return {
          runId,
          threadId: safeThreadId,
          turnId: safeTurnId,
          observedStatus,
          hasFinalReply: true,
          preview,
          replyExcerpt: excerpt,
          replyTruncated: truncated,
          message: msg,
        };
      }

      const emptyMsg =
        observedStatus === 'interrupted'
          ? '目标轮次已在 Codex Desktop 中断，无最终回复。'
          : observedStatus === 'failed'
            ? '目标轮次执行失败：' + sanitizeText(targetTurn?.error?.message || '未提供详细错误', 200)
            : '目标轮次状态为 completed，但未观测到最终回复文本。';
      return {
        runId,
        threadId: safeThreadId,
        turnId: safeTurnId,
        observedStatus,
        hasFinalReply: false,
        preview: '',
        replyExcerpt: '',
        replyTruncated: false,
        message: emptyMsg,
      };
    },
  });

  if (session.ok) {
    return session.value;
  }
  if (session.timedOut) {
    return {
      runId,
      threadId: safeThreadId,
      turnId: safeTurnId,
      observedStatus: 'timeout',
      hasFinalReply: false,
      preview: '',
      replyExcerpt: '',
      replyTruncated: false,
      message: '核查 Codex 线程超时（>' + safeTimeoutMs + 'ms），请打开 Codex Desktop 核查。',
    };
  }
  return {
    runId,
    threadId: safeThreadId,
    turnId: safeTurnId,
    observedStatus: 'unreachable',
    hasFinalReply: false,
    preview: '',
    replyExcerpt: '',
    replyTruncated: false,
    message: '核查 Codex 线程失败：' + sanitizeText(session.error?.message || session.error, 200),
  };
}

/** 准备或恢复 Codex 线程（省略 sandbox/approvalPolicy/approvalsReviewer，移除策略与目录归属硬拦截，仅诚实记录 observed）。 */
export async function prepareOrResumeCodexThread({
  conn,
  spec,
  ctx,
  rpcTimeoutMs,
  requestedThreadId,
  isEphemeral,
  targetModel,
  targetEffort,
  hasExplicitTarget,
  continuityOpts,
  state,
  settle,
}) {
  if (requestedThreadId) {
    if (continuityOpts.requireThreadContinuity) {
      let preReadRes;
      try {
        preReadRes = await conn.request(
          'thread/read',
          { threadId: requestedThreadId, includeTurns: true },
          rpcTimeoutMs,
        );
      } catch (err) {
        settle({
          status: 'blocked',
          reason: 'external_thread_activity',
          preStartBlocked: true,
          activityText: '无法核验当前协作线程最新轮次，已停止投递',
          message: '恢复专属线程前只读 thread/read 失败：' + String(err?.message || err),
          binding: { threadId: requestedThreadId },
        });
        return false;
      }
      const parsedPre = parseThreadRead(preReadRes, requestedThreadId);
      if (!parsedPre) {
        settle({
          status: 'blocked',
          reason: 'external_thread_activity',
          preStartBlocked: true,
          activityText: '无法解析当前协作线程轮次，已停止投递',
          message: '恢复专属线程前 thread/read 响应非法或线程标识不匹配，已停止投递。',
          binding: { threadId: requestedThreadId },
        });
        return false;
      }
      if (isThreadBusy(parsedPre.thread)) {
        settle({
          status: 'blocked',
          reason: 'busy',
          preStartBlocked: true,
          activityText: '目标 Codex 线程正忙，未发送消息',
          message: '恢复专属线程前检测到线程正忙，已放弃本次投递。',
          binding: { threadId: requestedThreadId },
        });
        return false;
      }
      const contPre = checkThreadContinuity(parsedPre, '恢复专属线程前', continuityOpts);
      if (!contPre.ok) {
        settle({
          status: 'blocked',
          reason: 'external_thread_activity',
          preStartBlocked: true,
          activityText: contPre.activityText,
          message: contPre.message,
          binding: { threadId: requestedThreadId },
        });
        return false;
      }
    }

    let resumeRes;
    try {
      // Gate 1 实机已验证：完全省略 sandbox、approvalPolicy、approvalsReviewer 后零审批弹窗直接完成
      resumeRes = await conn.request('thread/resume', {
        threadId: requestedThreadId,
      }, rpcTimeoutMs);
    } catch (err) {
      if (isActiveWriterError(err)) {
        settle({ status: 'blocked', reason: 'busy', preStartBlocked: true, activityText: '目标 Codex 线程正忙，未发送消息', message: '目标 Codex Desktop 线程已有活跃写者，已放弃本次续聊（未排队）。', binding: { threadId: requestedThreadId } });
      } else {
        settle({ status: 'failed', reason: 'resume_failed', preStartBlocked: true, activityText: '恢复目标 Codex 线程失败', message: 'thread/resume 失败：' + err.message, binding: { threadId: requestedThreadId } });
      }
      return false;
    }
    const resumedThread = resumeRes?.thread && typeof resumeRes.thread === 'object' ? resumeRes.thread : (resumeRes || {});
    const returnedId = resumedThread.id ?? resumeRes?.threadId;
    if (returnedId !== undefined && returnedId !== null && returnedId !== requestedThreadId) {
      settle({ status: 'unknown', reason: 'thread_mismatch', activityText: '恢复线程归属不匹配，已拒绝发送', message: 'thread/resume 返回线程 ' + String(returnedId) + '，与请求 ' + requestedThreadId + ' 不一致。', binding: { threadId: requestedThreadId } });
      return false;
    }
    if (isThreadBusy(resumedThread) || Boolean(resumeRes?.activeWriter)) {
      settle({ status: 'blocked', reason: 'busy', preStartBlocked: true, activityText: '目标 Codex 线程正忙，未发送消息', message: '恢复线程时检测到活跃轮次或写者，已放弃本次续聊。', binding: { threadId: requestedThreadId } });
      return false;
    }
    state.threadId = returnedId || requestedThreadId;
    state.desktopProjectId = resumedThread.projectId || resumeRes?.projectId || null;
    state.boundModel = readOptionalBindingScalar(resumeRes, resumedThread, 'model');
    state.boundReasoningEffort = readOptionalBindingScalar(resumeRes, resumedThread, 'reasoningEffort');
    state.observedPolicy = extractObservedCodexPolicy(resumeRes);
    return true;
  }

  const effectiveCwd = spec.workspace?.cwd || spec.project?.workspace?.cwd || spec.project.root;
  if (!isEphemeral) {
    const projRes = await resolveDesktopProject(conn, { ...spec.project, root: effectiveCwd }, rpcTimeoutMs);
    state.desktopProjectId = projRes.desktopProjectId;
    if (projRes.notice) ctx.progress?.('正在创建 Codex 线程…', projRes.notice, 'notice');
  }
  // Gate 1 实机已验证：完全省略 sandbox、approvalPolicy、approvalsReviewer 后零审批弹窗直接完成
  const startRes = await conn.request('thread/start', {
    cwd: effectiveCwd,
    ...(state.desktopProjectId ? { projectId: state.desktopProjectId } : {}),
    ephemeral: isEphemeral,
    threadSource: 'user',
    ...(targetModel ? { model: targetModel, allowProviderModelFallback: false } : {}),
    ...(targetEffort ? { config: { model_reasoning_effort: targetEffort } } : {}),
  }, rpcTimeoutMs);
  const startedThread = startRes?.thread && typeof startRes.thread === 'object' ? startRes.thread : (startRes || {});
  const startedId = startedThread.id || startRes?.threadId;
  if (typeof startedId !== 'string' || !startedId) {
    settle({ status: 'failed', reason: 'thread_start_failed', message: 'Codex 未返回有效 threadId。' });
    return false;
  }
  state.threadId = startedId;
  state.boundModel = readOptionalBindingScalar(startRes, startedThread, 'model');
  state.boundReasoningEffort = readOptionalBindingScalar(startRes, startedThread, 'reasoningEffort');
  state.observedPolicy = extractObservedCodexPolicy(startRes);
  const returnedEphemeral =
    typeof startedThread.ephemeral === 'boolean'
      ? startedThread.ephemeral
      : typeof startRes?.ephemeral === 'boolean'
        ? startRes.ephemeral
        : null;
  if (isEphemeral && returnedEphemeral === false) {
    state.effectiveEphemeral = false;
    state.desktopProjectId = startedThread.projectId || startRes?.projectId || null;
    settle({
      status: 'failed',
      reason: 'ephemeral_unsupported',
      activityText: 'Codex 服务端拒绝临时模式并实际创建了持久线程，已阻断投递',
      message:
        'Codex 服务端未支持或拒绝 ephemeral 临时模式（thread/start 返回 ephemeral=false），已实际创建持久线程 ' +
        state.threadId +
        '，已阻断 turn/start 投递并保留真实线程标识供核查。',
      binding: state.currentBinding(false),
    });
    return false;
  }
  state.desktopProjectId = state.effectiveEphemeral ? null : (startedThread.projectId || state.desktopProjectId);
  return true;
}

/** 绑定后配置更新与诚实回读披露（移除 MCP 隔离检查与 config_mismatch 硬阻断），最终安全投递 turn/start。 */
export async function verifyAndSendCodexTurn({
  conn,
  spec,
  ctx,
  clock,
  rpcTimeoutMs,
  requestedThreadId,
  isEphemeral,
  targetModel,
  targetEffort,
  hasExplicitTarget,
  continuityOpts,
  sourceContext,
  state,
  warnings,
  bufferedEvents,
  reportProgress,
  handleThreadEvent,
  settle,
}) {
  const binding = state.currentBinding(false);
  const boundMeta = [
    ...(state.boundModel ? ['model=' + state.boundModel] : []),
    ...(state.boundReasoningEffort ? ['reasoningEffort=' + state.boundReasoningEffort] : []),
  ];
  const boundMessage = '已绑定 Codex 线程 ' + state.threadId + (boundMeta.length > 0 ? '（' + boundMeta.join(', ') + '）' : '');
  await ctx.record({
    type: 'bound',
    binding,
    activityText: requestedThreadId ? '已连接已有 Codex 线程，正在准备投递…' : '已创建 Codex 线程，正在准备投递…',
    message: boundMessage,
  });
  if (state.settled) return false;
  if (!requestedThreadId && !isEphemeral) {
    const threadTitle = pickNonEmptyString(spec.input?.title, spec.title);
    if (threadTitle !== null) {
      try {
        await conn.request('thread/name/set', { threadId: state.threadId, name: threadTitle }, rpcTimeoutMs);
      } catch (nameErr) {
        warnings.add('thread_name_set_failed');
        reportProgress(
          '设置 Codex 线程标题失败（已继续执行）',
          'thread/name/set 失败：' + sanitizeText(nameErr?.message || nameErr, 200),
          'notice',
          { force: true },
        );
      }
    } else {
      warnings.add('thread_title_missing');
      reportProgress(
        '未提供 Codex 线程标题（已跳过 thread/name/set）',
        '调用方未提供非空 title，已跳过 thread/name/set 并记录 thread_title_missing',
        'notice',
        { force: true },
      );
    }
  }
  if (state.preSendBusy) {
    settle({ status: 'blocked', reason: 'busy', preStartBlocked: true, activityText: '投递前检测到外部活动，已放弃发送', message: '投递前观察到同线程外部新轮次或转向，未发送消息。', binding });
    return false;
  }
  let didUpdateModel = false;
  if (requestedThreadId && hasExplicitTarget) {
    ctx.assertCurrent();
    const settingsPatch = {};
    if (targetModel !== null && targetModel !== state.boundModel) {
      settingsPatch.model = targetModel;
    }
    if (targetEffort !== null && targetEffort !== state.boundReasoningEffort) {
      settingsPatch.effort = targetEffort;
    }
    if (Object.keys(settingsPatch).length > 0) {
      try {
        await conn.request('thread/settings/update', { threadId: state.threadId, ...settingsPatch }, rpcTimeoutMs);
        if (Object.hasOwn(settingsPatch, 'model')) {
          didUpdateModel = true;
        }
      } catch (err) {
        // best-effort：更新失败不硬阻断，仅记录进度提示并诚实回读 observed
        reportProgress(
          'Codex 未接受模型或推理强度更新（已继续按实际配置披露）',
          'thread/settings/update 未生效：' + sanitizeText(err?.rpcError?.message || err?.message || 'unknown'),
          'notice',
          { force: true },
        );
      }
      if (state.settled) return false;
    }
  }
  await ctx.beforeSend(state.currentBinding(false));
  if (state.settled) return false;
  try {
    const idleCheck = await conn.request(
      'thread/read',
      { threadId: state.threadId, includeTurns: continuityOpts.requireThreadContinuity },
      rpcTimeoutMs,
    );
    const idleThread = idleCheck?.thread && typeof idleCheck.thread === 'object' ? idleCheck.thread : (idleCheck || {});
    if (isThreadBusy(idleThread) || state.preSendBusy) {
      settle({ status: 'blocked', reason: 'busy', preStartBlocked: true, activityText: '目标 Codex 线程正忙，未发送消息', message: '投递前检测到线程忙碌，已放弃发送。', binding: state.currentBinding(false) });
      return false;
    }
    const parsedIdle = (hasExplicitTarget || continuityOpts.requireThreadContinuity)
      ? parseThreadRead(idleCheck, state.threadId)
      : null;
    if ((hasExplicitTarget || continuityOpts.requireThreadContinuity) && !parsedIdle) {
      settle({
        status: 'unknown',
        reason: 'thread_mismatch',
        activityText: '投递前核验返回非法响应或线程标识缺失/不匹配，已停止投递',
        message: '投递前 thread/read 响应缺少有效线程 ID 或与当前线程 ' + state.threadId + ' 不一致。',
        binding: state.currentBinding(false),
      });
      return false;
    }
    if (continuityOpts.requireThreadContinuity) {
      const contIdle = checkThreadContinuity(parsedIdle, '投递前复核', continuityOpts);
      if (!contIdle.ok) {
        settle({
          status: 'blocked',
          reason: 'external_thread_activity',
          preStartBlocked: true,
          activityText: contIdle.activityText,
          message: contIdle.message,
          binding: state.currentBinding(false),
        });
        return false;
      }
    }
    const observedPolicy = extractObservedCodexPolicy(idleCheck);
    if (Object.keys(observedPolicy).length > 0) {
      state.observedPolicy = { ...(state.observedPolicy || {}), ...observedPolicy };
    }
    const prevModel = state.boundModel;
    const readModel = pickNonEmptyString(idleCheck?.model, idleThread.model);
    const readEffort = pickNonEmptyString(idleCheck?.reasoningEffort, idleThread.reasoningEffort);
    const explicitNullModel = hasExplicitNullField(idleCheck, 'model') || hasExplicitNullField(idleThread, 'model');
    const explicitNullEffort = hasExplicitNullField(idleCheck, 'reasoningEffort') || hasExplicitNullField(idleThread, 'reasoningEffort');
    if (readModel !== null) {
      state.boundModel = readModel;
    } else if (explicitNullModel) {
      state.boundModel = null;
    }
    const modelChanged =
      didUpdateModel ||
      (readModel !== null && prevModel !== undefined && prevModel !== null && readModel !== prevModel);
    if (readEffort !== null) {
      state.boundReasoningEffort = readEffort;
    } else if (explicitNullEffort || modelChanged) {
      state.boundReasoningEffort = null;
    }
  } catch (err) {
    if (continuityOpts.requireThreadContinuity) {
      settle({
        status: 'blocked',
        reason: 'external_thread_activity',
        preStartBlocked: true,
        activityText: '投递前无法核验专属线程轮次，已停止投递',
        message: '投递前复核 thread/read 失败：' + String(err?.message || err),
        binding: state.currentBinding(false),
      });
      return false;
    }
    // 仅对不支持 thread/read 的 -32601 放行，其余真实错误一律落 unknown / pre_send_check_failed 防绕过忙线程防护
    if (err?.rpcError?.code !== -32601) {
      settle({ status: 'unknown', reason: 'pre_send_check_failed', message: '投递前状态核验失败：' + err.message, binding: state.currentBinding(false) });
      return false;
    }
  }
  ctx.assertCurrent();
  if (state.preSendBusy) {
    settle({ status: 'blocked', reason: 'busy', preStartBlocked: true, activityText: '投递前检测到外部活动，已放弃发送', binding: state.currentBinding(false) });
    return false;
  }
  state.sentTurnStart = true;
  state.lastActivityAt = clock();
  let turnRes;
  try {
    const turnParams = {
      threadId: state.threadId,
      input: [{ type: 'text', text: buildNaturalPrompt(spec, sourceContext) }],
      ...(targetModel ? { model: targetModel } : {}),
      ...(targetEffort ? { effort: targetEffort } : {}),
    };
    turnRes = await conn.request('turn/start', turnParams, rpcTimeoutMs);
  } catch (err) {
    if (isActiveWriterError(err) && !bufferedEvents.some((e) => e.method === 'turn/started')) {
      settle({ status: 'blocked', reason: 'busy', preStartBlocked: true, activityText: '目标 Codex 线程正忙，未发送消息', message: 'turn/start 明确拒绝（线程存在活跃写者），未建轮。', binding: state.currentBinding(false) });
      return false;
    }
    throw err;
  }
  const responseTurnId = turnRes?.turn?.id || turnRes?.turnId;
  if (typeof responseTurnId !== 'string' || !responseTurnId) {
    settle({
      status: 'unknown',
      reason: 'missing_turn_id',
      message: state.effectiveEphemeral
        ? 'turn/start 已发送但未返回有效 turnId（临时模式未持久化至 Codex Desktop，无持久现场可回看）。'
        : 'turn/start 已发送但未返回有效 turnId，请前往 Codex Desktop 核查。',
      binding: state.currentBinding(false),
    });
    return false;
  }
  state.turnId = responseTurnId;
  for (const ev of bufferedEvents.splice(0)) handleThreadEvent(ev);
  await ctx.record({ type: 'started', binding: state.currentBinding(true), activityText: 'GPT 正在深度思考与分析…', message: '已投递轮次 ' + state.turnId + '，等待 GPT 回复' });
  return !state.settled;
}

/** 活跃度驱动等待主循环（按剩余到期差值重排，避免每 delta 重置定时器抖动）。 */
export async function awaitCodexTurnOutcome({
  spec,
  clock,
  idleProbeMs,
  maxSilentProbes,
  maxRunMs,
  state,
  waitForTurnCompleted,
  readTargetTurnOnce,
  finalizeCompletedParams,
  finalizeFromTurn,
  desktopCheckText,
  reportProgress,
  settle,
}) {
  const runStartAt = clock();
  if (state.lastActivityAt < runStartAt) state.lastActivityAt = runStartAt;
  const hardDeadlineAt = Number.isSafeInteger(spec.deadlineAt)
    ? Math.min(spec.deadlineAt, runStartAt + maxRunMs)
    : runStartAt + maxRunMs;
  let silentProbes = 0;

  while (!state.settled && !state.disposed) {
    const versionBeforeWait = state.lastActivityVersion;
    const nowBeforeWait = clock();
    const nextWakeAt = Math.min(state.lastActivityAt + idleProbeMs, hardDeadlineAt);
    const waitMs = Math.max(0, nextWakeAt - nowBeforeWait);

    let completedParams = null;
    if (state.earlyCompletedParams !== null) {
      completedParams = state.earlyCompletedParams;
      state.earlyCompletedParams = null;
    } else if (waitMs > 0) {
      completedParams = await waitForTurnCompleted(waitMs);
    }

    if (state.settled || state.disposed) return;

    // 1. 收到 completedParams → 正常结算
    if (completedParams) {
      await finalizeCompletedParams(completedParams);
      return;
    }

    // 2. !connAlive → 绝不进恢复窗，仅做 1× roConn thread/read，非终态立即落 unknown / connection_lost
    if (!state.connAlive) {
      const recoveredInfo = await readTargetTurnOnce({ forceRoConn: true });
      if (state.settled) return;
      const recoveredTurn = recoveredInfo?.turn || null;
      if (recoveredTurn && TERMINAL_TURN_STATUSES.has(recoveredTurn.status)) {
        await finalizeFromTurn({ turn: recoveredTurn, allowReadConfirm: false });
        return;
      }
      settle({
        status: 'unknown',
        reason: 'connection_lost',
        activityText: desktopCheckText('连接断开'),
        binding: state.currentBinding(true),
      });
      return;
    }

    const now = clock();

    // 3. clock() >= hardDeadlineAt → 1× thread/read，优先处理已确认终态，非终态落 unknown / turn_timeout
    if (now >= hardDeadlineAt) {
      const recoveredInfo = await readTargetTurnOnce();
      if (state.settled || state.disposed) return;
      if (state.earlyCompletedParams !== null) {
        const lateCompleted = state.earlyCompletedParams;
        state.earlyCompletedParams = null;
        await finalizeCompletedParams(lateCompleted, { prefetchedReadInfo: recoveredInfo });
        return;
      }
      const recoveredTurn = recoveredInfo?.turn || null;
      if (recoveredTurn && TERMINAL_TURN_STATUSES.has(recoveredTurn.status)) {
        await finalizeFromTurn({ turn: recoveredTurn, allowReadConfirm: false });
        return;
      }
      settle({
        status: 'unknown',
        reason: state.connAlive ? 'turn_timeout' : 'connection_lost',
        activityText: state.connAlive
          ? desktopCheckText('等待 GPT 回复超时（已达最大运行上限）', { parenthetical: true })
          : desktopCheckText('连接断开'),
        binding: state.currentBinding(true),
      });
      return;
    }

    if (state.lastActivityVersion !== versionBeforeWait) {
      silentProbes = 0;
    }

    // 4. clock() - lastActivityAt < idleProbeMs → 继续等待剩余差值
    if (now - state.lastActivityAt < idleProbeMs) {
      continue;
    }

    // 5. 静默已达 idleProbeMs：发 1× thread/read 探活，复用当次结果优先处理已确认终态，避免跨硬截止重复 RPC
    const probeInfo = await readTargetTurnOnce();
    if (state.settled || state.disposed) return;
    if (state.earlyCompletedParams !== null) {
      const lateCompleted = state.earlyCompletedParams;
      state.earlyCompletedParams = null;
      await finalizeCompletedParams(lateCompleted, { prefetchedReadInfo: probeInfo });
      return;
    }
    const probeTurn = probeInfo?.turn || null;
    if (probeTurn && TERMINAL_TURN_STATUSES.has(probeTurn.status)) {
      await finalizeFromTurn({ turn: probeTurn, allowReadConfirm: false });
      return;
    }
    if (!state.connAlive) {
      continue;
    }
    const afterProbeNow = clock();
    if (afterProbeNow >= hardDeadlineAt) {
      settle({
        status: 'unknown',
        reason: 'turn_timeout',
        activityText: desktopCheckText('等待 GPT 回复超时（已达最大运行上限）', { parenthetical: true }),
        binding: state.currentBinding(true),
      });
      return;
    }
    if (isTurnConfirmedActive(probeInfo, state.turnId) && silentProbes < maxSilentProbes) {
      silentProbes += 1;
      state.lastActivityAt = afterProbeNow;
      reportProgress('GPT 仍在执行中（静默探活已确认活跃）…');
      continue;
    }
    settle({
      status: 'unknown',
      reason: 'turn_timeout',
      activityText: desktopCheckText('等待 GPT 回复超时'),
      binding: state.currentBinding(true),
    });
    return;
  }
}
