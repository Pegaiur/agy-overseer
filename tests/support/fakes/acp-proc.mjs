// 统一假 ChildProcess / ACP JSON-RPC 行协议模拟器：供平台与驱动单测复用，支持背压、exit/close 分离与可控响应。
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnManagedProcess } from '../../../src/platform/process-tree.mjs';

/**
 * 创建最小假 ChildProcess（EventEmitter + PassThrough stdio），支持独立触发 exit 与 close。
 */
export function createFakeChildProcess({ pid = 4242, autoCloseOnExit = false } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig ?? 'SIGTERM');
    return true;
  };
  child.emitExit = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    if (autoCloseOnExit) {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code, signal);
    }
  };
  child.emitClose = (code = 0, signal = null) => {
    child.emit('close', code, signal);
  };
  return child;
}

/**
 * 创建受 spawnManagedProcess 托管的假 ACP 子进程，收拢行缓冲协议收发、背压模拟、exit/close 分离与证据覆写。
 */
export function createFakeAcpProcess(
  onClientMsg,
  {
    pid = 4242,
    exe = 'fake-acp.exe',
    platform = 'win32',
    forceKillExit = 1,
    closeOnExit = true,
    autoEndOnStdinEnd = true,
    autoEndOnStdinClose = false,
    backpressure = false,
    finalEvidence = null,
    execFileFn = null,
    jobId = 'job-test-001',
    asyncSpawnError = null,
  } = {},
) {
  const child = createFakeChildProcess({ pid: asyncSpawnError ? null : pid, autoCloseOnExit: false });
  let backpressureEnabled = Boolean(backpressure);
  let terminated = false;
  let exitResolver;
  const exitPromise = new Promise((resolve) => {
    exitResolver = resolve;
  });

  function sendToAdapter(obj) {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  function sendRaw(text) {
    child.stdout.write(text);
  }

  function finishClose(code = child.exitCode ?? 0, signal = child.signalCode ?? null) {
    child.emit('close', code, signal);
  }

  function finishExit(code = 0, signal = null) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.stdout.end();
    child.emit('exit', code, signal);
    const shouldClose = closeOnExit && finalEvidence?.closeSeen !== false;
    if (shouldClose) {
      finishClose(code, signal);
    }
    exitResolver(
      finalEvidence || {
        childExited: true,
        childExitCode: code,
        runnerExited: true,
        runnerExitCode: 0,
        queryOk: true,
        activeProcesses: 0,
        forced: terminated,
      },
    );
  }

  const origWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, encodingOrCb, maybeCb) => {
    const ok = origWrite(chunk, encodingOrCb, maybeCb);
    return backpressureEnabled ? false : ok;
  };

  child.kill = (sig) => {
    child.killCalls.push(sig ?? 'SIGTERM');
    terminated = true;
    finishExit(forceKillExit, null);
    return true;
  };

  if (!asyncSpawnError) {
    let input = '';
    child.stdin.on('data', (chunk) => {
      input += chunk.toString('utf8');
      const lines = input.split('\n');
      input = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        onClientMsg(JSON.parse(line), {
          sendToAdapter,
          sendRaw,
          finishExit,
          finishClose,
          child,
        });
      }
    });
    if (autoEndOnStdinEnd) {
      child.stdin.on('end', () => {
        if (!terminated) finishExit(0, null);
      });
    }
    if (autoEndOnStdinClose) {
      child.stdin.on('close', () => {
        if (!terminated && child.exitCode === null) finishExit(1, null);
      });
    }
  }

  const managed = spawnManagedProcess({
    exe,
    platform,
    spawnFn: () => child,
    execFileFn:
      execFileFn ||
      ((_file, _args, _opts, cb) => {
        terminated = true;
        finishExit(forceKillExit, null);
        cb(null, '', '');
        return {};
      }),
  });

  if (asyncSpawnError) {
    setImmediate(() => {
      child.emit('error', asyncSpawnError);
    });
  }

  return {
    jobId,
    child,
    get pid() {
      return managed.pid;
    },
    sendToAdapter,
    sendRaw,
    finishExit,
    finishClose,
    setBackpressure(flag) {
      backpressureEnabled = Boolean(flag);
    },
    hasSpawned: () => managed.hasSpawned(),
    isExitSeen: () => managed.isExitSeen(),
    isCloseSeen: () => managed.isCloseSeen(),
    markSending: () => managed.markSending(),
    markEndTurnReceived: () => managed.markEndTurnReceived(),
    markProtocolCancelled: () => managed.markProtocolCancelled(),
    getStopEvidence: () => managed.getStopEvidence(),
    async waitReady() {},
    async terminateJob() {
      terminated = true;
      finishExit(forceKillExit, null);
    },
    async waitFinal() {
      return exitPromise;
    },
    stop(opts) {
      if (finalEvidence) {
        return managed.stop(opts).then((ev) => ({
          ...ev,
          ...(finalEvidence.forced !== undefined ? { forced: finalEvidence.forced } : {}),
          ...(finalEvidence.exitSeen !== undefined ? { exitSeen: finalEvidence.exitSeen } : {}),
          ...(finalEvidence.closeSeen !== undefined ? { closeSeen: finalEvidence.closeSeen } : {}),
          ...(finalEvidence.queryOk === false ? { residualRisk: 'stop_proof_incomplete' } : {}),
          ...(finalEvidence.residualRisk !== undefined ? { residualRisk: finalEvidence.residualRisk } : {}),
        }));
      }
      return managed.stop(opts);
    },
    dispose(opts) {
      return managed.dispose(opts);
    },
  };
}

/**
 * 构造标准 AGY/ACP 配置选项数组。
 */
export function createAcpConfigOptions({ model = 'gemini-helium', thought = 'high', mode = 'auto' } = {}) {
  return [
    {
      id: 'model',
      currentValue: model,
      options: [{ value: 'gemini-helium' }, { value: 'gemini-4-neon' }],
    },
    {
      id: 'thought_level',
      currentValue: thought,
      options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
    },
    {
      id: 'mode',
      currentValue: mode,
      options: [{ value: 'auto' }, { value: 'plan' }],
    },
  ];
}

/**
 * 构造可控 ACP 服务端消息处理器（initialize / session/new / set_config_option / prompt / cancel / close）。
 */
export function createAcpConfigServer({
  sessionId = 'sess-test',
  initial = {},
  options = null,
  dropReadback = false,
  overrideReadback = null,
  onPrompt = null,
  onClose = null,
  onCancel = null,
  agentCapabilities = { promptCapabilities: { image: true } },
} = {}) {
  const state = {
    sessionId,
    options: options ? structuredClone(options) : createAcpConfigOptions(initial),
    model: initial.model || 'gemini-helium',
    thought: initial.thought || 'high',
    mode: initial.mode || 'auto',
    setCalls: [],
    methods: [],
    initParams: null,
    promptSeen: false,
    promptId: null,
    cancelCount: 0,
    closeCount: 0,
    newMcpServers: undefined,
    resumeMcpServers: undefined,
  };

  function handler(msg, io) {
    if (msg.method) state.methods.push(msg.method);
    if (msg.method === 'initialize') {
      state.initParams = msg.params;
      io.sendToAdapter({
        jsonrpc: '2.0',
        id: msg.id,
        result: { agentCapabilities },
      });
      return;
    }
    if (msg.method === 'session/new') {
      state.newMcpServers = msg.params?.mcpServers;
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: state.options } });
      return;
    }
    if (msg.method === 'session/resume') {
      state.resumeMcpServers = msg.params?.mcpServers;
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId || sessionId, configOptions: state.options } });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      state.setCalls.push({ id: msg.params.configId, value: msg.params.value });
      const opt = state.options.find((item) => item.id === msg.params.configId);
      if (opt) {
        opt.currentValue =
          overrideReadback && Object.hasOwn(overrideReadback, msg.params.configId)
            ? overrideReadback[msg.params.configId]
            : msg.params.value;
      }
      if (!dropReadback) {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: state.options } });
      } else {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      return;
    }
    if (msg.method === 'session/prompt') {
      state.promptSeen = true;
      state.promptId = msg.id;
      if (onPrompt) onPrompt(msg, io, state);
      else io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (msg.method === 'session/cancel') {
      state.cancelCount += 1;
      if (onCancel) {
        onCancel(msg, io, state);
      } else if (state.promptId !== null) {
        io.sendToAdapter({ jsonrpc: '2.0', id: state.promptId, result: { stopReason: 'cancelled' } });
      }
      return;
    }
    if (msg.method === 'session/close') {
      state.closeCount += 1;
      if (onClose) {
        onClose(msg, io, state);
      } else {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  }

  return { handler, state };
}

/**
 * 构造适配器 ctx 记录器（记录 record / beforeSend / progress 调用序列）。
 */
export function createAcpRecorder({ recordErrorTypes = [], onBeforeSend = null } = {}) {
  const records = [];
  const progresses = [];
  const beforeSends = [];
  return {
    records,
    progresses,
    beforeSends,
    ctx: {
      async record(event) {
        if (recordErrorTypes.includes(event.type)) {
          throw new Error(`record ${event.type} failed`);
        }
        records.push(event);
      },
      async beforeSend(binding) {
        beforeSends.push(binding);
        if (typeof onBeforeSend === 'function') {
          await onBeforeSend(binding);
        }
        return { ok: true };
      },
      assertCurrent() {},
      progress(activityText, message, kind) {
        progresses.push({ activityText, message, kind });
      },
    },
  };
}

/**
 * 构造最小假 Codex app-server RPC 连接（供跨驱动注册表/契约复用）。
 */
export function createFakeCodexConn(onRequest) {
  const eventListeners = new Set();
  const requestListeners = new Set();
  const closeListeners = new Set();
  let connected = true;
  return {
    async request(method, params = {}) {
      return onRequest(method, params, {
        emit(evMethod, evParams) {
          for (const fn of eventListeners) fn({ method: evMethod, params: evParams });
        },
      });
    },
    notify() {},
    onEvent(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onRequest(fn) {
      requestListeners.add(fn);
      return () => requestListeners.delete(fn);
    },
    onClose(fn) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    isConnected() {
      return connected;
    },
    async close() {
      connected = false;
      for (const fn of closeListeners) fn('closed');
      return { ok: true, exited: true, stopEvidence: null };
    },
  };
}
