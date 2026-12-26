// tests/integration/wave2-3-drivers-hardening.test.ts — Wave 2 + Wave 3A 驱动侧与会话复用端到端集成回归

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { DriverStartContextPort } from '@ovsr/protocol';
import {
  READONLY_TASK_BOUNDARY_HEADER,
  createAgyAcpDriver,
  createCodexGptDriver,
  createHermesAcpDriver,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { fingerprintsEqual, planMemberSessionReuse } from '@ovsr/sidecar';

interface InProcessChildApi {
  readonly proc: ChildProcess;
  readonly send: (msg: Record<string, unknown>) => void;
  readonly exitClean: (code?: number) => void;
}

function createInProcessChild(
  onMessage: (msg: Record<string, unknown>, api: InProcessChildApi) => void,
): InProcessChildApi {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const ee = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number | undefined;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: () => boolean;
  };
  ee.stdin = stdin;
  ee.stdout = stdout;
  ee.stderr = stderr;
  ee.pid = undefined;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.killed = false;

  let closed = false;
  const exitClean = (code = 0) => {
    if (closed) return;
    closed = true;
    ee.exitCode = code;
    stdout.end();
    stderr.end();
    queueMicrotask(() => {
      ee.emit('exit', code, null);
      ee.emit('close', code, null);
    });
  };
  ee.kill = () => {
    ee.killed = true;
    exitClean(0);
    return true;
  };

  const api: InProcessChildApi = {
    proc: ee as unknown as ChildProcess,
    send(msg) {
      if (!closed) stdout.write(`${JSON.stringify(msg)}\n`);
    },
    exitClean,
  };

  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) {
        onMessage(JSON.parse(line) as Record<string, unknown>, api);
      }
      nl = buf.indexOf('\n');
    }
  });
  stdin.on('end', () => exitClean(0));
  return api;
}

function makeBaseContext(
  adapter: 'agy-acp' | 'hermes-acp' | 'codex-gpt',
  cwd: string,
  overrides: Partial<DriverStartContextPort> = {},
): DriverStartContextPort {
  return {
    runId: `run-${adapter}-w23`,
    instanceId: 'inst-w23',
    caseId: `case-${adapter}-w23`,
    segment: 1,
    memberId: 'm1',
    role: adapter === 'codex-gpt' ? 'gpt' : adapter === 'hermes-acp' ? 'hermes' : 'worker',
    adapter,
    purpose: 'review',
    access: 'read',
    brief: '执行只读审查',
    ephemeralTriState: 'unspecified',
    cwd,
    ...overrides,
  };
}

test('agy-acp 集成：缺基线补录 originalStatus、送达后崩退落 unknown/missing_terminal_frame、空响应保持 failed 与只读边界注入', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w23-agy-'));
  const baseTempDir = path.join(dir, 'wt-base');
  try {
    // 1. 隔离 worktree 缺 baseline.commitRef 降级点补录 originalStatus:'completed' + originalReason:'end_turn'，同时核验只读边界注入
    let capturedPromptText = '';
    const dMissingBase = createAgyAcpDriver({
      baseTempDir,
      executable: '/mock/agy',
      resolveExe: () => '/mock/agy',
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') {
            api.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'agy-s-1',
                configOptions: [{ id: 'model', currentValue: 'gemini-pro', options: [{ value: 'gemini-pro' }] }],
              },
            });
          } else if (method === 'session/prompt') {
            const blocks = ((msg['params'] as Record<string, unknown>)?.['prompt'] ?? []) as Array<{ text?: string }>;
            capturedPromptText = blocks[0]?.text ?? '';
            api.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 'agy-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } },
            });
            api.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          } else if (method === 'session/close') {
            api.send({ jsonrpc: '2.0', id, result: {} });
            api.exitClean(0);
          }
        }).proc,
    });

    const outMissingBase = await (
      await dMissingBase.start(
        makeBaseContext('agy-acp', dir, {
          runId: 'run-agy-missing-base',
          worktree: {
            attached: true,
            kind: 'worktree',
            worktreePath: dir,
            worktreeCwd: dir,
            checkoutRoot: dir,
            checkoutKey: `git:${dir}`,
            repoKey: 'repo-1',
            cwdRel: '.',
            scope: [],
            dirtyScopedFiles: [],
            baseline: { commitRef: '' },
          },
        }),
      )
    ).wait();
    assert.ok(capturedPromptText.includes(READONLY_TASK_BOUNDARY_HEADER), 'access=read 必须注入只读边界说明');
    assert.equal(outMissingBase.status, 'unknown');
    assert.equal(outMissingBase.reason, 'missing_baseline_commit');
    assert.equal(outMissingBase.result?.['originalStatus'], 'completed');
    assert.equal(outMissingBase.result?.['originalReason'], 'end_turn');

    // 2. P0-2：已送达 session/prompt 后进程无响应崩退 -> unknown/missing_terminal_frame 留锁
    const dCrash = createAgyAcpDriver({
      baseTempDir,
      executable: '/mock/agy',
      resolveExe: () => '/mock/agy',
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') {
            api.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'agy-s-crash',
                configOptions: [{ id: 'model', currentValue: 'gemini-pro', options: [{ value: 'gemini-pro' }] }],
              },
            });
          } else if (method === 'session/prompt') {
            setTimeout(() => api.exitClean(1), 15);
          }
        }).proc,
    });
    const outCrash = await (
      await dCrash.start(makeBaseContext('agy-acp', dir, { runId: 'run-agy-crash' }))
    ).wait();
    assert.equal(outCrash.status, 'unknown');
    assert.equal(outCrash.reason, 'missing_terminal_frame');
    assert.equal(outCrash.result?.['originalStatus'], 'failed');
    assert.equal(outCrash.result?.['originalReason'], 'prompt_failed');

    // 3. P0-2 对照：服务端返回空对象 {} -> 保持既有 failed/missing_stop_reason
    const dEmpty = createAgyAcpDriver({
      baseTempDir,
      executable: '/mock/agy',
      resolveExe: () => '/mock/agy',
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') {
            api.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'agy-s-empty',
                configOptions: [{ id: 'model', currentValue: 'gemini-pro', options: [{ value: 'gemini-pro' }] }],
              },
            });
          } else if (method === 'session/prompt') {
            api.send({ jsonrpc: '2.0', id, result: {} });
          } else if (method === 'session/close') {
            api.send({ jsonrpc: '2.0', id, result: {} });
            api.exitClean(0);
          }
        }).proc,
    });
    const outEmpty = await (
      await dEmpty.start(makeBaseContext('agy-acp', dir, { runId: 'run-agy-empty' }))
    ).wait();
    assert.equal(outEmpty.status, 'failed');
    assert.equal(outEmpty.reason, 'missing_stop_reason');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hermes-acp 集成：只读任务显式非 ask mode 阻断（含缺省 access 下 consult）且零 prompt 发送', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w23-hermes-'));
  try {
    const seenMethods: string[] = [];
    const driver = createHermesAcpDriver({
      executable: '/mock/hermes',
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          seenMethods.push(method);
          const id = msg['id'];
          if (method === 'initialize') {
            api.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'h-s-1',
                configOptions: [
                  { id: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
                ],
              },
            });
          } else if (method === 'session/close') {
            api.send({ jsonrpc: '2.0', id, result: {} });
            api.exitClean(0);
          }
        }).proc,
    });

    // 1. 显式 access:'read' + mode:'workspace_session' -> blocked/readonly_policy_downgrade_failed + preStartBlocked:true
    const outReadBypass = await (
      await driver.start(
        makeBaseContext('hermes-acp', dir, {
          runId: 'run-h-ro-bypass',
          access: 'read',
          purpose: 'review',
          mode: 'workspace_session',
        }),
      )
    ).wait();
    assert.equal(outReadBypass.status, 'blocked');
    assert.equal(outReadBypass.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outReadBypass.preStartBlocked, true);
    assert.equal(seenMethods.includes('session/prompt'), false);

    // 2. 缺省 access + purpose:'consult' 归入只读，同样拦截 mode:'auto'
    seenMethods.length = 0;
    const outConsultBypass = await (
      await driver.start(
        makeBaseContext('hermes-acp', dir, {
          runId: 'run-h-consult-bypass',
          access: undefined as unknown as 'read',
          purpose: 'consult',
          mode: 'auto',
        }),
      )
    ).wait();
    assert.equal(outConsultBypass.status, 'blocked');
    assert.equal(outConsultBypass.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outConsultBypass.preStartBlocked, true);
    assert.equal(seenMethods.includes('session/prompt'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt 集成：错 threadId 回 -32602、连续拒收熔断已确权无终帧落 unknown 留锁、进展重置与有终帧按终帧结算', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w23-codex-'));
  try {
    // 1. 错 threadId 回 -32602（不计入熔断）+ 当前 thread/turn 连续 3 次交互拒收无终帧 -> unknown 留锁并带原始诊断
    const clientReplies: Array<{ id?: number; error?: { code?: number } }> = [];
    const drvBreak = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      maxConsecutiveInteractionDenials: 3,
      silenceWindowMs: 5_000,
      hardTimeoutMs: 5_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (!method && id !== undefined) {
            clientReplies.push(msg as { id?: number; error?: { code?: number } });
            return;
          }
          if (method === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-brk', ephemeral: true } } });
          else if (method === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-brk', turns: [] } } });
          else if (method === 'turn/start') {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-brk-1' } } });
            // 先发 1 个错误 threadId 与 1 个错误 turnId 的交互请求，再发 3 个当前轮交互请求且不发 turn/completed
            setImmediate(() => {
              api.send({
                jsonrpc: '2.0',
                id: 601,
                method: 'item/commandExecution/requestApproval',
                params: { threadId: 'thr-other', turnId: 'turn-brk-1' },
              });
              api.send({
                jsonrpc: '2.0',
                id: 602,
                method: 'item/commandExecution/requestApproval',
                params: { threadId: 'thr-brk', turnId: 'turn-other' },
              });
              for (const reqId of [603, 604, 605]) {
                api.send({
                  jsonrpc: '2.0',
                  id: reqId,
                  method: 'item/commandExecution/requestApproval',
                  params: { threadId: 'thr-brk', turnId: 'turn-brk-1' },
                });
              }
            });
          }
        }).proc,
    });

    const outBreak = await (
      await drvBreak.start(
        makeBaseContext('codex-gpt', dir, {
          runId: 'run-codex-breaker',
          ephemeral: true,
          ephemeralTriState: 'ephemeral',
        }),
      )
    ).wait();
    assert.equal(outBreak.status, 'unknown', '已投递无终帧必须严守 unknown 留锁');
    assert.equal(outBreak.preStartBlocked, undefined, '已投递熔断严禁退预算');
    assert.equal(outBreak.result?.['originalStatus'], 'blocked');
    assert.equal(outBreak.result?.['originalReason'], 'interaction_unavailable');
    assert.ok(typeof outBreak.result?.['diagnosticMessage'] === 'string' && outBreak.result['diagnosticMessage'].length > 0);
    assert.ok(((outBreak.result?.['warnings'] as string[]) ?? []).includes('interaction_denial_limit_exceeded'));
    const wrongThreadResp = clientReplies.find((r) => r.id === 601);
    assert.equal(wrongThreadResp?.error?.code, -32602, 'threadId 不一致必须回复 -32602');

    // 2. 进展重置计数 + 正常完成：2 次拒收 -> item/agentMessage/delta 重置 -> 再 2 次拒收（仍 < 3）-> turn/completed 正常完成
    const drvReset = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      maxConsecutiveInteractionDenials: 3,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-rst', ephemeral: true } } });
          else if (method === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-rst', turns: [] } } });
          else if (method === 'turn/start') {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-rst-1' } } });
            setImmediate(() => {
              api.send({ jsonrpc: '2.0', id: 701, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-rst', turnId: 'turn-rst-1' } });
              api.send({ jsonrpc: '2.0', id: 702, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-rst', turnId: 'turn-rst-1' } });
              api.send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr-rst', turnId: 'turn-rst-1', delta: 'progress' } });
              api.send({ jsonrpc: '2.0', id: 703, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-rst', turnId: 'turn-rst-1' } });
              api.send({ jsonrpc: '2.0', id: 704, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-rst', turnId: 'turn-rst-1' } });
              api.send({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: { threadId: 'thr-rst', turnId: 'turn-rst-1', item: { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'reset ok' } },
              });
              api.send({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { threadId: 'thr-rst', turnId: 'turn-rst-1', turn: { id: 'turn-rst-1', status: 'completed' } },
              });
            });
          }
        }).proc,
    });
    const outReset = await (
      await drvReset.start(
        makeBaseContext('codex-gpt', dir, { runId: 'run-codex-reset', ephemeral: true, ephemeralTriState: 'ephemeral' }),
      )
    ).wait();
    assert.equal(outReset.status, 'completed');
    assert.equal(outReset.reportText, 'reset ok');

    // 3. 达到阈值但同轮已收真实 turn/completed 终帧 -> 按真实终帧结算 completed
    const drvTermWin = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      maxConsecutiveInteractionDenials: 2,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-win', ephemeral: true } } });
          else if (method === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-win', turns: [] } } });
          else if (method === 'turn/start') {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-win-1' } } });
            setImmediate(() => {
              api.send({ jsonrpc: '2.0', id: 801, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-win', turnId: 'turn-win-1' } });
              api.send({ jsonrpc: '2.0', id: 802, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-win', turnId: 'turn-win-1' } });
              api.send({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: { threadId: 'thr-win', turnId: 'turn-win-1', item: { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'terminal wins' } },
              });
              api.send({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { threadId: 'thr-win', turnId: 'turn-win-1', turn: { id: 'turn-win-1', status: 'completed' } },
              });
            });
          }
        }).proc,
    });
    const outTermWin = await (
      await drvTermWin.start(
        makeBaseContext('codex-gpt', dir, { runId: 'run-codex-termwin', ephemeral: true, ephemeralTriState: 'ephemeral' }),
      )
    ).wait();
    assert.equal(outTermWin.status, 'completed');
    assert.equal(outTermWin.reportText, 'terminal wins');

    // 4. 盲审回归（P1-1）：item/started 与拒收态 item/completed(declined) 交织绝不得清零连续拒收计数或续期静默窗
    const drvDeclinedLoop = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      maxConsecutiveInteractionDenials: 3,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-decl', ephemeral: true } } });
          else if (method === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-decl', turns: [] } } });
          else if (method === 'turn/start') {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-decl-1' } } });
            setImmediate(() => {
              for (const idx of [1, 2, 3]) {
                api.send({
                  jsonrpc: '2.0',
                  method: 'item/started',
                  params: { threadId: 'thr-decl', turnId: 'turn-decl-1', item: { id: `cmd-${idx}`, type: 'commandExecution', status: 'inProgress' } },
                });
                api.send({
                  jsonrpc: '2.0',
                  id: 900 + idx,
                  method: 'item/commandExecution/requestApproval',
                  params: { threadId: 'thr-decl', turnId: 'turn-decl-1' },
                });
                api.send({
                  jsonrpc: '2.0',
                  method: 'item/completed',
                  params: { threadId: 'thr-decl', turnId: 'turn-decl-1', item: { id: `cmd-${idx}`, type: 'commandExecution', status: 'declined' } },
                });
              }
            });
          }
        }).proc,
    });
    const outDeclinedLoop = await (
      await drvDeclinedLoop.start(
        makeBaseContext('codex-gpt', dir, { runId: 'run-codex-declined-loop', ephemeral: true, ephemeralTriState: 'ephemeral' }),
      )
    ).wait();
    assert.equal(outDeclinedLoop.status, 'unknown');
    assert.equal(outDeclinedLoop.reason, 'interaction_unavailable');
    assert.equal(outDeclinedLoop.result?.['originalReason'], 'interaction_unavailable');

    // 5. 盲审回归（P2-2a）：同帧 chunk 内先于 turn/start 响应确认到达的交互审批请求必须按序缓冲并在确认 turnId 后补计触发熔断
    const drvBufferedDenials = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      maxConsecutiveInteractionDenials: 3,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-buf', ephemeral: true } } });
          else if (method === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-buf', turns: [] } } });
          else if (method === 'turn/start') {
            // 先于 turn/start 响应在同一同步批次发出 3 次审批请求，再回 turn/start 响应
            for (const reqId of [951, 952, 953]) {
              api.send({
                jsonrpc: '2.0',
                id: reqId,
                method: 'item/commandExecution/requestApproval',
                params: { threadId: 'thr-buf', turnId: 'turn-buf-1' },
              });
            }
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-buf-1' } } });
          }
        }).proc,
    });
    const outBuffered = await (
      await drvBufferedDenials.start(
        makeBaseContext('codex-gpt', dir, { runId: 'run-codex-buffered-denials', ephemeral: true, ephemeralTriState: 'ephemeral' }),
      )
    ).wait();
    assert.equal(outBuffered.status, 'unknown');
    assert.equal(outBuffered.reason, 'interaction_unavailable');

    // 6. 盲审回归（P2-2b）：静默探活 thread/read 挂起期间触发交互拒收熔断，必须立刻唤醒并返回 interaction_unavailable 而非 turn_timeout
    let probeReadCount = 0;
    const drvProbeWake = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 5_000,
      silenceWindowMs: 40,
      maxSilenceExtensions: 1,
      hardTimeoutMs: 5_000,
      maxConsecutiveInteractionDenials: 2,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (method === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-prb', ephemeral: false } } });
          else if (method === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/read') {
            probeReadCount += 1;
            if (probeReadCount === 1) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-prb', turns: [] } } });
            } else {
              // 静默探活故意不回包，模拟挂起期间连续到达交互请求触发熔断
              setTimeout(() => {
                api.send({ jsonrpc: '2.0', id: 981, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-prb', turnId: 'turn-prb-1' } });
                api.send({ jsonrpc: '2.0', id: 982, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-prb', turnId: 'turn-prb-1' } });
              }, 15);
            }
          } else if (method === 'turn/start') {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-prb-1' } } });
          }
        }).proc,
    });
    const probeStartAt = Date.now();
    const outProbeWake = await (
      await drvProbeWake.start(
        makeBaseContext('codex-gpt', dir, {
          runId: 'run-codex-probe-wake',
          ephemeral: false,
          ephemeralTriState: 'persistent',
          threadTitle: 'probe-wake',
        }),
      )
    ).wait();
    const probeElapsedMs = Date.now() - probeStartAt;
    assert.equal(outProbeWake.status, 'unknown');
    assert.equal(outProbeWake.reason, 'interaction_unavailable');
    assert.equal(outProbeWake.result?.['originalReason'], 'interaction_unavailable');
    assert.ok(probeElapsedMs < 2_500, `熔断应立刻唤醒挂起探活，不应空等 rpcTimeoutMs（实际 ${probeElapsedMs}ms）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-reuse 集成：Codex 历史非 auto 指纹忽略 mode 差异正常续聊，agy-acp 保留原 mode 校验语义', async () => {
  // 1. fingerprintsEqual 纯断言
  const codexA = {
    adapter: 'codex-gpt',
    model: 'gpt-5',
    thoughtLevel: 'high',
    mode: 'plan',
    access: 'read' as const,
    cwdFolded: '/repo',
  };
  const codexB = { ...codexA, mode: 'auto' };
  assert.equal(fingerprintsEqual(codexA, codexB), true, '双方均为 codex-gpt 时应忽略 mode 差异');

  const agyA = { ...codexA, adapter: 'agy-acp' };
  const agyB = { ...codexB, adapter: 'agy-acp' };
  assert.equal(fingerprintsEqual(agyA, agyB), false, 'agy-acp 必须保留原有 mode 差异判定');

  // 2. 结合真实 Store 验证 planMemberSessionReuse 兼容历史 Codex 非 auto 指纹
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w23-reuse-'));
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const started = store.startMultiMemberCase({
      requestId: 'req-w23-codex-fp',
      caseId: 'case-w23-codex-fp',
      instanceId: 'sc-w23',
      frozenCwd: repoDir,
      projectId: 'proj-w23',
      projectRoot: repoDir,
      workspace: {
        cwd: repoDir,
        checkoutRoot: repoDir,
        checkoutKey: `dir:${repoDir}`,
        repoKey: `dir:${repoDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      workspaceKind: 'direct',
      planInput: {
        template: 'consult',
        title: 'codex fp compat',
        brief: 'check compat',
        maxRuns: 4,
        independentReview: false,
        ephemeral: false,
        members: [{ id: 'm1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt', model: 'gpt-5', thoughtLevel: 'high', mode: 'plan' }],
      },
      runIdsByMember: { m1: 'run-legacy-mode' },
      executionSnapshotsByMember: { m1: { model: 'gpt-5', thoughtLevel: 'high', mode: 'plan' } },
    });
    store.markStarted({
      runId: 'run-legacy-mode',
      instanceId: 'sc-w23',
      activityText: 'turn_started',
      turnId: 'turn-legacy-1',
      binding: {
        threadId: 'thr-legacy-1',
        turnId: 'turn-legacy-1',
        ephemeral: false,
      },
    });
    store.commitRunSettlementAndAdvance({
      runId: 'run-legacy-mode',
      instanceId: 'sc-w23',
      status: 'completed',
      reason: 'completed',
      result: { summary: 'done' },
      bindingPatch: { threadId: 'thr-legacy-1', turnId: 'turn-legacy-1', ephemeral: false },
    });

    const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 100 })!;
    const plan = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: detail,
      runId: 'run-next-auto',
      memberId: 'm1',
      adapter: 'codex-gpt',
      access: 'read',
      purpose: 'consult',
      model: 'gpt-5',
      thoughtLevel: 'high',
      mode: 'auto',
      cwd: repoDir,
      runInput: { turnContext: { stage: 'consult' } },
    });
    assert.equal(plan.mode, 'resume', 'Codex 历史非 auto 指纹应命中 resume 而非 fingerprint_changed');
    assert.equal(plan.contextMode, 'delta');
    assert.equal(plan.threadId, 'thr-legacy-1');
    assert.equal(plan.resumedFromRunId, 'run-legacy-mode');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
