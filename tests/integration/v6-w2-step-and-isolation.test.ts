// tests/integration/v6-w2-step-and-isolation.test.ts — V6 Wave 2 动态调席/槽位/停机/盲审隔离/ask_human/清票/写后直评 E2E 测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import {
  DriverRegistry,
  FakeRunController,
  computePersistentGeminiDir,
  createFakeDriver,
  verifyPersistentDirOwnership,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  WorkersConfigLoader,
} from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

interface StepBehavior {
  readonly status?: 'completed' | 'failed';
  readonly reportText?: string;
  readonly acpSessionId?: string;
  readonly reason?: string;
  readonly hold?: (ctrl: FakeRunController, ctx: DriverStartContextPort) => void;
}

async function createV6TestHarness(prefix: string, onAgyStart?: (ctx: DriverStartContextPort) => StepBehavior) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  const dbPath = path.join(dir, 'overseer.sqlite');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(signalsDir, { recursive: true });

  const agyContexts: DriverStartContextPort[] = [];
  const agyDerivedDirs: string[] = [];
  const agyQueue: Array<(ctx: DriverStartContextPort) => StepBehavior> = [];

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: {
        stop: 'process',
        inlinePeer: true,
        resumeSession: true,
        supportsImages: true,
        supportsWorktree: true,
      },
      onStart: async (ctrl, ctx) => {
        agyContexts.push(ctx);
        const dirCheck = verifyPersistentDirOwnership({
          baseTempDir: worktreesDir,
          caseId: ctx.caseId,
          workerInstanceId: ctx.workerInstanceId,
          memberSlot: ctx.memberSlot,
          keepSessionDir: ctx.keepSessionDir,
          sessionKey: ctx.sessionKey,
          explicitSessionDir: ctx.sessionDir,
          platform: process.platform,
        });
        assert.equal(
          dirCheck.ok,
          true,
          `AGY 目录归属核验失败（member=${ctx.memberId}）：${dirCheck.ok ? '' : dirCheck.message}`,
        );
        agyDerivedDirs.push(dirCheck.geminiDir);
        if (ctx.keepSessionDir === false) {
          assert.equal(
            ctx.memberSlot,
            undefined,
            `临时隔离回合（keepSessionDir=false）必须清除 memberSlot（member=${ctx.memberId}）`,
          );
          assert.equal(
            dirCheck.geminiDir,
            '',
            `临时隔离回合不得推导出持久目录（derived=${dirCheck.geminiDir}）`,
          );
        }
        if (ctx.sessionDir) {
          fs.mkdirSync(ctx.sessionDir, { recursive: true });
          fs.writeFileSync(path.join(ctx.sessionDir, 'state.txt'), ctx.runId, 'utf8');
        }
        const fn = agyQueue.shift();
        const res: StepBehavior = fn
          ? fn(ctx)
          : onAgyStart
            ? onAgyStart(ctx)
            : { status: 'completed', reportText: `OK_${ctx.memberId}` };
        const sid = res.acpSessionId ?? ctx.resumeSessionId ?? `acp-${ctx.memberId}-${ctx.runId}`;
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: sid,
          geminiDir: ctx.sessionDir ?? '',
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        if (res.hold) {
          res.hold(ctrl, ctx);
          return;
        }
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reason: res.reason,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
          bindingPatch: binding,
        });
      },
    }),
  );

  const store = await openStore(dbPath);
  const signals = createSignalsStore(signalsDir);
  const engine = new CaseEngine({
    instanceId: 'inst-v6-w2-iso',
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreesDir,
  });
  engine.setPeerServerEndpoint({
    port: 41998,
    mcpEntryPath: 'fake-peer-mcp.mjs',
    profile: 'next',
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
    runsDir,
  });

  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, repoDir, worktreesDir, runsDir, store, engine, service, agyContexts, agyDerivedDirs, agyQueue, cleanup };
}

test('W2-I1：动态调席后 rosterRevision 失效自动重投递最新白名单（含新加席 m3）', async () => {
  const env = await createV6TestHarness('ovsr-v6-w2-roster-rev-');
  try {
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: 'm1 首轮发言。\n```ovsr-action\n{"action":"ask_human","question":"需要加第 3 席吗？"}\n```',
        acpSessionId: 'acp-m1',
      }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-rr-roster-open',
        projectPath: env.repoDir,
        policy: 'round_robin',
        blind: false,
        brief: '动态调席白名单刷新验证',
        maxRuns: 8,
        members: [
          { id: 'm1', role: 'peer', profile: 'agy-expert' },
          { id: 'm2', role: 'peer', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const m1First = env.agyContexts[0]!;
    assert.ok(m1First.rawPrompt?.includes('[m2]'), '首轮白名单应包含 m2');
    assert.equal(m1First.pendingDeliveryMeta?.deliveredPeerGuide, true);

    // 调席新增 m3（rosterRevision 1 -> 2），同时回复 m1 的 ask_human 触发 m1 delta 续聊
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '收到新席 m3，本轮完成。\n```ovsr-action\n{"action":"complete"}\n```',
        acpSessionId: 'acp-m1',
      }),
      () => ({
        status: 'completed',
        reportText: 'm2 同意。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 'm3 同意。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
    );
    const rev = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-rr-add-m3',
        caseId: room.caseId,
        expectedRevision: rev,
        addMembers: [{ id: 'm3', role: 'peer', profile: 'agy-expert' }],
        message: '已加入新成员 m3，请继续。',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const m1Second = env.agyContexts[1]!;
    assert.equal(m1Second.memberId, 'm1');
    assert.equal(m1Second.resumeSessionId, 'acp-m1', 'm1 应沿原会话 delta 续聊');
    assert.ok(
      m1Second.rawPrompt?.includes('m3') && m1Second.rawPrompt?.includes('[m2, m3]'),
      '调席递增 rosterRevision 后，旧 deliveredPeerGuide 必须失效并重投包含 m3 的最新白名单',
    );
  } finally {
    await env.cleanup();
  }
});

test('W2-I2：8 席删 1 补第 9 槽 AGY 目录不可变槽位稳定与闭房全清理（含第 9 槽）', async () => {
  const env = await createV6TestHarness('ovsr-v6-w2-slot9-', (ctx) => ({
    status: 'completed',
    reportText: `完成_${ctx.memberId}`,
    acpSessionId: `acp-${ctx.memberId}`,
  }));
  try {
    const initialMembers = Array.from({ length: 8 }, (_, idx) => ({
      id: `m${idx + 1}`,
      role: 'advisor',
      profile: 'agy-expert',
    }));
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-slot8-open',
        projectPath: env.repoDir,
        blind: false,
        brief: '8 席测试',
        maxRuns: 20,
        members: initialMembers,
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // 验证 1..8 物理目录均已生成
    for (let slot = 1; slot <= 8; slot += 1) {
      assert.equal(fs.existsSync(computePersistentGeminiDir(env.worktreesDir, room.caseId, slot)), true);
    }

    // 删 m2，补 m9（分配 slotIndex = 9），并向 m3 + m9 发起一轮推进
    const rev = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-slot9-step',
        caseId: room.caseId,
        expectedRevision: rev,
        removeMembers: ['m2'],
        addMembers: [{ id: 'm9', role: 'advisor', profile: 'agy-expert' }],
        next: 'continue',
        targetMembers: ['m3', 'm9'],
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const m3SecondCtx = [...env.agyContexts].reverse().find((c) => c.memberId === 'm3')!;
    const m9Ctx = [...env.agyContexts].reverse().find((c) => c.memberId === 'm9')!;
    assert.equal(m3SecondCtx.memberSlot, 3, '删 m2 后 m3 的不可变 slotIndex 必须保持 3，绝不下标偏移');
    assert.equal(m3SecondCtx.resumeSessionId, 'acp-m3', 'm3 保持 slotIndex=3 应无缝续接原会话');
    assert.equal(m9Ctx.memberSlot, 9, '新增 m9 必须分配第 9 槽');
    const slot9Dir = computePersistentGeminiDir(env.worktreesDir, room.caseId, 9);
    assert.equal(fs.existsSync(slot9Dir), true, '第 9 槽物理目录应真实创建');

    // 闭房后验证 1..9（含第 9 槽）全部清理
    const revBeforeClose = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-slot9-close',
        caseId: room.caseId,
        expectedRevision: revBeforeClose,
      },
    });
    for (let slot = 1; slot <= 9; slot += 1) {
      assert.equal(
        fs.existsSync(computePersistentGeminiDir(env.worktreesDir, room.caseId, slot)),
        false,
        `闭房后槽位 m${slot} 目录必须已彻底清理`,
      );
    }
  } finally {
    await env.cleanup();
  }
});

test('W2-I3：stop(workerId) 精准停借入持久 Worker 绝不波及同房兄弟 + 动态调席后 step({ blind:true }) 拒收借入持久席', async () => {
  const heldByMember = new Map<string, FakeRunController>();
  const env = await createV6TestHarness('ovsr-v6-w2-stop-worker-');
  try {
    // 创建持久 Worker
    env.agyQueue.push(() => ({ status: 'completed', reportText: '持久 Worker 就绪。' }));
    const worker = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w-stop-1',
        projectPath: env.repoDir,
        profile: 'agy-expert',
        keep: true,
        brief: '预热持久探索席',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(worker.runId)?.status === 'completed');

    // 启动非盲 consult 房间：m1(inline) 与 m2(borrowed worker) 并发在途运行并均挂起等待
    env.agyQueue.push(
      () => ({
        hold: (ctrl, ctx) => {
          heldByMember.set(ctx.memberId, ctrl);
        },
      }),
      () => ({
        hold: (ctrl, ctx) => {
          heldByMember.set(ctx.memberId, ctrl);
        },
      }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-open-stop-iso',
        projectPath: env.repoDir,
        blind: false,
        brief: '并发运行测试 stop(workerId) 隔离',
        maxRuns: 8,
        members: [
          { id: 'm1', role: 'advisor', profile: 'agy-expert' },
          { id: 'm2', role: 'advisor', workerId: worker.workerId },
        ],
      },
    })) as { caseId: string; runIds: string[] };

    await waitUntil(() => heldByMember.has('m1') && heldByMember.has('m2'));

    // 从 Store 按 memberId 独立取预期 Run ID（禁止用 stopRes.targetRunIds 自己证明自己）
    const roomBeforeStop = env.store.queryCaseDetailAllPosts(room.caseId, { viewer: 'internal_gather' })!;
    const expectedM1RunId = roomBeforeStop.runs.find((r) => r.memberId === 'm1')?.runId;
    const expectedM2RunId = roomBeforeStop.runs.find((r) => r.memberId === 'm2')?.runId;
    assert.ok(expectedM1RunId && expectedM2RunId && expectedM1RunId !== expectedM2RunId);

    // 仅调用 stop({ workerId })
    const stopRes = (await env.service.handleCall({
      op: 'stop',
      input: {
        requestId: 'req-stop-worker-only',
        workerId: worker.workerId,
        reason: 'stop_borrowed_only',
      },
    })) as { workerId: string; stoppedRunIds: string[]; targetRunIds: string[] };

    assert.equal(stopRes.workerId, worker.workerId);
    assert.deepEqual(stopRes.targetRunIds, [expectedM2RunId], 'stop(workerId) 必须仅命中 m2 借入 Run');
    assert.equal(env.store.queryRunStatus(expectedM2RunId)?.status, 'cancelled', '目标借入 Worker Run 必须已被精准停止');
    assert.equal(env.store.queryRunStatus(expectedM1RunId)?.status, 'running', '同房兄弟 m1 必须完全不受影响继续运行');

    // 放行同房兄弟 m1 正常完成并闭房归还 worker
    heldByMember.get('m1')!.settle({
      status: 'completed',
      reportText: 'm1 独立完成。',
      endTurnReceived: true,
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    const closeRev = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-close-stop-iso',
        caseId: room.caseId,
        expectedRevision: closeRev,
      },
    });

    // 先以纯内联席 open，再真实执行 step({ addMembers: [{ borrowWorkerId }] }) 动态调席借入持久 Worker，随后触发 step({ blind: true }) 必须拒收
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: 'inline1 ok' }),
      () => ({ status: 'completed', reportText: 'inline2 ok' }),
    );
    const pureInlineRoom = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-open-pure-inline-for-borrow',
        projectPath: env.repoDir,
        blind: false,
        brief: '纯内联起房后动态借入持久席再尝试盲审',
        maxRuns: 8,
        members: [
          { id: 'in1', role: 'advisor', profile: 'agy-expert' },
          { id: 'in2', role: 'advisor', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(pureInlineRoom.caseId)?.state === 'waiting');

    const revBeforeBorrow = env.store.queryCaseStatus(pureInlineRoom.caseId)!.revision;
    const addedBorrowed = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-step-dyn-borrow-worker',
        caseId: pureInlineRoom.caseId,
        expectedRevision: revBeforeBorrow,
        addMembers: [{ id: 'dyn_adv', role: 'advisor', borrowWorkerId: worker.workerId }],
      },
    })) as { executed: boolean; revision: number; rosterRevision: number };
    assert.equal(addedBorrowed.executed, false);
    assert.equal(addedBorrowed.rosterRevision, 2);

    await assert.rejects(
      () =>
        env.service.handleCall({
          op: 'case',
          input: {
            action: 'step',
            requestId: 'req-step-blind-borrowed-deny',
            caseId: pureInlineRoom.caseId,
            expectedRevision: addedBorrowed.revision,
            blind: true,
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'persistent_worker_blind_unsupported',
    );
  } finally {
    await env.cleanup();
  }
});

test('W2-I4：盲审隔离与放弃 Q1 永不解封 + round_robin control(step) 带 message 清票', async () => {
  const env = await createV6TestHarness('ovsr-v6-w2-blind-and-vote-');
  try {
    // Part A：blind consult 缺卷后不 publish，直接 step({ blind: true }) 开 Q2，旧 Q1 永不解封且禁被 sources[] 引用
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: 'SECRET_Q1_BLIND_CONTENT' }),
      () => ({ status: 'failed', reason: 'mock_fail', reportText: 'FAILED' }),
    );
    const blindRoom = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-blind-q1',
        projectPath: env.repoDir,
        blind: true,
        brief: '独立盲审 Q1',
        maxRuns: 8,
        members: [
          { id: 'b1', role: 'advisor', profile: 'agy-expert' },
          { id: 'b2', role: 'advisor', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => env.store.queryCaseStatus(blindRoom.caseId)?.state === 'waiting');

    const q1SuccessRunId = blindRoom.runIds.find(
      (id) => env.store.queryRunStatus(id, 'internal_gather')?.status === 'completed',
    )!;

    // 跳过 publish 直接开 Q2 盲审
    const beforeQ2Count = env.agyContexts.length;
    const beforeQ2DerivedCount = env.agyDerivedDirs.length;
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: 'Q2_B1_OK' }),
      () => ({ status: 'completed', reportText: 'Q2_B2_OK' }),
    );
    const rev1 = env.store.queryCaseStatus(blindRoom.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-blind-q2',
        caseId: blindRoom.caseId,
        expectedRevision: rev1,
        blind: true,
        message: 'Q2 新的盲审关注点',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(blindRoom.caseId)?.state === 'waiting');

    // Q2 严格取启动后完整新增切片，断言长度严格 === 2 且恰好覆盖 b1/b2（严禁上界截断掩盖多余启动）
    const q2Ctxs = env.agyContexts.slice(beforeQ2Count);
    const q2DerivedDirs = env.agyDerivedDirs.slice(beforeQ2DerivedCount);
    assert.equal(q2Ctxs.length, 2, 'Q2 必须严格启动 2 条 Run，禁止空切片或多余启动');
    assert.equal(q2DerivedDirs.length, 2, 'Q2 归属校验新增记录必须严格为 2');
    assert.deepEqual(
      q2Ctxs.map((c) => c.memberId).sort(),
      ['b1', 'b2'],
      'Q2 目标成员必须精确覆盖 b1 与 b2',
    );
    for (let idx = 0; idx < q2Ctxs.length; idx += 1) {
      const c = q2Ctxs[idx]!;
      assert.equal(c.keepSessionDir, false, 'Q2 二次盲审必须为临时隔离（keepSessionDir=false）');
      assert.equal(c.memberSlot, undefined, 'Q2 二次盲审必须清除 memberSlot，绝不回落持久目录');
      assert.equal(c.sessionDir, undefined, 'Q2 二次盲审不得携带持久 sessionDir');
      assert.equal(c.sessionKey, undefined, 'Q2 二次盲审不得继承持久 sessionKey');
      assert.equal(q2DerivedDirs[idx], '', '真实 AGY 归属校验必须确认 Q2 走临时目录而非 gemini-case-*-m*');
      assert.ok(!c.rawPrompt?.includes('SECRET_Q1_BLIND_CONTENT'), '被放弃的未公开 Q1 绝不可泄漏进 Q2');
      assert.ok(c.rawPrompt?.includes('Q2 新的盲审关注点'), '新开 Q2 应收到控制帖约束');
    }
    // 跨案 sources[] 引用被放弃的 Q1 Run 必须拒收 blind_review_pending
    await assert.rejects(
      () =>
        env.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-ref-abandoned-q1',
            projectPath: env.repoDir,
            profile: 'agy-expert',
            keep: false,
            brief: '尝试引用放弃的 Q1 盲卷',
            sources: [{ runId: q1SuccessRunId }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'blind_review_pending',
    );

    // Part B：round_robin 中 s1 显式 complete，s2 ask_human，step({ message }) 必须清零 s1 的旧 complete 票
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: 's1 同意收敛。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 's2 需人工确认新边界。\n```ovsr-action\n{"action":"ask_human","question":"是否增加边界要求？"}\n```',
      }),
    );
    const rrRoom = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-rr-vote-clear',
        projectPath: env.repoDir,
        policy: 'round_robin',
        blind: false,
        brief: '清票测试议题',
        maxRuns: 10,
        members: [
          { id: 's1', role: 'peer', profile: 'agy-expert' },
          { id: 's2', role: 'peer', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(rrRoom.caseId)?.state === 'waiting');

    // 协调者带 message 回复 s2：该 control(step) 必须清空 s1 旧票，因此 s2 投 complete 后应轮转回 s1 而非直接收敛！
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: 's2 收到新边界并投赞成票。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 's1 重新确认并投赞成票。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 's2 再次确认完成新一轮一致。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
    );
    const rrRev = env.store.queryCaseStatus(rrRoom.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-rr-step-msg',
        caseId: rrRoom.caseId,
        expectedRevision: rrRev,
        message: '新增边界要求：请重新达成一致',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(rrRoom.caseId)?.state === 'waiting');

    const rrRuns = env.store.queryCaseDetailAllPosts(rrRoom.caseId, { viewer: 'internal_gather' })!.runs;
    // 段 1 有 s1, s2；段 2 若未清票则仅跑 s2 就收敛（共 3 runs）；清票后至少跑 s2 -> s1 才可能收敛（>= 4 runs）
    assert.ok(rrRuns.length >= 4, `control(step) 带 message 必须清 s1 旧票，实际仅执行 ${rrRuns.length} 轮`);
    assert.equal(env.store.queryCaseStatus(rrRoom.caseId)?.reason, 'salon_converged');
  } finally {
    await env.cleanup();
  }
});

test('W2-I5：verify_loop ask_human 原席写权恢复 + 写后预算耗尽经 step({ extraRuns }) 直评 current_v 不重复写', async () => {
  const env = await createV6TestHarness('ovsr-v6-w2-vl-budget-');
  try {
    // 场景 1：author 在 implement 发起 ask_human -> step({ message }) 恢复 author 写权交付 -> 评审通过
    // 仅给 1 次 Run 预算，使 author 写交付后因预算不足无法直接启动 2 名 reviewer，落 budget_exhausted！
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '请确认实现方案。\n```ovsr-action\n{"action":"ask_human","question":"选方案 A 还是方案 B？"}\n```',
    }));
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-vl-ask-budget',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '实现并评审特性 X',
        maxRuns: 2,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-expert' },
          { id: 'rev2', role: 'reviewer', access: 'read', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'ask_human');

    // 答复 ask_human，补 2 次预算（总共剩 3：1 给 author 写 + 2 保给双审），先验证能成功写交付并进入评审；
    // 为了精确测试“写后预算耗尽经 step({ extraRuns }) 直评 current_v 不重复写”，我们单开一个 maxRuns=1 的房间：
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '按方案 A 完成实现。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 'rev1 通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 'rev2 通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );
    const revAsk = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-vl-answer-human',
        caseId: room.caseId,
        expectedRevision: revAsk,
        extraRuns: 2,
        message: '采用方案 A 实现。',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'review_approved');
    const answerAuthorCtx = env.agyContexts[1]!;
    assert.equal(answerAuthorCtx.memberId, 'author');
    assert.equal(answerAuthorCtx.access, 'write', 'ask_human 恢复必须保留 author 的 implement 写权');
    assert.ok(answerAuthorCtx.rawPrompt?.includes('采用方案 A 实现'));

    // 关闭场景 1 房间释放写锁归属，再启动场景 2
    const room1Rev = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-vl-close-room1',
        caseId: room.caseId,
        expectedRevision: room1Rev,
      },
    });

    // 场景 2：写后预算耗尽（maxRuns = 1，写完即预算归零，current_v > 0）-> 仅传 step({ extraRuns: 2 }) 直接评审 current_v 绝不重复写
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '首版代码已完成交付。\n```ovsr-action\n{"action":"complete"}\n```',
    }));
    const room2 = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-vl-post-write-exhaust',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '测试写后预算耗尽直评 current_v',
        maxRuns: 1,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-expert' },
          { id: 'rev2', role: 'reviewer', access: 'read', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room2.caseId)?.state === 'waiting');
    const statusAfterWrite = env.store.queryCaseStatus(room2.caseId)!;
    assert.equal(statusAfterWrite.reason, 'budget_exhausted');
    assert.ok(statusAfterWrite.currentV > 0, '首版写交付必须已推进 current_v');

    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: 'rev1 评审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 'rev2 评审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );
    const stepDirectReview = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-vl-extra-direct-review',
        caseId: room2.caseId,
        expectedRevision: statusAfterWrite.revision,
        extraRuns: 2,
      },
    })) as { executed: boolean; plan: { kind: string; launchKind?: string; targetMembers?: string[] } };

    assert.equal(stepDirectReview.executed, true, '写后预算耗尽补预算应直接启动评审');
    assert.equal(stepDirectReview.plan.kind, 'launch');
    assert.equal(stepDirectReview.plan.launchKind, 'review');
    assert.deepEqual(stepDirectReview.plan.targetMembers, ['rev1', 'rev2']);

    await waitUntil(() => env.store.queryCaseStatus(room2.caseId)?.state === 'waiting');
    const finalDetail = env.store.queryCaseDetailAllPosts(room2.caseId, { viewer: 'internal_gather' })!;
    assert.equal(finalDetail.reason, 'review_approved');
    const authorRuns = finalDetail.runs.filter((r) => r.memberId === 'author');
    assert.equal(authorRuns.length, 1, '写后预算耗尽补预算直评 current_v 绝不可重复触发 author 写');
  } finally {
    await env.cleanup();
  }
});
