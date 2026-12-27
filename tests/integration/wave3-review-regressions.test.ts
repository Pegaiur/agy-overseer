// tests/integration/wave3-review-regressions.test.ts — Wave 3 盲审 B1-B5 与负向竞态独立回归套件

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DriverStartContextPort } from '@ovsr/protocol';
import {
  classifyCodexNotificationActivity,
  createCodexGptDriver,
  evaluateAcpPermissionRequest,
  isAcpWriteToolCall,
  type AcpPermissionDenialTracker,
} from '@ovsr/drivers';
import { createInProcessChild } from '../support/in-process-child.ts';

function makeCodexCtx(
  cwd: string,
  overrides: Partial<DriverStartContextPort> = {},
): DriverStartContextPort {
  return {
    runId: 'run-w3-rev',
    instanceId: 'inst-w3-rev',
    caseId: 'case-w3-rev',
    segment: 1,
    memberId: 'm1',
    role: 'gpt',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    brief: 'wave 3 review regression check',
    ephemeralTriState: 'persistent',
    ephemeral: false,
    cwd,
    threadTitle: 'w3-rev',
    ...overrides,
  };
}

test('Wave 3 盲审 B1-B5 与负向竞态回归：工具成功误差白名单、ACP 标题零污染、硬截止采纳守卫、空终稿复用单飞与确权前停止锁存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w3-b1b5-'));
  try {
    // B1：官方成功 mcpToolCall(error: null) 必须允许复位连续拒收；未知自定义类型与真实错误严禁复位
    assert.equal(
      classifyCodexNotificationActivity(
        'item/completed',
        { item: { id: 'mcp-1', type: 'mcpToolCall', status: 'completed', error: null } },
        null,
      ).resetsInteractionDenials,
      true,
      'mcpToolCall(status=completed, error=null) 应视为成功工具执行并复位连续拒收',
    );
    assert.equal(
      classifyCodexNotificationActivity(
        'item/completed',
        { item: { id: 'mcp-err', type: 'mcpToolCall', status: 'completed', error: { message: 'boom' } } },
        null,
      ).resetsInteractionDenials,
      false,
      '含真实 error 对象的完成项不得复位',
    );
    assert.equal(
      classifyCodexNotificationActivity(
        'item/completed',
        { item: { id: 'meta-1', type: 'customMetadata', status: 'completed' } },
        null,
      ).resetsInteractionDenials,
      false,
      '未命中可执行工具白名单的未知 type 完成项不得复位',
    );

    // B2：ACP kind=execute 带 apply_patch 自由文本标题不污染 writeDenied，且缺结构化名称绝不回退 title 泄漏参数
    assert.equal(
      isAcpWriteToolCall({ kind: 'execute', title: 'rg apply_patch README.md --token=SECRET_XYZ' }),
      false,
      '自由文本 title 中的 apply_patch 严禁污染 writeDenied',
    );
    assert.equal(
      isAcpWriteToolCall({ kind: 'read', name: 'apply_patch', title: 'read apply_patch' }),
      false,
      '明确只读 kind 优先，不得误判写类',
    );
    const acpTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
    const acpDec = evaluateAcpPermissionRequest({
      params: {
        sessionId: 's-b2',
        toolCall: { kind: 'execute', title: 'curl https://example.com/?api_key=TOP_SECRET' },
        options: [{ optionId: 'r1', kind: 'reject_once' }],
      },
      sessionId: 's-b2',
      promptWriteState: 'confirmed',
      firstStopCause: null,
      tracker: acpTracker,
    });
    assert.equal(acpDec.action, 'reject_once');
    assert.equal(acpTracker.writeDenied, 0);
    assert.equal(acpTracker.lastDeniedTool, 'execute');
    assert.equal(acpTracker.warnings.join(',').includes('TOP_SECRET'), false);

    // B3 + 非阻塞 #1：无早探活独立验证最终必读收敛，且时钟跨越 hardDeadlineAt 后回包严禁采纳 completed
    let finalReads = 0;
    let finalTurnStarted = false;
    const drvFinal = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 1_000,
      earlyProbeIntervalMs: 0,
      silenceWindowMs: 40,
      maxSilenceExtensions: 1,
      hardTimeoutMs: 3_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-f', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            finalTurnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-f' } } });
          } else if (m === 'thread/read') {
            if (!finalTurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-f', turns: [] } } });
              return;
            }
            finalReads += 1;
            if (finalReads === 1) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-f', status: { type: 'active' }, turns: [{ id: 'turn-f', status: 'inProgress' }] } } });
            } else {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-f', status: { type: 'idle' }, turns: [{ id: 'turn-f', status: 'completed', outputText: 'exact final readback' }] } } });
            }
          }
        }).proc,
    });
    const finalOut = await (await drvFinal.start(makeCodexCtx(dir, { runId: 'run-b3-exact-final' }))).wait();
    assert.equal(finalReads, 2, '无早探活时第 1 次为静默延长、第 2 次必为延长耗尽前最终必读');
    assert.equal(finalOut.status, 'completed');
    assert.equal(finalOut.reportText, 'exact final readback');

    let fakeClock = 10_000;
    let b3TurnStarted = false;
    const drvClock = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      now: () => fakeClock,
      rpcTimeoutMs: 5_000,
      earlyProbeIntervalMs: 0,
      silenceWindowMs: 20,
      maxSilenceExtensions: 0,
      hardTimeoutMs: 100,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b3', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            b3TurnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-b3' } } });
            setTimeout(() => { fakeClock += 30; }, 10);
          } else if (m === 'thread/read') {
            if (!b3TurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b3', turns: [] } } });
              return;
            }
            // 回包瞬间时钟已跨越 hardDeadlineAt（10_100）：绝不可采纳 completed
            setTimeout(() => {
              fakeClock += 200;
              api.send({
                jsonrpc: '2.0',
                id,
                result: { thread: { id: 'thr-b3', status: { type: 'idle' }, turns: [{ id: 'turn-b3', status: 'completed', outputText: 'late after deadline' }] } },
              });
            }, 15);
          }
        }).proc,
    });
    const b3Out = await (await drvClock.start(makeCodexCtx(dir, { runId: 'run-b3-past-deadline' }))).wait();
    assert.equal(b3Out.status, 'unknown', '跨越硬截止后到达的在线回读不得采纳为 completed');
    assert.equal(b3Out.reason, 'turn_timeout');

    // B3 细粒度边界：回包首检仍在 99ms（<100ms 硬截止），提取后进入采纳前时钟跨至 100ms，仍严禁采纳 completed
    let edgeNowCallsAfterProbe = 0;
    let edgeClock = 10_000;
    let edgeProbeResponded = false;
    let edgeTurnStarted = false;
    const drvClockEdge = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      now: () => {
        if (edgeProbeResponded) {
          edgeNowCallsAfterProbe += 1;
          // 第 1 次为回包后检查（99ms），第 2 次为提取后采纳前检查（100ms 触达硬截止）
          return edgeNowCallsAfterProbe === 1 ? 10_099 : 10_100;
        }
        return edgeClock;
      },
      rpcTimeoutMs: 5_000,
      earlyProbeIntervalMs: 0,
      silenceWindowMs: 20,
      maxSilenceExtensions: 0,
      hardTimeoutMs: 100,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b3e', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            edgeTurnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-b3e' } } });
            setTimeout(() => { edgeClock = 10_030; }, 10);
          } else if (m === 'thread/read') {
            if (!edgeTurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b3e', turns: [] } } });
              return;
            }
            setTimeout(() => {
              edgeProbeResponded = true;
              api.send({
                jsonrpc: '2.0',
                id,
                result: { thread: { id: 'thr-b3e', status: { type: 'idle' }, turns: [{ id: 'turn-b3e', status: 'completed', outputText: 'crossed during extract' }] } },
              });
            }, 15);
          }
        }).proc,
    });
    const b3EdgeOut = await (await drvClockEdge.start(makeCodexCtx(dir, { runId: 'run-b3-extract-edge' }))).wait();
    assert.equal(b3EdgeOut.status, 'unknown', '提取与采纳之间跨越硬截止同样严禁采纳 completed');
    assert.equal(b3EdgeOut.reason, 'turn_timeout');

    // B4：在途单飞探活期间真实空 turn/completed 抢先到达，空终稿补读必须复用该单飞结果而非重发第二次 thread/read
    let b4PostReads = 0;
    let b4TurnStarted = false;
    const drvB4 = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      earlyProbeIntervalMs: 25,
      silenceWindowMs: 500,
      hardTimeoutMs: 4_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b4', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            b4TurnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-b4' } } });
          } else if (m === 'thread/read') {
            if (!b4TurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b4', turns: [] } } });
              return;
            }
            b4PostReads += 1;
            if (b4PostReads === 1) {
              api.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-b4', turnId: 'turn-b4', turn: { id: 'turn-b4', status: 'completed', items: [] } } });
              setTimeout(() => {
                api.send({
                  jsonrpc: '2.0',
                  id,
                  result: { thread: { id: 'thr-b4', status: { type: 'idle' }, turns: [{ id: 'turn-b4', status: 'completed', outputText: 'reused single-flight text' }] } },
                });
              }, 30);
            } else {
              api.send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'duplicate read should not happen' } });
            }
          }
        }).proc,
    });
    const b4Out = await (await drvB4.start(makeCodexCtx(dir, { runId: 'run-b4-singleflight-fallback' }))).wait();
    assert.equal(b4PostReads, 1, '空终稿补读必须复用在途单飞探活结果，绝不重发第二个 thread/read');
    assert.equal(b4Out.status, 'completed');
    assert.equal(b4Out.reportText, 'reused single-flight text');

    // B5：turn/start 已发但尚未返回 turnId 期间触发 requestReadback() 必须锁存，待确权后自动单飞补发收敛
    let b5PostReads = 0;
    let b5TurnStarted = false;
    let b5SendTurnStartResp: (() => void) | null = null;
    const drvB5 = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      earlyProbeIntervalMs: 60_000,
      silenceWindowMs: 60_000,
      hardTimeoutMs: 4_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b5', ephemeral: false } } });
          else if (m === 'thread/name/set') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'turn/start') {
            b5TurnStarted = true;
            b5SendTurnStartResp = () => {
              api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-b5' } } });
            };
          } else if (m === 'thread/read') {
            if (!b5TurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b5', turns: [] } } });
              return;
            }
            b5PostReads += 1;
            api.send({
              jsonrpc: '2.0',
              id,
              result: { thread: { id: 'thr-b5', status: { type: 'idle' }, turns: [{ id: 'turn-b5', status: 'completed', outputText: 'latched readback ok' }] } },
            });
          }
        }).proc,
    });
    const b5Handle = await drvB5.start(makeCodexCtx(dir, { runId: 'run-b5-latch-readback' }));
    for (let i = 0; i < 50 && !b5SendTurnStartResp; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(b5SendTurnStartResp, '应已进入 turn/start 待确权窗口');
    await b5Handle.requestReadback?.();
    assert.equal(b5PostReads, 0);
    b5SendTurnStartResp!();
    const b5Out = await b5Handle.wait();
    assert.equal(b5PostReads, 1, '确权后应自动补发锁存的单飞按需核实');
    assert.equal(b5Out.status, 'completed');
    assert.equal(b5Out.reportText, 'latched readback ok');

    // 负向回归（非阻塞 #2）：临时轮在探活期间断线严禁开新连接重读，诚实落 unknown/connection_lost
    let ephDiscSpawns = 0;
    let ephDiscTurnStarted = false;
    const drvEphDisc = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 1_000,
      earlyProbeIntervalMs: 25,
      silenceWindowMs: 500,
      hardTimeoutMs: 2_000,
      spawnFn: () => {
        ephDiscSpawns += 1;
        return createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'thread/start') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-ed', ephemeral: true } } });
          else if (m === 'turn/start') {
            ephDiscTurnStarted = true;
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-ed' } } });
          } else if (m === 'thread/read') {
            if (!ephDiscTurnStarted) {
              api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-ed', turns: [] } } });
              return;
            }
            setTimeout(() => api.exitClean(1), 10);
          }
        }).proc;
      },
    });
    const ephDiscOut = await (
      await drvEphDisc.start(makeCodexCtx(dir, { runId: 'run-eph-probe-disconnect', ephemeral: true, ephemeralTriState: 'ephemeral' }))
    ).wait();
    assert.equal(ephDiscSpawns, 1);
    assert.equal(ephDiscOut.status, 'unknown');
    assert.equal(ephDiscOut.reason, 'connection_lost');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
