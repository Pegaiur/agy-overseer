// tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts — Wave 3A 阶段 1 预算、唯一截止、EOF 收敛与 P0-2 仲裁单测

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import type { StopEvidence } from '@ovsr/protocol';
import { createProcessTreeController, type ProcessLike } from '@ovsr/platform';
import {
  AcpRpcError,
  AcpTransport,
  arbitrateAcpOutcome,
  computePhase1SliceBudgets,
  createUnstartedStopEvidence,
  runPhase1GracefulStop,
  startAcpLifecycle,
} from '@ovsr/drivers';

class MockAcpChild extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: Writable;
  stdout: PassThrough;
  stderr = new PassThrough();

  constructor(stdin: Writable, stdout: PassThrough) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;
  }

  exitClean(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

type ChildFactory = Parameters<typeof startAcpLifecycle>[0]['spawnProcess'];

test('阶段 1 切片预算、唯一停止截止、deliveryUnconfirmed 提前 endStdin、EOF 收敛与无换行尾帧', async () => {
  // 1. 纯函数 computePhase1SliceBudgets 比例与约束校验
  const full = computePhase1SliceBudgets(4_000);
  assert.ok(full.closeReserveMs <= 700);
  assert.ok(full.exitMarginMs >= 1_800);
  assert.equal(full.cancelBudgetMs + full.closeReserveMs + full.exitMarginMs, 4_000);
  const scaled = computePhase1SliceBudgets(400);
  assert.equal(scaled.cancelBudgetMs + scaled.closeReserveMs + scaled.exitMarginMs, 400);
  assert.ok(scaled.cancelBudgetMs > 0 && scaled.closeReserveMs > 0 && scaled.exitMarginMs > 0);
  assert.deepEqual(computePhase1SliceBudgets(0), { phase1Ms: 0, cancelBudgetMs: 0, closeReserveMs: 0, exitMarginMs: 0 });

  // 2. 唯一单调停止截止：权限取消回复写挂起被短切片截断，共享同一 240ms stopBudgetMs 绝不重启 8s
  {
    const out = new PassThrough();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          cb();
        } else if (msg.method === 'session/new') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-shared-dl' } })}\n`);
          cb();
        } else if (msg.method === 'session/prompt') {
          cb();
          out.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 501,
            method: 'session/request_permission',
            params: { sessionId: 's-shared-dl', toolCall: { name: 'exec' }, options: [{ optionId: 'a', kind: 'allow_once' }] },
          })}\n`);
        } else if (msg.id === 501) {
          // 刻意悬挂 sendResponse(cancelled) 写回调，测试共享截止按剩余预算收口
        } else {
          cb();
        }
      },
    });
    child = new MockAcpChild(stdin, out);
    const t0 = performance.now();
    const handle = startAcpLifecycle({
      runId: 'run-shared-deadline',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 240,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
    });
    const outcome = await handle.wait();
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 1500, `权限回复与停机必须共享同一 240ms 截止，实际 ${elapsed}ms`);
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.result?.['originalStatus'], 'blocked');
    assert.equal(outcome.result?.['originalReason'], 'interaction_unavailable');
  }

  // 3. deliveryUnconfirmed 路径修复：skipGracefulWait=true 前显式调用 transport.endStdin()
  {
    const out = new PassThrough();
    let promptEntered!: () => void;
    const promptReady = new Promise<void>((r) => {
      promptEntered = r;
    });
    let stdinEndCalled = false;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          cb();
        } else if (msg.method === 'session/new') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-unconf' } })}\n`);
          cb();
        } else if (msg.method === 'session/prompt') {
          promptEntered();
          // 悬挂写回调触发 deliveryUnconfirmed
        } else {
          cb();
        }
      },
    });
    const origEnd = stdin.end.bind(stdin);
    stdin.end = ((...args: unknown[]) => {
      stdinEndCalled = true;
      return origEnd(...(args as []));
    }) as typeof stdin.end;
    const child = new MockAcpChild(stdin, out);
    const handle = startAcpLifecycle({
      runId: 'run-unconf-endstdin',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 180,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
    });
    await promptReady;
    await handle.stop('cancelled');
    const outcome = await handle.wait();
    assert.equal(stdinEndCalled, true, 'deliveryUnconfirmed 路径进入 processTree.stop 前必须显式调用 endStdin()');
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'process_still_alive');
    assert.equal(outcome.result?.['originalReason'], 'prompt_delivery_unconfirmed');
  }

  // 4. stdout EOF 早于 prompt 写回调到达且进程仍存活 -> 触发 stdout_eof 收敛，绝不空挂 30 分钟
  {
    const out = new PassThrough();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          cb();
        } else if (msg.method === 'session/new') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-eof-early' } })}\n`);
          cb();
        } else if (msg.method === 'session/prompt') {
          out.end();
          setTimeout(() => cb(), 30);
        } else {
          cb();
        }
      },
    });
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const t0 = performance.now();
    const handle = startAcpLifecycle({
      runId: 'run-eof-before-write',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      deadlineAt: Date.now() + 60_000,
      stdoutEofConvergeMs: 50,
      stopBudgetMs: 600,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
    });
    const outcome = await handle.wait();
    assert.ok(performance.now() - t0 < 1_000, 'EOF 早于写回调到达必须经排空收敛守卫快速收口');
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'missing_terminal_frame');
    assert.equal(outcome.result?.['originalReason'], 'stdout_eof');
  }

  // 5. 无换行合法尾帧 + 紧随 stdout EOF -> 正常解析终帧、撤销 EOF 守卫并结为 completed/end_turn
  {
    const out = new PassThrough();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        } else if (msg.method === 'session/new') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-tail-no-nl' } })}\n`);
        } else if (msg.method === 'session/prompt') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-tail-no-nl', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail-ok' } } } })}\n`);
          out.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
          out.end();
        }
        cb();
      },
    });
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const handle = startAcpLifecycle({
      runId: 'run-tail-no-newline',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stdoutEofConvergeMs: 30,
      stopBudgetMs: 600,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
    });
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'end_turn');
    assert.equal(outcome.reportText, 'tail-ok');
  }

  // 6. 保护已锁存 blockedReason 不被异步 onStarted 异常覆写
  {
    const out = new PassThrough();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        } else if (msg.method === 'session/new') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-latch' } })}\n`);
        } else if (msg.method === 'session/prompt') {
          setTimeout(() => {
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 711,
              method: 'session/request_permission',
              params: { sessionId: 's-latch', toolCall: { name: 'exec' }, options: [{ optionId: 'a', kind: 'allow_once' }] },
            })}\n`);
          }, 10);
        }
        cb();
      },
    });
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const handle = startAcpLifecycle({
      runId: 'run-protect-blocked',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 600,
      hooks: {
        async onStarted() {
          await new Promise((r) => setTimeout(r, 40));
          throw new Error('late onStarted boom');
        },
      },
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
    });
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'interaction_unavailable', '异步 onStarted 异常绝不得覆写已锁存的 blockedReason');
  }
});

test('runPhase1GracefulStop: session/cancel 写入超时立即推进 endStdin 且迟到回调零后续协议操作', async () => {
  const seenMethods: string[] = [];
  const releaseHolder: { fn: (() => void) | null } = { fn: null };
  let stdinEndCalled = false;
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { method?: string };
      if (msg.method) seenMethods.push(msg.method);
      if (msg.method === 'session/cancel') {
        releaseHolder.fn = () => cb();
        return;
      }
      cb();
    },
  });
  const origEnd = stdin.end.bind(stdin);
  stdin.end = ((...args: unknown[]) => {
    stdinEndCalled = true;
    return origEnd(...(args as []));
  }) as typeof stdin.end;

  const stdout = new PassThrough();
  const transport = new AcpTransport({ stdin, stdout, defaultTimeoutMs: 500 });
  try {
    const t0 = performance.now();
    const sent = await runPhase1GracefulStop({
      transport,
      sessionId: 's-cancel-hang',
      promptWriteState: 'confirmed',
      isPromptTerminalReceived: () => false,
      isChildAlive: () => true,
      deliveryUnconfirmed: false,
      phase1Ms: 120,
      phase1Deadline: t0 + 120,
      monotonicNow: () => performance.now(),
      promptResponsePromise: new Promise(() => {}),
      childExitPromise: new Promise(() => {}),
    });
    const elapsed = performance.now() - t0;
    assert.equal(sent, false);
    assert.equal(stdinEndCalled, true, 'session/cancel 写入超时后必须立即推进 endStdin()');
    assert.ok(elapsed < 1000, `阶段 1 取消切片超时必须及时收敛，实际 ${elapsed}ms`);
    assert.equal(seenMethods.includes('session/close'), false, '取消写超时后绝不可继续发 session/close');

    releaseHolder.fn?.();
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(seenMethods, ['session/cancel']);
  } finally {
    transport.close();
  }
});

test('arbitrateAcpOutcome P0-2（空对象 {} vs 崩退 missing_terminal_frame）与全路径 originalStatus/originalReason', () => {
  const cleanEv = {
    protocolStop: true,
    forced: false,
    killExit: null,
    exitSeen: true,
    closeSeen: true,
    residualRisk: null,
  } as const;
  const forcedUnverifiedEv = {
    protocolStop: false,
    forced: true,
    killExit: 0,
    exitSeen: true,
    closeSeen: true,
    residualRisk: 'descendants_unverified' as const,
  };

  // 1. P0-2：已收到正常 RPC 空对象 {} -> 保持既有 failed/missing_stop_reason
  const emptyObj = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptRpcResponded: true,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(emptyObj.status, 'failed');
  assert.equal(emptyObj.reason, 'missing_stop_reason');

  // 2. P0-2：已确认送达但无正常 RPC 响应且非 AcpRpcError -> 强制 unknown/missing_terminal_frame 留锁
  const crashNoResp = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'cleanup',
    endTurnReceived: false,
    promptStopReason: null,
    promptRpcResponded: false,
    promptError: new Error('ACP 进程在返回 prompt 终帧前已退出。'),
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(crashNoResp.status, 'unknown');
  assert.equal(crashNoResp.reason, 'missing_terminal_frame');
  assert.equal(crashNoResp.result?.['originalStatus'], 'failed');
  assert.equal(crashNoResp.result?.['originalReason'], 'prompt_failed');

  // 3. 服务端显式 JSON-RPC 错误（数字错误码 AcpRpcError）-> 仍归 failed/prompt_failed
  const serverRpcErr = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptRpcResponded: false,
    promptError: new AcpRpcError(-32000, 'invalid prompt'),
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(serverRpcErr.status, 'failed');
  assert.equal(serverRpcErr.reason, 'prompt_failed');

  // 4. 所有未停稳/强杀 unknown 降级均写入 originalStatus/originalReason，且严守 6 键 StopEvidence 与不虚构 cancelled
  const blockedDegraded = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'interaction_unavailable',
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'interaction_unavailable',
    stopEvidence: forcedUnverifiedEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(blockedDegraded.status, 'unknown');
  assert.equal(blockedDegraded.reason, 'descendants_unverified');
  assert.equal(blockedDegraded.result?.['originalStatus'], 'blocked');
  assert.equal(blockedDegraded.result?.['originalReason'], 'interaction_unavailable');
  assert.deepEqual(Object.keys(blockedDegraded.stopEvidence!).sort(), [
    'closeSeen',
    'exitSeen',
    'forced',
    'killExit',
    'protocolStop',
    'residualRisk',
  ]);

  const stdinDegraded = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'stdin_error',
    endTurnReceived: false,
    promptStopReason: null,
    promptError: new Error('EPIPE'),
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: forcedUnverifiedEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(stdinDegraded.status, 'unknown');
  assert.equal(stdinDegraded.result?.['originalStatus'], 'failed');
  assert.equal(stdinDegraded.result?.['originalReason'], 'stdin_error');

  const cancelWithoutTerminal = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'user_stop',
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: forcedUnverifiedEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(cancelWithoutTerminal.status, 'unknown');
  assert.notEqual(cancelWithoutTerminal.result?.['originalStatus'], 'cancelled', '无取消终帧绝不虚构 originalStatus=cancelled');
  assert.equal(cancelWithoutTerminal.result?.['originalReason'], 'user_stop');

  const deadlineDegraded = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'deadline_exceeded',
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: createUnstartedStopEvidence(),
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(deadlineDegraded.status, 'unknown');
  assert.equal(deadlineDegraded.reason, 'deadline_exceeded');
  assert.equal(deadlineDegraded.result?.['originalReason'], 'deadline_exceeded');

  // 5. 盲审回归（P0-1）：promptWriteState==='confirmed' 且无终帧时，stdin_error 或非受控停机 blockedReason 绝不可早退解锁
  const crashEv: StopEvidence = {
    protocolStop: false,
    forced: false,
    killExit: null,
    exitSeen: true,
    closeSeen: true,
    residualRisk: null,
  };
  const confirmedStdinCrash = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'stdin_error',
    endTurnReceived: false,
    promptStopReason: null,
    promptRpcResponded: false,
    promptError: new Error('EPIPE'),
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: crashEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(confirmedStdinCrash.status, 'unknown');
  assert.equal(confirmedStdinCrash.reason, 'missing_terminal_frame');
  assert.equal(confirmedStdinCrash.result?.['originalStatus'], 'failed');
  assert.equal(confirmedStdinCrash.result?.['originalReason'], 'stdin_error');

  const confirmedBlockedCrash = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'interaction_unavailable',
    endTurnReceived: false,
    promptStopReason: null,
    promptRpcResponded: false,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'interaction_unavailable',
    stopEvidence: crashEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(confirmedBlockedCrash.status, 'unknown');
  assert.equal(confirmedBlockedCrash.reason, 'missing_terminal_frame');
  assert.equal(confirmedBlockedCrash.result?.['originalStatus'], 'blocked');
  assert.equal(confirmedBlockedCrash.result?.['originalReason'], 'interaction_unavailable');

  // 受控 protocolStop===true 停机下的 blockedReason 保持 blocked，保留既有受控阻断语义
  const controlledBlocked = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'interaction_unavailable',
    endTurnReceived: false,
    promptStopReason: null,
    promptRpcResponded: false,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'interaction_unavailable',
    stopEvidence: cleanEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(controlledBlocked.status, 'blocked');
  assert.equal(controlledBlocked.reason, 'interaction_unavailable');
});

test('K-01：ACP 终帧同步锁存防御同 chunk / 分批晚到权限（含白名单禁 allow_once）与晚到正文，保留回合中 fail-closed', async () => {
  const mkUpdate = (sessionId: string, text: string) =>
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    });
  const mkPerm = (
    id: number,
    sessionId: string,
    whitelisted: boolean,
  ) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: whitelisted
          ? {
              name: 'call_mcp_tool',
              rawInput: {
                ServerName: 'ovsr-peer',
                ToolName: 'ask_peer',
                Arguments: { to: 'peer-a', question: 'late check?' },
              },
            }
          : { name: 'exec\nSECRET_ARGS', kind: 'execute' },
        options: [{ optionId: 'allow-1', kind: 'allow_once' }],
      },
    });

  const runCase = async (opts: {
    readonly runId: string;
    readonly sessionId: string;
    readonly onPrompt: (promptId: number, out: PassThrough) => void;
    readonly peerRule?: boolean;
    readonly onSessionUpdate?: (update: Readonly<Record<string, unknown>>, accepting: boolean) => void;
    readonly hooks?: Parameters<typeof startAcpLifecycle>[0]['hooks'];
  }) => {
    const out = new PassThrough();
    const permReplies = new Map<number, Record<string, unknown>>();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as {
          id?: number;
          method?: string;
          result?: Record<string, unknown>;
        };
        if (msg.method === 'initialize') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        } else if (msg.method === 'session/new') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: opts.sessionId } })}\n`);
        } else if (msg.method === 'session/prompt' && typeof msg.id === 'number') {
          opts.onPrompt(msg.id, out);
        } else if (msg.method === 'session/close') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (!msg.method && typeof msg.id === 'number' && msg.result) {
          permReplies.set(msg.id, msg.result);
        }
        cb();
      },
    });
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const handle = startAcpLifecycle({
      runId: opts.runId,
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 600,
      ...(opts.peerRule
        ? {
            mcpServers: [{ name: 'ovsr-peer', command: 'node', args: [] }],
            peerToolApproval: {
              serverName: 'ovsr-peer',
              toolName: 'ask_peer',
              allowedTargets: ['peer-a'],
            },
          }
        : {}),
      onSessionUpdate: opts.onSessionUpdate,
      hooks: opts.hooks,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'run' }],
    });
    const outcome = await handle.wait();
    return { outcome, permReplies };
  };

  // 1. 同 stdout chunk：end_turn 后紧跟未授权权限请求 -> 保持 completed/end_turn 且回复 cancelled
  {
    const { outcome, permReplies } = await runCase({
      runId: 'run-k01-same-chunk-unauth',
      sessionId: 's-k01-1',
      onPrompt: (promptId, out) => {
        out.write(
          [
            mkUpdate('s-k01-1', 'clean-final'),
            JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }),
            mkPerm(801, 's-k01-1', false),
          ].join('\n') + '\n',
        );
      },
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'end_turn');
    assert.equal(outcome.reportText, 'clean-final');
    assert.deepEqual(permReplies.get(801), { outcome: { outcome: 'cancelled' } });
    // 整轮唯一晚到权限事件：保持零拒收计数且仍保留脱敏诊断摘要可追溯
    assert.deepEqual(outcome.result?.['interaction'], {
      consecutiveDenied: 0,
      totalDenied: 0,
      writeDenied: 0,
      lateAfterEndTurnCount: 1,
      lastDiagnostic: {
        reason: 'late_after_end_turn',
        tool: 'exec',
        offeredOptionKinds: ['allow_once'],
      },
    });
    assert.equal(JSON.stringify(outcome.result).includes('SECRET_ARGS'), false);
  }

  // 2. 同 stdout chunk：end_turn 后紧跟白名单权限请求 -> 绝不返回 allow_once，保持 completed/end_turn 且零拒收保留晚到诊断
  {
    const { outcome, permReplies } = await runCase({
      runId: 'run-k01-same-chunk-whitelist',
      sessionId: 's-k01-2',
      peerRule: true,
      onPrompt: (promptId, out) => {
        out.write(
          [
            mkUpdate('s-k01-2', 'whitelist-done'),
            JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }),
            mkPerm(802, 's-k01-2', true),
          ].join('\n') + '\n',
        );
      },
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'end_turn');
    assert.deepEqual(
      permReplies.get(802),
      { outcome: { outcome: 'cancelled' } },
      '锁存终帧后的晚到白名单权限绝不可返回 allow_once',
    );
    assert.deepEqual(outcome.result?.['interaction'], {
      consecutiveDenied: 0,
      totalDenied: 0,
      writeDenied: 0,
      lateAfterEndTurnCount: 1,
      lastDiagnostic: {
        reason: 'late_after_end_turn',
        tool: 'call_mcp_tool',
        offeredOptionKinds: ['allow_once'],
      },
    });
  }

  // 3. 同 stdout chunk：end_turn 后紧跟晚到正文与工具事件 -> 终稿不被追加污染且 onSessionUpdate(accepting=false)
  {
    const observedAccepting: Array<{ readonly type: string; readonly accepting: boolean }> = [];
    const { outcome } = await runCase({
      runId: 'run-k01-same-chunk-late-text',
      sessionId: 's-k01-3',
      onSessionUpdate: (update, accepting) => {
        observedAccepting.push({ type: String(update['sessionUpdate'] ?? ''), accepting });
      },
      onPrompt: (promptId, out) => {
        out.write(
          [
            mkUpdate('s-k01-3', 'good-final'),
            JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }),
            mkUpdate('s-k01-3', 'LATE_POLLUTION'),
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-k01-3',
                update: { sessionUpdate: 'tool_call', toolCallId: 'late-tc', title: 'late-tool', status: 'running' },
              },
            }),
          ].join('\n') + '\n',
        );
      },
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'end_turn');
    assert.equal(outcome.reportText, 'good-final');
    assert.equal(outcome.result?.['toolEvents'], undefined);
    assert.deepEqual(observedAccepting, [
      { type: 'agent_message_chunk', accepting: true },
      { type: 'agent_message_chunk', accepting: false },
      { type: 'tool_call', accepting: false },
    ]);
  }

  // 4. 分批到达：end_turn 先到，异步窗口内晚到权限后到 -> 保持 completed/end_turn
  {
    const { outcome, permReplies } = await runCase({
      runId: 'run-k01-split-late-perm',
      sessionId: 's-k01-4',
      hooks: {
        async onStarted() {
          await new Promise((r) => setTimeout(r, 40));
        },
      },
      onPrompt: (promptId, out) => {
        out.write(
          `${mkUpdate('s-k01-4', 'split-final')}\n${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })}\n`,
        );
        setTimeout(() => {
          out.write(`${mkPerm(804, 's-k01-4', false)}\n`);
        }, 10);
      },
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'end_turn');
    assert.equal(outcome.reportText, 'split-final');
    assert.deepEqual(permReplies.get(804), { outcome: { outcome: 'cancelled' } });
  }

  // 5. 对照组：未授权权限先于 end_turn 到达（同 chunk）-> 严守 fail-closed 保持 blocked/interaction_unavailable
  {
    const { outcome, permReplies } = await runCase({
      runId: 'run-k01-control-perm-before-end',
      sessionId: 's-k01-5',
      onPrompt: (promptId, out) => {
        out.write(
          [
            mkPerm(805, 's-k01-5', false),
            JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }),
          ].join('\n') + '\n',
        );
      },
    });
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'interaction_unavailable');
    assert.deepEqual(permReplies.get(805), { outcome: { outcome: 'cancelled' } });
  }
});

test('Wave 1.2 成对回归：回复 cancelled 后对端无终帧走受控阶段 1 退出 vs 挂死强杀落 unknown/<实际 residualRisk>（保留原始诊断与 interaction）', async () => {
  // 1. 受控阶段 1 退出：回复 cancelled 后对端无 session/prompt 终帧，但在 session/cancel 后干净退出 -> blocked/interaction_unavailable + protocolStop:true + 保留 result.interaction
  {
    const out = new PassThrough();
    let child!: MockAcpChild;
    let sawPermCancel = false;
    let sawSessionCancel = false;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: { outcome?: { outcome?: string } } };
          if (msg.method === 'initialize') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          } else if (msg.method === 'session/new') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-cancel-clean' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 901,
              method: 'session/request_permission',
              params: {
                sessionId: 's-cancel-clean',
                toolCall: { name: 'exec' },
                options: [{ optionId: 'a', kind: 'allow_once' }],
              },
            })}\n`);
          } else if (!msg.method && msg.id === 901 && msg.result?.outcome?.outcome === 'cancelled') {
            // 故意不返 session/prompt 终帧，等待阶段 1 session/cancel 后干净退出
            sawPermCancel = true;
          } else if (msg.method === 'session/cancel') {
            sawSessionCancel = true;
          } else if (msg.method === 'session/close') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            setImmediate(() => child.exitClean(0));
          }
        }
        cb();
      },
    });
    child = new MockAcpChild(stdin, out);
    const outcome = await startAcpLifecycle({
      runId: 'run-cancel-no-term-clean',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 1_000,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'go' }],
    }).wait();
    assert.equal(sawPermCancel, true);
    assert.equal(sawSessionCancel, true);
    assert.equal(outcome.stopEvidence?.protocolStop, true);
    assert.equal(outcome.stopEvidence?.forced, false);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'interaction_unavailable');
    const inter = outcome.result?.['interaction'] as { totalDenied: number; lastDiagnostic?: { reason: string; tool: string; offeredOptionKinds: string[] } };
    assert.equal(inter.totalDenied, 1);
    assert.deepEqual(inter.lastDiagnostic, {
      reason: 'missing_reject_once',
      tool: 'exec',
      offeredOptionKinds: ['allow_once'],
    });
  }

  // 2. 非受控退出（protocolStop===false）缺终帧 -> unknown/missing_terminal_frame 留锁
  {
    const out = new PassThrough();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: { outcome?: { outcome?: string } } };
          if (msg.method === 'initialize') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          } else if (msg.method === 'session/new') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-cancel-crash' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 902,
              method: 'session/request_permission',
              params: {
                sessionId: 's-cancel-crash',
                toolCall: { name: 'exec' },
                options: [{ optionId: 'a', kind: 'allow_once' }],
              },
            })}\n`);
          } else if (!msg.method && msg.id === 902 && msg.result?.outcome?.outcome === 'cancelled') {
            // 在 session/cancel 写入完成前提前退出 -> protocolStop: false
            setImmediate(() => child.exitClean(1));
          }
        }
        cb();
      },
    });
    child = new MockAcpChild(stdin, out);
    const outcome = await startAcpLifecycle({
      runId: 'run-cancel-no-term-crash',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 600,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'go' }],
    }).wait();
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'missing_terminal_frame');
    assert.equal(outcome.result?.['originalStatus'], 'blocked');
    assert.equal(outcome.result?.['originalReason'], 'interaction_unavailable');
  }

  // 3. 确定性 5 级 residualRisk 优先级对照（kill_timeout > process_still_alive > pipe_open_after_exit > kill_failed > descendants_unverified）
  const sampleInteraction = {
    consecutiveDenied: 1,
    totalDenied: 1,
    writeDenied: 0,
    lastDeniedTool: 'exec',
    lastDiagnostic: { reason: 'missing_reject_once', tool: 'exec', offeredOptionKinds: ['allow_once'] },
  };
  const cases = [
    { name: 'kill_timeout', killRes: { exitCode: null, timedOut: true }, autoExit: false, autoClose: false, expected: 'kill_timeout' },
    { name: 'process_still_alive', killRes: { exitCode: 0, timedOut: false }, autoExit: false, autoClose: false, expected: 'process_still_alive' },
    { name: 'pipe_open_after_exit', killRes: { exitCode: 0, timedOut: false }, autoExit: true, autoClose: false, expected: 'pipe_open_after_exit' },
    { name: 'kill_failed', killRes: { exitCode: 1, timedOut: false }, autoExit: true, autoClose: true, expected: 'kill_failed' },
    { name: 'descendants_unverified', killRes: { exitCode: 0, timedOut: false }, autoExit: true, autoClose: true, expected: 'descendants_unverified' },
  ] as const;
  for (const c of cases) {
    const child = new MockAcpChild(new Writable({ write(_ch, _e, cb) { cb(); } }), new PassThrough());
    child.pid = 4242;
    const pt = createProcessTreeController({
      child: child as unknown as ProcessLike,
      platform: 'win32',
      budgetMs: 80,
      sendProtocolCancel: async () => false,
      execTaskkill: async () => {
        if (c.autoExit) {
          child.exitCode = 1;
          child.emit('exit', 1, null);
        }
        if (c.autoClose) {
          child.emit('close', 1, null);
        }
        return c.killRes;
      },
    });
    const stopRes = await pt.stop('interaction_unavailable');
    const out = arbitrateAcpOutcome({
      promptWriteState: 'confirmed',
      firstStopCause: 'interaction_unavailable',
      endTurnReceived: false,
      promptStopReason: null,
      promptRpcResponded: false,
      promptError: null,
      deliveryUnconfirmed: false,
      blockedReason: 'interaction_unavailable',
      stopEvidence: stopRes.evidence,
      reportText: '',
      bindingPatch: {},
      resultExtras: { interaction: sampleInteraction },
    });
    assert.equal(out.status, 'unknown', c.name);
    assert.equal(out.reason, c.expected, c.name);
    assert.equal(out.result?.['originalStatus'], 'blocked', c.name);
    assert.equal(out.result?.['originalReason'], 'interaction_unavailable', c.name);
    assert.deepEqual(out.result?.['interaction'], sampleInteraction, c.name);
  }
});
