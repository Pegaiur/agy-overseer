// tests/support/fake-hermes-acp.ts — 可控假 Hermes ACP 子进程夹具（全离线 NDJSON JSON-RPC 2.0）

import fs from 'node:fs';
import readline from 'node:readline';

interface FakeHermesScenario {
  readonly agentCapabilities?: Record<string, unknown>;
  readonly sessionNewId?: string;
  readonly sessionOpenExtra?: Record<string, unknown>;
  readonly resumeMode?: 'ok' | 'mismatch_id' | 'rpc_error';
  readonly resumeReplaySingleConfigUpdate?: { readonly configId: string; readonly value: string };
  readonly emitConfigUpdateAfterOpenMs?: { readonly delayMs: number; readonly configId: string; readonly value: string };
  readonly configOptions?: readonly Record<string, unknown>[];
  readonly failSetConfigIds?: readonly string[];
  readonly setConfigObservedOverride?: Readonly<Record<string, string | null>>;
  readonly setConfigOptionsResponseById?: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  readonly omitSetConfigValueEcho?: readonly string[];
  readonly promptMode?:
    | 'complete'
    | 'exit_without_terminal'
    | 'gateway_update_then_exit'
    | 'gateway_permission_then_exit';
  readonly emitRuntimeConfigUpdate?: Record<string, unknown>;
  readonly replyText?: string;
  readonly logPath?: string;
}

// 零外部依赖大小写不敏感读取环境变量（避免 Windows UserProfile 等大小写变体漏读）
function getEnvCi(key: string): string | undefined {
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

const scenarioFile = getEnvCi('OVSR_FAKE_HERMES_SCENARIO_FILE');
const scenarioRaw =
  scenarioFile && fs.existsSync(scenarioFile)
    ? fs.readFileSync(scenarioFile, 'utf8')
    : getEnvCi('OVSR_FAKE_HERMES_SCENARIO');
const scenario: FakeHermesScenario = scenarioRaw
  ? (JSON.parse(scenarioRaw) as FakeHermesScenario)
  : {};

const recorded: {
  argv: string[];
  cwd: string;
  envSample: Record<string, string | undefined>;
  methods: string[];
  paramsByMethod: Record<string, unknown[]>;
} = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  envSample: {
    AGY_OVERSEER_WORKER_ROLE: getEnvCi('AGY_OVERSEER_WORKER_ROLE'),
    HERMES_IGNORE_RULES: getEnvCi('HERMES_IGNORE_RULES'),
    HERMES_ACCEPT_HOOKS: getEnvCi('HERMES_ACCEPT_HOOKS'),
    HERMES_HOME: getEnvCi('HERMES_HOME'),
    HOME: getEnvCi('HOME'),
    USERPROFILE: getEnvCi('USERPROFILE'),
    ANTIGRAVITY_CSRF_TOKEN: getEnvCi('ANTIGRAVITY_CSRF_TOKEN'),
    PLUGIN_DATA: getEnvCi('PLUGIN_DATA'),
  },
  methods: [],
  paramsByMethod: {},
};

function flushLog(): void {
  if (!scenario.logPath) return;
  try {
    fs.writeFileSync(scenario.logPath, JSON.stringify(recorded, null, 2), 'utf8');
  } catch {
    // 忽略日志异常
  }
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let activeSessionId = scenario.sessionNewId ?? 'hermes-sess-1';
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
          promptCapabilities: { image: false },
          ...(scenario.agentCapabilities ?? {}),
        },
      },
    });
    return;
  }

  if (method === 'session/new' && id !== undefined) {
    activeSessionId = scenario.sessionNewId ?? 'hermes-sess-1';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        ...(scenario.sessionOpenExtra ?? {}),
        configOptions: scenario.configOptions ?? [
          {
            id: 'model',
            category: 'model',
            currentValue: 'anthropic:claude-sonnet-4',
            options: [
              { value: 'anthropic:claude-sonnet-4' },
              { value: 'openai:gpt-5' },
            ],
          },
          {
            id: 'reasoning_effort',
            category: 'reasoning_effort',
            currentValue: 'medium',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          },
          {
            id: 'edit_approval_policy',
            category: 'edit_approval_policy',
            currentValue: 'ask',
            options: [{ value: 'ask' }, { value: 'workspace_session' }],
          },
        ],
      },
    });
    if (scenario.emitConfigUpdateAfterOpenMs) {
      const { delayMs, configId, value } = scenario.emitConfigUpdateAfterOpenMs;
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: 'config_option_update', configId, value },
          },
        });
      }, delayMs);
    }
    return;
  }

  if (method === 'session/resume' && id !== undefined) {
    const reqSid = String(params['sessionId'] ?? '');
    if (scenario.resumeReplaySingleConfigUpdate) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: reqSid,
          update: {
            sessionUpdate: 'config_option_update',
            configId: scenario.resumeReplaySingleConfigUpdate.configId,
            value: scenario.resumeReplaySingleConfigUpdate.value,
          },
        },
      });
    }
    if (scenario.resumeMode === 'rpc_error') {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'hermes session missing' } });
      return;
    }
    if (scenario.resumeMode === 'mismatch_id') {
      send({ jsonrpc: '2.0', id, result: { sessionId: 'hermes-other-sess' } });
      return;
    }
    activeSessionId = reqSid;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: reqSid,
        ...(scenario.sessionOpenExtra ?? {}),
        ...(scenario.configOptions ? { configOptions: scenario.configOptions } : {}),
      },
    });
    return;
  }

  if (method === 'session/set_config_option' && id !== undefined) {
    const cfgId = String(params['configId'] ?? '');
    const value = String(params['value'] ?? '');
    if (scenario.failSetConfigIds?.includes(cfgId)) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: `failed to set ${cfgId}` } });
      return;
    }
    if (scenario.omitSetConfigValueEcho?.includes(cfgId)) {
      send({ jsonrpc: '2.0', id, result: { ok: true } });
      return;
    }
    const updatedList = scenario.setConfigOptionsResponseById?.[cfgId];
    if (updatedList) {
      send({ jsonrpc: '2.0', id, result: { configOptions: updatedList } });
      return;
    }
    const override = scenario.setConfigObservedOverride?.[cfgId];
    const echoed = override === undefined ? value : override;
    send({
      jsonrpc: '2.0',
      id,
      result: echoed === null ? { ok: true } : { configId: cfgId, value: echoed },
    });
    return;
  }

  if (method === 'session/prompt' && id !== undefined) {
    const mode = scenario.promptMode ?? 'complete';
    if (mode === 'gateway_update_then_exit') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'status',
            backgroundActive: true,
          },
        },
      });
      setTimeout(() => {
        flushLog();
        process.exit(0);
      }, 30);
      return;
    }
    if (mode === 'gateway_permission_then_exit') {
      send({
        jsonrpc: '2.0',
        id: 701,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: { title: 'shell/exec', rawInput: { cmd: 'whoami' } },
          options: [{ optionId: 'allow-1', kind: 'allow_once' }],
        },
      });
      setTimeout(() => {
        flushLog();
        process.exit(0);
      }, 40);
      return;
    }
    if (mode === 'exit_without_terminal') {
      setTimeout(() => {
        flushLog();
        process.exit(0);
      }, 30);
      return;
    }

    if (scenario.emitRuntimeConfigUpdate) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: scenario.emitRuntimeConfigUpdate,
        },
      });
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: scenario.replyText ?? 'Hermes reply OK' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn' },
    });
    return;
  }

  if (method === 'session/close' && id !== undefined) {
    send({ jsonrpc: '2.0', id, result: { closed: true } });
    setTimeout(() => process.exit(0), 10);
  }
});

rl.on('close', () => {
  flushLog();
  process.exit(0);
});
