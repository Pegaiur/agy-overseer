// tests/support/fake-codex-server.ts — 可控假 Codex App-Server 子进程夹具（全离线 NDJSON stdio）

import fs from 'node:fs';
import readline from 'node:readline';

interface FakeCodexScenario {
  readonly projectsPages?: readonly (readonly Record<string, unknown>[])[];
  readonly startThreadId?: string;
  readonly startEphemeralResponse?: boolean | 'omit';
  readonly startObserved?: Record<string, unknown>;
  readonly resumeError?: boolean;
  readonly resumeReturnThreadId?: string;
  readonly resumeObserved?: Record<string, unknown>;
  readonly readTurns?: readonly Record<string, unknown>[] | 'omit_turns';
  readonly readReturnThreadId?: string;
  readonly readBusy?: boolean;
  readonly readErrorCode?: number;
  readonly turnStartId?: string | 'omit';
  readonly turnStartActiveWriterError?: boolean;
  readonly emitTurnStartedBeforeRpcResponse?: boolean;
  readonly emitEarlyTurnStartedId?: string;
  readonly emitModelRerouted?: { readonly toModel: string; readonly wrongTurnId?: boolean };
  readonly emitHumanSteered?: boolean;
  readonly emitInteractiveRequest?: string;
  readonly emitUnknownRequest?: string;
  readonly agentItems?: readonly Record<string, unknown>[];
  readonly turnCompleteStatus?: string;
  readonly turnCompleteOutputText?: string;
  readonly disconnectAfterTurnStart?: boolean;
  readonly readbackTurns?: readonly Record<string, unknown>[];
  readonly readbackActiveTurnId?: string;
  readonly delayInitMs?: number;
  readonly delayReadMs?: number;
  readonly failThreadNameSet?: boolean;
  readonly delayThreadNameSetMs?: number;
  readonly delayThreadSettingsUpdateMs?: number;
  readonly emitThreadNameUpdatedAfterResumeMs?: number;
  readonly threadNameUpdatedValue?: string;
  readonly exitImmediatelyAfterTurnCompleted?: boolean;
  readonly emitExternalTurnStartedAfterReadMs?: number;
  readonly emitOtherThreadTurnStartedOnInit?: boolean;
  readonly hangTurnAndDelayProbeReadMs?: number;
  readonly emitDeltaThenFailProbeRead?: boolean;
  readonly counterPath?: string;
  readonly logPath?: string;
}

const scenarioFile = process.env['OVSR_FAKE_CODEX_SCENARIO_FILE'];
const scenarioRaw =
  scenarioFile && fs.existsSync(scenarioFile)
    ? fs.readFileSync(scenarioFile, 'utf8')
    : process.env['OVSR_FAKE_CODEX_SCENARIO'];
const scenario: FakeCodexScenario = scenarioRaw
  ? (JSON.parse(scenarioRaw) as FakeCodexScenario)
  : {};

// 记录启动次数（用于验证断线单次补读与 reconcile 单飞）
let invocationIndex = 1;
if (scenario.counterPath) {
  try {
    const prev = fs.existsSync(scenario.counterPath)
      ? Number(fs.readFileSync(scenario.counterPath, 'utf8').trim()) || 0
      : 0;
    invocationIndex = prev + 1;
    fs.writeFileSync(scenario.counterPath, String(invocationIndex), 'utf8');
  } catch {
    // 忽略计数异常
  }
}

const recorded: {
  invocationIndex: number;
  argv: string[];
  cwd: string;
  envSample: Record<string, string | undefined>;
  methods: string[];
  paramsByMethod: Record<string, unknown[]>;
  serverRequestResponses: unknown[];
} = {
  invocationIndex,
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
    const target =
      invocationIndex > 1
        ? scenario.logPath.replace(/\.json$/i, `.${invocationIndex}.json`)
        : scenario.logPath;
    fs.writeFileSync(target, JSON.stringify(recorded, null, 2), 'utf8');
  } catch {
    // 忽略日志异常
  }
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let activeThreadId = scenario.startThreadId ?? 'thr-codex-1';
let nextServerReqId = 500;
const serverReqResolvers = new Map<number, (msg: Record<string, unknown>) => void>();

function sendServerRequest(
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = nextServerReqId;
  nextServerReqId += 1;
  return new Promise((resolve) => {
    serverReqResolvers.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function runTurnFlow(
  rpcId: number | string,
  params: Record<string, unknown>,
): Promise<void> {
  const tid = String(params['threadId'] ?? activeThreadId);
  const turnId = scenario.turnStartId === 'omit' ? null : (scenario.turnStartId ?? 'turn-codex-1');

  if (scenario.turnStartActiveWriterError) {
    send({
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32000, message: 'thread already has an active writer' },
    });
    return;
  }

  if (scenario.emitTurnStartedBeforeRpcResponse) {
    send({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: {
        threadId: tid,
        turnId: scenario.emitEarlyTurnStartedId ?? turnId ?? 'turn-notif-only',
      },
    });
  }

  if (turnId === null) {
    send({ jsonrpc: '2.0', id: rpcId, result: { ok: true } });
    return;
  }

  send({
    jsonrpc: '2.0',
    id: rpcId,
    result: { turn: { id: turnId } },
  });

  if (scenario.hangTurnAndDelayProbeReadMs || scenario.emitDeltaThenFailProbeRead) {
    return;
  }

  if (scenario.disconnectAfterTurnStart) {
    setTimeout(() => {
      flushLog();
      process.exit(0);
    }, 30);
    return;
  }

  if (scenario.emitInteractiveRequest) {
    const resp = await sendServerRequest(scenario.emitInteractiveRequest, {
      threadId: tid,
      turnId,
      command: 'rm -rf /',
    });
    recorded.serverRequestResponses.push(resp);
    flushLog();
  }

  if (scenario.emitUnknownRequest) {
    const resp = await sendServerRequest(scenario.emitUnknownRequest, { threadId: tid });
    recorded.serverRequestResponses.push(resp);
    flushLog();
  }

  if (scenario.emitModelRerouted) {
    send({
      jsonrpc: '2.0',
      method: 'model/rerouted',
      params: {
        threadId: tid,
        turnId: scenario.emitModelRerouted.wrongTurnId ? 'turn-other-999' : turnId,
        toModel: scenario.emitModelRerouted.toModel,
      },
    });
  }

  if (scenario.emitHumanSteered) {
    send({
      jsonrpc: '2.0',
      method: 'turn/steered',
      params: { threadId: tid, turnId },
    });
  }

  const items = scenario.agentItems ?? [
    { id: 'item-1', type: 'agentMessage', phase: 'final_answer', text: 'Codex final report OK' },
  ];
  for (const item of items) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: tid, turnId, item },
    });
  }

  send({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: {
      threadId: tid,
      turnId,
      turn: {
        id: turnId,
        status: scenario.turnCompleteStatus ?? 'completed',
        ...(scenario.turnCompleteOutputText ? { outputText: scenario.turnCompleteOutputText } : {}),
      },
    },
  });
  if (scenario.exitImmediatelyAfterTurnCompleted) {
    flushLog();
    process.exit(0);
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
  const list = recorded.paramsByMethod[method] ?? [];
  list.push(params);
  recorded.paramsByMethod[method] = list;
  flushLog();

  if (method === 'initialize' && id !== undefined) {
    const replyInit = () => {
      send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'fake-codex', version: '1.0.0' } } });
      if (scenario.emitOtherThreadTurnStartedOnInit) {
        send({
          jsonrpc: '2.0',
          method: 'turn/started',
          params: { threadId: 'thr-unrelated-desktop', turnId: 'turn-other-1' },
        });
      }
    };
    if (scenario.delayInitMs && scenario.delayInitMs > 0) {
      setTimeout(replyInit, scenario.delayInitMs);
    } else {
      replyInit();
    }
    return;
  }

  if (method === 'initialized') {
    return;
  }

  if (method === 'project/list' && id !== undefined) {
    const pages = scenario.projectsPages ?? [[{ id: 'proj-default', name: 'Workspace', rootPath: process.cwd() }]];
    const cursor = typeof params['cursor'] === 'string' ? Number(params['cursor']) : 0;
    const pageIdx = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const nextCursor = pageIdx + 1 < pages.length ? String(pageIdx + 1) : undefined;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        projects: pages[pageIdx] ?? [],
        ...(nextCursor ? { nextCursor } : {}),
      },
    });
    return;
  }

  if (method === 'thread/start' && id !== undefined) {
    activeThreadId = scenario.startThreadId ?? 'thr-codex-1';
    const ephField =
      scenario.startEphemeralResponse === 'omit'
        ? {}
        : scenario.startEphemeralResponse !== undefined
          ? { ephemeral: scenario.startEphemeralResponse }
          : { ephemeral: Boolean(params['ephemeral']) };
    send({
      jsonrpc: '2.0',
      id,
      result: {
        thread: {
          id: activeThreadId,
          ...ephField,
          model: 'gpt-5-codex',
          reasoningEffort: 'high',
          ...(scenario.startObserved ?? {}),
        },
      },
    });
    return;
  }

  if (method === 'thread/resume' && id !== undefined) {
    if (scenario.resumeError) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'thread not found' } });
      return;
    }
    const reqTid = String(params['threadId'] ?? '');
    activeThreadId = scenario.resumeReturnThreadId ?? reqTid;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        thread: {
          id: activeThreadId,
          model: 'gpt-5-codex',
          reasoningEffort: 'medium',
          ...(scenario.resumeObserved ?? {}),
        },
      },
    });
    if (scenario.emitThreadNameUpdatedAfterResumeMs && scenario.emitThreadNameUpdatedAfterResumeMs > 0) {
      const targetTid = activeThreadId;
      const updatedName = scenario.threadNameUpdatedValue ?? 'External Renamed Title';
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'thread/name/updated',
          params: { threadId: targetTid, name: updatedName },
        });
      }, scenario.emitThreadNameUpdatedAfterResumeMs);
    }
    return;
  }

  if (method === 'thread/name/set' && id !== undefined) {
    const respondName = () => {
      if (scenario.failThreadNameSet) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'thread name set failed' } });
      } else {
        send({ jsonrpc: '2.0', id, result: { ok: true } });
      }
    };
    if (scenario.delayThreadNameSetMs && scenario.delayThreadNameSetMs > 0) {
      setTimeout(respondName, scenario.delayThreadNameSetMs);
    } else {
      respondName();
    }
    return;
  }

  if (method === 'thread/settings/update' && id !== undefined) {
    const respondSettings = () => {
      send({ jsonrpc: '2.0', id, result: { ok: true } });
    };
    if (scenario.delayThreadSettingsUpdateMs && scenario.delayThreadSettingsUpdateMs > 0) {
      setTimeout(respondSettings, scenario.delayThreadSettingsUpdateMs);
    } else {
      respondSettings();
    }
    return;
  }

  if (method === 'thread/archive' && id !== undefined) {
    send({ jsonrpc: '2.0', id, result: { archived: true } });
    return;
  }

  if (method === 'thread/read' && id !== undefined) {
    const readCallCount = recorded.paramsByMethod['thread/read']?.length ?? 1;
    if (readCallCount >= 2 && scenario.hangTurnAndDelayProbeReadMs) {
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            thread: {
              id: activeThreadId,
              turns: [
                {
                  id: 'turn-codex-1',
                  status: 'completed',
                  items: [{ id: 'late-1', type: 'agentMessage', phase: 'final_answer', text: '超时后晚到终稿' }],
                },
              ],
            },
          },
        });
      }, scenario.hangTurnAndDelayProbeReadMs);
      return;
    }
    if (readCallCount >= 2 && scenario.emitDeltaThenFailProbeRead) {
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: activeThreadId, turnId: 'turn-codex-1', delta: 'alive' },
      });
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'transient probe failure' } });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: activeThreadId,
            turnId: 'turn-codex-1',
            item: { id: 'f-after', type: 'agentMessage', phase: 'final_answer', text: '探活期有增量后正常完成' },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: activeThreadId, turnId: 'turn-codex-1', turn: { id: 'turn-codex-1', status: 'completed' } },
        });
      }, 25);
      return;
    }
    const respondRead = () => {
      if (scenario.readErrorCode !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: scenario.readErrorCode, message: 'read error' } });
        return;
      }
      const reqTid = String(params['threadId'] ?? activeThreadId);
      const isReadbackConn = invocationIndex > 1 || scenario.readbackTurns !== undefined;
      const turnsSource =
        isReadbackConn && scenario.readbackTurns !== undefined
          ? scenario.readbackTurns
          : scenario.readTurns;
      const threadBody: Record<string, unknown> = {
        id: scenario.readReturnThreadId ?? reqTid,
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        ...(scenario.startObserved ?? {}),
        ...(scenario.readBusy ? { activeTurnId: 'turn-busy-other', status: 'inProgress' } : {}),
        ...(isReadbackConn && scenario.readbackActiveTurnId
          ? { activeTurnId: scenario.readbackActiveTurnId }
          : {}),
      };
      if (turnsSource !== 'omit_turns') {
        threadBody['turns'] = turnsSource ?? [];
      }
      send({ jsonrpc: '2.0', id, result: { thread: threadBody } });
      if (scenario.emitExternalTurnStartedAfterReadMs && scenario.emitExternalTurnStartedAfterReadMs > 0) {
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'turn/started',
            params: { threadId: reqTid, turnId: 'turn-external-preempt' },
          });
        }, scenario.emitExternalTurnStartedAfterReadMs);
      }
    };

    if (scenario.delayReadMs && scenario.delayReadMs > 0) {
      setTimeout(respondRead, scenario.delayReadMs);
    } else {
      respondRead();
    }
    return;
  }

  if (method === 'turn/start' && id !== undefined) {
    void runTurnFlow(id, params);
    return;
  }
});

rl.on('close', () => {
  flushLog();
  process.exit(0);
});
