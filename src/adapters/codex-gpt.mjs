// v3.0 Codex GPT 适配器：中立透传（省略策略硬覆盖）、requested/observed 诚实披露、黑名单环境清洗、统一来源上下文、活跃度超时与只读对账。
import { ERROR_CODES, OVERSEER_VERSION, extractTextPreview } from '../shared/contract.mjs';
import { isPlainObject, pickNonEmptyString } from '../shared/primitives.mjs';
import { resolveCodexExe } from '../platform/codex-exe.mjs';
import { buildCodexEnv, connectCodexStdio, isInteractiveServerRequest } from '../platform/codex-stdio.mjs';
import { resolveUnifiedContext } from './source-context.mjs';
import {
  DEFAULT_IDLE_PROBE_MS,
  DEFAULT_MAX_RUN_MS,
  DEFAULT_MAX_SILENT_PROBES,
  DEFAULT_RPC_TIMEOUT_MS,
  TERMINAL_TURN_STATUSES,
  extractTurnText,
  findTargetTurn,
  isActivityMethod,
  isAgentMessage,
  normalizeAgentItems,
  parseThreadRead,
  sanitizeReroutedModel,
  sanitizeText,
  writeReportArtifact,
} from './codex-gpt-protocol.mjs';
import {
  archiveCodexThread,
  awaitCodexTurnOutcome,
  closeConnectionAndVerify,
  prepareOrResumeCodexThread,
  reconcileCodexRun,
  verifyAndSendCodexTurn,
  withCodexRpcSession,
} from './codex-gpt-session.mjs';

export {
  archiveCodexThread,
  buildCodexEnv,
  connectCodexStdio as defaultConnect,
  extractTurnText,
  findTargetTurn,
  resolveCodexExe,
};

const RESERVED_BINDING_KEYS = new Set([
  'sessionKey',
  'threadId',
  'turnId',
  'ephemeral',
  'requested',
  'observed',
  'model',
  'reasoningEffort',
  'desktopProjectId',
  'deliveredSourceRunId',
  'deliveredSourceMode',
]);

/** 创建 Codex GPT 适配器。 */
export function createCodexGpt({
  connect,
  resolveExe = resolveCodexExe,
  clock = () => Date.now(),
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  idleProbeMs = DEFAULT_IDLE_PROBE_MS,
  maxSilentProbes = DEFAULT_MAX_SILENT_PROBES,
  maxRunMs = DEFAULT_MAX_RUN_MS,
  closeGraceMs = 1500,
  killWaitMs = 1500,
} = {}) {
  const connector = connect || ((opts) => connectCodexStdio({ rpcTimeoutMs, closeGraceMs, killWaitMs, ...opts }));

  function reconcileRun(params = {}) {
    return reconcileCodexRun(params, { connector, resolveExe, clock });
  }

  function start(spec, ctx) {
    const requestedThreadId = spec.input?.threadId || null;
    const isEphemeral = !requestedThreadId && Boolean(spec.ephemeral ?? spec.input?.ephemeral);
    const targetModel = pickNonEmptyString(spec.executionProfile?.model);
    const targetEffort = pickNonEmptyString(spec.executionProfile?.thoughtLevel);
    const hasExplicitTarget = targetModel !== null || targetEffort !== null;
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    let conn = null;
    let sourceEvidence = [];
    let lastProgressAt = 0;
    const warnings = new Set();
    const bufferedEvents = [];
    const completedAgentItems = [];
    const turnCompletedWaiters = [];
    const activeTimers = new Set();
    let unverifiedAuxClose = null;

    const safeSessionMeta = {};
    if (isPlainObject(spec.sessionMeta)) {
      for (const [key, value] of Object.entries(spec.sessionMeta)) {
        if (!RESERVED_BINDING_KEYS.has(key) && value !== undefined) {
          safeSessionMeta[key] = value;
        }
      }
    }
    const state = {
      effectiveEphemeral: isEphemeral,
      settled: false,
      disposed: false,
      connAlive: false,
      threadId: null,
      turnId: null,
      desktopProjectId: null,
      deliveredSourceRunId: null,
      deliveredSourceMode: null,
      // 三态：undefined=未观测（省略键），null=显式清除（向 Store 传 null 补丁），string=真实值
      boundModel: undefined,
      boundReasoningEffort: undefined,
      observedPolicy: null,
      sentTurnStart: false,
      preSendBusy: false,
      earlyCompletedParams: null,
      lastActivityAt: clock(),
      lastActivityVersion: 0,
      currentBinding(includeTurn = false) {
        const observed = {
          ...(this.boundModel !== undefined ? { model: this.boundModel } : {}),
          ...(this.boundReasoningEffort !== undefined ? { effort: this.boundReasoningEffort } : {}),
          ...(this.observedPolicy && typeof this.observedPolicy === 'object' ? this.observedPolicy : {}),
        };
        return {
          ...safeSessionMeta,
          ...(includeTurn && this.turnId && this.deliveredSourceRunId
            ? {
                deliveredSourceRunId: this.deliveredSourceRunId,
                ...(this.deliveredSourceMode ? { deliveredSourceMode: this.deliveredSourceMode } : {}),
              }
            : {}),
          ...(this.threadId ? { threadId: this.threadId } : {}),
          ...(includeTurn && this.turnId ? { turnId: this.turnId } : {}),
          ...(this.desktopProjectId ? { desktopProjectId: this.desktopProjectId } : {}),
          ...(this.boundModel !== undefined ? { model: this.boundModel } : {}),
          ...(this.boundReasoningEffort !== undefined ? { reasoningEffort: this.boundReasoningEffort } : {}),
          requested: { model: targetModel, effort: targetEffort },
          ...(Object.keys(observed).length > 0 ? { observed } : {}),
          ...(this.effectiveEphemeral ? { ephemeral: true } : isEphemeral ? { ephemeral: false } : {}),
        };
      },
    };

    function mergeOutcomeWarnings(outcome) {
      if (warnings.size === 0) return outcome;
      const prevWarnings = Array.isArray(outcome?.result?.warnings) ? outcome.result.warnings : [];
      const nextWarnings = [...new Set([...prevWarnings, ...warnings])];
      const nextResult = outcome?.result
        ? { ...outcome.result, warnings: nextWarnings }
        : { warnings: nextWarnings };
      return { ...outcome, result: nextResult };
    }
    function desktopCheckText(prefix, { parenthetical = false } = {}) {
      if (state.effectiveEphemeral) {
        return parenthetical
          ? prefix.replace(/）$/, '；临时模式未持久化至 Codex Desktop，无持久现场可回看）')
          : prefix + '（临时模式未持久化至 Codex Desktop，无持久现场可回看）';
      }
      return prefix + '，请打开 Codex Desktop 核查';
    }
    function closeConn() {
      return closeConnectionAndVerify(conn, 'GPT app-server');
    }
    function settle(outcome) {
      if (state.settled) return;
      state.settled = true;
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      for (const w of turnCompletedWaiters.splice(0)) w.resolve(null);
      const mergedOutcome = mergeOutcomeWarnings(outcome);
      closeConn().then((mainCloseRes) => {
        const stopEvidence = mainCloseRes?.stopEvidence ?? null;
        const withStopEvidence = (base) => {
          if (!stopEvidence) return base;
          const nextRes = base?.result ? { ...base.result, stopEvidence } : { stopEvidence };
          return { ...base, result: nextRes };
        };
        const failedClose =
          mainCloseRes && mainCloseRes.ok === false
            ? mainCloseRes
            : unverifiedAuxClose;
        if (failedClose) {
          const prevWarnings = Array.isArray(mergedOutcome?.result?.warnings) ? mergedOutcome.result.warnings : [];
          const nextWarnings = [...new Set([...prevWarnings, 'process_exit_unverified'])];
          const nextResult = mergedOutcome?.result
            ? { ...mergedOutcome.result, warnings: nextWarnings, ...(stopEvidence ? { stopEvidence } : {}) }
            : { warnings: nextWarnings, ...(stopEvidence ? { stopEvidence } : {}) };
          const origDetail = mergedOutcome?.status
            ? `（原结果：${mergedOutcome.status}${mergedOutcome.reason ? '/' + mergedOutcome.reason : ''}）`
            : '';
          resolveDone({
            ...mergedOutcome,
            status: 'unknown',
            reason: 'process_exit_unverified',
            activityText: 'GPT 连接关闭后进程退出未核实，请检查本机残留进程',
            message: sanitizeText(`${failedClose.message}${origDetail}`, 300),
            result: nextResult,
          });
          return;
        }
        resolveDone(withStopEvidence(mergedOutcome));
      });
    }
    function markActivity() {
      const now = clock();
      if (now > state.lastActivityAt) state.lastActivityAt = now;
      state.lastActivityVersion += 1;
    }
    function reportProgress(activityText, message = null, kind = 'tool', { force = false } = {}) {
      if (state.settled) return;
      const nowMs = clock();
      if (!force && nowMs - lastProgressAt < 400 && !message) return;
      lastProgressAt = nowMs;
      ctx.progress?.(activityText, message, kind);
    }
    function eventTurnId(params) {
      return (typeof params?.turnId === 'string' && params.turnId) || (typeof params?.turn?.id === 'string' && params.turn.id) || null;
    }

    function handleServerRequest(req) {
      const method = String(req?.method || '');
      const params = req?.params && typeof req.params === 'object' ? req.params : {};
      const sameThread = !params.threadId || !state.threadId || params.threadId === state.threadId;
      const reqTurnId = eventTurnId(params);
      const matchesTurn = sameThread && (!reqTurnId || !state.turnId || reqTurnId === state.turnId);
      if (state.sentTurnStart && matchesTurn) markActivity();

      if (isInteractiveServerRequest(method)) {
        if (matchesTurn) {
          warnings.add('interaction_unavailable');
          reportProgress(
            '无头模式无交互通道，已按协议结束服务端请求',
            '收到 ' + method + '，无头模式不替用户批准或拒答，已返回 interaction_unavailable',
            'notice',
            { force: true },
          );
        }
        return {
          error: {
            code: -32000,
            message: 'interaction_unavailable: headless host has no interactive channel for ' + method,
          },
        };
      }
      return { error: { code: -32601, message: 'Unsupported server request: ' + method } };
    }

    function handleThreadEvent({ method, params }) {
      const evTurnId = eventTurnId(params);
      if (method === 'model/rerouted') {
        // P1-02：在刷新活跃时间与缓冲事件之前独立执行严格身份校验（sentTurnStart + 精确 threadId + 非空 turnId）
        if (!state.sentTurnStart) return;
        if (typeof state.threadId !== 'string' || !state.threadId) return;
        if (typeof params?.threadId !== 'string' || params.threadId !== state.threadId) return;
        if (!evTurnId || !evTurnId.trim()) return;
        if (!state.turnId) { bufferedEvents.push({ method, params }); return; }
        if (evTurnId !== state.turnId) return;
        markActivity();
        warnings.add('model_rerouted');
        const toModel = sanitizeReroutedModel(params?.toModel);
        if (toModel) {
          state.boundModel = toModel;
        }
        state.boundReasoningEffort = null;
        const rerouteBinding = state.currentBinding(true);
        const rerouteWarnings = [...warnings];
        const rerouteActivity = toModel ? `服务端已切换模型至 ${toModel}，继续执行…` : '服务端已切换模型，继续执行…';
        const rerouteMsg = toModel
          ? `检测到服务端已切换模型（model/rerouted），当前绑定模型已更新为 ${toModel}（已清除旧推理强度绑定）`
          : '检测到服务端已切换模型（model/rerouted），服务端未提供有效 toModel，已清除旧推理强度绑定';
        const recPromise = ctx.record?.({
          type: 'bound',
          binding: rerouteBinding,
          warnings: rerouteWarnings,
          activityText: rerouteActivity,
          message: rerouteMsg,
        });
        if (recPromise && typeof recPromise.catch === 'function') recPromise.catch(() => {});
        return;
      }
      if (params?.threadId && state.threadId && params.threadId !== state.threadId) return;
      if (state.sentTurnStart && isActivityMethod(method) && (!evTurnId || (state.turnId ? evTurnId === state.turnId : false))) {
        markActivity();
      }
      if (method === 'turn/started') {
        if (!state.sentTurnStart) { state.preSendBusy = true; return; }
        if (evTurnId && !state.turnId) bufferedEvents.push({ method, params });
        return;
      }
      if (method === 'turn/steered') {
        if (!state.sentTurnStart) { state.preSendBusy = true; return; }
        if (!state.turnId) { if (evTurnId) bufferedEvents.push({ method, params }); return; }
        if (evTurnId && evTurnId !== state.turnId) return;
        if (!warnings.has('human_steered')) {
          warnings.add('human_steered');
          reportProgress('检测到同轮人工插话（将继续归档原终稿）', '检测到同轮人工转向（turn/steered），结果将附 human_steered 提示', 'notice', { force: true });
        }
        return;
      }
      if (
        method === 'item/autoApprovalReview/started' ||
        method === 'item/autoApprovalReview/completed' ||
        method === 'autoApprovalReview/strictReviewRequired'
      ) {
        if (!state.sentTurnStart) return;
        if (evTurnId && !state.turnId) { bufferedEvents.push({ method, params }); return; }
        if (evTurnId && state.turnId && evTurnId !== state.turnId) return;
        if (method === 'item/autoApprovalReview/started') {
          reportProgress('Codex Guardian 正在自动审查操作风险…');
        } else if (method === 'item/autoApprovalReview/completed') {
          const decision = String(params?.decision || params?.review?.decision || params?.outcome || params?.status || '').toLowerCase();
          if (/decline|deny|denied|reject|block/.test(decision)) {
            reportProgress('Codex Guardian 自动审查未放行该操作');
          } else {
            reportProgress('Codex Guardian 自动审查已完成');
          }
        } else {
          reportProgress(
            'Codex Guardian 触发严格审查…',
            '收到 Guardian 严格审查提示（autoApprovalReview/strictReviewRequired）',
            'notice',
            { force: true },
          );
        }
        return;
      }
      if (method === 'item/started') {
        if (!state.sentTurnStart || !evTurnId) return;
        if (!state.turnId) { bufferedEvents.push({ method, params }); return; }
        if (evTurnId !== state.turnId) return;
        const item = params?.item || params;
        if (isAgentMessage(item)) reportProgress(item.phase === 'commentary' ? 'GPT 正在分析进度…' : 'GPT 正在撰写最终回复…');
        else if (item?.type === 'commandExecution' || item?.type === 'command_execution') reportProgress('GPT 正在执行命令检查项目…');
        else if (item?.type === 'fileChange' || item?.type === 'file_change') reportProgress('GPT 正在修改项目文件…');
        else if (item?.type === 'webSearch' || item?.type === 'web_search') reportProgress('GPT 正在联网检索资料…');
        return;
      }
      if (method === 'item/completed') {
        if (!state.sentTurnStart || !evTurnId) return;
        if (!state.turnId) { bufferedEvents.push({ method, params }); return; }
        if (evTurnId !== state.turnId) return;
        const item = params?.item || params;
        if (isAgentMessage(item)) completedAgentItems.push(item);
        return;
      }
      if (method === 'turn/completed') {
        if (!state.sentTurnStart || !evTurnId) return;
        if (!state.turnId) { bufferedEvents.push({ method, params }); return; }
        if (evTurnId !== state.turnId) return;
        if (turnCompletedWaiters.length === 0) { if (state.earlyCompletedParams === null) state.earlyCompletedParams = params; return; }
        while (turnCompletedWaiters.length > 0) turnCompletedWaiters.shift().resolve(params);
      }
    }

    function waitForTurnCompleted(timeoutMs) {
      if (state.earlyCompletedParams !== null) {
        const params = state.earlyCompletedParams;
        state.earlyCompletedParams = null;
        return Promise.resolve(params);
      }
      if (state.settled || state.disposed || !state.connAlive) return Promise.resolve(null);
      return new Promise((resolve) => {
        const entry = { resolve: null };
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          const idx = turnCompletedWaiters.indexOf(entry);
          if (idx !== -1) turnCompletedWaiters.splice(idx, 1);
          resolve(null);
        }, Math.max(1, timeoutMs));
        activeTimers.add(timer);
        entry.resolve = (val) => { clearTimeout(timer); activeTimers.delete(timer); resolve(val); };
        turnCompletedWaiters.push(entry);
      });
    }

    const effectiveCwd = spec.workspace?.cwd || spec.project?.workspace?.cwd || spec.project.root;

    async function readTargetTurnOnce({ forceRoConn = false } = {}) {
      if (state.settled || state.disposed || !state.threadId || !state.turnId || state.effectiveEphemeral) return null;
      if (!forceRoConn && state.connAlive && conn) {
        try {
          const readRes = await conn.request('thread/read', { threadId: state.threadId, includeTurns: true }, Math.max(1, rpcTimeoutMs));
          const parsed = parseThreadRead(readRes, state.threadId);
          if (!parsed) return null;
          return { thread: parsed.thread, turn: findTargetTurn(parsed.turns, state.turnId) };
        } catch {
          return null;
        }
      }
      const session = await withCodexRpcSession({
        timeoutMs: rpcTimeoutMs,
        reserveCloseBudget: false,
        clientName: 'agy-overseer-reconcile',
        connect: connector,
        resolveExe,
        cwd: effectiveCwd,
        clock,
        shouldAbort: () => state.settled || state.disposed,
        onTimeoutLabel: 'readTargetTurnOnce',
        closeLabel: 'GPT 补读只读 app-server',
        run: async ({ conn: roConn, withBudget }) => {
          const readRes = await withBudget(
            (rem) => roConn.request('thread/read', { threadId: state.threadId, includeTurns: true }, rem),
            'thread/read',
          );
          const parsed = parseThreadRead(readRes, state.threadId);
          if (!parsed) return null;
          return { thread: parsed.thread, turn: findTargetTurn(parsed.turns, state.turnId) };
        },
      });
      // P1-08：统一收集补读只读连接退出证据；任一退出未核实须向上影响最终结算
      if (session.closeRes && session.closeRes.ok === false) {
        warnings.add('process_exit_unverified');
        if (!unverifiedAuxClose) {
          unverifiedAuxClose = session.closeRes;
        }
      }
      return session.ok ? session.value : null;
    }

    function terminalStatusOutcome(turn) {
      if (!TERMINAL_TURN_STATUSES.has(turn?.status)) return { status: 'unknown', reason: 'non_terminal_turn', activityText: 'GPT 轮次状态未确认为终态（' + String(turn?.status || 'unknown') + '）' };
      if (turn.status === 'interrupted') {
        return {
          status: 'cancelled',
          reason: 'interrupted_in_desktop',
          activityText: state.effectiveEphemeral
            ? 'GPT 临时轮次已中断（临时模式未持久化至 Codex Desktop，无持久现场可回看）'
            : 'GPT 轮次已在 Codex Desktop 中断',
        };
      }
      if (turn.status === 'failed') return { status: 'failed', reason: 'turn_failed', activityText: 'GPT 执行轮次失败', message: sanitizeText(turn?.error?.message || 'GPT 轮次以失败状态结束', 300) };
      return null;
    }

    async function finalizeFromTurn({ turn, allowReadConfirm, prefetchedReadInfo = null }) {
      let effectiveTurn = turn || { id: state.turnId, status: 'completed' };
      let statusOutcome = terminalStatusOutcome(effectiveTurn);
      if (statusOutcome) { settle({ ...statusOutcome, binding: state.currentBinding(true) }); return; }
      const collectItems = (extraItems = []) => normalizeAgentItems([...completedAgentItems, ...(effectiveTurn.items || []), ...extraItems]);
      let rawText = extractTurnText(effectiveTurn, collectItems());
      const applyConfirmedReadTurn = (candidateTurn) => {
        if (!candidateTurn || !TERMINAL_TURN_STATUSES.has(candidateTurn.status)) return false;
        if (candidateTurn.id && state.turnId && candidateTurn.id !== state.turnId) return false;
        const prevItems = effectiveTurn.items || [];
        effectiveTurn = candidateTurn;
        statusOutcome = terminalStatusOutcome(effectiveTurn);
        if (statusOutcome) {
          settle({ ...statusOutcome, binding: state.currentBinding(true) });
          return true;
        }
        rawText = extractTurnText(effectiveTurn, collectItems(prevItems));
        return false;
      };
      if (!rawText.trim() && allowReadConfirm) {
        if (applyConfirmedReadTurn(prefetchedReadInfo?.turn || null)) return;
        if (!rawText.trim()) {
          const readInfo = await readTargetTurnOnce();
          if (state.settled) return;
          if (applyConfirmedReadTurn(readInfo?.turn || null)) return;
        }
      }
      if (!rawText.trim()) { settle({ status: 'unknown', reason: 'empty_output', activityText: 'GPT 轮次完成但未产出最终回复文本', binding: state.currentBinding(true) }); return; }
      let artifact;
      try {
        artifact = await writeReportArtifact(spec, rawText);
      } catch (err) {
        settle({ status: 'unknown', reason: 'report_write_failed', activityText: desktopCheckText('GPT 终稿落盘失败'), message: 'report.md 写入失败：' + sanitizeText(err?.message || err, 200), binding: state.currentBinding(true) });
        return;
      }
      if (state.settled) return;
      const { reportPath, reportBytes } = artifact;
      const preview = extractTextPreview(rawText, 180);
      const evidence = [
        ...(state.effectiveEphemeral
          ? []
          : [{ id: 'ev-thread-' + state.turnId, kind: 'thread', label: 'Codex 线程 ' + state.threadId.slice(0, 8), locator: 'codex://threads/' + state.threadId, note: 'turnId=' + state.turnId }]),
        { id: 'ev-report-' + spec.runId, kind: 'report', label: '完整报告 (report.md)', locator: reportPath, note: reportBytes + ' bytes' },
        ...(sourceEvidence || []),
      ];
      const warningList = [...warnings];
      const result = { preview, reportPath, reportBytes, evidence, ...(warningList.length > 0 ? { warnings: warningList } : {}) };
      settle({ status: 'completed', reason: 'completed', activityText: 'GPT 回复已完成', message: 'GPT 回复完成（' + reportBytes + ' bytes，已归档 report.md）', binding: state.currentBinding(true), result });
    }

    async function finalizeCompletedParams(completedParams, { prefetchedReadInfo = null } = {}) {
      const rawTurn = completedParams.turn && typeof completedParams.turn === 'object' ? completedParams.turn : {};
      await finalizeFromTurn({
        turn: {
          ...rawTurn,
          items: rawTurn.items || completedParams.items,
          id: rawTurn.id || state.turnId,
          status: rawTurn.status || completedParams.status || 'completed',
        },
        allowReadConfirm: true,
        prefetchedReadInfo,
      });
    }

    (async () => {
      try {
        const sourceContext = await resolveUnifiedContext(spec, { adapter: 'codex-gpt' });
        if (state.settled) return;
        if (!sourceContext.ok) return settle({ status: 'blocked', reason: sourceContext.reason, preStartBlocked: true, activityText: sourceContext.message, message: sourceContext.message });
        if (typeof sourceContext.deliveredSourceRunId === 'string' && sourceContext.deliveredSourceRunId.trim()) {
          state.deliveredSourceRunId = sourceContext.deliveredSourceRunId.trim();
          state.deliveredSourceMode = sourceContext.deliveredSourceMode === 'changes' ? 'changes' : 'default';
        }
        sourceEvidence = sourceContext.sourceEvidence;
        const exe = await resolveExe();
        if (state.settled || state.disposed) return;
        conn = await connector({
          exe,
          cwd: effectiveCwd,
          onWarning: (code) => {
            if (typeof code === 'string' && code) warnings.add(code);
          },
        });
        if (state.settled || state.disposed) { await Promise.resolve(conn?.close?.()).catch(() => {}); return; }
        state.connAlive = true;
        conn.onRequest(handleServerRequest);
        conn.onEvent(handleThreadEvent);
        conn.onClose(() => { state.connAlive = false; while (turnCompletedWaiters.length > 0) turnCompletedWaiters.shift().resolve(null); });
        await conn.request('initialize', { clientInfo: { name: 'agy-overseer', version: OVERSEER_VERSION }, capabilities: { experimentalApi: true } }, rpcTimeoutMs);
        conn.notify('initialized');

        const expectedLastTurnId =
          typeof spec.expectedLastTurnId === 'string' && spec.expectedLastTurnId.trim().length > 0
            ? spec.expectedLastTurnId.trim()
            : null;
        const expectEmptyThreadHistory = spec.expectEmptyThreadHistory === true && !expectedLastTurnId;
        const continuityOpts = {
          expectedLastTurnId,
          expectEmptyThreadHistory,
          requireThreadContinuity: Boolean(expectedLastTurnId || expectEmptyThreadHistory),
        };

        const preparedOk = await prepareOrResumeCodexThread({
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
        });
        if (!preparedOk || state.settled) return;

        const sentOk = await verifyAndSendCodexTurn({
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
        });
        if (!sentOk || state.settled) return;

        await awaitCodexTurnOutcome({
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
        });
      } catch (err) {
        if (state.settled) return;
        if (!state.sentTurnStart && err?.code === ERROR_CODES.STALE_CONTROL) {
          settle({
            status: 'cancelled',
            reason: 'cancelled_before_send',
            activityText: '所属沙龙或运行已冻结，已取消 GPT 投递',
            message: sanitizeText(err?.message || '已取消投递', 300),
            ...(state.threadId ? { binding: state.currentBinding(false) } : {}),
          });
          return;
        }
        const mappedReason =
          err?.code === 'CODEX_UNAVAILABLE' || (!state.sentTurnStart && err?.code === 'ENOENT')
            ? 'codex_unavailable'
            : (err?.code || 'codex_error');
        settle({
          status: state.sentTurnStart ? 'unknown' : 'failed',
          reason: mappedReason,
          message: 'GPT 执行异常：' + sanitizeText(err?.message || '未知错误', 300),
          ...(state.threadId ? { binding: state.currentBinding(Boolean(state.turnId)) } : {}),
        });
      }
    })();
    return {
      done,
      async dispose() {
        state.disposed = true;
        if (!state.settled) {
          settle({
            status: 'unknown',
            reason: 'disposed',
            activityText: desktopCheckText('GPT 适配器已释放'),
            ...(state.threadId ? { binding: state.currentBinding(Boolean(state.turnId)) } : {}),
          });
        }
        await closeConn();
      },
    };
  }

  function archiveThread(threadId, opts = {}) {
    return archiveCodexThread(threadId, {
      connect: connector,
      resolveExe,
      clock,
      ...opts,
    });
  }

  return { start, reconcileRun, archiveThread };
}
