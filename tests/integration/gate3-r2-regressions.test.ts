// tests/integration/gate3-r2-regressions.test.ts — Gate 3 二轮复审全部 9 项阻塞与 3 项细节改进回归测试

import assert from 'node:assert/strict';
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
import { InvalidParamsError, validateCaseInput } from '@ovsr/mcp';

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

async function setupEnv(prefix: string) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const controllers = new Map<string, CapturedRun>();
  const startedList: CapturedRun[] = [];
  const memberQueues = new Map<string, FakeRunScript[]>();

  const fake = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', inlinePeer: true, resumeSession: true },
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
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const engine = new CaseEngine({
    instanceId: `sc-${prefix}`,
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({ engine, store, drivers });
  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { dir, repoDir, store, controllers, startedList, enqueueForMember, settleRun, engine, service, cleanup };
}

test('R2-1：整案 stop 遇评审已收 end_turn 自然完成时，保留 completed 事实但严禁启动写返工 Run', async () => {
  const { repoDir, store, startedList, enqueueForMember, settleRun, service, cleanup } =
    await setupEnv('ovsr-r2-stop-race-');
  try {
    enqueueForMember('m1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'impl ok', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    enqueueForMember('r1', { autoSettle: false });

    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-stop-1',
        template: 'review_loop',
        brief: 'stop race guard',
        projectPath: repoDir,
        members: [mem('m1', 'author', 'write'), mem('r1', 'reviewer', 'read')],
      },
    })) as { caseId: string };

    await waitUntil(() => startedList.some((s) => s.ctx.memberId === 'r1'));
    const r1Cap = startedList.find((s) => s.ctx.memberId === 'r1')!;
    // 模拟 r1 已收 end_turn，在 stop 触发瞬间以 completed(changes_requested) 结算
    r1Cap.ctrl.markEndTurnReceived();
    const stopPromise = service.handleCall({
      op: 'stop',
      input: { requestId: 'req-r2-stop-all', caseId: started.caseId, reason: 'user_cancelled' },
    }) as Promise<{ unresolvedRunIds: string[] }>;

    settleRun(r1Cap.ctx.runId, {
      status: 'completed',
      summary: 'changes needed',
      reportText: 'fix it\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
      endTurnReceived: true,
    });
    const stopReceipt = await stopPromise;
    assert.deepEqual(stopReceipt.unresolvedRunIds, []);

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 50 })!;
    assert.equal(detail.runs.filter((r) => r.purpose === 'rework').length, 0, '整案停止后严禁派发 rework/write');
    assert.equal(store.queryRunStatus(r1Cap.ctx.runId, 'internal_gather')?.status, 'completed');
  } finally {
    await cleanup();
  }
});

test('R2-2 & R2-9：reuse 跨项目 projectId 拒收 source_checkout_mismatch；多成员不存在 sourceRunId 拒收 source_run_not_found', async () => {
  const { dir, repoDir, store, enqueueForMember, service, cleanup } = await setupEnv('ovsr-r2-reuse-');
  const repoB = path.join(dir, 'repo-b');
  fs.mkdirSync(repoB, { recursive: true });
  try {
    enqueueForMember('a1', { autoSettle: true, outcome: { status: 'completed', summary: 'ok', reportText: 'ok', endTurnReceived: true } });
    const cA = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-proj-a',
        template: 'consult',
        brief: 'seed repo A',
        projectPath: repoDir,
        members: [mem('a1', 'advisor', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cA.caseId)?.state === 'waiting');
    const wsA = store.queryCaseDetail(cA.caseId, { viewer: 'external', limit: 10 })!.workspaces[0]!;

    enqueueForMember('b1', { autoSettle: true, outcome: { status: 'completed', summary: 'ok', reportText: 'ok', endTurnReceived: true } });
    const cB = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-proj-b',
        template: 'consult',
        brief: 'seed repo B',
        projectPath: repoB,
        members: [mem('b1', 'advisor', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cB.caseId)?.state === 'waiting');
    const projB = store.queryCaseDetail(cB.caseId, { viewer: 'external', limit: 10 })!.projectId;

    // 传入项目 B 的 projectId 却复用项目 A 的 workspaceId -> 必须拦截 source_checkout_mismatch
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-r2-reuse-bad',
            template: 'consult',
            brief: 'cross project reuse must fail',
            projectId: projB,
            workspace: { mode: 'reuse', workspaceId: wsA.id },
            members: [mem('a1', 'advisor', 'read')],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
    );

    // 多成员指定不存在的 sourceRunId -> 必须 Fail-Closed 报 source_run_not_found
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-r2-bad-src',
            template: 'consult',
            brief: 'missing sourceRunId must fail',
            projectPath: repoDir,
            sourceRunId: 'run-does-not-exist',
            members: [mem('a1', 'advisor', 'read')],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND && err.reason === 'source_run_not_found',
    );
  } finally {
    await cleanup();
  }
});

test('R2-3 & R2-4：consult/single 恢复评审绝不卡死或误判；独立盲审与 ask_reply 强制清空 resumeSessionId', async () => {
  const { repoDir, store, startedList, enqueueForMember, service, cleanup } =
    await setupEnv('ovsr-r2-nonrl-rev-');
  try {
    // 1. consult(maxReworks=1) 齐卷后 resume(next='review') 返回 changes_requested -> 平稳落 waiting/review_completed
    enqueueForMember('c1', { autoSettle: true, outcome: { status: 'completed', summary: 'c1', reportText: 'c1', endTurnReceived: true } });
    const cc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-cc-1',
        template: 'consult',
        maxReworks: 1,
        brief: 'consult then review',
        projectPath: repoDir,
        members: [mem('c1', 'advisor', 'read', { resumeSessionId: 'old-thread-secret' })],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    const stCc1 = store.queryCaseStatus(cc.caseId)!;

    enqueueForMember('c1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'rev changes',
        reportText: 'changes\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
        endTurnReceived: true,
      },
    });
    const revCc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r2-cc-rev',
        caseId: cc.caseId,
        expectedRevision: stCc1.revision,
        next: 'review',
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(cc.caseId)?.exit?.reason, 'review_changes_requested');
    const revCap = startedList.find((s) => s.ctx.runId === revCc.runIds[0])!;
    assert.equal(revCap.ctx.resumeSessionId, undefined, '独立盲审绝不可传递旧 resumeSessionId');
    assert.equal(revCap.ctx.sessionId, undefined, '独立盲审绝不可传递旧 sessionId');

    // 2. single 经 ask_human 暂停后 resume(next='review') 返回 approve -> 正常走盲审齐卷落 review_approved
    enqueueForMember('solo', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'ask',
        reportText: '请问\n```ovsr-action\n{"action":"ask_human","question":"继续吗?","options":["是","否"]}\n```',
        endTurnReceived: true,
      },
    });
    const sg = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-sg-1',
        template: 'single',
        maxRuns: 4,
        brief: 'single then review',
        projectPath: repoDir,
        members: [mem('solo', 'worker', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(sg.caseId)?.state === 'waiting');
    const sgDetail = store.queryCaseDetail(sg.caseId, { viewer: 'internal_gather', limit: 20 })!;
    const qPost = sgDetail.posts.find((p) => p.kind === 'question' && p.payload['kind'] === 'ask_human');
    assert.ok(qPost, 'single ask_human 必须落盘 question 帖');
    assert.equal(qPost.payload['question'], '继续吗?');
    assert.deepEqual(qPost.payload['options'], ['是', '否']);

    enqueueForMember('solo', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'ok',
        reportText: '批准\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
        endTurnReceived: true,
      },
    });
    const stSg = store.queryCaseStatus(sg.caseId)!;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r2-sg-rev',
        caseId: sg.caseId,
        expectedRevision: stSg.revision,
        next: 'review',
      },
    });
    await waitUntil(() => store.queryCaseStatus(sg.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(sg.caseId)?.exit?.reason, 'review_approved');
  } finally {
    await cleanup();
  }
});

test('R2-5, R2-6, R2-7 & R2-8：直连失败按段隔离、多人 continue 齐卷、顾问 ask_return 获答复、peer_ask_incomplete 回溯原写者与 MCP 控制校验', async () => {
  const { repoDir, store, startedList, enqueueForMember, settleRun, service, cleanup } =
    await setupEnv('ovsr-r2-multi-');
  try {
    // A. 非盲 consult 首段因预算不足 ask 预留失败（scoped peerActionFailures）-> 补预算恢复第二段两席成功，绝不被首段污染
    enqueueForMember('a1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'ask', reportText: '```ovsr-action\n{"action":"ask_peer","to":"a2","question":"q"}\n```', endTurnReceived: true },
    });
    enqueueForMember('a2', { autoSettle: true, settleDelayMs: 60, outcome: { status: 'completed', summary: 'a2', reportText: 'a2 ok', endTurnReceived: true } });
    const cc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-scope-1',
        template: 'consult',
        independentReview: false,
        maxRuns: 2, // 仅够启动 a1+a2，ask_peer 需 N+1=2 必然 budget_exhausted
        brief: 'scoped peerActionFailures',
        projectPath: repoDir,
        members: [mem('a1', 'advisor', 'read', { canAsk: ['a2'] }), mem('a2', 'advisor', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    const stCc1 = store.queryCaseStatus(cc.caseId)!;
    assert.equal(stCc1.exit?.reason, 'budget_exhausted');

    // 第二段补预算恢复两席并全部成功 -> 必须 consult_gathered（绝不被第一段失败污染）
    enqueueForMember('a1', { autoSettle: true, outcome: { status: 'completed', summary: 'a1 s2', reportText: 'a1 s2', endTurnReceived: true } });
    enqueueForMember('a2', { autoSettle: false });
    const resCc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r2-scope-2',
        caseId: cc.caseId,
        expectedRevision: stCc1.revision,
        extraRuns: 2,
        targetMembers: ['a1', 'a2'],
      },
    })) as { runIds: string[] };
    const [rA1, rA2] = resCc.runIds;
    await waitUntil(() => store.queryRunStatus(rA1!, 'internal_gather')?.status === 'completed');
    // 多人 continue 期间 a2 仍在途，绝不可在 a1 完成时提前收敛！
    assert.equal(store.queryCaseStatus(cc.caseId)?.state, 'running', '双席 continue 在第二席在途时绝不可提前收敛');
    settleRun(rA2!, {
      status: 'completed',
      summary: 'a2 ask_human',
      reportText: '需人类确认\n```ovsr-action\n{"action":"ask_human","question":"怎么选?"}\n```',
      endTurnReceived: true,
    });
    await waitUntil(() => store.queryCaseStatus(cc.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(cc.caseId)?.exit?.reason, 'ask_human');

    // B. implement 作者问询顾问失败 -> peer_ask_incomplete 默认 resume 必须回溯给原写者 m1（writesWorkspace=true）
    enqueueForMember('m1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'ask adv', reportText: '```ovsr-action\n{"action":"ask_peer","to":"adv","question":"核对架构"}\n```', endTurnReceived: true },
    });
    enqueueForMember('adv', {
      autoSettle: true,
      outcome: { status: 'failed', reason: 'adv_crash', summary: 'adv crash' },
    });
    const rl = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-r2-ask-inc',
        template: 'review_loop',
        brief: 'peer_ask_incomplete resumes original writer',
        projectPath: repoDir,
        members: [
          mem('m1', 'author', 'write', { canAsk: ['adv'] }),
          mem('r1', 'reviewer', 'read'),
          mem('adv', 'advisor', 'read', { canAsk: ['adv2'] }),
          mem('adv2', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const stRl1 = store.queryCaseStatus(rl.caseId)!;
    assert.equal(stRl1.exit?.reason, 'peer_ask_incomplete');

    enqueueForMember('m1', { autoSettle: true, outcome: { status: 'completed', summary: 'm1 ok', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true } });
    enqueueForMember('r1', { autoSettle: true, outcome: { status: 'completed', summary: 'r1 unv', reportText: '```ovsr-action\n{"action":"complete","outcome":"unverified"}\n```', endTurnReceived: true } });
    const resRl = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r2-ask-inc-res',
        caseId: rl.caseId,
        expectedRevision: stRl1.revision,
      },
    })) as { plan: { targetMembers: string[]; writesWorkspace: boolean } };
    assert.deepEqual(resRl.plan.targetMembers, ['m1'], 'peer_ask_incomplete 自动恢复必须回溯原提问者 m1');
    assert.equal(resRl.plan.writesWorkspace, true, '回溯原写者必须保留写权');
    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');

    // C. review_loop 评审 unverified 后，顾问 adv 在 stage='review' 走 continue -> 合法 ask_peer 给 adv2 -> ask_return 提示词必须包含 adv2 答复！
    const stRl2 = store.queryCaseStatus(rl.caseId)!;
    enqueueForMember('adv', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'adv ask', reportText: '```ovsr-action\n{"action":"ask_peer","to":"adv2","question":"帮看下"}\n```', endTurnReceived: true },
    });
    enqueueForMember('adv2', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'adv2 reply', reportText: 'ADVISOR_ASK_REPLY_TOKEN_777', endTurnReceived: true },
    });
    enqueueForMember('adv', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'adv done', reportText: '收到答复\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-r2-adv-ask-ret',
        caseId: rl.caseId,
        expectedRevision: stRl2.revision,
        next: 'continue',
        targetMembers: ['adv'],
      },
    });
    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const advRuns = startedList.filter((s) => s.ctx.memberId === 'adv');
    const advReturnRun = advRuns[advRuns.length - 1]!;
    assert.ok(
      (advReturnRun.ctx.rawPrompt ?? '').includes('ADVISOR_ASK_REPLY_TOKEN_777'),
      '顾问在 review 阶段 continue 发起 ask_peer 后，返航提示词必须包含同伴答复',
    );

    // D. MCP validateCaseInput 强制 requestId 与非 start 动作的 caseId + expectedRevision
    assert.throws(() => validateCaseInput({ action: 'start', brief: 'no reqId' }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ action: 'pause', requestId: 'r1', caseId: 'c1' }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ action: 'close', requestId: 'r2', caseId: 'c1' }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ action: 'release', requestId: 'r3', runId: 'run1', expectedRevision: 1 }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ action: 'release', requestId: 'r4', caseId: 'c1', runId: 'run1' }), InvalidParamsError);
  } finally {
    await cleanup();
  }
});
