// tests/support/fake-acp-worker.ts — 可控假 ACP 子进程测试夹具（全离线 NDJSON JSON-RPC 2.0）

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

interface FakeAcpScenario {
  readonly imageSupported?: boolean;
  readonly sessionNewId?: string;
  readonly resumeMode?: 'ok' | 'omit_id' | 'mismatch_id' | 'rpc_error';
  readonly resumeReplayText?: string;
  readonly configOptions?: readonly Record<string, unknown>[];
  readonly failSetConfigIds?: readonly string[];
  readonly setConfigObservedOverride?: Readonly<Record<string, string>>;
  readonly promptReplyText?: string;
  readonly promptMode?:
    | 'complete'
    | 'empty_result'
    | 'unexpected_cancelled'
    | 'hang_cancel_ok'
    | 'hang_cancel_delayed'
    | 'hang_stubborn'
    | 'permission_peer'
    | 'permission_unauth'
    | 'permission_unauth_then_end_turn'
    | 'server_edge_requests';
  readonly cancelDelayMs?: number;
  readonly emitUsageUpdates?: readonly Record<string, unknown>[];
  readonly finalUsage?: Record<string, unknown>;
  readonly promptDelayMs?: number;
  readonly setConfigDelayMs?: number;
  readonly closeDelayMs?: number;
  readonly stubbornOnClose?: boolean;
  readonly endTurnMarkerPath?: string;
  readonly writeFiles?: Readonly<Record<string, string>>;
  readonly logPath?: string;
}

const scenarioFile = process.env['OVSR_FAKE_ACP_SCENARIO_FILE'];
const scenarioRaw =
  scenarioFile && fs.existsSync(scenarioFile)
    ? fs.readFileSync(scenarioFile, 'utf8')
    : process.env['OVSR_FAKE_ACP_SCENARIO'];
const scenario: FakeAcpScenario = scenarioRaw ? (JSON.parse(scenarioRaw) as FakeAcpScenario) : {};

const recorded: {
  argv: string[];
  cwd: string;
  envSample: Record<string, string | undefined>;
  methods: string[];
  paramsByMethod: Record<string, unknown[]>;
  serverRequestResponses: unknown[];
} = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  envSample: {
    AGY_OVERSEER_WORKER_ROLE: process.env['AGY_OVERSEER_WORKER_ROLE'],
    ANTIGRAVITY_CSRF_TOKEN: process.env['ANTIGRAVITY_CSRF_TOKEN'],
    PLUGIN_DATA: process.env['PLUGIN_DATA'],
    KEEP_ME: process.env['KEEP_ME'],
  },
  methods: [],
  paramsByMethod: {},
  serverRequestResponses: [],
};

function flushLog(): void {
  if (!scenario.logPath) return;
  try {
    fs.writeFileSync(scenario.logPath, JSON.stringify(recorded, null, 2), 'utf8');
  } catch {
    // 忽略日志写入异常
  }
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let activeSessionId = scenario.sessionNewId ?? 'acp-sess-1';
let pendingPromptId: number | string | null = null;
let pendingServerReqId = 900;
const serverReqResolvers = new Map<number, (msg: Record<string, unknown>) => void>();

function sendServerRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = pendingServerReqId;
  pendingServerReqId += 1;
  return new Promise((resolve) => {
    serverReqResolvers.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function handlePrompt(id: number | string, params: Record<string, unknown>): Promise<void> {
  pendingPromptId = id;
  const mode = scenario.promptMode ?? 'complete';

  if (mode === 'hang_cancel_ok' || mode === 'hang_cancel_delayed' || mode === 'hang_stubborn') {
    return;
  }

  if (mode === 'empty_result') {
    pendingPromptId = null;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (mode === 'unexpected_cancelled') {
    pendingPromptId = null;
    send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    return;
  }

  if (mode === 'permission_peer') {
    const resp = await sendServerRequest('session/request_permission', {
      sessionId: activeSessionId,
      toolCall: {
        title: 'ovsr-peer/ask_peer',
        rawInput: { target: 'reviewer', question: 'check?' },
      },
      options: [
        { optionId: 'opt-allow-1', kind: 'allow_once' },
        { optionId: 'opt-reject-1', kind: 'reject_once' },
      ],
    });
    recorded.serverRequestResponses.push(resp);
    flushLog();
  } else if (mode === 'permission_unauth' || mode === 'permission_unauth_then_end_turn') {
    const resp = await sendServerRequest('session/request_permission', {
      sessionId: activeSessionId,
      toolCall: { title: 'shell/exec', rawInput: { cmd: 'rm -rf /' } },
      options: [{ optionId: 'opt-allow-1', kind: 'allow_once' }],
    });
    recorded.serverRequestResponses.push(resp);
    flushLog();
    if (mode === 'permission_unauth') return;
  } else if (mode === 'server_edge_requests') {
    const wrongSess = await sendServerRequest('session/request_permission', {
      sessionId: 'wrong-session-id',
      toolCall: { title: 'ovsr-peer/ask_peer' },
      options: [{ optionId: 'opt-1', kind: 'allow_once' }],
    });
    const unknownMethod = await sendServerRequest('unknown/custom_call', {
      sessionId: activeSessionId,
    });
    recorded.serverRequestResponses.push(wrongSess, unknownMethod);
    flushLog();
  }

  if (scenario.promptDelayMs && scenario.promptDelayMs > 0) {
    await new Promise((r) => setTimeout(r, scenario.promptDelayMs));
  }

  if (scenario.writeFiles) {
    for (const [relPath, content] of Object.entries(scenario.writeFiles)) {
      const target = path.resolve(process.cwd(), relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    }
  }

  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'read_spec',
        status: 'completed',
      },
    },
  });

  for (const upd of scenario.emitUsageUpdates ?? []) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: upd,
      },
    });
  }

  const replyText = scenario.promptReplyText ?? `ok:${String(params['sessionId'] ?? '')}`;
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: replyText },
      },
    },
  });

  pendingPromptId = null;
  send({
    jsonrpc: '2.0',
    id,
    result: {
      stopReason: 'end_turn',
      ...(scenario.finalUsage ? { usage: scenario.finalUsage } : {}),
    },
  });
  if (scenario.endTurnMarkerPath) {
    try {
      fs.writeFileSync(scenario.endTurnMarkerPath, 'end_turn', 'utf8');
    } catch {
      // 忽略标记写异常
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  // 客户端对服务端请求的响应
  if (msg['id'] !== undefined && msg['method'] === undefined) {
    const id = Number(msg['id']);
    const resolver = serverReqResolvers.get(id);
    if (resolver) {
      serverReqResolvers.delete(id);
      resolver(msg);
    }
    return;
  }

  const method = String(msg['method'] ?? '');
  const id = msg['id'] as number | string | undefined;
  const params = (msg['params'] ?? {}) as Record<string, unknown>;

  recorded.methods.push(method);
  const bucket = recorded.paramsByMethod[method] ?? [];
  bucket.push(params);
  recorded.paramsByMethod[method] = bucket;
  flushLog();

  if (method === 'initialize' && id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: {
            image: scenario.imageSupported !== false,
          },
        },
      },
    });
    return;
  }

  if (method === 'session/new' && id !== undefined) {
    const sid = scenario.sessionNewId !== undefined ? scenario.sessionNewId : 'acp-sess-1';
    activeSessionId = sid;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        configOptions: scenario.configOptions ?? [
          {
            id: 'model',
            category: 'model',
            currentValue: 'default-model',
            options: [{ group: 'main', options: [{ value: 'default-model' }, { value: 'gemini-pro' }] }],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'medium',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          },
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'auto',
            options: [{ value: 'auto' }, { value: 'plan' }],
          },
        ],
      },
    });
    return;
  }

  if (method === 'session/resume' && id !== undefined) {
    const reqSid = String(params['sessionId'] ?? '');
    // 在 resume 返回前发送回放片段与配置更新，验证回放绝不污染本轮正文
    if (scenario.resumeReplayText) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: reqSid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: scenario.resumeReplayText },
          },
        },
      });
    }
    const mode = scenario.resumeMode ?? 'ok';
    if (mode === 'rpc_error') {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session expired' } });
      return;
    }
    if (mode === 'mismatch_id') {
      send({ jsonrpc: '2.0', id, result: { sessionId: 'different-session-id' } });
      return;
    }
    activeSessionId = reqSid;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        ...(mode === 'omit_id' ? {} : { sessionId: reqSid }),
        ...(scenario.configOptions ? { configOptions: scenario.configOptions } : {}),
      },
    });
    return;
  }

  if (method === 'session/set_config_option' && id !== undefined) {
    const cfgId = String(params['configId'] ?? '');
    const value = String(params['value'] ?? '');
    const respond = () => {
      if (scenario.failSetConfigIds?.includes(cfgId)) {
        send({ jsonrpc: '2.0', id, error: { code: -32002, message: `cannot set ${cfgId}` } });
        return;
      }
      const observed = scenario.setConfigObservedOverride?.[cfgId] ?? value;
      send({ jsonrpc: '2.0', id, result: { configId: cfgId, value: observed } });
    };
    if (scenario.setConfigDelayMs && scenario.setConfigDelayMs > 0) {
      setTimeout(respond, scenario.setConfigDelayMs);
    } else {
      respond();
    }
    return;
  }

  if (method === 'session/prompt' && id !== undefined) {
    void handlePrompt(id, params);
    return;
  }

  if (method === 'session/cancel') {
    if (scenario.promptMode === 'hang_cancel_ok' && pendingPromptId !== null) {
      const pid = pendingPromptId;
      pendingPromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    } else if (scenario.promptMode === 'hang_cancel_delayed' && pendingPromptId !== null) {
      const pid = pendingPromptId;
      pendingPromptId = null;
      const delay = scenario.cancelDelayMs ?? 120;
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
      }, delay);
    }
    return;
  }

  if (method === 'session/close' && id !== undefined) {
    if (scenario.promptMode === 'hang_stubborn' || scenario.stubbornOnClose === true) {
      return; // 刻意不响应以触发强杀
    }
    const finishClose = () => {
      send({ jsonrpc: '2.0', id, result: { closed: true } });
      setTimeout(() => process.exit(0), 10);
    };
    if (scenario.closeDelayMs && scenario.closeDelayMs > 0) {
      setTimeout(finishClose, scenario.closeDelayMs);
    } else {
      finishClose();
    }
  }
});

rl.on('close', () => {
  flushLog();
  if (scenario.promptMode === 'hang_stubborn' || scenario.stubbornOnClose === true) {
    // 刻意驻留以测试强杀路径（附 5s 兜底自退防测试进程泄露）
    const keepAlive = setInterval(() => {}, 1_000);
    setTimeout(() => {
      clearInterval(keepAlive);
      process.exit(0);
    }, 5_000);
    return;
  }
  process.exit(0);
});
