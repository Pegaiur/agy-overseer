// tests/unit/sidecar/wave3-activity-keepalive.test.ts — Wave 3 活动节流 15s 同类有效活动保活、零假心跳与末窗 liveness 合并单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DriverRunHandlePort, DriverStartContextPort, RunLiveness } from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, type DriverAdapter } from '@ovsr/drivers';
import {
  CaseEngine,
  DEFAULT_ACTIVITY_KEEPALIVE_MS,
  RunActivityTracker,
} from '@ovsr/sidecar';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('RunActivityTracker：同类有效活动经两处指纹短路触发保活落库，无新事件绝不产生假心跳', async () => {
  assert.equal(DEFAULT_ACTIVITY_KEEPALIVE_MS, 15_000);

  const flushes: Array<{
    readonly activityText?: string | null;
    readonly liveness?: RunLiveness;
    readonly at: number;
  }> = [];
  let fakeNow = 1_000;

  const tracker = new RunActivityTracker({
    instanceId: 'inst-ka',
    intervalMs: 10,
    keepaliveMs: 50,
    now: () => fakeNow,
    store: {
      recordRunActivity(input) {
        flushes.push({
          activityText: input.activityText,
          liveness: input.liveness,
          at: fakeNow,
        });
      },
    },
  });

  try {
    // 1. 首次同类流式事件：leading 立即落库
    tracker.record('run-ka', {
      text: 'streaming',
      liveness: {
        phase: 'streaming',
        lastFrameAt: '2026-12-28T00:00:01.000Z',
        lastProgressAt: '2026-12-28T00:00:01.000Z',
        lastKind: 'agent_message_chunk',
      },
    });
    assert.equal(flushes.length, 1);
    assert.equal(flushes[0]?.liveness?.lastFrameAt, '2026-12-28T00:00:01.000Z');

    // 2. 无新事件等待超过 3 * keepaliveMs -> 绝不启动合成心跳定时器
    fakeNow += 200;
    await delay(90);
    assert.equal(flushes.length, 1, '无新事件时绝不得产生合成心跳落库');

    // 3. 路径 A（record 入口同指纹短路修复）：超过 keepaliveMs 后再收到同类有效活动 -> 立即保活落库并刷新 liveness
    tracker.record('run-ka', {
      text: 'streaming',
      liveness: {
        phase: 'streaming',
        lastFrameAt: '2026-12-28T00:00:02.000Z',
        lastProgressAt: '2026-12-28T00:00:02.000Z',
        lastKind: 'agent_message_chunk',
      },
    });
    assert.equal(flushes.length, 2, '超过 keepaliveMs 的新同类有效活动应立即保活落库');
    assert.equal(flushes[1]?.liveness?.lastFrameAt, '2026-12-28T00:00:02.000Z');

    // 4. 路径 B（#scheduleTrailing 同指纹短路修复）：keepaliveMs 内收到新同类活动，挂起保活定时器并在到期后刷库一次
    fakeNow += 20;
    tracker.record('run-ka', {
      text: 'streaming',
      liveness: {
        phase: 'streaming',
        lastFrameAt: '2026-12-28T00:00:03.000Z',
        lastProgressAt: '2026-12-28T00:00:03.000Z',
        lastKind: 'agent_message_chunk',
      },
    });
    assert.equal(flushes.length, 2, '未满 keepaliveMs 时暂不立即落库');

    fakeNow += 40;
    await delay(70);
    assert.equal(flushes.length, 3, 'trailing 定时器到期且满足 keepaliveMs 应保活落库一次');
    assert.equal(flushes[2]?.liveness?.lastFrameAt, '2026-12-28T00:00:03.000Z');

    // 5. 保活冲刷后无新事件，再等待绝不产生额外假心跳
    fakeNow += 200;
    await delay(80);
    assert.equal(flushes.length, 3);
  } finally {
    tracker.disposeAll();
  }
});

test('RunActivityTracker：liveness 逐字段增量合并、语义变更抢占长保活定时器与 takeAndDispose 末窗回收', async () => {
  const flushes: Array<{ readonly activityText?: string | null; readonly liveness?: RunLiveness }> = [];
  let fakeNow = 5_000;

  const tracker = new RunActivityTracker({
    instanceId: 'inst-merge',
    intervalMs: 25,
    keepaliveMs: 5_000,
    now: () => fakeNow,
    store: {
      recordRunActivity(input) {
        flushes.push({ activityText: input.activityText, liveness: input.liveness });
      },
    },
  });

  try {
    tracker.record('run-m', {
      text: 'streaming',
      liveness: {
        phase: 'streaming',
        lastFrameAt: '2026-12-28T00:01:00.000Z',
        lastProgressAt: '2026-12-28T00:01:00.000Z',
        lastKind: 'agent_message_chunk',
      },
    });
    assert.equal(flushes.length, 1);

    // 同指纹事件挂起 5s 长保活定时器
    fakeNow += 5;
    tracker.record('run-m', {
      text: 'streaming',
      liveness: {
        lastFrameAt: '2026-12-28T00:01:05.000Z',
      },
    });
    assert.equal(flushes.length, 1);

    // 紧接着到来新语义状态（remoteState='active'）-> 取消 5s 长定时器，按 25ms 短节流窗口快速冲刷，且保留既有字段
    fakeNow += 5;
    tracker.record('run-m', {
      text: 'remote_active',
      liveness: {
        remoteState: 'active',
        lastProbeAt: '2026-12-28T00:01:10.000Z',
      },
    });
    fakeNow += 30;
    await delay(50);
    assert.equal(flushes.length, 2, '语义变化应抢占长保活定时器按 intervalMs 快速冲刷');
    assert.deepEqual(flushes[1]?.liveness, {
      phase: 'streaming',
      lastFrameAt: '2026-12-28T00:01:05.000Z',
      lastProgressAt: '2026-12-28T00:01:00.000Z',
      lastKind: 'agent_message_chunk',
      remoteState: 'active',
      lastProbeAt: '2026-12-28T00:01:10.000Z',
    });

    // 末窗未冲刷事件由 takeAndDispose 回收，之后迟到事件被阻断
    fakeNow += 5;
    tracker.record('run-m', {
      text: 'streaming',
      liveness: {
        lastFrameAt: '2026-12-28T00:01:15.000Z',
        lastProgressAt: '2026-12-28T00:01:15.000Z',
      },
    });
    const last = tracker.takeAndDispose('run-m');
    assert.equal(last?.liveness?.lastFrameAt, '2026-12-28T00:01:15.000Z');
    assert.equal(last?.liveness?.remoteState, 'active');

    tracker.record('run-m', {
      text: 'late_after_dispose',
      liveness: { lastFrameAt: '2026-12-28T00:09:59.000Z' },
    });
    await delay(50);
    assert.equal(flushes.length, 2, 'takeAndDispose 后严禁迟到写入');
  } finally {
    tracker.disposeAll();
  }
});

test('Store recordRunActivityTx 与 CaseEngine：白名单合并 liveness 且正式结算以驱动终态优先、末窗补齐缺失项', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w3-liveness-chain-'));
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);

  try {
    let finishRun!: () => void;
    const waitGate = new Promise<void>((resolve) => {
      finishRun = resolve;
    });

    const adapter: DriverAdapter = {
      id: 'agy-acp',
      label: 'Test Liveness ACP',
      transport: 'acp',
      implemented: true,
      capabilities: {
        role: 'acp',
        stop: 'process',
        inlinePeer: true,
        resumeSession: true,
        supportsImages: true,
        supportsWorktree: true,
        memoryIsolation: 'none',
        defaultMemoryScope: null,
      },
      async start(context: DriverStartContextPort): Promise<DriverRunHandlePort> {
        await context.hooks?.onBeforeSend?.();
        await context.hooks?.onStarted?.({ activityText: 'prompt_sent' });
        context.hooks?.onActivity?.('streaming', undefined, 'agent_message_chunk', {
          liveness: {
            phase: 'streaming',
            lastFrameAt: '2026-12-28T00:02:00.000Z',
            lastProgressAt: '2026-12-28T00:02:00.000Z',
            lastKind: 'agent_message_chunk',
            ...({ leakedBody: 'MUST_BE_STRIPPED' } as unknown as RunLiveness),
          },
        });
        // 紧随其后发出只含 remoteState 的末窗活动（在节流窗内暂存，由 takeAndDispose 回收）
        context.hooks?.onActivity?.('streaming', undefined, 'probe', {
          liveness: {
            remoteState: 'active',
            lastProbeAt: '2026-12-28T00:02:05.000Z',
          },
        });

        return {
          runId: context.runId,
          capabilities: { stop: 'process' },
          endTurnReceived: true,
          async stop() {
            return null;
          },
          async wait() {
            await waitGate;
            return {
              status: 'completed',
              reason: 'end_turn',
              reportText: 'done',
              endTurnReceived: true,
              result: {
                liveness: {
                  // 终态显式更新 lastFrameAt，但未传 remoteState / lastProbeAt（应由末窗补齐）
                  lastFrameAt: '2026-12-28T00:02:10.000Z',
                  lastKind: 'end_turn',
                },
              },
            };
          },
        };
      },
    };

    const drivers = new DriverRegistry().registerAdapter(adapter);
    const engine = new CaseEngine({
      instanceId: 'inst-w3-chain',
      store,
      drivers,
      signals,
      runsDir,
      activityThrottleMs: 1_000,
      activityKeepaliveMs: 15_000,
    });

    const started = engine.startSingleCase(
      {
        requestId: 'req-w3-liveness-1',
        instanceId: 'inst-w3-chain',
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
        title: 'liveness chain',
        brief: 'verify liveness chain',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: '{"brief":"verify liveness chain"}',
      },
      { cwd: dir, cwdRel: '.', ephemeralTriState: 'ephemeral' },
    );

    // 等待运行期首帧 liveness 落库
    for (let i = 0; i < 40; i += 1) {
      const liveStatus = store.queryRunStatusView(started.runId);
      if (liveStatus?.liveness?.lastFrameAt === '2026-12-28T00:02:00.000Z') break;
      await delay(15);
    }
    const midStatus = store.queryRunStatusView(started.runId);
    assert.equal(midStatus?.liveness?.phase, 'streaming');
    assert.equal(midStatus?.liveness?.lastFrameAt, '2026-12-28T00:02:00.000Z');
    assert.equal(JSON.stringify(midStatus?.liveness ?? {}).includes('MUST_BE_STRIPPED'), false);

    finishRun();
    for (let i = 0; i < 60; i += 1) {
      if (store.queryRunStatus(started.runId)?.status === 'completed') break;
      await delay(15);
    }

    const finalDetail = store.queryRunDetail(started.runId)!;
    assert.equal(finalDetail.status, 'completed');
    const finalLiveness = finalDetail.result?.['liveness'] as RunLiveness;
    assert.deepEqual(finalLiveness, {
      phase: 'streaming',
      lastFrameAt: '2026-12-28T00:02:10.000Z',
      lastProgressAt: '2026-12-28T00:02:00.000Z',
      lastKind: 'end_turn',
      remoteState: 'active',
      lastProbeAt: '2026-12-28T00:02:05.000Z',
    });

    await engine.disposeAll();
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
