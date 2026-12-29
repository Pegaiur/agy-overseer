// tests/integration/v6-w2-r2-regressions.test.ts — V6 Wave 2 二审 P1#1-#5 全链路端到端回归测试

import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { createDeferred, createR2Harness, waitUntil } from '../support/v6-w2-r2-harness.ts';

test('P1#1：公开评审连续两次问询借入持久顾问及离房续聊沿原线程无缝复用，且正式盲审 seed 保护不退化', async () => {
  const env = await createR2Harness('ovsr-r2-p1-1-');
  try {
    // 1. 创建持久 Codex 顾问 Worker（首轮建立 threadId='thr-adv-seed'）
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '持久顾问首轮探索完成',
      threadId: 'thr-adv-seed',
      turnId: 'turn-adv-1',
    }));
    const advWorker = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p11-adv-create',
        projectPath: env.repoDir,
        profile: 'gpt-expert',
        keep: true,
        brief: '探索代码库基线',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(advWorker.runId)?.status === 'completed');
    assert.equal(env.codexContexts.length, 1);

    // 2. 开 verify_loop 房并借入持久顾问；author 交付 -> rev1 正式盲审 approve
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '实现完成。\n```ovsr-action\n{"action":"complete"}\n```' }),
      () => ({ status: 'completed', reportText: '盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p11-room-open',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '验证公开评审续谈连续问询持久顾问',
        maxRuns: 16,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-expert', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', borrowWorkerId: advWorker.workerId },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'review_approved');

    // 3. 公开评审续谈 #1：rev1 问询借入持久顾问 adv -> adv 沿 thr-adv-seed 复用
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '第 1 次向持久顾问核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"第一次核实细节？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '第一次续谈完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '第一次顾问答复完成',
      threadId: 'thr-adv-seed',
      turnId: 'turn-adv-2',
    }));
    const revA = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p11-cont-1',
        caseId: room.caseId,
        expectedRevision: revA,
        next: 'continue',
        targetMembers: ['rev1'],
        message: '公开续谈第 1 轮',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // 核验 rev1 正式盲审 seed 保护未退化（第 1 次公开续谈不得复用 rev1 的正式盲审 seed）
    const rev1Cont1Ctx = env.agyContexts[2]!;
    assert.equal(rev1Cont1Ctx.memberId, 'rev1');
    assert.equal(rev1Cont1Ctx.resumeSessionId, undefined, '正式盲审 review seed 严禁被公开续谈直接复用');
    // 核验 adv 第 1 次 ask_reply 复用原线程
    const advAsk1Ctx = env.codexContexts[1]!;
    assert.equal(advAsk1Ctx.threadId, 'thr-adv-seed');
    assert.equal(advAsk1Ctx.expectedLastTurnId, 'turn-adv-1');
    const advAsk1Detail = env.store.queryRunDetail(advAsk1Ctx.runId, 'internal_gather')!;
    assert.equal(advAsk1Detail.binding['resumedFromRunId'], advWorker.runId);

    // 4. 公开评审续谈 #2：rev1 再次问询借入持久顾问 adv -> 必须沿 thr-adv-seed 无缝复用（绝不因 stage='review' 报 prior_blind_unpublished 断链）
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '第 2 次向持久顾问核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"第二次核实边界？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '第二次续谈完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '第二次顾问答复完成',
      threadId: 'thr-adv-seed',
      turnId: 'turn-adv-3',
    }));
    const revB = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p11-cont-2',
        caseId: room.caseId,
        expectedRevision: revB,
        next: 'continue',
        targetMembers: ['rev1'],
        message: '公开续谈第 2 轮',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const advAsk2Ctx = env.codexContexts[2]!;
    assert.equal(advAsk2Ctx.threadId, 'thr-adv-seed', '公开评审第二次 ask_reply 必须沿原持久线程无缝复用');
    assert.equal(advAsk2Ctx.expectedLastTurnId, 'turn-adv-2');
    const advAsk2Detail = env.store.queryRunDetail(advAsk2Ctx.runId, 'internal_gather')!;
    assert.equal(advAsk2Detail.binding['resumedFromRunId'], advAsk1Ctx.runId);
    assert.equal(advAsk2Detail.binding['sessionResetReason'] ?? null, null);

    // 5. 关闭房间归还顾问后，房外按 workerId 续聊 -> 必须沿第 2 次 ask_reply 同一线程无缝复用
    const revClose = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-p11-room-close',
        caseId: room.caseId,
        expectedRevision: revClose,
      },
    });
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '离房续聊无缝衔接完成',
      threadId: 'thr-adv-seed',
      turnId: 'turn-adv-4',
    }));
    const offRoom = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p11-adv-offroom',
        workerId: advWorker.workerId,
        brief: '离房后基于刚才评审核实继续总结',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(offRoom.runId)?.status === 'completed');

    const offRoomCtx = env.codexContexts[3]!;
    assert.equal(offRoomCtx.threadId, 'thr-adv-seed', '离房续聊必须沿原持久线程无缝复用');
    assert.equal(offRoomCtx.expectedLastTurnId, 'turn-adv-3');
    const offRoomDetail = env.store.queryRunDetail(offRoom.runId, 'internal_gather')!;
    assert.equal(offRoomDetail.binding['resumedFromRunId'], advAsk2Ctx.runId);
    assert.equal(offRoomDetail.binding['sessionResetReason'] ?? null, null);
  } finally {
    await env.cleanup();
  }
});

test('P1#2：双评审员并行公开续谈经 ask_peer 返航齐卷不受完成顺序影响，且正确检出兄弟失败与 ask_human', async () => {
  const env = await createR2Harness('ovsr-r2-p1-2-');
  try {
    // 建 verify_loop 房（author + r1(可问 adv) + r2 + adv），完成首轮写交付与盲审
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '交付完成。\n```ovsr-action\n{"action":"complete"}\n```' }),
      () => ({ status: 'completed', reportText: 'r1 盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
      () => ({ status: 'completed', reportText: 'r2 盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p12-open',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '双评审员并行公开续谈齐卷测试',
        maxRuns: 30,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert' },
          { id: 'r1', role: 'reviewer', access: 'read', profile: 'agy-expert', canAsk: ['adv'] },
          { id: 'r2', role: 'reviewer', access: 'read', profile: 'agy-expert' },
          { id: 'adv', role: 'advisor', access: 'read', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // 场景 A：r1 问 adv 并返航先完成，r2 稍后直接完成 -> 绝不得误报 partial_failure
    const r2HoldA = createDeferred<void>();
    const r1ReturnStartedA = createDeferred<void>();
    let r1AskedA = false;
    env.setAgyHandler((ctx) => {
      if (ctx.memberId === 'r1' && !r1AskedA) {
        r1AskedA = true;
        return {
          status: 'completed',
          reportText: '向 adv 核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"核实场景 A"}\n```',
        };
      }
      if (ctx.memberId === 'adv') {
        return { status: 'completed', reportText: 'adv 场景 A 答复' };
      }
      if (ctx.memberId === 'r1') {
        return {
          status: 'completed',
          reportText: 'r1 返航完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
          onStarted: () => r1ReturnStartedA.resolve(),
        };
      }
      return {
        status: 'completed',
        reportText: 'r2 稍后完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
        waitBeforeSettle: r2HoldA.promise,
      };
    });
    const revA = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p12-order-a',
        caseId: room.caseId,
        expectedRevision: revA,
        next: 'continue',
        targetMembers: ['r1', 'r2'],
        message: '场景 A：A 先返航完、B 后完',
      },
    });
    await r1ReturnStartedA.promise;
    await waitUntil(() => {
      const detail = env.store.queryCaseDetailAllPosts(room.caseId, { viewer: 'internal_gather' })!;
      return detail.runs.some((r) => r.segment === 2 && r.memberId === 'r1' && r.status === 'completed' && detail.posts.some((p) => p.kind === 'reply' && p.sourceRunId === r.runId));
    });
    r2HoldA.resolve();
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'consult_gathered', 'A 返航先完、B 后完必须统一齐卷成功');

    // 场景 B：r2 先直接完成，r1 问 adv 返航后完成 -> 正常齐卷成功
    const advHoldB = createDeferred<void>();
    let r1AskedB = false;
    env.setAgyHandler((ctx) => {
      if (ctx.memberId === 'r1' && !r1AskedB) {
        r1AskedB = true;
        return {
          status: 'completed',
          reportText: '向 adv 核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"核实场景 B"}\n```',
        };
      }
      if (ctx.memberId === 'adv') {
        return { status: 'completed', reportText: 'adv 场景 B 答复', waitBeforeSettle: advHoldB.promise };
      }
      if (ctx.memberId === 'r1') {
        return { status: 'completed', reportText: 'r1 返航完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' };
      }
      return { status: 'completed', reportText: 'r2 先直接完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' };
    });
    const revB = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p12-order-b',
        caseId: room.caseId,
        expectedRevision: revB,
        next: 'continue',
        targetMembers: ['r1', 'r2'],
        message: '场景 B：B 先完、A 后返航完',
      },
    });
    await waitUntil(() => {
      const detail = env.store.queryCaseDetailAllPosts(room.caseId, { viewer: 'internal_gather' })!;
      return detail.runs.some((r) => r.segment === 3 && r.memberId === 'r2' && r.status === 'completed');
    });
    advHoldB.resolve();
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'consult_gathered', 'B 先完、A 返航后完必须统一齐卷成功');

    // 场景 C：r2 先失败，r1 问 adv 返航后完成 -> 严禁漏检 r2 失败，必须报 partial_failure
    const advHoldC = createDeferred<void>();
    let r1AskedC = false;
    env.setAgyHandler((ctx) => {
      if (ctx.memberId === 'r1' && !r1AskedC) {
        r1AskedC = true;
        return {
          status: 'completed',
          reportText: '向 adv 核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"核实场景 C"}\n```',
        };
      }
      if (ctx.memberId === 'adv') {
        return { status: 'completed', reportText: 'adv 场景 C 答复', waitBeforeSettle: advHoldC.promise };
      }
      if (ctx.memberId === 'r1') {
        return { status: 'completed', reportText: 'r1 返航完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' };
      }
      return { status: 'failed', reportText: 'r2 执行异常' };
    });
    const revC = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p12-order-c',
        caseId: room.caseId,
        expectedRevision: revC,
        next: 'continue',
        targetMembers: ['r1', 'r2'],
        message: '场景 C：B 先失败、A 后返航完',
      },
    });
    await waitUntil(() => {
      const detail = env.store.queryCaseDetailAllPosts(room.caseId, { viewer: 'internal_gather' })!;
      return detail.runs.some((r) => r.segment === 4 && r.memberId === 'r2' && r.status === 'failed');
    });
    advHoldC.resolve();
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'partial_failure', 'A 返航后完必须检出同批次 B 失败');

    // 场景 D：r2 先发起 ask_human，r1 问 adv 返航后完成 -> 严禁漏检 r2 的 ask_human
    const advHoldD = createDeferred<void>();
    let r1AskedD = false;
    env.setAgyHandler((ctx) => {
      if (ctx.memberId === 'r1' && !r1AskedD) {
        r1AskedD = true;
        return {
          status: 'completed',
          reportText: '向 adv 核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"核实场景 D"}\n```',
        };
      }
      if (ctx.memberId === 'adv') {
        return { status: 'completed', reportText: 'adv 场景 D 答复', waitBeforeSettle: advHoldD.promise };
      }
      if (ctx.memberId === 'r1') {
        return { status: 'completed', reportText: 'r1 返航完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' };
      }
      return {
        status: 'completed',
        reportText: '需人工裁决。\n```ovsr-action\n{"action":"ask_human","question":"是否保留旧接口？"}\n```',
      };
    });
    const revD = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p12-order-d',
        caseId: room.caseId,
        expectedRevision: revD,
        next: 'continue',
        targetMembers: ['r1', 'r2'],
        message: '场景 D：B 先 ask_human、A 后返航完',
      },
    });
    await waitUntil(() => {
      const detail = env.store.queryCaseDetailAllPosts(room.caseId, { viewer: 'internal_gather' })!;
      return detail.runs.some((r) => r.segment === 5 && r.memberId === 'r2' && r.status === 'completed');
    });
    advHoldD.resolve();
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    const stD = env.store.queryCaseStatus(room.caseId)!;
    assert.equal(stD.reason, 'ask_human', 'A 返航后完必须检出同批次 B 的 ask_human');
    assert.deepEqual(stD.exit?.anchor.askerMemberIds, ['r2']);
  } finally {
    await env.cleanup();
  }
});

test('P1#3：reviewer 公开续谈 ask_human -> step({ message }) 恢复保留非盲公开指令与 ask_peer 白名单并完成问询', async () => {
  const env = await createR2Harness('ovsr-r2-p1-3-');
  try {
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '实现交付。\n```ovsr-action\n{"action":"complete"}\n```' }),
      () => ({ status: 'completed', reportText: '首轮盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p13-open',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '验证公开评审 ask_human 恢复非盲',
        maxRuns: 14,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'agy-expert' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-expert', canAsk: ['adv1'] },
          { id: 'adv1', role: 'advisor', access: 'read', profile: 'agy-expert' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // 1. 公开续谈 rev1，rev1 发起 ask_human
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '需要协调者确认兼容范围。\n```ovsr-action\n{"action":"ask_human","question":"需要兼容 v1 协议吗？"}\n```',
    }));
    const rev1 = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p13-cont-ask-human',
        caseId: room.caseId,
        expectedRevision: rev1,
        next: 'continue',
        targetMembers: ['rev1'],
        message: '公开续谈：请检查协议兼容性',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'ask_human');

    // 2. 协调者通过 step({ message }) 答复（省略 next -> answer_human），rev1 继续向 adv1 发起 ask_peer 并返航完成
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '已收到答复，向 adv1 核实 v1 细节。\n```ovsr-action\n{"action":"ask_peer","to":"adv1","question":"确认 v1 字段兼容细节？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: 'adv1 确认 v1 字段兼容无回归。',
      }),
      () => ({
        status: 'completed',
        reportText: '核实完毕，评审续谈结束。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      }),
    );
    const rev2 = env.store.queryCaseStatus(room.caseId)!.revision;
    const ans = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-p13-answer-human',
        caseId: room.caseId,
        expectedRevision: rev2,
        message: '需要兼容 v1 协议，请向相关顾问核实细节',
      },
    })) as { runIds: string[] };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const answerRun = env.store.queryRunDetail(ans.runIds[0]!, 'internal_gather')!;
    assert.equal(answerRun.input['resumeKind'], 'answer_human');
    assert.equal(answerRun.input['independentBlind'], false);

    const answerCtx = env.agyContexts[3]!;
    assert.equal(answerCtx.memberId, 'rev1');
    assert.ok(answerCtx.rawPrompt?.includes('需要兼容 v1 协议，请向相关顾问核实细节'), 'answer_human 必须接收协调者答复指令');
    assert.ok(answerCtx.rawPrompt?.includes('评审续谈完成后'), '公开 answer_human 严禁被误判为正式独立盲审');
    assert.ok(
      answerCtx.rawPrompt?.includes('ask_peer') && answerCtx.rawPrompt?.includes('adv1'),
      '公开 answer_human 必须由白名单指引注入 ask_peer 与目标 adv1（非指令文本误命中）',
    );

    const askReplyCtx = env.agyContexts[4]!;
    assert.equal(askReplyCtx.memberId, 'adv1');
    const askReturnCtx = env.agyContexts[5]!;
    assert.equal(askReturnCtx.memberId, 'rev1');
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'consult_gathered');
  } finally {
    await env.cleanup();
  }
});

test('P1#4：显式临时 Codex 单发失败后升级 keep:true 建立持久线程，二次续问复用同一 threadId', async () => {
  const env = await createR2Harness('ovsr-r2-p1-4-');
  try {
    // 1. keep:false, ephemeral:true 单发失败 -> 落 waiting（不自动退役）
    env.codexQueue.push(() => ({ status: 'failed', reportText: '首轮临时执行失败' }));
    const created = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p14-ephemeral-fail',
        projectPath: env.repoDir,
        profile: 'gpt-expert',
        keep: false,
        ephemeral: true,
        brief: '显式临时 Codex 单发',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(created.runId)?.status === 'failed');
    assert.equal(env.codexContexts[0]!.ephemeral, true);
    assert.equal(env.store.queryCaseStatus(created.workerId)?.state, 'waiting');

    // 2. 以 keep:true 续问升级为持久 Worker -> 必须清除 ephemeral/codexDefaultEphemeral 并以持久模式建立线程
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '升级持久线程成功',
      threadId: 'thr-upgraded-p14',
      turnId: 'turn-p14-1',
    }));
    const upgraded = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p14-upgrade-keep',
        workerId: created.workerId,
        keep: true,
        brief: '升级为持久 Worker 并重试',
      },
    })) as { runId: string; keep: boolean };
    await waitUntil(() => env.store.queryRunStatus(upgraded.runId)?.status === 'completed');

    assert.equal(upgraded.keep, true);
    assert.equal(env.codexContexts[1]!.ephemeral, false, '升级 keep:true 后必须按持久线程执行');
    const detailAfterUpgrade = env.store.queryCaseDetailAllPosts(created.workerId, { viewer: 'internal_gather' })!;
    assert.equal(detailAfterUpgrade.members[0]?.['ephemeral'], false);
    assert.equal(detailAfterUpgrade.members[0]?.['ephemeralTriState'], 'persistent');
    assert.equal(detailAfterUpgrade.config['ephemeral'], false);
    assert.equal(detailAfterUpgrade.config['codexDefaultEphemeral'], undefined);

    // 3. 再次续问（省略 keep）-> 必须无缝复用同一 threadId
    env.codexQueue.push(() => ({
      status: 'completed',
      reportText: '二次续问复用成功',
      threadId: 'thr-upgraded-p14',
      turnId: 'turn-p14-2',
    }));
    const follow = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p14-follow-reuse',
        workerId: created.workerId,
        brief: '二次续问核验线程复用',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(follow.runId)?.status === 'completed');

    const followCtx = env.codexContexts[2]!;
    assert.equal(followCtx.ephemeral, false);
    assert.equal(followCtx.threadId, 'thr-upgraded-p14', '二次续问必须复用升级建立的同一 threadId');
    assert.equal(followCtx.expectedLastTurnId, 'turn-p14-1');
    const followDetail = env.store.queryRunDetail(follow.runId, 'internal_gather')!;
    assert.equal(followDetail.binding['resumedFromRunId'], upgraded.runId);
  } finally {
    await env.cleanup();
  }
});

test('P1#5：Hermes 显式 hermes: 前缀互斥键在省略 memoryKey 续问时严格保留，且与同键活跃 Worker 触发 BUSY/memory_busy', async () => {
  const env = await createR2Harness('ovsr-r2-p1-5-');
  try {
    // 1. 显式传入 memoryKey:'hermes:project:shared' 创建持久 Hermes Worker
    env.hermesQueue.push(() => ({ status: 'completed', reportText: 'w1 首轮完成' }));
    const w1 = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p15-w1-create',
        projectPath: env.repoDir,
        adapter: 'hermes-acp',
        keep: true,
        memoryKey: 'hermes:project:shared',
        brief: '显式 hermes: 前缀键首轮',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(w1.runId)?.status === 'completed');

    const w1Run1 = env.store.queryRunDetail(w1.runId, 'internal_gather')!;
    assert.equal(w1Run1.memoryKey, 'hermes:project:shared');
    const w1Case = env.store.queryCaseDetailAllPosts(w1.workerId, { viewer: 'internal_gather' })!;
    assert.equal(w1Case.config['explicitMemoryKey'], 'hermes:project:shared');

    // 2. 启动另一持有同一键 'hermes:project:shared' 的活跃 Worker w2 并挂起
    const w2Started = createDeferred<void>();
    const w2Release = createDeferred<void>();
    env.hermesQueue.push(() => ({
      status: 'completed',
      reportText: 'w2 完成',
      onStarted: () => w2Started.resolve(),
      waitBeforeSettle: w2Release.promise,
    }));
    const w2 = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p15-w2-holder',
        projectPath: env.repoDir,
        adapter: 'hermes-acp',
        keep: false,
        memoryKey: 'hermes:project:shared',
        brief: '占住同互斥键',
      },
    })) as { workerId: string; runId: string };
    await w2Started.promise;

    // 3. 续问 w1 省略 memoryKey -> 必须继承 'hermes:project:shared' 并因与 w2 撞键报 BUSY/memory_busy
    await assert.rejects(
      () =>
        env.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p15-w1-cont-busy',
            workerId: w1.workerId,
            brief: '省略 memoryKey 续问应触发互斥',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'memory_busy',
    );

    // 4. 放行 w2 结束后，再次省略 memoryKey 续问 w1 -> 成功且新 Run 仍继承 'hermes:project:shared'
    w2Release.resolve();
    await waitUntil(() => env.store.queryRunStatus(w2.runId)?.status === 'completed');

    env.hermesQueue.push(() => ({ status: 'completed', reportText: 'w1 续问完成' }));
    const w1Cont = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p15-w1-cont-ok',
        workerId: w1.workerId,
        brief: 'w2 释放后省略 memoryKey 续问',
      },
    })) as { runId: string };
    await waitUntil(() => env.store.queryRunStatus(w1Cont.runId)?.status === 'completed');

    const w1Run2 = env.store.queryRunDetail(w1Cont.runId, 'internal_gather')!;
    assert.equal(w1Run2.memoryKey, 'hermes:project:shared', '续问省略 memoryKey 必须严格继承原显式 hermes: 前缀键');
  } finally {
    await env.cleanup();
  }
});
