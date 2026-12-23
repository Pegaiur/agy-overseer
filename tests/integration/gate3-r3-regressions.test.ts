// tests/integration/gate3-r3-regressions.test.ts — Gate 3 三轮盲审全部 9 项缺陷端到端回归测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  type FakeRunController,
  type FakeRunScript,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 6_000, msg = '等待超时'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(msg);
}

function mem(
  id: string,
  role: 'author' | 'reviewer' | 'advisor' | 'peer' | 'worker',
  access: 'read' | 'write',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, role, profile: 'fake', adapter: 'fake', access, ...extra };
}

interface CapturedRun {
  readonly ctrl: FakeRunController;
  readonly ctx: DriverStartContextPort;
}

async function setupEnv(prefix: string, extraDrivers?: (reg: DriverRegistry) => void) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const controllers = new Map<string, CapturedRun>();
  const startedList: CapturedRun[] = [];
  const memberQueues = new Map<string, FakeRunScript[]>();

  const fake = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      const cap = { ctrl, ctx };
      controllers.set(ctx.runId, cap);
      startedList.push(cap);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      const mq = memberQueues.get(ctx.memberId);
      const script = mq && mq.length > 0 ? mq.shift()! : { autoSettle: false };
      if (script.autoSettle && script.outcome) {
        const out = script.outcome;
        const finish = () => {
          if (!ctrl.settled) ctrl.settle(out);
        };
        if (script.settleDelayMs && script.settleDelayMs > 0) {
          setTimeout(finish, script.settleDelayMs);
        } else {
          setImmediate(finish);
        }
      }
    },
  });

  const enqueueForMember = (memberId: string, script: FakeRunScript) => {
    const list = memberQueues.get(memberId) ?? [];
    list.push(script);
    memberQueues.set(memberId, list);
  };
  const settleRun = (runId: string, outcome: DriverRunOutcomePort) => {
    const cap = controllers.get(runId);
    assert.ok(cap, `找不到控制器：${runId}`);
    cap.ctrl.settle(outcome);
  };

  const drivers = new DriverRegistry().registerAdapter(fake);
  if (extraDrivers) extraDrivers(drivers);
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const engine = new CaseEngine({
    instanceId: `sc-${prefix}`,
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
  });
  engine.setPeerServerEndpoint({ port: 45123, mcpEntryPath: process.execPath, profile: 'next' });
  const service = new SidecarService({ engine, store, drivers });
  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { dir, repoDir, store, controllers, startedList, enqueueForMember, settleRun, engine, service, cleanup };
}

test('R3-1：endTurnReceived=false 的截断评审报告严禁触发 review_approved，必须判为 action_parse_incomplete/review_unverified', async () => {
  const { repoDir, store, enqueueForMember, service, cleanup } = await setupEnv('ovsr-r3-trunc-');
  try {
    enqueueForMember('m1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'impl', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    enqueueForMember('r1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'max_tokens truncated',
        reportText: 'looks good\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
        endTurnReceived: false,
      },
    });
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r3-trunc-1',
        template: 'review_loop',
        brief: 'truncated review must not approve',
        projectPath: repoDir,
        members: [mem('m1', 'author', 'write'), mem('r1', 'reviewer', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st = store.queryCaseStatus(started.caseId)!;
    assert.notEqual(st.exit?.reason, 'review_approved', '未收 end_turn 的截断报告绝不可批准通过');
    assert.equal(st.exit?.class, 'needs_ruling');
    assert.ok(
      st.exit?.reason === 'action_parse_incomplete' || st.exit?.reason === 'review_unverified',
      `预期 action_parse_incomplete/review_unverified，实得 ${String(st.exit?.reason)}`,
    );
  } finally {
    await cleanup();
  }
});

test('R3-2 & R3-5：普通 single 恢复保留子目录/模型/临时策略/互斥键并强制 sessionKey 互斥；single 手动 rework 落 single_completed(rework) 绝不误入 salon', async () => {
  const codexQueues: FakeRunScript[] = [];
  const codexStarted: CapturedRun[] = [];
  const { repoDir, store, startedList, enqueueForMember, service, cleanup } = await setupEnv(
    'ovsr-r3-single-',
    (reg) => {
      reg.registerAdapter(
        createFakeDriver({
          id: 'codex-gpt',
          capabilities: { stop: 'external', inlinePeer: false, resumeSession: true, supportsWorktree: true },
          onStart: async (ctrl, ctx) => {
            const cap = { ctrl, ctx };
            codexStarted.push(cap);
            startedList.push(cap);
            const next = codexQueues.shift();
            if (next && next.autoSettle !== false) {
              ctrl.settle(next.outcome ?? { status: 'completed', reportText: 'ok', endTurnReceived: true });
            }
          },
          defaultScript: { autoSettle: false },
        }),
      );
    },
  );
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  const subDir = path.join(repoDir, 'packages', 'sidecar');
  fs.mkdirSync(subDir, { recursive: true });
  try {
    codexQueues.push({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'need ruling',
        reportText: '请确认\n```ovsr-action\n{"action":"ask_human","question":"继续？"}\n```',
        endTurnReceived: true,
      },
    });
    const started = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-r3-sg-1',
        adapter: 'codex-gpt',
        purpose: 'implement',
        brief: 'subdir single',
        projectPath: subDir,
        maxRuns: 4,
        model: 'custom-model-x',
        thoughtLevel: 'high',
        ephemeral: true,
        sessionKey: 'custom:sk-single-r3',
        memoryKey: 'mk-single-r3',
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;

    // 另一活跃 Run 占用同一 sessionKey 时，single 恢复必须报 BUSY(session_busy) 拒绝绕过互斥
    enqueueForMember('m1', { autoSettle: false });
    const blocker = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-r3-sg-blocker',
        adapter: 'fake',
        purpose: 'consult',
        brief: 'hold sessionKey',
        projectPath: repoDir,
        sessionKey: 'custom:sk-single-r3',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(blocker.runId, 'internal_gather')?.status === 'running');

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-r3-sg-res-busy',
            caseId: started.caseId,
            expectedRevision: st1.revision,
            message: '继续',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );

    // 释放占用者并闭案后，以 next='rework' 手动恢复 single：必须还原全部坐标/元信息，且合法 changed 落 rework_completed（非 salon_converged）
    await service.handleCall({ op: 'stop', input: { requestId: 'req-r3-sg-stop-b', runId: blocker.runId } });
    await waitUntil(() => store.queryCaseStatus(blocker.caseId)?.state !== 'running');
    await service.handleCall({ op: 'case', input: { action: 'close', requestId: 'req-r3-sg-close-b', caseId: blocker.caseId } });

    codexQueues.push({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'rework ok',
        reportText: '已修改\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
        endTurnReceived: true,
      },
    });
    const resRework = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r3-sg-rework',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        next: 'rework',
        message: '请返工',
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const reworkCap = startedList.find((s) => s.ctx.runId === resRework.runIds[0])!;
    assert.equal(reworkCap.ctx.cwdRel?.replace(/\\/g, '/'), 'packages/sidecar');
    assert.equal(reworkCap.ctx.model, 'custom-model-x');
    assert.equal(reworkCap.ctx.thoughtLevel, 'high');
    assert.equal(reworkCap.ctx.ephemeralTriState, 'ephemeral');
    const reworkRunDetail = store.queryRunDetail(resRework.runIds[0]!, 'internal_gather')!;
    assert.equal(reworkRunDetail.sessionKey, 'custom:sk-single-r3');
    assert.equal(reworkRunDetail.memoryKey, 'mk-single-r3');

    const st2 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st2.exit?.class, 'converged');
    assert.equal(st2.exit?.reason, 'single_completed');
    assert.equal(st2.exit?.anchor?.stage, 'rework');
  } finally {
    await cleanup();
  }
});

test('R3-3：轮内子 Run 停止绝不切父案 waiting，且轮内问询后 ask_human 默认恢复绑定作者写权而非只读子 Run', async () => {
  const { repoDir, store, startedList, enqueueForMember, settleRun, engine, service, cleanup } =
    await setupEnv('ovsr-r3-inline-');
  try {
    enqueueForMember('author', { autoSettle: false });
    enqueueForMember('adv', { autoSettle: false });

    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r3-inline-1',
        template: 'review_loop',
        peerMode: 'inline',
        maxRuns: 8,
        brief: 'inline child isolation',
        projectPath: repoDir,
        members: [
          mem('author', 'author', 'write', { inlinePeer: true, canAsk: ['adv'] }),
          mem('rev', 'reviewer', 'read'),
          mem('adv', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string; runIds: string[] };

    const authorRunId = started.runIds[0]!;
    await waitUntil(() => startedList.some((s) => s.ctx.runId === authorRunId));
    const authorCap = startedList.find((s) => s.ctx.runId === authorRunId)!;
    const mcpArgs = ((authorCap.ctx.mcpServers?.[0] as Record<string, unknown> | undefined)?.['args'] ?? []) as string[];
    const tokenArg = mcpArgs.find((a) => a.startsWith('--token='))!.slice('--token='.length);

    // 1. 发起第 1 次轮内问询，对子 Run 单独调用 stop（且子 Run 收 end_turn 完成）-> 绝不可将父案翻为 waiting/stopped_during_settlement
    const ask1Promise = engine.handleInlinePeerAsk(
      {
        parentRunId: authorRunId,
        token: tokenArg,
        instanceId: engine.instanceId,
        to: 'adv',
        question: 'first inline check',
      },
      { isDraining: () => false },
    );
    await waitUntil(() => startedList.some((s) => s.ctx.memberId === 'adv'));
    const child1 = startedList.find((s) => s.ctx.memberId === 'adv')!;
    child1.ctrl.markEndTurnReceived();
    const stopChildP = service.handleCall({
      op: 'stop',
      input: { requestId: 'req-r3-stop-child1', runId: child1.ctx.runId },
    });
    settleRun(child1.ctx.runId, { status: 'completed', summary: 'child1 done', reportText: 'child1 answer', endTurnReceived: true });
    await stopChildP;
    await ask1Promise;

    assert.equal(store.queryCaseStatus(started.caseId)?.state, 'running', '停止轮内子 Run 绝不可改写父案状态');

    // 2. 作者随后发出 ask_human -> 默认省略 next 恢复必须绑定作者 author（writesWorkspace=true），绝不降为只读子 Run
    settleRun(authorRunId, {
      status: 'completed',
      summary: 'author asks human',
      reportText: '需人类裁决\n```ovsr-action\n{"action":"ask_human","question":"采用方案 A 吗?"}\n```',
      endTurnReceived: true,
    });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const stWait = store.queryCaseStatus(started.caseId)!;
    assert.equal(stWait.exit?.reason, 'ask_human');

    enqueueForMember('author', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'impl finished', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    enqueueForMember('rev', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'approved', reportText: 'ok\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', endTurnReceived: true },
    });
    const resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r3-inline-res',
        caseId: started.caseId,
        expectedRevision: stWait.revision,
        message: '采用方案 A',
      },
    })) as { plan: { targetMembers: string[]; writesWorkspace: boolean } };

    assert.deepEqual(resumed.plan.targetMembers, ['author']);
    assert.equal(resumed.plan.writesWorkspace, true, '作者恢复必须保留写权限');
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const stFinal = store.queryCaseStatus(started.caseId)!;
    assert.equal(stFinal.exit?.reason, 'review_approved');
    assert.ok(stFinal.currentV > 0, '作者交付必须推进 currentV');

    // 3. 并行双席 consult 单席 stop({ runId: p1 })（且 p1 收 end_turn）时，p2 仍在途绝不提前翻 waiting
    enqueueForMember('p1', { autoSettle: false });
    enqueueForMember('p2', { autoSettle: false });
    const par = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r3-par-stop',
        template: 'consult',
        independentReview: false,
        brief: 'single-seat stop during parallel consult',
        projectPath: repoDir,
        members: [mem('p1', 'advisor', 'read'), mem('p2', 'advisor', 'read')],
      },
    })) as { caseId: string; runIds: string[] };
    const [p1Id, p2Id] = par.runIds;
    await waitUntil(() => startedList.some((s) => s.ctx.runId === p1Id) && startedList.some((s) => s.ctx.runId === p2Id));
    const p1Cap = startedList.find((s) => s.ctx.runId === p1Id)!;
    p1Cap.ctrl.markEndTurnReceived();
    const stopP1 = service.handleCall({ op: 'stop', input: { requestId: 'req-r3-stop-p1', runId: p1Id } });
    settleRun(p1Id!, { status: 'completed', summary: 'p1 done', reportText: 'p1 done', endTurnReceived: true });
    await stopP1;
    assert.equal(store.queryCaseStatus(par.caseId)?.state, 'running', '另一兄弟 p2 未被停止且仍在途，绝不可提前将案翻为 waiting');
    settleRun(p2Id!, { status: 'completed', summary: 'p2 done', reportText: 'p2 done', endTurnReceived: true });
    await waitUntil(() => store.queryCaseStatus(par.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(par.caseId)?.exit?.reason, 'consult_gathered');
  } finally {
    await cleanup();
  }
});

test('R3-4 & R3-6：多人 continue 缺卷失败绝不误判 consult_gathered；单席 ask_human 仅登记 1 个 questionPostId 且支持省略 next 自动答复', async () => {
  const { repoDir, store, enqueueForMember, settleRun, service, cleanup } = await setupEnv('ovsr-r3-cont-');
  try {
    enqueueForMember('a1', { autoSettle: true, outcome: { status: 'completed', summary: 'a1', reportText: 'a1 ok', endTurnReceived: true } });
    enqueueForMember('a2', { autoSettle: true, outcome: { status: 'completed', summary: 'a2', reportText: 'a2 ok', endTurnReceived: true } });
    const cc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r3-cont-1',
        template: 'consult',
        independentReview: false,
        maxRuns: 10,
        brief: 'continuation check',
        projectPath: repoDir,
        members: [mem('a1', 'advisor', 'read'), mem('a2', 'advisor', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(cc.caseId)!;

    // A. 双席 continue：a1 成功、a2 失败 -> 必须落 fault/partial_failure（绝非 converged/consult_gathered）
    enqueueForMember('a1', { autoSettle: true, outcome: { status: 'completed', summary: 'ok', reportText: 'ok', endTurnReceived: true } });
    enqueueForMember('a2', { autoSettle: false });
    const res1 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r3-cont-2',
        caseId: cc.caseId,
        expectedRevision: st1.revision,
        next: 'continue',
        targetMembers: ['a1', 'a2'],
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryRunStatus(res1.runIds[0]!, 'internal_gather')?.status === 'completed');
    settleRun(res1.runIds[1]!, { status: 'failed', reason: 'worker_crash', summary: 'crash' });
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    const st2 = store.queryCaseStatus(cc.caseId)!;
    assert.equal(st2.exit?.class, 'fault');
    assert.equal(st2.exit?.reason, 'partial_failure');

    // B. 双席 continue：a1 先发 ask_human、a2 后正常完成 -> 仅 1 个 questionPostId，省略 next 即可自动 answer_human 回到 a1
    enqueueForMember('a1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'q', reportText: '```ovsr-action\n{"action":"ask_human","question":"选哪项?"}\n```', endTurnReceived: true },
    });
    enqueueForMember('a2', { autoSettle: false });
    const res2 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r3-cont-3',
        caseId: cc.caseId,
        expectedRevision: st2.revision,
        next: 'continue',
        targetMembers: ['a1', 'a2'],
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryRunStatus(res2.runIds[0]!, 'internal_gather')?.status === 'completed');
    settleRun(res2.runIds[1]!, { status: 'completed', summary: 'a2 ok', reportText: 'a2 done', endTurnReceived: true });
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    const st3 = store.queryCaseStatus(cc.caseId)!;
    assert.equal(st3.exit?.reason, 'ask_human');
    assert.equal(st3.exit?.anchor?.questionPostIds?.length, 1, '单人提问必须仅登记 1 个 questionPostId');

    enqueueForMember('a1', { autoSettle: true, outcome: { status: 'completed', summary: 'ans', reportText: 'done', endTurnReceived: true } });
    const resAns = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r3-cont-4',
        caseId: cc.caseId,
        expectedRevision: st3.revision,
        message: '选 A',
      },
    })) as { plan: { kind: string; targetMembers: string[] } };
    assert.equal(resAns.plan.kind, 'answer_human');
    assert.deepEqual(resAns.plan.targetMembers, ['a1']);
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
  } finally {
    await cleanup();
  }
});

test('R3-7, R3-8 & R3-9：深度 1 ask_reply 越权直连拦截、控制回执/重放一致、多成员能力探测预检与非盲 consult 延迟 peer_ask_incomplete', async () => {
  const { repoDir, store, enqueueForMember, settleRun, service, cleanup } = await setupEnv(
    'ovsr-r3-misc-',
    (reg) => {
      reg.registerAdapter(
        createFakeDriver({
          id: 'no-img-drv',
          capabilities: { stop: 'process', supportsImages: false },
        }),
      );
      const offlineDrv = Object.assign(createFakeDriver({ id: 'offline-drv' }), {
        probe: async () => ({
          adapter: 'offline-drv',
          available: false,
          reason: 'executable_not_found',
          warnings: ['missing cli'],
        }),
      });
      reg.registerAdapter(offlineDrv);
    },
  );
  try {
    // 1. 多成员 case(start) 能力与探测预检
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-r3-probe-off',
            template: 'consult',
            brief: 'offline driver precheck',
            projectPath: repoDir,
            members: [mem('a1', 'advisor', 'read', { adapter: 'offline-drv' })],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.DRIVER_UNAVAILABLE,
    );
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-r3-cap-img',
            template: 'consult',
            brief: 'unsupported image precheck',
            projectPath: repoDir,
            imagePaths: ['demo.png'],
            members: [mem('a1', 'advisor', 'read', { adapter: 'no-img-drv' })],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );

    // 2. 深度 1 ask_reply 子 Run 输出 ask_peer -> 必须拦截为 invalid_action、保留 ask_gather 且退还 hold
    enqueueForMember('s1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 's1 ask s2', reportText: '```ovsr-action\n{"action":"ask_peer","to":"s2","question":"问 s2"}\n```', endTurnReceived: true },
    });
    enqueueForMember('s2', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 's2 nested', reportText: '```ovsr-action\n{"action":"ask_peer","to":"s3","question":"深度2越权"}\n```', endTurnReceived: true },
    });
    const sl = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r3-salon-d1',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 6,
        brief: 'salon depth 1 guard',
        projectPath: repoDir,
        members: [
          mem('s1', 'peer', 'read', { canAsk: ['s2'] }),
          mem('s2', 'peer', 'read', { canAsk: ['s3'] }),
          mem('s3', 'peer', 'read'),
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(sl.caseId)?.state === 'waiting');
    const slSt = store.queryCaseStatus(sl.caseId)!;
    assert.equal(slSt.exit?.class, 'needs_ruling');
    assert.equal(slSt.exit?.reason, 'invalid_action');
    const slDet = store.queryCaseDetail(sl.caseId, { viewer: 'internal_gather', limit: 30 })!;
    assert.ok(slDet.posts.some((p) => p.kind === 'gather' && p.payload['kind'] === 'ask_gather'), '必须保留 ask_gather 广播');
    assert.equal(Object.keys(slDet.returnHolds as Record<string, number>).length, 0, '越权子答卷必须退还 hold');
    assert.equal(slSt.remainingRuns, 4, '6 - 1(s1) - 2(ask N+1) + 1(refund hold) = 4');

    // 3. 控制动作 pause / release / close 首次与重放回执均含 action/state/segment/waitId
    const p1 = (await service.handleCall({
      op: 'case',
      input: { action: 'pause', requestId: 'req-r3-p1', caseId: sl.caseId, expectedRevision: slSt.revision },
    })) as Record<string, unknown>;
    const p1Rep = (await service.handleCall({
      op: 'case',
      input: { action: 'pause', requestId: 'req-r3-p1', caseId: sl.caseId, expectedRevision: slSt.revision },
    })) as Record<string, unknown>;
    assert.equal(p1['action'], 'pause');
    assert.equal(p1Rep['action'], 'pause');

    const firstRunId = slDet.runs[0]!.runId;
    const rel1 = (await service.handleCall({
      op: 'case',
      input: { action: 'release', requestId: 'req-r3-rel1', caseId: sl.caseId, runId: firstRunId, expectedRevision: Number(p1['revision']) },
    })) as Record<string, unknown>;
    const rel1Rep = (await service.handleCall({
      op: 'case',
      input: { action: 'release', requestId: 'req-r3-rel1', caseId: sl.caseId, runId: firstRunId, expectedRevision: Number(p1['revision']) },
    })) as Record<string, unknown>;
    for (const r of [rel1, rel1Rep]) {
      assert.equal(r['action'], 'release');
      assert.equal(r['state'], 'waiting');
      assert.equal(r['segment'], 1);
      assert.equal(r['waitId'], `${sl.caseId}.s1`);
    }

    const cl1 = (await service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-r3-cl1', caseId: sl.caseId, expectedRevision: Number(rel1['revision']) },
    })) as Record<string, unknown>;
    const cl1Rep = (await service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-r3-cl1', caseId: sl.caseId, expectedRevision: Number(rel1['revision']) },
    })) as Record<string, unknown>;
    assert.equal(cl1['action'], 'close');
    assert.equal(cl1Rep['action'], 'close');

    // 4. 非盲 consult 兄弟在途时 ask_reply 缺卷延迟登记 peer_ask_incomplete（绝不退化为 partial_failure）
    enqueueForMember('c1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'c1 ask c2', reportText: '```ovsr-action\n{"action":"ask_peer","to":"c2","question":"check"}\n```', endTurnReceived: true },
    });
    enqueueForMember('c2', { autoSettle: false });
    enqueueForMember('c2', { autoSettle: true, outcome: { status: 'failed', reason: 'c2_ask_err', summary: 'c2 ask failed' } });
    const nb = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r3-nb-def',
        template: 'consult',
        independentReview: false,
        maxRuns: 6,
        brief: 'deferred peer_ask_incomplete',
        projectPath: repoDir,
        members: [
          mem('c1', 'advisor', 'read', { canAsk: ['c2'] }),
          mem('c2', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() =>
      store.queryCaseDetail(nb.caseId, { viewer: 'internal_gather', limit: 20 })!.runs.some(
        (r) => r.memberId === 'c2' && r.status === 'failed',
      ),
    );
    assert.equal(store.queryCaseStatus(nb.caseId)?.state, 'running', 'c2 原始 consult 席仍在途时延迟退出');
    settleRun(nb.runIds[1]!, { status: 'completed', summary: 'c2 ok', reportText: 'c2 ok', endTurnReceived: true });
    await waitUntil(() => store.queryCaseStatus(nb.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(nb.caseId)?.exit?.reason, 'peer_ask_incomplete');
  } finally {
    await cleanup();
  }
});
