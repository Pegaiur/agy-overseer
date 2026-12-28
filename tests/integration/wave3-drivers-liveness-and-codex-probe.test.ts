// tests/integration/wave3-drivers-liveness-and-codex-probe.test.ts — Wave 3 ACP 流式活性、三驱动对称熔断与 Codex 在线单飞探活/临时轮回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DriverStartContextPort, InteractionSummary, RunLiveness } from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  classifyCodexInteractionRequest,
  classifyCodexNotificationActivity,
  createCodexGptDriver,
  isAcpWriteToolCall,
  startAcpLifecycle,
} from '@ovsr/drivers';
import { CaseEngine } from '@ovsr/sidecar';
import { createInProcessChild } from '../support/in-process-child.ts';

type ChildFactory = Parameters<typeof startAcpLifecycle>[0]['spawnProcess'];

function makeCodexCtx(
  cwd: string,
  overrides: Partial<DriverStartContextPort> = {},
): DriverStartContextPort {
  return {
    runId: 'run-w3-codex',
    instanceId: 'inst-w3',
    caseId: 'case-w3-codex',
    segment: 1,
    memberId: 'm1',
    role: 'gpt',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    brief: 'wave 3 codex check',
    ephemeralTriState: 'persistent',
    ephemeral: false,
    cwd,
    threadTitle: 'w3-probe',
    ...overrides,
  };
}

test('ACP 非工具流式活性上报零泄漏，且纯文本/思考/用量不清零连续拒收、写类与命令拒收精准分类', async () => {
  // 1. 纯分类验证：写类 vs 普通命令审批
  assert.equal(isAcpWriteToolCall({ name: 'write_file', kind: 'edit' }), true);
  assert.equal(isAcpWriteToolCall({ name: 'delete_file', kind: 'delete' }), true);
  assert.equal(isAcpWriteToolCall({ name: 'run_command', kind: 'execute' }), false);
  assert.equal(isAcpWriteToolCall({ name: 'run_shell', kind: 'execute' }), false);

  // 2. 非工具流式帧（agent_message_chunk / agent_thought_chunk / 可信增长 usage_update）刷新 liveness 且零正文泄漏
  let tick = 1_700_000_000_000;
  let promptRpcId: unknown = null;
  const activities: Array<{ readonly text: string; readonly kind?: string; readonly liveness?: RunLiveness }> = [];
  const handle = startAcpLifecycle({
    runId: 'run-w3-acp-liveness',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    now: () => (tick += 1_000),
    maxPermissionDenials: 2,
    maxTotalPermissionDenials: 10,
    hooks: {
      onActivity(text, _msg, kind, meta) {
        activities.push({ text, kind, liveness: meta?.liveness });
      },
    },
    spawnProcess: () =>
      createInProcessChild((msg, api) => {
        const m = String(msg['method'] ?? '');
        const id = msg['id'];
        if (!m && id !== undefined) {
          if (id === 501) {
            // 拒收后推正文/思考/用量：均刷新 liveness 但严禁清零连续拒收计数
            api.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-w3', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'SECRET_THOUGHT_PAYLOAD' } } } });
            api.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-w3', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SECRET_BODY_PAYLOAD' } } } });
            api.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-w3', update: { sessionUpdate: 'usage_update', used: 1200, _meta: { antigravity: { turnUsage: { totalTokens: 1200 } } } } } });
            // 非增长 usage_update 不再刷进展
            api.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-w3', update: { sessionUpdate: 'usage_update', used: 1200, _meta: { antigravity: { turnUsage: { totalTokens: 1200 } } } } } });
            // 第 2 次普通命令拒收（writeDenied 仍为 1）
            api.send({ jsonrpc: '2.0', id: 502, method: 'session/request_permission', params: { sessionId: 's-w3', toolCall: { name: 'run_command', kind: 'execute' }, options: [{ optionId: 'deny', kind: 'reject_once' }] } });
          } else if (id === 502) {
            // 第 3 次拒收（超连续上限 2）-> 立即触发连续熔断，证明纯文本/思考/用量未清零连续计数！
            api.send({ jsonrpc: '2.0', id: 503, method: 'session/request_permission', params: { sessionId: 's-w3', toolCall: { name: 'edit_file', kind: 'edit' }, options: [{ optionId: 'deny', kind: 'reject_once' }] } });
          }
          return;
        }
        if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
        else if (m === 'session/new') api.send({ jsonrpc: '2.0', id, result: { sessionId: 's-w3' } });
        else if (m === 'session/prompt') {
          promptRpcId = id;
          api.send({ jsonrpc: '2.0', id: 501, method: 'session/request_permission', params: { sessionId: 's-w3', toolCall: { name: 'write_file', kind: 'edit' }, options: [{ optionId: 'deny', kind: 'reject_once' }] } });
        } else if (m === 'session/cancel') {
          if (promptRpcId !== null) {
            api.send({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'cancelled' } });
          }
          api.exitClean(0);
        } else if (m === 'session/close') {
          if (id !== undefined) api.send({ jsonrpc: '2.0', id, result: {} });
          api.exitClean(0);
        }
      }).proc as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'check' }],
  });

  const outcome = await handle.wait();
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'interaction_unavailable');
  assert.ok(String(outcome.message ?? '').includes('edit_file'), '熔断诊断必须保留清洗后安全工具名');

  const serializedActivities = JSON.stringify(activities);
  assert.equal(serializedActivities.includes('SECRET_THOUGHT_PAYLOAD'), false, '严禁将思考正文写入活性');
  assert.equal(serializedActivities.includes('SECRET_BODY_PAYLOAD'), false, '严禁将正文写入活性');
  assert.ok(activities.some((a) => a.kind === 'agent_thought_chunk' && a.liveness?.phase === 'thinking'));
  assert.ok(activities.some((a) => a.kind === 'agent_message_chunk' && a.liveness?.phase === 'streaming'));
  const usageActs = activities.filter((a) => a.kind === 'usage_update');
  assert.equal(usageActs.length, 1, '仅可信正增长 usage_update 应上报活性进展');

  const interaction = outcome.result?.['interaction'] as InteractionSummary;
  assert.equal(interaction.consecutiveDenied, 3);
  assert.equal(interaction.totalDenied, 3);
  assert.equal(interaction.writeDenied, 2, 'write_file + edit_file 计为写类，run_command 不误计写类');
  assert.equal(interaction.lastDeniedTool, 'edit_file');
  assert.equal(interaction.tripped, true);
  assert.ok((outcome.result?.['liveness'] as RunLiveness | undefined)?.lastProgressAt);
});

test('Codex 交互分类精准区分写类 vs 命令/输入，delta/无状态项不清零连续拒收且支持累计上限熔断', async () => {
  assert.deepEqual(classifyCodexInteractionRequest('item/fileChange/requestApproval'), {
    safeTool: 'item/fileChange/requestApproval',
    isWriteDenial: true,
  });
  assert.deepEqual(classifyCodexInteractionRequest('item/commandExecution/requestApproval'), {
    safeTool: 'item/commandExecution/requestApproval',
    isWriteDenial: false,
  });
  assert.deepEqual(classifyCodexInteractionRequest('item/tool/requestUserInput'), {
    safeTool: 'item/tool/requestUserInput',
    isWriteDenial: false,
  });

  // 通知分类：delta / agentMessage / 无状态 item/completed 仅算活性，绝不清零连续拒收
  assert.equal(classifyCodexNotificationActivity('item/agentMessage/delta', { delta: 'hi' }, null).resetsInteractionDenials, false);
  assert.equal(classifyCodexNotificationActivity('item/agentMessage/delta', { delta: 'hi' }, null).countsAsActivity, true);
  assert.equal(classifyCodexNotificationActivity('item/completed', { item: { id: 'x' } }, null).resetsInteractionDenials, false);
  assert.equal(
    classifyCodexNotificationActivity('item/completed', { item: { id: 'a1', type: 'agentMessage', status: 'completed', text: 'hi' } }, { id: 'a1', phase: null, text: 'hi' }).resetsInteractionDenials,
    false,
  );
  assert.equal(
    classifyCodexNotificationActivity('item/completed', { item: { id: 'c1', type: 'commandExecution', status: 'completed' } }, null).resetsInteractionDenials,
    true,
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w3-codex-cls-'));
  try {
    // 累计上限 3（连续上限 2）：[fileChange, commandExecution] -> 成功工具清零 -> [userInput] -> [delta 不清零] -> [fileChange 第 4 次触发累计熔断]
    const drv = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      maxConsecutiveInteractionDenials: 2,
      maxTotalInteractionDenials: 3,
      silenceWindowMs: 5_000,
      hardTimeoutMs: 5_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 't-cls', ephemeral: true } } });
          else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 't-cls', turns: [] } } });
          else if (m === 'turn/start') {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'u-cls' } } });
            setImmediate(() => {
              api.send({ jsonrpc: '2.0', id: 1, method: 'item/fileChange/requestApproval', params: { threadId: 't-cls', turnId: 'u-cls' } });
              api.send({ jsonrpc: '2.0', id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: 't-cls', turnId: 'u-cls' } });
              api.send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 't-cls', turnId: 'u-cls', item: { id: 'cmd-1', type: 'commandExecution', status: 'completed' } } });
              api.send({ jsonrpc: '2.0', id: 3, method: 'item/tool/requestUserInput', params: { threadId: 't-cls', turnId: 'u-cls' } });
              api.send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 't-cls', turnId: 'u-cls', delta: 'explaining' } });
              api.send({ jsonrpc: '2.0', id: 4, method: 'item/fileChange/requestApproval', params: { threadId: 't-cls', turnId: 'u-cls' } });
            });
          }
        }).proc,
    });
    const out = await (
      await drv.start(makeCodexCtx(dir, { ephemeral: true, ephemeralTriState: 'ephemeral' }))
    ).wait();
    assert.equal(out.status, 'unknown');
    assert.equal(out.reason, 'interaction_unavailable');
    assert.ok(String(out.result?.['diagnosticMessage'] ?? '').includes('item/fileChange/requestApproval'));
    assert.ok(String(out.result?.['diagnosticMessage'] ?? '').includes('累计'));
    const summary = out.result?.['interaction'] as InteractionSummary;
    assert.equal(summary.totalDenied, 4);
    assert.equal(summary.writeDenied, 2, '仅 2 次 fileChange 计入 writeDenied，命令与 userInput 不误计');
    assert.equal(summary.consecutiveDenied, 2);
    assert.equal(summary.lastDeniedTool, 'item/fileChange/requestApproval');
    assert.equal(summary.tripped, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex 持久轮：早探活不刷新 activityVersion/不耗 silenceExtensionsUsed、并发 requestReadback 严格单飞、延长耗尽前受硬截止约束最终必读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w3-codex-probe-'));
  try {
    // 1. 早探活观察到 active 不刷新静默窗；随后并发 requestReadback 严格单飞；静默窗延长耗尽前最终必读命中终态收敛
    const readParams: Array<Record<string, unknown>> = [];
    const probeActivities: Array<{ readonly text: string; readonly liveness?: RunLiveness }> = [];
    let postStartReadCount = 0;
    let firstProbeDeferred: (() => void) | null = null;
    let turnStarted = false;

    const drv = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      earlyProbeIntervalMs: 35,
      silenceWindowMs: 110,
      maxSilenceExtensions: 1,
      hardTimeoutMs: 4_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-p1', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            turnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-p1' } } });
          } else if (m === 'thread/read') {
            readParams.push((msg['params'] as Record<string, unknown>) ?? {});
            if (!turnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-p1', turns: [] } } });
              return;
            }
            postStartReadCount += 1;
            const callNo = postStartReadCount;
            if (callNo === 1) {
              // 早探活挂起 25ms，测试并发 requestReadback 严格单飞复用同一 Promise
              firstProbeDeferred = () => {
                api.send({
                  jsonrpc: '2.0',
                  id,
                  result: { thread: { id: 'thr-p1', status: { type: 'active' }, turns: [{ id: 'turn-p1', status: 'inProgress' }] } },
                });
              };
              setTimeout(() => firstProbeDeferred?.(), 25);
            } else if (callNo === 2) {
              // 静默窗第 1 次延长探活返回 active（消耗 silenceExtensionsUsed = 1）
              api.send({
                jsonrpc: '2.0',
                id,
                result: { thread: { id: 'thr-p1', status: { type: 'active' }, turns: [{ id: 'turn-p1', status: 'inProgress' }] } },
              });
            } else if (callNo === 3) {
              // 延长周期内早探活返回 active（绝不清空或消耗 silenceExtensionsUsed）
              api.send({
                jsonrpc: '2.0',
                id,
                result: { thread: { id: 'thr-p1', status: { type: 'active' }, turns: [{ id: 'turn-p1', status: 'inProgress' }] } },
              });
            } else {
              // 延长耗尽前最终必读命中终态 -> 立即收敛 completed！
              api.send({
                jsonrpc: '2.0',
                id,
                result: {
                  thread: {
                    id: 'thr-p1',
                    status: { type: 'idle' },
                    turns: [{ id: 'turn-p1', status: 'completed', outputText: 'final readback converged' }],
                  },
                },
              });
            }
          }
        }).proc,
    });

    const handle = await drv.start(
      makeCodexCtx(dir, {
        runId: 'run-codex-probe-sf',
        hooks: {
          onActivity(text, _m, _k, meta) {
            probeActivities.push({ text, liveness: meta?.liveness });
          },
        },
      }),
    );

    // 等待第 1 次早探活发出后并发触发两次 requestReadback，验证全程单飞不新增重复请求
    for (let i = 0; i < 40; i += 1) {
      if (postStartReadCount >= 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const readsAtStart = postStartReadCount;
    await Promise.all([handle.requestReadback?.(), handle.requestReadback?.()]);
    assert.equal(postStartReadCount, readsAtStart, '在途早探活期间并发 requestReadback 必须共享单飞 Promise');

    const outcome = await handle.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reportText, 'final readback converged');
    assert.ok(probeActivities.some((a) => a.liveness?.remoteState === 'active' && a.liveness?.lastProbeAt));
    const finalLiveness = outcome.result?.['liveness'] as RunLiveness;
    assert.equal(finalLiveness.silenceExtensionsUsed, 1, '早探活不得额外消耗或清空 silenceExtensionsUsed');
    assert.ok(readParams.slice(1).every((p) => p['includeTurns'] === true));

    // 2. 硬截止预算耗尽：延长耗尽前绝不突破 hardDeadlineAt，诚实落 unknown/turn_timeout
    let hardReadCount = 0;
    let hardTurnStarted = false;
    const drvHard = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      earlyProbeIntervalMs: 500,
      silenceWindowMs: 40,
      maxSilenceExtensions: 0,
      hardTimeoutMs: 70,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-hard', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            hardTurnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-hard' } } });
          } else if (m === 'thread/read') {
            if (!hardTurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-hard', turns: [] } } });
              return;
            }
            hardReadCount += 1;
            // 故意挂起不回包，验证超时严格受 remainingCodexRpcTimeoutMs(hardDeadlineAt) 封顶
          }
        }).proc,
    });
    const t0 = Date.now();
    const outHard = await (await drvHard.start(makeCodexCtx(dir, { runId: 'run-codex-hard' }))).wait();
    const elapsed = Date.now() - t0;
    assert.equal(outHard.status, 'unknown');
    assert.equal(outHard.reason, 'turn_timeout');
    assert.equal(hardReadCount, 1, '延长耗尽前应执行一次受硬截止约束的最终必读');
    assert.ok(elapsed < 1_000, `最终必读超时必须受 hardDeadlineAt 封顶，不应空等 rpcTimeoutMs（实际 ${elapsed}ms）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('overseer_stop 集成：对 external 句柄非阻塞触发 requestReadback() 唤醒收敛，保留 stop:external 契约', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w3-stop-rb-'));
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);

  try {
    let turnStarted = false;
    let readbackTriggered = false;
    const codexDriver = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      earlyProbeIntervalMs: 60_000,
      silenceWindowMs: 60_000,
      hardTimeoutMs: 60_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-stop', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            turnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-stop' } } });
          } else if (m === 'thread/read') {
            if (!turnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-stop', turns: [] } } });
              return;
            }
            readbackTriggered = true;
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                thread: {
                  id: 'thr-stop',
                  status: { type: 'idle' },
                  turns: [{ id: 'turn-stop', status: 'completed', outputText: 'woken by stop readback' }],
                },
              },
            });
          }
        }).proc,
    });

    const drivers = new DriverRegistry().registerAdapter(codexDriver);
    const engine = new CaseEngine({
      instanceId: 'inst-w3-stop',
      store,
      drivers,
      signals,
      runsDir,
      stopSettlementWaitMs: 1_500,
    });

    const started = engine.startSingleCase(
      {
        requestId: 'req-w3-stop-start',
        instanceId: 'inst-w3-stop',
        projectId: 'proj-w3',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: {
          cwd: dir,
          checkoutRoot: dir,
          checkoutKey: `dir:${dir}`,
          repoKey: `dir:${dir}`,
          cwdRel: '.',
          gitState: 'non_git',
        },
        title: 'stop readback',
        brief: 'check stop readback',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        ephemeral: false,
        canonicalIntent: '{"brief":"check stop readback"}',
      },
      { cwd: dir, cwdRel: '.', ephemeralTriState: 'persistent', ephemeral: false },
    );

    for (let i = 0; i < 60; i += 1) {
      if (store.queryRunStatus(started.runId)?.status === 'running') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const receipt = await engine.stop({
      requestId: 'req-w3-stop-cmd',
      runId: started.runId,
    });
    assert.equal(readbackTriggered, true, 'overseer_stop 必须非阻塞触发 external 句柄 requestReadback()');
    assert.deepEqual(receipt['stoppedRunIds'], [], 'external 句柄自然完成绝不得伪造本地停止成功');
    assert.deepEqual(receipt['unresolvedRunIds'], [], '已收敛为 completed 时不应滞留 unresolvedRunIds');
    assert.equal((receipt['runStates'] as Record<string, string>)[started.runId], 'completed');

    await engine.disposeAll();
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex 临时轮（选项 A）：仅同连接 includeTurns:false 探活，严禁发 includeTurns:true 且 idle+turns:[] 绝不伪造完成', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w3-codex-eph-'));
  try {
    const readRequests: Array<Record<string, unknown>> = [];
    let spawnCount = 0;
    let turnStarted = false;
    let postReads = 0;

    const drv = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 1_000,
      earlyProbeIntervalMs: 30,
      silenceWindowMs: 90,
      hardTimeoutMs: 2_000,
      spawnFn: () => {
        spawnCount += 1;
        return createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-eph', ephemeral: true } } });
          else if (m === 'turn/start') {
            turnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-eph' } } });
          } else if (m === 'thread/read') {
            const p = (msg['params'] as Record<string, unknown>) ?? {};
            readRequests.push(p);
            if (!turnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-eph', turns: [] } } });
              return;
            }
            postReads += 1;
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                thread: {
                  id: 'thr-eph',
                  status: { type: postReads === 1 ? 'active' : 'idle' },
                  turns: [],
                },
              },
            });
          }
        }).proc;
      },
    });

    const out = await (
      await drv.start(
        makeCodexCtx(dir, {
          runId: 'run-codex-eph-optA',
          ephemeral: true,
          ephemeralTriState: 'ephemeral',
        }),
      )
    ).wait();

    assert.equal(spawnCount, 1, '临时轮仅允许在主连接探活，绝不得开新连接');
    assert.ok(readRequests.length >= 2, '临时轮应允许同连接 includeTurns:false 活性探测');
    assert.equal(
      readRequests.some((p) => p['includeTurns'] === true),
      false,
      '严禁对临时轮发送 includeTurns:true',
    );
    assert.equal(out.status, 'unknown', 'idle + turns:[] 绝不可伪造 completed');
    assert.equal(out.reason, 'turn_timeout');
    const liveness = out.result?.['liveness'] as RunLiveness;
    assert.equal(liveness.remoteState, 'idle');
    assert.ok(liveness.lastProbeAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
