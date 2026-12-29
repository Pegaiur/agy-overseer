// tests/integration/v6-w2-rework-regressions.test.ts — V6 Wave 2 单盲审查 P0#1-#2 / P1#3-#8 全链路端到端回归测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { type DriverStartContextPort } from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, realpathSafe } from '@ovsr/platform';
import {
  DriverRegistry,
  createFakeDriver,
  createWorktreeManager,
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

function initGitRepo(repoDir: string, fileName = 'README.md', content = 'init\n'): string {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@ovsr.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'OVSR Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, fileName), content, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

interface MockTurnOutcome {
  readonly status?: 'completed' | 'failed';
  readonly reportText?: string;
  readonly acpSessionId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly onExecute?: (ctx: DriverStartContextPort) => void;
}

async function createReworkHarness(prefix: string, options?: { readonly gitRepo?: boolean }) {
  const dir = makeTempDir(prefix);
  const repoA = path.join(dir, 'repo-a');
  const repoB = path.join(dir, 'repo-b');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  const dbPath = path.join(dir, 'overseer.sqlite');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(signalsDir, { recursive: true });

  let headA = '';
  if (options?.gitRepo) {
    headA = initGitRepo(repoA, 'app.txt', 'v0\n');
    initGitRepo(repoB, 'other.txt', 'b0\n');
  } else {
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
  }

  const agyContexts: DriverStartContextPort[] = [];
  const codexContexts: DriverStartContextPort[] = [];
  const hermesContexts: DriverStartContextPort[] = [];
  const agyQueue: Array<(ctx: DriverStartContextPort) => MockTurnOutcome> = [];
  const codexQueue: Array<(ctx: DriverStartContextPort) => MockTurnOutcome> = [];
  const hermesQueue: Array<(ctx: DriverStartContextPort) => MockTurnOutcome> = [];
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
        assert.equal(dirCheck.ok, true, `AGY 归属校验失败：${dirCheck.ok ? '' : dirCheck.message}`);
        if (ctx.keepSessionDir === false) {
          assert.equal(ctx.memberSlot, undefined);
          assert.equal(dirCheck.geminiDir, '');
        }
        if (ctx.sessionDir) {
          fs.mkdirSync(ctx.sessionDir, { recursive: true });
          fs.writeFileSync(path.join(ctx.sessionDir, 'state.txt'), ctx.runId, 'utf8');
        }
        const fn = agyQueue.shift();
        const res: MockTurnOutcome = fn ? fn(ctx) : { status: 'completed', reportText: `AGY_${ctx.memberId}` };
        res.onExecute?.(ctx);
        const sid = res.acpSessionId ?? ctx.resumeSessionId ?? `acp-${ctx.memberId}-${ctx.runId}`;
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: sid,
          geminiDir: ctx.sessionDir ?? '',
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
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
        const res: MockTurnOutcome = fn ? fn(ctx) : { status: 'completed', reportText: `CODEX_${ctx.memberId}` };
        res.onExecute?.(ctx);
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
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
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
        supportsWorktree: true,
      },
      onStart: async (ctrl, ctx) => {
        hermesContexts.push(ctx);
        const fn = hermesQueue.shift();
        const res: MockTurnOutcome = fn ? fn(ctx) : { status: 'completed', reportText: `HERMES_${ctx.memberId}` };
        res.onExecute?.(ctx);
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
          bindingPatch: binding,
        });
      },
    }),
  );

  const worktreeManager = createWorktreeManager({ baseTempDir: worktreesDir });
  const store = await openStore(dbPath);
  const signals = createSignalsStore(signalsDir);
  const engine = new CaseEngine({
    instanceId: 'inst-v6-rework',
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreesDir,
    worktreeManager,
  });
  engine.setPeerServerEndpoint({ port: 41997, mcpEntryPath: 'fake-peer-mcp.mjs', profile: 'next' });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
    worktreeManager,
    runsDir,
  });

  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    repoA,
    repoB,
    headA,
    worktreesDir,
    runsDir,
    worktreeManager,
    store,
    engine,
    service,
    agyContexts,
    codexContexts,
    hermesContexts,
    agyQueue,
    codexQueue,
    hermesQueue,
    cleanup,
  };
}

test('P0#2 + P1#4：worktree 写 Worker 从 B sessionRoot 续问严禁串区 + 显式只读 workspace.mode="reuse" 挂载目标工作树', async () => {
  const env = await createReworkHarness('ovsr-rework-p02-p14-', { gitRepo: true });
  try {
    // 1. 在仓 A 创建持久 worktree 写 Worker
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '首轮修改完成',
      onExecute: (ctx) => {
        fs.writeFileSync(path.join(ctx.cwd!, 'app.txt'), 'v1\n', 'utf8');
      },
    }));
    const created = (await env.service.handleCall({
      op: 'dispatch',
      sessionRoot: env.repoA,
      input: {
        requestId: 'req-wt-worker-1',
        profile: 'worker',
        purpose: 'implement',
        keep: true,
        workspace: { mode: 'worktree' },
        brief: '在仓 A 独立工作树写入 v1',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(created.runId)?.status === 'completed');

    const run1Detail = env.store.queryRunDetail(created.runId, 'internal_gather')!;
    const wtId = run1Detail.workspaceId!;
    const wtRow = env.store.queryWorkspace(wtId)!;
    assert.equal(wtRow.kind, 'worktree');
    assert.equal(wtRow.baseCommit, env.headA);
    assert.equal(foldPathKey(env.agyContexts[0]!.cwd!), foldPathKey(wtRow.checkoutRoot));

    // 2. 切换调用方隐式 sessionRoot 到仓 B 续问同一 Worker：必须锁并执行在仓 A 原 worktree，绝不锁仓 B
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '续问修改 v2 完成',
      onExecute: (ctx) => {
        fs.writeFileSync(path.join(ctx.cwd!, 'app.txt'), 'v2\n', 'utf8');
      },
    }));
    const cont = (await env.service.handleCall({
      op: 'dispatch',
      sessionRoot: env.repoB,
      input: {
        requestId: 'req-wt-worker-cont-from-b',
        workerId: created.workerId,
        brief: '继续写入 v2',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(cont.runId)?.status === 'completed');

    const run2Detail = env.store.queryRunDetail(cont.runId, 'internal_gather')!;
    assert.equal(run2Detail.workspaceId, wtId, '续问必须复用原冻结 worktree workspaceId');
    assert.equal(
      foldPathKey(env.agyContexts[1]!.cwd!),
      foldPathKey(wtRow.checkoutRoot),
      '续问实际执行 cwd 必须严格等于原工作树路径，绝不串至仓 B',
    );
    assert.equal(env.agyContexts[1]!.worktree?.kind, 'worktree', '续问必须经只读核验复用原工作树');
    assert.equal(env.agyContexts[1]!.worktree?.baseline.commitRef, env.headA);
    assert.equal(run2Detail.result?.['reviewBasis'] && (run2Detail.result['reviewBasis'] as { kind?: string }).kind, 'frozen');
    // 仓 B 上不应创建任何工作区写锁或关联行
    const allWs = env.store.listProjects();
    assert.ok(!allWs.some((p) => foldPathKey(p.projectRoot) === foldPathKey(realpathSafe(env.repoB))));

    // 3. P1#4：用显式只读 workspace.mode='reuse' 分别启动只读 Worker 与只读 Room，验证保留 workspaceMode='reuse' 且挂载目标工作树
    env.agyQueue.push(() => ({ status: 'completed', reportText: '只读 Worker 复用工作树检查完成' }));
    const reuseWorker = (await env.service.handleCall({
      op: 'dispatch',
      sessionRoot: env.repoB,
      input: {
        requestId: 'req-reuse-ro-worker',
        profile: 'agy-expert',
        purpose: 'research',
        keep: false,
        workspace: { mode: 'reuse', workspaceId: wtId },
        brief: '只读核验目标工作树中的 v2 变更',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(reuseWorker.runId)?.status === 'completed');

    const reuseWorkerCase = env.store.queryCaseDetail(reuseWorker.workerId, { viewer: 'internal_gather' })!;
    assert.equal(reuseWorkerCase.config['workspaceMode'], 'reuse', 'reuse 只读 Worker 必须保留 workspaceMode="reuse"');
    assert.equal(
      foldPathKey(env.agyContexts[2]!.cwd!),
      foldPathKey(wtRow.checkoutRoot),
      '只读 reuse Worker 必须挂载目标工作树而非回退源检出',
    );

    env.agyQueue.push(() => ({ status: 'completed', reportText: '只读 Room 复用工作树检查完成' }));
    const reuseRoom = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-reuse-ro-room',
        blind: false,
        workspace: { mode: 'reuse', workspaceId: wtId },
        brief: '只读 Room 复核工作树',
        maxRuns: 4,
        members: [{ id: 'r1', role: 'advisor', profile: 'agy-expert' }],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(reuseRoom.caseId)?.state === 'waiting');

    const reuseRoomDetail = env.store.queryCaseDetail(reuseRoom.caseId, { viewer: 'internal_gather' })!;
    assert.equal(reuseRoomDetail.config['workspaceMode'], 'reuse', 'reuse 只读 Room 必须保留 workspaceMode="reuse"');
    assert.equal(
      foldPathKey(env.agyContexts[3]!.cwd!),
      foldPathKey(wtRow.checkoutRoot),
      '只读 reuse Room 必须挂载目标工作树而非回退源检出',
    );
  } finally {
    await env.cleanup();
  }
});

test('P1#3 + P0#1：公开 step 续谈不被误判为正式盲审（接收公开指令、允许 ask_peer 且 ask_reply 清除 memberSlot）', async () => {
  const env = await createReworkHarness('ovsr-rework-p13-');
  try {
    // 开启 verify_loop：author 写交付 -> rev1 盲审 approve -> 进入 waiting
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '完成实现。\n```ovsr-action\n{"action":"complete"}\n```' }),
      () => ({ status: 'completed', reportText: '首轮盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-vl-p13-open',
        projectPath: env.repoA,
        policy: 'verify_loop',
        brief: '实现并公开续谈验证',
        maxRuns: 10,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-expert', canAsk: ['adv1'] },
          { id: 'adv1', role: 'advisor', access: 'read', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'review_approved');

    // 公开 step({ next: 'continue', message }) 续谈 rev1，并在公开续谈中向 adv1 发起回合末 ask_peer
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '向顾问核实边界。\n```ovsr-action\n{"action":"ask_peer","to":"adv1","question":"确认边界条件？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '边界条件已确认安全。',
      }),
      () => ({
        status: 'completed',
        reportText: '公开续谈完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );
    const rev1 = env.store.queryCaseStatus(room.caseId)!.revision;
    const stepped = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-vl-p13-continue',
        caseId: room.caseId,
        expectedRevision: rev1,
        next: 'continue',
        targetMembers: ['rev1'],
        message: '公开续谈补充说明：请与 adv1 核实边界',
      },
    })) as { runIds: string[] };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const continueRunDetail = env.store.queryRunDetail(stepped.runIds[0]!, 'internal_gather')!;
    assert.equal(continueRunDetail.input['resumeKind'], 'continue', 'V6 step(continue) 必须映射落盘 resumeKind="continue"');

    const revContinueCtx = env.agyContexts[2]!;
    assert.equal(revContinueCtx.memberId, 'rev1');
    assert.ok(revContinueCtx.rawPrompt?.includes('公开续谈补充说明：请与 adv1 核实边界'), '公开续谈必须接收 public 协调者指令');
    assert.ok(revContinueCtx.rawPrompt?.includes('评审续谈完成后'), '公开续谈提示词不得再写成独立盲审');
    assert.ok(revContinueCtx.rawPrompt?.includes('adv1'), '公开续谈必须暴露 ask_peer 目标白名单');

    // 验证 ask_reply 正常触发且其临时隔离回合清除了 memberSlot（P0#1）
    const askReplyCtx = env.agyContexts[3]!;
    assert.equal(askReplyCtx.memberId, 'adv1');
    assert.equal(askReplyCtx.keepSessionDir, false);
    assert.equal(askReplyCtx.memberSlot, undefined, 'ask_reply 临时隔离回合必须清除 memberSlot');

    // 验证 ask_return 正常回到 rev1 并结算成功（绝非 invalid_action）
    const askReturnCtx = env.agyContexts[4]!;
    assert.equal(askReturnCtx.memberId, 'rev1');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'consult_gathered');
  } finally {
    await env.cleanup();
  }
});

test('P1#5 + P1#7：Codex 初始 T0 冷启切至 T1 后绝不回退 T0 + Worker 续问显式 model/thoughtLevel/mode 优先覆盖', async () => {
  const env = await createReworkHarness('ovsr-rework-p15-p17-');
  try {
    // 1. 创建持久 Codex Worker，带初始 threadId='T0' 与基线 model/thoughtLevel/mode
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '首轮跑在 T0',
      threadId: 'T0',
      turnId: 'turn-t0-1',
    }));
    const created = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-c-t0-create',
        projectPath: env.repoA,
        profile: 'gpt-expert',
        keep: true,
        threadId: 'T0',
        model: 'gpt-5-base',
        thoughtLevel: 'low',
        mode: 'auto',
        brief: '首轮使用初始 T0',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(created.runId)?.status === 'completed');
    assert.equal(env.codexContexts[0]!.threadId, 'T0');
    assert.equal(env.codexContexts[0]!.model, 'gpt-5-base');
    assert.equal(env.codexContexts[0]!.thoughtLevel, 'low');

    // 2. P1#7：续问时显式覆盖 model/thoughtLevel/mode -> 必须生效、反映进 execution_json、并因指纹变更冷启切至 T1
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '覆盖参数冷启切至 T1',
      threadId: 'T1',
      turnId: 'turn-t1-1',
    }));
    const contOverride = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-c-override-t1',
        workerId: created.workerId,
        model: 'gpt-5-override',
        thoughtLevel: 'high',
        mode: 'plan',
        brief: '本轮显式切换模型与思考深度',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(contOverride.runId)?.status === 'completed');

    const ctx2 = env.codexContexts[1]!;
    assert.equal(ctx2.model, 'gpt-5-override', '续问显式 model 必须优先于冻结旧配置');
    assert.equal(ctx2.thoughtLevel, 'high', '续问显式 thoughtLevel 必须优先于冻结旧配置');
    assert.equal(ctx2.mode, 'plan', '续问显式 mode 必须优先于冻结旧配置');
    assert.equal(ctx2.threadId, undefined, '指纹变化冷启严禁把旧初始 T0 当作显式覆盖');
    const run2Detail = env.store.queryRunDetail(contOverride.runId, 'internal_gather')!;
    assert.equal(run2Detail.execution['model'], 'gpt-5-override');
    assert.equal(run2Detail.execution['thoughtLevel'], 'high');
    assert.equal(run2Detail.execution['mode'], 'plan');
    assert.equal(run2Detail.binding['sessionResetReason'], 'fingerprint_changed');

    // 3. P1#5：再次续问（显式同参数保持与 T1 指纹一致、不传 threadId）-> 必须无缝续接 T1，绝不倒退回旧初始 T0！
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '续接 T1 成功',
      threadId: 'T1',
      turnId: 'turn-t1-2',
    }));
    const contT1 = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-c-resume-t1',
        workerId: created.workerId,
        model: 'gpt-5-override',
        thoughtLevel: 'high',
        mode: 'plan',
        brief: '验证续问沿 T1 连续不回退 T0',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(contT1.runId)?.status === 'completed');

    const ctx3 = env.codexContexts[2]!;
    assert.equal(ctx3.threadId, 'T1', '冷启切至 T1 后，不传 threadId 的续问必须沿 T1 续聊而非回退 T0');
    assert.equal(ctx3.expectedLastTurnId, 'turn-t1-1');

    // 4. P1#5 借入首轮：将该 Worker 借入房间（不传 threadId、同模型参数）-> 首轮必须无缝续接 T1 而非被旧 T0 覆盖
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '借入首轮沿 T1 续聊成功',
      threadId: 'T1',
      turnId: 'turn-t1-3',
    }));
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-c-borrow-t1',
        projectPath: env.repoA,
        blind: false,
        brief: '借入已切至 T1 的 Codex Worker',
        maxRuns: 4,
        members: [
          {
            id: 'adv',
            role: 'advisor',
            borrowWorkerId: created.workerId,
            model: 'gpt-5-override',
            thoughtLevel: 'high',
            mode: 'plan',
          },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const ctx4 = env.codexContexts[3]!;
    assert.equal(ctx4.threadId, 'T1', '借入首轮必须沿最新 T1 续聊，绝不可把历史初始 T0 当显式覆盖');
    assert.equal(ctx4.expectedLastTurnId, 'turn-t1-2');
    // P2#1：借入席覆写的 model/thoughtLevel/mode 必须同步合入冻结 execution_json
    const borrowedRunDetail = env.store.queryRunDetail(ctx4.runId, 'internal_gather')!;
    assert.equal(borrowedRunDetail.execution['workerInstanceId'], created.workerId);
    assert.equal(borrowedRunDetail.execution['model'], 'gpt-5-override', '借入 Run 的 execution_json.model 必须与覆写参数一致');
    assert.equal(borrowedRunDetail.execution['thoughtLevel'], 'high', '借入 Run 的 execution_json.thoughtLevel 必须与覆写参数一致');
    assert.equal(borrowedRunDetail.execution['mode'], 'plan', '借入 Run 的 execution_json.mode 必须与覆写参数一致');
  } finally {
    await env.cleanup();
  }
});

test('P1#6：Codex 内联成员非盲首轮显式 ephemeral=false 生效，未声明成员保持默认临时', async () => {
  const env = await createReworkHarness('ovsr-rework-p16-');
  try {
    env.codexQueue.push(
      () => ({ status: 'completed', reportText: 'c1 persistent ok', threadId: 'thr-c1-p', turnId: 't-c1' }),
      () => ({ status: 'completed', reportText: 'c2 ephemeral ok' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p16-open',
        projectPath: env.repoA,
        blind: false,
        brief: '验证 Codex 内联成员首轮显式持久不被默认临时覆盖',
        maxRuns: 6,
        members: [
          { id: 'c1', role: 'advisor', adapter: 'codex-gpt', ephemeral: false },
          { id: 'c2', role: 'advisor', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const c1Ctx = env.codexContexts.find((c) => c.memberId === 'c1')!;
    const c2Ctx = env.codexContexts.find((c) => c.memberId === 'c2')!;
    assert.equal(c1Ctx.ephemeral, false, '显式 ephemeral:false 的 Codex 内联成员首轮必须保持持久');
    assert.equal(c2Ctx.ephemeral, true, '未声明的 Codex 内联成员在非盲收集首轮仍应默认临时');
  } finally {
    await env.cleanup();
  }
});

test('P1#8：Hermes 创建同 requestId 幂等重放成功 + run 域房外续问按新 runId 独立派生不继承旧键', async () => {
  const env = await createReworkHarness('ovsr-rework-p18-');
  try {
    // 1. 默认 case 域创建并同 requestId 重放（绝不因随机 workerId 派生 memoryKey 报 REQUEST_CONFLICT）
    env.hermesQueue.push(() => ({ status: 'completed', reportText: 'hermes case scope ok' }));
    const req1 = {
      requestId: 'req-hermes-idem-case',
      projectPath: env.repoA,
      adapter: 'hermes-acp',
      keep: true,
      brief: 'Hermes 默认域幂等创建测试',
    };
    const h1 = (await env.service.handleCall({ op: 'dispatch', input: req1 })) as {
      workerId: string;
      runId: string;
      replayed: boolean;
    };
    const h1Replay = (await env.service.handleCall({ op: 'dispatch', input: req1 })) as {
      workerId: string;
      runId: string;
      replayed: boolean;
    };
    assert.equal(h1.replayed, false);
    assert.equal(h1Replay.replayed, true);
    assert.equal(h1Replay.workerId, h1.workerId);
    assert.equal(h1Replay.runId, h1.runId);
    await waitUntil(() => env.store.queryRunStatus(h1.runId)?.status === 'completed');

    // 2. memoryScope='run' 创建 + 同 requestId 重放 + 房外续问必须按新 runId 换新键且续问同 requestId 重放成功
    env.hermesQueue.push(() => ({ status: 'completed', reportText: 'hermes run1 ok' }));
    const runScopeReq = {
      requestId: 'req-hermes-run-scope-create',
      projectPath: env.repoA,
      adapter: 'hermes-acp',
      keep: true,
      memoryScope: 'run',
      brief: 'Hermes run 域首轮',
    };
    const hr1 = (await env.service.handleCall({ op: 'dispatch', input: runScopeReq })) as {
      workerId: string;
      runId: string;
      replayed: boolean;
    };
    const hr1Replay = (await env.service.handleCall({ op: 'dispatch', input: runScopeReq })) as {
      workerId: string;
      runId: string;
      replayed: boolean;
    };
    assert.equal(hr1Replay.replayed, true);
    assert.equal(hr1Replay.runId, hr1.runId);
    await waitUntil(() => env.store.queryRunStatus(hr1.runId)?.status === 'completed');

    const hr1Detail = env.store.queryRunDetail(hr1.runId, 'internal_gather')!;
    assert.equal(hr1Detail.memoryKey, `hermes:run:${hr1.runId}`);

    env.hermesQueue.push(() => ({ status: 'completed', reportText: 'hermes run2 ok' }));
    const contReq = {
      requestId: 'req-hermes-run-scope-cont',
      workerId: hr1.workerId,
      brief: 'Hermes run 域续问',
    };
    const hr2 = (await env.service.handleCall({ op: 'dispatch', input: contReq })) as {
      runId: string;
      replayed: boolean;
    };
    const hr2Replay = (await env.service.handleCall({ op: 'dispatch', input: contReq })) as {
      runId: string;
      replayed: boolean;
    };
    assert.equal(hr2.replayed, false);
    assert.equal(hr2Replay.replayed, true);
    assert.equal(hr2Replay.runId, hr2.runId);
    await waitUntil(() => env.store.queryRunStatus(hr2.runId)?.status === 'completed');

    const hr2Detail = env.store.queryRunDetail(hr2.runId, 'internal_gather')!;
    assert.equal(hr2Detail.memoryKey, `hermes:run:${hr2.runId}`, 'run 域续问必须按本次新 runId 重新计算独立记忆键');
    assert.notEqual(hr2Detail.memoryKey, hr1Detail.memoryKey, 'run 域续问绝不可继承首轮旧 run 域记忆键');
  } finally {
    await env.cleanup();
  }
});
