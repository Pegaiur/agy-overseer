// 公共 ACP 会话生命周期层：initialize、能力协商、session/new、session/resume（透传 mcpServers）、session/prompt 与 session/cancel。
import { OVERSEER_VERSION } from '../shared/contract.mjs';

function normalizeMcpServers(mcpServers) {
  return Array.isArray(mcpServers) ? [...mcpServers] : [];
}

/**
 * 执行通用 ACP 会话握手：
 * - initialize 与能力协商；
 * - 可选 onInitialized 钩子（厂商用于校验图片能力/读取附件等）；
 * - 按 resumeSessionId 路由 session/resume 或 session/new（两者均显式透传 mcpServers，默认 []）；
 * - session/resume 失败或会话 ID 不匹配时绝不静默降级为 session/new；
 * - 可选 onSessionOpened 钩子（厂商用于专有配置选项读取/best-effort 设置）。
 */
export async function initializeAcpSession({
  rpc,
  workspaceDir,
  resumeSessionId = null,
  mcpServers = [],
  protocolVersion = 1,
  clientInfo = { name: 'agy-overseer', version: OVERSEER_VERSION },
  clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  onInitialized = null,
  onSessionOpened = null,
  bailIfEnding = () => false,
  finalizeAndStop = async () => {},
  state,
}) {
  const initRes = await rpc('initialize', {
    protocolVersion,
    clientInfo,
    clientCapabilities,
  });
  if (bailIfEnding()) return null;

  let initHookResult = null;
  if (typeof onInitialized === 'function') {
    initHookResult = await onInitialized({ initRes, rpc, bailIfEnding, finalizeAndStop, state });
    if (initHookResult === null || initHookResult === false || bailIfEnding()) {
      return null;
    }
  }

  const normalizedMcpServers = normalizeMcpServers(mcpServers);
  const cleanResumeId =
    typeof resumeSessionId === 'string' && resumeSessionId.trim().length > 0
      ? resumeSessionId.trim()
      : null;

  let sessionRes;
  let resumed = false;
  if (cleanResumeId) {
    resumed = true;
    state.pendingResumeSessionId = cleanResumeId;
    try {
      sessionRes = await rpc('session/resume', {
        sessionId: cleanResumeId,
        cwd: workspaceDir,
        mcpServers: normalizedMcpServers,
      });
    } catch (resumeErr) {
      state.pendingResumeSessionId = null;
      await finalizeAndStop({
        cause: 'resume_failed',
        errorCode: 'resume_failed',
        errorMessage: `ACP session/resume 失败：${resumeErr?.message || resumeErr}`,
      });
      return null;
    }
    state.pendingResumeSessionId = null;
    if (bailIfEnding()) return null;
    const returnedSessionId =
      typeof sessionRes?.sessionId === 'string' && sessionRes.sessionId.trim().length > 0
        ? sessionRes.sessionId.trim()
        : null;
    if (returnedSessionId && returnedSessionId !== cleanResumeId) {
      await finalizeAndStop({
        cause: 'resume_failed',
        errorCode: 'resume_failed',
        errorMessage: `ACP session/resume 返回会话不匹配（期望 ${cleanResumeId}，实际 ${returnedSessionId}）。`,
      });
      return null;
    }
    state.sessionId = returnedSessionId || cleanResumeId;
    state.sessionResumed = true;
  } else {
    sessionRes = await rpc('session/new', {
      cwd: workspaceDir,
      mcpServers: normalizedMcpServers,
    });
    if (bailIfEnding()) return null;
    state.sessionId = sessionRes?.sessionId;
    state.sessionResumed = false;
    if (!state.sessionId || typeof state.sessionId !== 'string') {
      await finalizeAndStop({ cause: 'session_new_failed', errorCode: 'session_new_failed' });
      return null;
    }
  }

  if (Array.isArray(sessionRes?.configOptions)) {
    state.currentOptions = sessionRes.configOptions;
  } else if (!resumed || !Array.isArray(state.currentOptions)) {
    state.currentOptions = [];
  }

  if (typeof onSessionOpened === 'function') {
    const openedRes = await onSessionOpened({
      initRes,
      sessionRes,
      resumed,
      rpc,
      bailIfEnding,
      finalizeAndStop,
      state,
    });
    if (openedRes === false || openedRes === null || bailIfEnding()) {
      return null;
    }
  }

  return {
    initRes,
    sessionRes,
    resumed,
    sessionId: state.sessionId,
    imageBlocks: Array.isArray(initHookResult?.imageBlocks) ? initHookResult.imageBlocks : [],
  };
}

/**
 * 发起 ACP session/prompt 请求（不设 RPC 超时，交由任务截止时间与停止状态机管理）。
 */
export function startAcpPrompt({ rpcChannel, sessionId, promptBlocks, onBeforeSend = null }) {
  return rpcChannel.startRpc('session/prompt', { sessionId, prompt: promptBlocks }, null, { onBeforeSend });
}

/**
 * 发送 ACP session/cancel 通知。
 */
export function sendAcpCancel({ rpcChannel, sessionId }) {
  if (!sessionId) return false;
  return rpcChannel.notify('session/cancel', { sessionId });
}

/**
 * 有界发送 ACP session/close 请求（忽略关闭阶段的非致命失败）。
 */
export function closeAcpSession({ rpcChannel, sessionId, timeoutMs }) {
  if (!sessionId || !(timeoutMs > 0)) return Promise.resolve(null);
  return rpcChannel.rpc('session/close', { sessionId }, timeoutMs).catch(() => null);
}
