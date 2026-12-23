// tests/unit/adapters/agy-acp-usage.test.mjs — 纯 Wire 用量摘要单测（零文件 I/O、历史回放屏蔽、多步做差、缺失非致命省略）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { buildAgyWireUsageSummary, recordAgyUsageUpdate } from '../../../src/adapters/agy-acp-rpc.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';

function makeMinimalWorktrees(tmpDir) {
  return {
    async prepareDirect({ projectRoot }) {
      return { directRoot: projectRoot };
    },
    async freezeReport({ runId, runsDir, reportText }) {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      const reportPath = path.join(dir, 'report.md');
      fs.writeFileSync(reportPath, reportText || '', 'utf8');
      return { reportPath, reportBytes: Buffer.byteLength(reportText || '', 'utf8'), beforeEvidences: [] };
    },
    createIsolatedGeminiDir(runId) {
      const dir = path.join(tmpDir, `gemini-${runId}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    cleanupIsolatedGeminiDir() {},
  };
}

test('1. 纯函数聚合：多步 usage_update 做差计算 steps/firstStepCacheHitRate/cacheDropCount/maxContextTokens，缺数据时返回 null', () => {
  const emptyState = { promptResult: null, wireUsage: null };
  assert.equal(buildAgyWireUsageSummary(emptyState), null, '无 wire 数据时必须诚实返回 null，不得伪造 0');

  const state = { promptResult: null, wireUsage: null };
  // 开场仅含 used/size
  recordAgyUsageUpdate({ sessionUpdate: 'usage_update', used: 24109, size: 1048576 }, state);
  assert.equal(buildAgyWireUsageSummary(state), null);

  // Step 1（续轮首步高命中）
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    used: 25596,
    size: 1048576,
    _meta: {
      antigravity: {
        turnUsage: { inputTokens: 2404, cachedReadTokens: 23084, cachedWriteTokens: 0, outputTokens: 108, thoughtTokens: 55, totalTokens: 25596 },
      },
    },
  }, state);
  // Step 2（正常命中）
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    used: 25689,
    size: 1048576,
    _meta: {
      antigravity: {
        turnUsage: { inputTokens: 4606, cachedReadTokens: 46523, cachedWriteTokens: 0, outputTokens: 156, thoughtTokens: 89, totalTokens: 51285 },
      },
    },
  }, state);
  // Step 3（模拟步中掉缓存：dIn=10000, dCr=0）
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    used: 35689,
    size: 1048576,
    _meta: {
      antigravity: {
        turnUsage: { inputTokens: 14606, cachedReadTokens: 46523, cachedWriteTokens: 0, outputTokens: 256, thoughtTokens: 120, totalTokens: 61385 },
      },
    },
  }, state);

  // 无 promptResult 时诚实标 acp_wire_partial
  const partial = buildAgyWireUsageSummary(state);
  assert.equal(partial.source, 'acp_wire_partial');
  assert.equal(partial.steps, 3);
  assert.equal(partial.cacheDropCount, 1);
  assert.equal(partial.maxContextTokens, 35689);
  assert.equal(partial.firstStepCacheHitRate, Number((23084 / (2404 + 23084)).toFixed(4)));

  // 有 promptResult.usage 时优先消费 promptResult.usage 且标 acp_wire
  state.promptResult = {
    stopReason: 'end_turn',
    usage: { inputTokens: 14606, cachedReadTokens: 46523, cachedWriteTokens: 0, outputTokens: 256, thoughtTokens: 120, totalTokens: 61385 },
  };
  const full = buildAgyWireUsageSummary(state);
  assert.equal(full.source, 'acp_wire');
  assert.equal(full.inputTokens, 14606);
  assert.equal(full.cachedReadTokens, 46523);
  assert.equal(full.outputTokens, 256);
  assert.equal(full.thoughtTokens, 120);
  assert.equal(full.totalTokens, 61385);
  assert.equal(full.cacheHitRate, Number((46523 / (14606 + 46523)).toFixed(4)));
  assert.equal(Object.values(full).every((v) => typeof v === 'number' || v === 'acp_wire'), true, '仅含纯数值与 source 枚举');
});

test('2. 端到端 AGY ACP Wire 采集：屏蔽 session/resume 历史回放 usage_update，仅汇总本轮真实 usage 到 result.usageSummary', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-usage-');
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  const sessDir = path.join(tmpDir, 'gemini-case-c1-m1');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(sessDir, { recursive: true });

  const adapter = createAgyAcp({
    worktrees: makeMinimalWorktrees(tmpDir),
    resolveExe: async () => 'agy.exe',
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/resume') {
        // 在 session/prompt 之前注入历史回放 usage_update（必须被 promptAcceptingUpdates===false 屏蔽）
        io.sendToAdapter({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-u-1',
            update: {
              sessionUpdate: 'usage_update',
              used: 999999,
              _meta: { antigravity: { turnUsage: { inputTokens: 888888, cachedReadTokens: 0, outputTokens: 7777 } } },
            },
          },
        });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-u-1', configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        io.sendToAdapter({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-u-1',
            update: {
              sessionUpdate: 'usage_update',
              used: 24342,
              size: 1048576,
              _meta: { antigravity: { turnUsage: { inputTokens: 2337, cachedReadTokens: 22005, cachedWriteTokens: 0, outputTokens: 62, thoughtTokens: 49, totalTokens: 24404 } } },
            },
          },
        });
        io.sendToAdapter({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'acp-u-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续轮回复正文' } } },
        });
        io.sendToAdapter({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 2337, cachedReadTokens: 22005, cachedWriteTokens: 0, outputTokens: 62, thoughtTokens: 49, totalTokens: 24404 },
          },
        });
      } else if (msg.method === 'session/close') {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }),
  });

  const out = await adapter.start({
    runId: 'run-usage-1',
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'worker', isolation: 'direct', prompt: 'x' },
    sessionDir: sessDir,
    keepSessionDir: true,
    resumeSessionId: 'acp-u-1',
  }, createAcpRecorder().ctx).done;

  assert.equal(out.status, 'completed');
  assert.deepEqual(out.result.usageSummary, {
    source: 'acp_wire',
    steps: 1,
    inputTokens: 2337,
    cachedReadTokens: 22005,
    cachedWriteTokens: 0,
    outputTokens: 62,
    thoughtTokens: 49,
    totalTokens: 24404,
    maxContextTokens: 24342,
    cacheHitRate: 0.904,
    firstStepCacheHitRate: 0.904,
    cacheDropCount: 0,
  });
});

test('3. P1-4 回归：部分 Wire 字段缺失绝不伪造 0，也不覆盖 usage_update 已核实字段或破坏后续做差', () => {
  // 3a. 仅提供 totalTokens 时，不得伪造 inputTokens/cachedReadTokens/outputTokens=0 或 cacheHitRate
  const onlyTotalState = {
    promptResult: { stopReason: 'end_turn', usage: { totalTokens: 100 } },
    wireUsage: null,
  };
  assert.deepEqual(buildAgyWireUsageSummary(onlyTotalState), {
    source: 'acp_wire',
    totalTokens: 100,
  });

  // 3b. usage_update 已提供 cachedReadTokens=90，终帧 promptResult.usage 省略缓存字段时按字段合并，严禁退化为 0 与首步命中率矛盾
  const partialFinalState = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    used: 94,
    _meta: { antigravity: { turnUsage: { inputTokens: 4, cachedReadTokens: 90, outputTokens: 6 } } },
  }, partialFinalState);
  partialFinalState.promptResult = {
    stopReason: 'end_turn',
    usage: { inputTokens: 4, outputTokens: 6, totalTokens: 100 },
  };
  const merged = buildAgyWireUsageSummary(partialFinalState);
  assert.equal(merged.source, 'acp_wire');
  assert.equal(merged.inputTokens, 4);
  assert.equal(merged.cachedReadTokens, 90);
  assert.equal(merged.outputTokens, 6);
  assert.equal(merged.totalTokens, 100);
  assert.equal(merged.cacheHitRate, 0.9574);
  assert.equal(merged.firstStepCacheHitRate, 0.9574);
  assert.equal(merged.cacheDropCount, 0);

  // 3c. 中间累计帧缺 cachedReadTokens，后续完整帧 cachedReadTokens 上升（90 -> 180）时无法确定分布，须诚实省略 cacheDropCount（不臆测 0 或 1）
  const partialMidState = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 4, cachedReadTokens: 90, outputTokens: 6 } } },
  }, partialMidState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 14, outputTokens: 12 } } },
  }, partialMidState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 20, cachedReadTokens: 180, outputTokens: 20 } } },
  }, partialMidState);
  const midSummary = buildAgyWireUsageSummary(partialMidState);
  assert.equal(midSummary.steps, 3);
  assert.equal(midSummary.cachedReadTokens, 180);
  assert.equal(midSummary.firstStepCacheHitRate, 0.9574);
  assert.equal(Object.hasOwn(midSummary, 'cacheDropCount'), false, '跨缺失帧且缓存累计上升时无法确定掉缓存次数，必须省略');

  // 3c-2. 中间帧缺 cachedReadTokens，终帧确认 cachedReadTokens 始终持平为 90 -> 严格补计 cacheDropCount = 1；若无终帧确认则省略
  const gapTwoStep = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 4, cachedReadTokens: 90, outputTokens: 6 } } },
  }, gapTwoStep);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 14, outputTokens: 12 } } },
  }, gapTwoStep);
  assert.equal(Object.hasOwn(buildAgyWireUsageSummary(gapTwoStep), 'cacheDropCount'), false, '无终帧确认时不得臆测 cacheDropCount=0');
  gapTwoStep.promptResult = {
    stopReason: 'end_turn',
    usage: { inputTokens: 14, cachedReadTokens: 90, outputTokens: 12 },
  };
  assert.equal(buildAgyWireUsageSummary(gapTwoStep).cacheDropCount, 1, '终帧确认缓存累计持平 90，严格证明 Step 2 掉缓存 1 次');

  // 3c-3. 三步中第 2 步缺 cachedReadTokens、第 3 步仍持平 90 -> 单调性证明第 2、3 步均掉缓存（cacheDropCount = 2）
  const gapThreeStep = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 4, cachedReadTokens: 90, outputTokens: 6 } } },
  }, gapThreeStep);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 14, outputTokens: 12 } } },
  }, gapThreeStep);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 20, cachedReadTokens: 90, outputTokens: 20 } } },
  }, gapThreeStep);
  assert.equal(buildAgyWireUsageSummary(gapThreeStep).cacheDropCount, 2, '累计缓存始终 90 且后续两步新增输入，严格补计 cacheDropCount = 2');

  // 3c-4. 中间帧缺缓存且 dIn === 0，后续帧新增输入且缓存上升（(4,90,6)->(4,缺,12)->(20,180,20)）无法区分 0 或 1 次掉缓存，必须省略
  const gapZeroInState = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 4, cachedReadTokens: 90, outputTokens: 6 } } },
  }, gapZeroInState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 4, outputTokens: 12 } } },
  }, gapZeroInState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 20, cachedReadTokens: 180, outputTokens: 20 } } },
  }, gapZeroInState);
  assert.equal(Object.hasOwn(buildAgyWireUsageSummary(gapZeroInState), 'cacheDropCount'), false, '缺缓存帧即使 dIn===0 也会导致下一步缓存增量不可判定，必须省略');

  // 3c-5. 无新增用量的补齐帧（(4,90,6)->(14,缺,12)->(14,90,12)）确认缓存持平 -> 独立于 hasPositiveStep 严格补计 cacheDropCount = 1
  const backfillConfirmState = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 4, cachedReadTokens: 90, outputTokens: 6 } } },
  }, backfillConfirmState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 14, outputTokens: 12 } } },
  }, backfillConfirmState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 14, cachedReadTokens: 90, outputTokens: 12 } } },
  }, backfillConfirmState);
  const backfillSummary = buildAgyWireUsageSummary(backfillConfirmState);
  assert.equal(backfillSummary.steps, 2, '纯补齐帧不应多计 steps');
  assert.equal(backfillSummary.cacheDropCount, 1, '纯补齐帧确认缓存持平 90，严格补计 cacheDropCount = 1');

  // 3d. 全程缺失 cachedReadTokens 时不输出 cacheHitRate / firstStepCacheHitRate / cacheDropCount
  const noCacheState = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 50, outputTokens: 10 } } },
  }, noCacheState);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 120, outputTokens: 25 } } },
  }, noCacheState);
  const noCacheSummary = buildAgyWireUsageSummary(noCacheState);
  assert.deepEqual(noCacheSummary, {
    source: 'acp_wire_partial',
    steps: 2,
    inputTokens: 120,
    outputTokens: 25,
  });
});

test('4. TD-P2-2 回归：存在未观测尾步时不误报 cacheDropCount: 0，已观测正数 drop 与无尾步 0 均保持真实', () => {
  // 4a. 终帧累计 token 高于最后一次 usage_update（!noUnobservedTailStep）且无已观测 drop -> 省略 cacheDropCount
  const tailZeroDrop = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20, totalTokens: 1020 } } },
  }, tailZeroDrop);
  tailZeroDrop.promptResult = {
    stopReason: 'end_turn',
    usage: { inputTokens: 150, cachedReadTokens: 900, outputTokens: 40, totalTokens: 1090 },
  };
  const tailZeroSummary = buildAgyWireUsageSummary(tailZeroDrop);
  assert.equal(tailZeroSummary.source, 'acp_wire');
  assert.equal(tailZeroSummary.inputTokens, 150);
  assert.equal(tailZeroSummary.totalTokens, 1090);
  assert.equal(
    Object.hasOwn(tailZeroSummary, 'cacheDropCount'),
    false,
    '存在未观测尾步且此前无掉缓存时不得误报 cacheDropCount: 0',
  );

  // 4b. 存在未观测尾步且此前已观测到正数掉缓存（1 次）-> 保留真实正数计数
  const tailPosDrop = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20, totalTokens: 1020 } } },
  }, tailPosDrop);
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 200, cachedReadTokens: 900, outputTokens: 30, totalTokens: 1130 } } },
  }, tailPosDrop);
  tailPosDrop.promptResult = {
    stopReason: 'end_turn',
    usage: { inputTokens: 260, cachedReadTokens: 900, outputTokens: 50, totalTokens: 1210 },
  };
  assert.equal(buildAgyWireUsageSummary(tailPosDrop).cacheDropCount, 1, '已观测到正数掉缓存时须保留真实计数');

  // 4c. 终帧与末次 usage_update 完全一致（noUnobservedTailStep）且无掉缓存 -> 仍准确报告 cacheDropCount: 0
  const exactZeroDrop = { promptResult: null, wireUsage: null };
  recordAgyUsageUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20, totalTokens: 1020 } } },
  }, exactZeroDrop);
  exactZeroDrop.promptResult = {
    stopReason: 'end_turn',
    usage: { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20, totalTokens: 1020 },
  };
  assert.equal(buildAgyWireUsageSummary(exactZeroDrop).cacheDropCount, 0, '无未观测尾步时须准确报 cacheDropCount: 0');
});
