// tests/integration/v6-w2-worker-advisor-e2e.test.ts — V6 Wave 2 AGY/Codex 持久 Worker 跨房连续会话链与回合末顾问全链路 E2E 测试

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
  computePersistentGeminiDir,
  computeWorkerGeminiDir,
  createFakeDriver,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  WORKER_CHECKOUT_VERIFY_HINT,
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

interface ScriptedStepResult {
  readonly status: 'completed' | 'failed';
  readonly reportText?: string;
  readonly acpSessionId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly reason?: string;
}

async function createScriptedV6Env(prefix: string) {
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
  const codexContexts: DriverStartContextPort[] = [];
  const agyQueue: Array<(ctx: DriverStartContextPort) => ScriptedStepResult> = [];
  const codexQueue: Array<(ctx: DriverStartContextPort) => ScriptedStepResult> = [];
  let turnSeq = 0;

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
        if (ctx.sessionDir) {
          fs.mkdirSync(ctx.sessionDir, { recursive: true });
          fs.writeFileSync(path.join(ctx.sessionDir, 'state.txt'), ctx.runId, 'utf8');
        }
        const fn = agyQueue.shift();
        const res: ScriptedStepResult = fn
          ? fn(ctx)
          : { status: 'completed', reportText: 'AGY_DEFAULT_OK' };
        const sid = res.acpSessionId ?? ctx.resumeSessionId ?? `acp-${ctx.runId}`;
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: sid,
          geminiDir: ctx.sessionDir ?? '',
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        ctrl.settle({
          status: res.status,
          reason: res.reason,
          reportText: res.reportText,
          endTurnReceived: res.status === 'completed',
          bindingPatch: binding,
        });
      },
    }),
  );

  registry.registerAdapter(
    createFakeDriver({
      id: 'codex-gpt',
      capabilities: {
        stop: 'external',
        inlinePeer: false,
        resumeSession: true,
        supportsImages: false,
        supportsWorktree: true,
      },
      onStart: async (ctrl, ctx) => {
        codexContexts.push(ctx);
        const fn = codexQueue.shift();
        const res: ScriptedStepResult = fn
          ? fn(ctx)
          : { status: 'completed', reportText: 'CODEX_DEFAULT_OK' };
        turnSeq += 1;
        const tid = ctx.ephemeral ? undefined : (res.threadId ?? ctx.threadId ?? `thr-${ctx.runId}`);
        const turnId = res.turnId ?? `turn-${turnSeq}`;
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          ...(tid ? { threadId: tid } : {}),
          turnId,
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding, turnId });
        await ctrl.triggerStarted({ binding });
        ctrl.settle({
          status: res.status,
          reason: res.reason,
          reportText: res.reportText,
          endTurnReceived: res.status === 'completed',
          bindingPatch: binding,
        });
      },
    }),
  );

  registry.registerAdapter(
    createFakeDriver({
      id: 'hermes-acp',
      capabilities: {
        stop: 'protocol',
        inlinePeer: true,
        resumeSession: true,
        memoryIsolation: 'session_rules',
        defaultMemoryScope: 'case',
      },
    }),
  );

  const store = await openStore(dbPath);
  const signals = createSignalsStore(signalsDir);
  const engine = new CaseEngine({
    instanceId: 'inst-v6-w2',
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreesDir,
  });
  engine.setPeerServerEndpoint({
    port: 41999,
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

  return {
    dir,
    repoDir,
    worktreesDir,
    runsDir,
    store,
    engine,
    service,
    agyContexts,
    codexContexts,
    agyQueue,
    codexQueue,
    cleanup,
  };
}

test('W2-E1：AGY 持久探索 → 房外续问 → verify_loop 借入顾问（排 peer-inline、作者 implement 回合末 ask_peer 两次 delta）→ 闭房保目录 → 房外无缝续聊 → retire 清目录保工件', async () => {
  const env = await createScriptedV6Env('ovsr-v6-w2-agy-');
  try {
    // 1. 创建持久 AGY 探索 Worker（keep: true）
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '首轮探索完成：已梳理 auth 与 router 模块。',
      acpSessionId: 'acp-worker-main-1',
    }));
    const created = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-agy-1',
        projectPath: env.repoDir,
        profile: 'agy-expert',
        purpose: 'research',
        keep: true,
        brief: '探索项目架构与核心入口',
      },
    })) as { workerId: string; runId: string; keep: boolean };

    assert.equal(created.keep, true);
    assert.ok(created.workerId.startsWith('wrk-'));
    await waitUntil(() => env.store.queryRunStatus(created.runId)?.status === 'completed');

    const workerDir = computeWorkerGeminiDir(env.worktreesDir, created.workerId);
    assert.equal(fs.existsSync(workerDir), true, '持久 AGY Worker 应创建 gemini-worker-<workerId> 目录');
    const firstCtx = env.agyContexts[0]!;
    assert.equal(firstCtx.workerInstanceId, created.workerId);
    assert.equal(firstCtx.sessionKey, `agy-dir:worker:${created.workerId}`);
    assert.ok(firstCtx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT));

    // 查询内部 workers 视图确认 idle 状态
    const workersView1 = (await env.service.handleCall({
      op: 'query',
      input: { view: 'workers', keep: true },
    })) as { workers: Array<{ workerId: string; runtimeState: string; leasedCaseId: string | null }> };
    const w1 = workersView1.workers.find((w) => w.workerId === created.workerId);
    assert.equal(w1?.runtimeState, 'idle');
    assert.equal(w1?.leasedCaseId, null);

    // 2. 房外续问（省略 keep 不退役）
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '续问完成：已核实 token 校验链路。',
      acpSessionId: 'acp-worker-main-1',
    }));
    const cont1 = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-agy-2',
        workerId: created.workerId,
        brief: '补充核实认证中间件',
      },
    })) as { workerId: string; runId: string; segment: number };

    assert.equal(cont1.segment, 2);
    await waitUntil(() => env.store.queryRunStatus(cont1.runId)?.status === 'completed');

    const cont1Ctx = env.agyContexts[1]!;
    assert.equal(cont1Ctx.resumeSessionId, 'acp-worker-main-1', '房外续问必须续接原 AGY 会话');
    assert.ok(cont1Ctx.rawPrompt?.includes('[同一会话增量续聊]'));
    assert.ok(cont1Ctx.rawPrompt?.includes('补充核实认证中间件'));
    assert.ok(!cont1Ctx.rawPrompt?.includes('探索项目架构与核心入口'), 'delta 续问不应重复首轮旧简报');
    assert.equal(env.store.queryCaseStatus(created.workerId)?.state, 'waiting', '省略 keep 续问后应落 waiting/idle 不退役');

    // 3. 开启 verify_loop 房间，借入持久 AGY Worker 作为顾问，author 允许问 advisor + reviewer
    // 队列顺序：
    //   [2] author(implement #1) -> 回合末 ask_peer 向 adv 提问第 1 次
    //   [3] adv(ask_reply #1) -> 首进新房 delta 收到新房简报
    //   [4] author(ask_return #1) -> 再次回合末 ask_peer 向 adv 提问第 2 次
    //   [5] adv(ask_reply #2) -> 同房次轮 delta 省略新房简报
    //   [6] author(ask_return #2) -> 完工交付
    //   [7] rev(review) -> approve
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '先咨询持久顾问接口约束。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"auth 模块的错误码规范是什么？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 'auth 模块统一使用 ContractError 与 ERROR_CODES。',
        acpSessionId: 'acp-worker-main-1',
      }),
      () => ({
        status: 'completed',
        reportText: '再确认一处细节。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"session_key 命名约定是什么？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '持久 Worker 统一用 agy-dir:worker:<workerId>。',
        acpSessionId: 'acp-worker-main-1',
      }),
      () => ({
        status: 'completed',
        reportText: '已按顾问说明完成实现与自检。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '复核通过，无阻塞问题。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );

    const opened = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-open-vl-1',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        title: '登录错误码对齐',
        brief: '新房任务：实现登录错误码对齐并统一返回格式',
        maxRuns: 10,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert', canAsk: ['adv'] },
          { id: 'rev', role: 'reviewer', access: 'read', profile: 'agy-expert' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: created.workerId },
        ],
      },
    })) as { caseId: string; revision: number };

    // 借入期间房外直派与 retire 均报 BUSY / worker_leased
    await assert.rejects(
      () =>
        env.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-leased-deny-1',
            workerId: created.workerId,
            brief: '房外违规直派',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'worker_leased',
    );
    await assert.rejects(
      () =>
        env.service.handleCall({
          op: 'dispatch',
          input: {
            action: 'retire',
            requestId: 'req-leased-retire-deny-1',
            workerId: created.workerId,
          },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'worker_leased',
    );

    await waitUntil(() => env.store.queryCaseStatus(opened.caseId)?.state === 'waiting');

    // 验证 author 首轮：adv 已被排除出 peer-inline（因此 mcpServers 为空/未注入），但提示词含回合末 ovsr-action ask_peer 指向 adv；内联席不附借入持久核实提示
    const authorFirstCtx = env.agyContexts[2]!;
    assert.equal(authorFirstCtx.memberId, 'author');
    assert.equal(authorFirstCtx.mcpServers, undefined, '唯一可问目标为借入持久顾问时必须排除出 peer-inline');
    assert.ok(authorFirstCtx.rawPrompt?.includes('ovsr-action') && authorFirstCtx.rawPrompt?.includes('adv'));
    assert.equal(
      authorFirstCtx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      false,
      '普通内联席不应误注入借入持久 Worker 的现检出核实提示',
    );

    // 验证 adv 第 1 次房内 ask_reply：沿原连续链 delta 接续，首进新房收到新房简报，并附现检出核实提示
    const advAsk1Ctx = env.agyContexts[3]!;
    assert.equal(advAsk1Ctx.memberId, 'adv');
    assert.equal(advAsk1Ctx.workerInstanceId, created.workerId);
    assert.equal(advAsk1Ctx.resumeSessionId, 'acp-worker-main-1');
    assert.equal(advAsk1Ctx.sessionDir, workerDir);
    assert.ok(advAsk1Ctx.rawPrompt?.includes('[跨房持久会话接续]'), '借入持久 Worker 首进新房必须带跨房接续导语');
    assert.ok(advAsk1Ctx.rawPrompt?.includes('[委托简报]'), '借入持久 Worker 首进新房必须包含 [委托简报] 段');
    assert.ok(advAsk1Ctx.rawPrompt?.includes('统一返回格式'), '借入持久 Worker 首进新房必须收到新房简报正文');
    assert.ok(
      advAsk1Ctx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      '借入持久 Worker 首进协作房间必须附带现检出核实提示',
    );

    // 验证 adv 第 2 次房内 ask_reply：沿原连续链 delta 接续，同房第 2 轮省略新房简报，仍持续附带现检出核实提示
    const advAsk2Ctx = env.agyContexts[5]!;
    assert.equal(advAsk2Ctx.memberId, 'adv');
    assert.equal(advAsk2Ctx.resumeSessionId, 'acp-worker-main-1');
    assert.ok(advAsk2Ctx.rawPrompt?.includes('[同一会话增量续聊]'));
    assert.ok(!advAsk2Ctx.rawPrompt?.includes('[委托简报]'), '同房第 2 轮必须省略 [委托简报] 段');
    assert.ok(!advAsk2Ctx.rawPrompt?.includes('统一返回格式'), '同房第 2 轮应省略已交付的新房简报正文');
    assert.ok(
      advAsk2Ctx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      '借入持久 Worker 同房续轮必须持续附带现检出核实提示',
    );

    // 确认内联席与 Worker 目录都存在
    const authorSlotDir = computePersistentGeminiDir(env.worktreesDir, opened.caseId, 1);
    assert.equal(fs.existsSync(authorSlotDir), true);
    assert.equal(fs.existsSync(workerDir), true);

    // 4. 关闭房间归还持久 Worker：清内联席目录，严禁删 gemini-worker-<workerId>
    const curRoom = env.store.queryCaseStatus(opened.caseId)!;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-close-vl-1',
        caseId: opened.caseId,
        expectedRevision: curRoom.revision,
      },
    });
    assert.equal(fs.existsSync(authorSlotDir), false, '闭房应清理内联席 AGY 目录');
    assert.equal(fs.existsSync(workerDir), true, '闭房绝不可删除借入持久 Worker 的 gemini-worker-<workerId> 目录');

    // 5. 离房后原实例房外无缝续聊（应接续房内第 2 次 ask_reply 的连续链）
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '离房续聊成功，记忆完整延续。',
      acpSessionId: 'acp-worker-main-1',
    }));
    const contAfterRoom = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-agy-after-room',
        workerId: created.workerId,
        brief: '总结刚刚房内两次答疑的结论',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(contAfterRoom.runId)?.status === 'completed');

    const afterCtx = env.agyContexts[env.agyContexts.length - 1]!;
    assert.equal(afterCtx.resumeSessionId, 'acp-worker-main-1');
    const afterDetail = env.store.queryRunDetail(contAfterRoom.runId, 'internal_gather')!;
    assert.equal(
      afterDetail.binding['resumedFromRunId'],
      advAsk2Ctx.runId,
      '离房后续聊应无缝衔接房内最后一轮回合末 ask_reply Run',
    );

    // 6. retire 退役：安全清目录并保留全部 runs-v4/<runId>/report.md 工件
    const firstReportPath = path.join(env.runsDir, created.runId, 'report.md');
    assert.equal(fs.existsSync(firstReportPath), true);

    await env.service.handleCall({
      op: 'dispatch',
      input: {
        action: 'retire',
        requestId: 'req-retire-agy-1',
        workerId: created.workerId,
        reason: 'done',
      },
    });
    assert.equal(fs.existsSync(workerDir), false, 'retire 后应安全清理 gemini-worker-<workerId> 目录');
    assert.equal(fs.existsSync(firstReportPath), true, 'retire 必须保留历史 report.md 工件');

    const workersAfterRetire = (await env.service.handleCall({
      op: 'query',
      input: { view: 'workers', state: 'retired' },
    })) as { workers: Array<{ workerId: string; runtimeState: string }> };
    assert.ok(workersAfterRetire.workers.some((w) => w.workerId === created.workerId));
  } finally {
    await env.cleanup();
  }
});

test('W2-E2：Codex 持久探索 → 房外续问 → step(addMembers) 借入为回合末顾问 → 沿原 threadId 跨房 delta 作答 → removeMembers 归还 → 房外续聊 → retire', async () => {
  const env = await createScriptedV6Env('ovsr-v6-w2-codex-');
  try {
    // 1. 创建持久 Codex Worker（keep: true）
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: 'Codex 首轮探索完成。',
      threadId: 'thr-codex-persist-1',
      turnId: 'turn-c1',
    }));
    const created = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-codex-1',
        projectPath: env.repoDir,
        profile: 'gpt-expert',
        keep: true,
        brief: '用 Codex 调研 store 事务锁机制',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(created.runId)?.status === 'completed');
    assert.equal(env.codexContexts[0]!.ephemeral, false);

    // 2. 房外续问（省略 keep）
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: 'Codex 房外续问完成。',
      threadId: 'thr-codex-persist-1',
      turnId: 'turn-c2',
    }));
    const cont1 = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-codex-2',
        workerId: created.workerId,
        brief: '补充检查 session_keys 唯一索引',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(cont1.runId)?.status === 'completed');
    assert.equal(env.codexContexts[1]!.threadId, 'thr-codex-persist-1');
    assert.equal(env.codexContexts[1]!.expectedLastTurnId, 'turn-c1');

    // 3. 开启非盲 round_robin 房间（2 内联 AGY 席），首轮 p1 发起 ask_human 暂停，随后 step(addMembers) 借入 Codex 持久顾问
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '先请人工引入 Codex 顾问。\n```ovsr-action\n{"action":"ask_human","question":"是否借入 Codex 顾问？"}\n```',
    }));
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-open-rr-codex',
        projectPath: env.repoDir,
        policy: 'round_robin',
        blind: false,
        brief: '圆桌议题：存储层并发安全评估',
        maxRuns: 10,
        members: [
          { id: 'p1', role: 'peer', profile: 'agy-expert' },
          { id: 'p2', role: 'peer', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // step 仅调席借入 Codex 持久顾问（mutate_only）
    const revBeforeAdd = env.store.queryCaseStatus(room.caseId)!.revision;
    const added = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-step-add-codex',
        caseId: room.caseId,
        expectedRevision: revBeforeAdd,
        addMembers: [{ id: 'codex_adv', role: 'advisor', access: 'read', workerId: created.workerId }],
      },
    })) as { executed: boolean; revision: number; rosterRevision: number };
    assert.equal(added.executed, false);
    assert.equal(added.rosterRevision, 2);

    // 答复 p1 的 ask_human，p1 经回合末 ask_peer 问 codex_adv；codex_adv 沿原 threadId 作答；p1 回来发 complete；p2 发 complete 收敛
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '向 Codex 顾问请教。\n```ovsr-action\n{"action":"ask_peer","to":"codex_adv","question":"session_keys 如何防跨案抢占？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '了解，本席确认收敛。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '同意，本席确认收敛。\n```ovsr-action\n{"action":"complete"}\n```',
      }),
    );
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '同 workerInstanceId 已释放行放行，全局 released_at IS NULL 零豁免。',
      threadId: 'thr-codex-persist-1',
      turnId: 'turn-c3',
    }));

    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-step-ans-p1',
        caseId: room.caseId,
        expectedRevision: added.revision,
        message: '已借入 codex_adv，请直接向其提问。',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // 验证 p1 的 peer-inline 白名单仅含内联席 p2，不含借入的 codex_adv，而 prompt 同时告知回合末可问 codex_adv
    const p1AnswerCtx = env.agyContexts[1]!;
    assert.ok(p1AnswerCtx.mcpServers && p1AnswerCtx.mcpServers.length > 0, '存在内联席 p2 时应正常注入 peer-inline');
    assert.ok(p1AnswerCtx.rawPrompt?.includes('codex_adv'));
    assert.equal(
      p1AnswerCtx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      false,
      '普通内联圆桌正席不应误注入借入持久 Worker 的现检出核实提示',
    );
    const peerTargetsMatch = p1AnswerCtx.rawPrompt?.match(/ovsr-peer\/ask_peer.*\[([^\]]+)\]/);
    assert.ok(peerTargetsMatch && peerTargetsMatch[1]!.includes('p2') && !peerTargetsMatch[1]!.includes('codex_adv'), '借入持久顾问必须被排除出 peer-inline 白名单而保留内联席 p2');

    // 验证 codex_adv 在房内沿原 Codex threadId + expectedLastTurnId 跨房 delta 接续，首进新房收到新房简报并附现检出核实提示
    const codexInRoomCtx = env.codexContexts[2]!;
    assert.equal(codexInRoomCtx.threadId, 'thr-codex-persist-1');
    assert.equal(codexInRoomCtx.expectedLastTurnId, 'turn-c2');
    assert.equal(codexInRoomCtx.ephemeral, false);
    assert.ok(codexInRoomCtx.rawPrompt?.includes('[跨房持久会话接续]'));
    assert.ok(codexInRoomCtx.rawPrompt?.includes('圆桌议题：存储层并发安全评估'));
    assert.ok(
      codexInRoomCtx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      '借入 Codex 持久顾问进房回合必须附带现检出核实提示',
    );

    // 4. step(removeMembers) 归还 Codex 持久顾问
    const revBeforeRemove = env.store.queryCaseStatus(room.caseId)!.revision;
    const removed = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-step-rm-codex',
        caseId: room.caseId,
        expectedRevision: revBeforeRemove,
        removeMembers: ['codex_adv'],
      },
    })) as { executed: boolean };
    assert.equal(removed.executed, false);

    // 5. 归还后房外续聊无缝接续 turn-c3
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: 'Codex 归还后房外续聊完成。',
      threadId: 'thr-codex-persist-1',
      turnId: 'turn-c4',
    }));
    const contAfter = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-codex-after-rm',
        workerId: created.workerId,
        brief: '归还后再复核一处索引细节',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(contAfter.runId)?.status === 'completed');
    assert.equal(env.codexContexts[3]!.threadId, 'thr-codex-persist-1');
    assert.equal(env.codexContexts[3]!.expectedLastTurnId, 'turn-c3');

    // 6. retire 退役
    const retired = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        action: 'retire',
        requestId: 'req-retire-codex',
        workerId: created.workerId,
      },
    })) as { state: string };
    assert.equal(retired.state, 'closed');
  } finally {
    await env.cleanup();
  }
});

test('W2-E3：借入公开正席在 full 冷启回退下仍注入 WORKER_CHECKOUT_VERIFY_HINT，普通内联席不注入', async () => {
  const env = await createScriptedV6Env('ovsr-v6-w2-cold-');
  try {
    // 1. 新建持久只读 Worker（high 档完成探索）
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '首轮只读探索完成。',
      acpSessionId: 'acp-cold-seed-1',
    }));
    const created = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-cold-w-create',
        profile: 'worker',
        purpose: 'research',
        keep: true,
        projectPath: env.repoDir,
        brief: '初查模块依赖',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(created.runId)?.status === 'completed');

    // 2. 以公开非盲收集房纳入普通内联席 p_inline 与借入公开席 p_borrowed（变更 thoughtLevel 触发真实 full 冷启回退）
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '内联公开席结论。' }),
      () => ({ status: 'completed', reportText: '借入公开席冷启复核结论。' }),
    );
    const opened = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-cold-room-open',
        brief: '公开并行收集当前工作树状态',
        projectPath: env.repoDir,
        members: [
          { id: 'p_inline', role: 'peer', access: 'read', profile: 'worker', purpose: 'research' },
          { id: 'p_borrowed', role: 'peer', access: 'read', workerId: created.workerId, thoughtLevel: 'low' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(opened.caseId)?.state === 'waiting');

    const roomCtxs = env.agyContexts.slice(1);
    const inlineCtx = roomCtxs.find((c) => c.memberId === 'p_inline');
    const borrowedCtx = roomCtxs.find((c) => c.memberId === 'p_borrowed');
    assert.ok(inlineCtx && borrowedCtx, '内联席与借入公开席均应完成启动');
    assert.equal(
      env.store.queryRunDetail(borrowedCtx.runId, 'internal_gather')?.purpose,
      'research',
      '借入非 advisor 席位（peer）省略 purpose 时必须继承原 Worker 的 research',
    );
    assert.equal(borrowedCtx.resumeSessionId, undefined, '档位指纹变化时借入公开席应走 full 冷启');
    assert.equal(
      borrowedCtx.rawPrompt?.includes('[跨房持久会话接续]'),
      false,
      'full 冷启不应带 delta 跨房接续导语',
    );
    assert.ok(
      borrowedCtx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      '借入公开正席在 full 冷启路径同样必须附带现检出核实提示',
    );
    assert.equal(
      inlineCtx.rawPrompt?.includes(WORKER_CHECKOUT_VERIFY_HINT),
      false,
      '同房普通内联公开席不应误注入现检出核实提示',
    );
  } finally {
    await env.cleanup();
  }
});
