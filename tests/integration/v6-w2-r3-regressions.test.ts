// tests/integration/v6-w2-r3-regressions.test.ts — Wave 2 三审 3 项 P1 精准回归测试

import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { createDeferred, createR2Harness, waitUntil } from '../support/v6-w2-r2-harness.ts';

test('R3-P1#1：公开评审并行续谈中顾问先 ask_human 不提前切案，待兄弟完成后按真实结局合并（成功合入 ask_human / 失败落 partial_failure）', async () => {
  for (const r2Outcome of ['completed', 'failed'] as const) {
    const env = await createR2Harness(`ovsr-r3-p1-1-${r2Outcome}-`);
    try {
      // 1. 建 verify_loop（author + rev1 + rev2 + adv1），首轮通过正式盲审
      env.agyQueue.push(
        () => ({ status: 'completed', reportText: '实现完成。\n```ovsr-action\n{"action":"complete"}\n```' }),
        () => ({ status: 'completed', reportText: 'rev1 盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
        () => ({ status: 'completed', reportText: 'rev2 盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
      );
      const room = (await env.service.handleCall({
        op: 'case',
        input: {
          action: 'open',
          requestId: `req-r3-p11-open-${r2Outcome}`,
          projectPath: env.repoDir,
          policy: 'verify_loop',
          brief: '并行公开评审顾问延迟求助测试',
          maxRuns: 16,
          members: [
            { id: 'author', role: 'author', access: 'write', profile: 'worker' },
            { id: 'rev1', role: 'reviewer', access: 'read', profile: 'worker', canAsk: ['adv1'] },
            { id: 'rev2', role: 'reviewer', access: 'read', profile: 'worker' },
            { id: 'adv1', role: 'advisor', access: 'read', profile: 'worker', inlinePeer: false, canAsk: false },
          ],
        },
      })) as { caseId: string };
      await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

      // 2. 启动 [rev1, rev2] 并行公开续谈：rev2 挂起，rev1 问 adv1 -> adv1 返回 ask_human
      const r2Gate = createDeferred<void>();
      let r2Started = false;
      let advSettled = false;
      env.setAgyHandler((ctx) => {
        if (ctx.memberId === 'rev2') {
          r2Started = true;
          return {
            waitBeforeSettle: r2Gate.promise,
            status: r2Outcome,
            reportText:
              r2Outcome === 'completed'
                ? 'rev2 公开续谈完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```'
                : 'rev2 执行异常',
          };
        }
        if (ctx.memberId === 'adv1') {
          advSettled = true;
          return {
            status: 'completed',
            reportText: '请人类决策。\n```ovsr-action\n{"action":"ask_human","question":"需要人类拍板？"}\n```',
          };
        }
        return {
          status: 'completed',
          reportText: '向顾问核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv1","question":"确认边界？"}\n```',
        };
      });

      const rev1 = env.store.queryCaseStatus(room.caseId)!.revision;
      await env.service.handleCall({
        op: 'case',
        input: {
          action: 'step',
          requestId: `req-r3-p11-step-${r2Outcome}`,
          caseId: room.caseId,
          expectedRevision: rev1,
          next: 'continue',
          targetMembers: ['rev1', 'rev2'],
          message: '请双席核实最终边界',
        },
      });
      await waitUntil(() => r2Started && advSettled);
      // 等待 adv1 结算落账，验证房间仍保持 running（未提前切 waiting）
      await waitUntil(() => {
        const detail = env.store.queryCaseDetail(room.caseId, { viewer: 'internal_gather' })!;
        const advRun = detail.runs.find((r) => r.memberId === 'adv1');
        return advRun?.status === 'completed';
      });
      assert.equal(
        env.store.queryCaseStatus(room.caseId)?.state,
        'running',
        '兄弟 rev2 仍在途时，顾问先 ask_human 严禁提前切 waiting',
      );

      // 3. 放行 rev2，核验最终退出事实准确合并
      r2Gate.resolve();
      await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
      const finalSt = env.store.queryCaseStatus(room.caseId)!;
      if (r2Outcome === 'completed') {
        assert.equal(finalSt.exit?.class, 'needs_ruling');
        assert.equal(finalSt.exit?.reason, 'ask_human');
        assert.ok(
          finalSt.exit?.anchor.askerMemberIds?.includes('adv1'),
          '兄弟正常完成后必须合并延迟记录的顾问 ask_human',
        );
        // R4-P1#1：人工答复顾问后严禁跨段复活上一段延迟 ask_human，必须正常收敛至 consult_gathered
        env.setAgyHandler(() => ({
          status: 'completed',
          reportText: '收到拍板，答复完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
        }));
        await env.service.handleCall({
          op: 'case',
          input: {
            action: 'step',
            requestId: 'req-r3-p11-answer-human',
            caseId: room.caseId,
            expectedRevision: finalSt.revision,
            message: '人类已拍板，请收口',
          },
        });
        await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
        const convergedSt = env.store.queryCaseStatus(room.caseId)!;
        assert.equal(convergedSt.exit?.class, 'converged');
        assert.equal(
          convergedSt.exit?.reason,
          'consult_gathered',
          '新段人工答复完成后严禁被上一段延迟 ask_human 跨段复活',
        );
      } else {
        assert.equal(finalSt.exit?.class, 'fault');
        assert.equal(finalSt.exit?.reason, 'partial_failure', '兄弟失败时严禁吞掉失败事实');
      }
    } finally {
      await env.cleanup();
    }
  }
});

test('R3-P1#2：公开评审顾问主动 ask_human 后，step({ message }) 还原公开批次并直接答复恢复原顾问', async () => {
  const env = await createR2Harness('ovsr-r3-p1-2-');
  try {
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '实现完成。\n```ovsr-action\n{"action":"complete"}\n```' }),
      () => ({ status: 'completed', reportText: '正式盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-r3-p12-open',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '顾问主动求助直接答复恢复测试',
        maxRuns: 16,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'worker' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'worker', canAsk: ['adv1'] },
          { id: 'adv1', role: 'advisor', access: 'read', profile: 'worker', inlinePeer: false, canAsk: false },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // rev1 公开续谈向 adv1 问询，adv1 单独发起 ask_human
    env.agyQueue.push(
      () => ({
        status: 'completed',
        reportText: '请顾问核实。\n```ovsr-action\n{"action":"ask_peer","to":"adv1","question":"需要核实什么？"}\n```',
      }),
      () => ({
        status: 'completed',
        reportText: '向人类提问。\n```ovsr-action\n{"action":"ask_human","question":"是否保留旧格式？"}\n```',
      }),
    );
    const rev1 = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-r3-p12-continue',
        caseId: room.caseId,
        expectedRevision: rev1,
        next: 'continue',
        targetMembers: ['rev1'],
        message: '公开续谈复核',
      },
    });
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    const stAsk = env.store.queryCaseStatus(room.caseId)!;
    assert.equal(stAsk.exit?.reason, 'ask_human');
    assert.deepEqual(stAsk.exit?.anchor.askerMemberIds, ['adv1']);

    // 直接 step({ message }) 答复 adv1：绝不可回退旧盲审 currentQ 误报 ruling_direction_required
    env.agyQueue.push(() => ({
      status: 'completed',
      reportText: '收到人工答复，已核实完成。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
    }));
    const ans = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-r3-p12-answer-adv',
        caseId: room.caseId,
        expectedRevision: stAsk.revision,
        message: '保留旧格式即可',
      },
    })) as { executed: boolean; runIds: string[] };
    assert.equal(ans.executed, true);
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    const ansRun = env.store.queryRunDetail(ans.runIds[0]!, 'internal_gather')!;
    assert.equal(ansRun.memberId, 'adv1');
    assert.equal(ansRun.input['resumeKind'], 'answer_human');
    assert.equal(ansRun.input['independentBlind'], false);
    assert.equal(env.store.queryCaseStatus(room.caseId)?.reason, 'consult_gathered');
  } finally {
    await env.cleanup();
  }
});

test('R3-P1#3：借入带显式 hermes: 前缀互斥键的 Hermes Worker 在房内公开 step 严格继承该键并触发 BUSY/memory_busy', async () => {
  const env = await createR2Harness('ovsr-r3-p1-3-');
  try {
    // 1. 创建显式 memoryKey='hermes:project:shared' 的持久 Hermes Worker
    env.hermesQueue.push(() => ({ status: 'completed', reportText: 'Hermes 探索完成' }));
    const hWrk = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-r3-p13-hermes-create',
        projectPath: env.repoDir,
        adapter: 'hermes-acp',
        keep: true,
        memoryKey: 'hermes:project:shared',
        brief: '带显式 hermes: 前缀互斥键的持久探索',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => env.store.queryRunStatus(hWrk.runId)?.status === 'completed');

    // 2. 借入公开房间（open 首轮应继承 hermes:project:shared）
    env.hermesQueue.push(() => ({ status: 'completed', reportText: '首轮完成。\n```ovsr-action\n{"action":"complete"}\n```' }));
    env.agyQueue.push(() => ({ status: 'completed', reportText: 'm1 首轮完成。\n```ovsr-action\n{"action":"complete"}\n```' }));
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-r3-p13-open',
        projectPath: env.repoDir,
        blind: false,
        brief: '验证借入 Hermes 显式互斥键跨 step 继承',
        maxRuns: 8,
        members: [
          { id: 'm1', role: 'peer', access: 'read', profile: 'worker' },
          { id: 'h1', role: 'peer', access: 'read', borrowWorkerId: hWrk.workerId },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    const detail1 = env.store.queryCaseDetail(room.caseId, { viewer: 'internal_gather' })!;
    const hRun1 = env.store.queryRunDetail(detail1.runs.find((r) => r.memberId === 'h1')!.runId, 'internal_gather')!;
    assert.equal(hRun1.memoryKey, 'hermes:project:shared', 'open 首轮必须继承借入 Worker 显式互斥键');

    // 3. 另一独立 Hermes Worker 持有相同显式互斥键 'hermes:project:shared' 正在运行
    const blockerGate = createDeferred<void>();
    let blockerStarted = false;
    env.hermesQueue.push(() => {
      blockerStarted = true;
      return { waitBeforeSettle: blockerGate.promise, status: 'completed', reportText: '占用者完成' };
    });
    const blocker = (await env.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-r3-p13-blocker',
        projectPath: env.repoDir,
        adapter: 'hermes-acp',
        keep: false,
        memoryKey: 'hermes:project:shared',
        brief: '占用同一显式互斥键',
      },
    })) as { runId: string };
    await waitUntil(() => blockerStarted);

    // 4. 房内对 h1 发起公开 step：必须继续使用 'hermes:project:shared' 并撞上 BUSY/memory_busy
    const revWait = env.store.queryCaseStatus(room.caseId)!.revision;
    await assert.rejects(
      () =>
        env.service.handleCall({
          op: 'case',
          input: {
            action: 'step',
            requestId: 'req-r3-p13-step-conflict',
            caseId: room.caseId,
            expectedRevision: revWait,
            next: 'continue',
            targetMembers: ['h1'],
            message: '继续公开核查',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'memory_busy',
      '借入 Hermes Worker 在公开 step 必须继承显式 hermes: 键并触发 BUSY/memory_busy',
    );

    // 5. 释放占用后再次 step，核验新 Run 落盘 memoryKey === 'hermes:project:shared'
    blockerGate.resolve();
    await waitUntil(() => env.store.queryRunStatus(blocker.runId)?.status === 'completed');
    env.hermesQueue.push(() => ({ status: 'completed', reportText: '二次完成。\n```ovsr-action\n{"action":"complete"}\n```' }));
    const stepOk = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-r3-p13-step-ok',
        caseId: room.caseId,
        expectedRevision: revWait,
        next: 'continue',
        targetMembers: ['h1'],
        message: '继续公开核查',
      },
    })) as { runIds: string[] };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    const hRun2 = env.store.queryRunDetail(stepOk.runIds[0]!, 'internal_gather')!;
    assert.equal(hRun2.memoryKey, 'hermes:project:shared', '公开 step 必须持久化原始显式 hermes: 互斥键');
  } finally {
    await env.cleanup();
  }
});

test('R4-P1#2：兄弟 rev2 先失败，随后顾问返回非法动作（badReply），仍统一判 fault/partial_failure 不吞掉兄弟失败', async () => {
  const env = await createR2Harness('ovsr-r4-p1-2-');
  try {
    env.agyQueue.push(
      () => ({ status: 'completed', reportText: '实现完成。\n```ovsr-action\n{"action":"complete"}\n```' }),
      () => ({ status: 'completed', reportText: 'rev1 盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
      () => ({ status: 'completed', reportText: 'rev2 盲审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' }),
    );
    const room = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-r4-p12-open',
        projectPath: env.repoDir,
        policy: 'verify_loop',
        brief: '兄弟先失败 + 顾问后返回非法动作反向时序测试',
        maxRuns: 16,
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'worker' },
          { id: 'rev1', role: 'reviewer', access: 'read', profile: 'worker', canAsk: ['adv1'] },
          { id: 'rev2', role: 'reviewer', access: 'read', profile: 'worker' },
          { id: 'adv1', role: 'advisor', access: 'read', profile: 'worker', inlinePeer: false, canAsk: false },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');

    // rev2 立刻失败落账，adv1 挂起等待 rev2 失败后再返回非法动作（深度 1 越权 ask_peer）
    const advGate = createDeferred<void>();
    let advStarted = false;
    env.setAgyHandler((ctx) => {
      if (ctx.memberId === 'rev2') {
        return { status: 'failed', reportText: 'rev2 先行失败' };
      }
      if (ctx.memberId === 'adv1') {
        advStarted = true;
        return {
          waitBeforeSettle: advGate.promise,
          status: 'completed',
          reportText: '越权嵌套问询。\n```ovsr-action\n{"action":"ask_peer","to":"rev2","question":"非法嵌套"}\n```',
        };
      }
      return {
        status: 'completed',
        reportText: '问顾问。\n```ovsr-action\n{"action":"ask_peer","to":"adv1","question":"核实细节"}\n```',
      };
    });

    const rev1 = env.store.queryCaseStatus(room.caseId)!.revision;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-r4-p12-step',
        caseId: room.caseId,
        expectedRevision: rev1,
        next: 'continue',
        targetMembers: ['rev1', 'rev2'],
        message: '双席并行公开核实',
      },
    });
    await waitUntil(() => {
      const detail = env.store.queryCaseDetail(room.caseId, { viewer: 'internal_gather' })!;
      const r2 = detail.runs.find((r) => r.segment === 2 && r.memberId === 'rev2');
      return advStarted && r2?.status === 'failed';
    });
    advGate.resolve();
    await waitUntil(() => env.store.queryCaseStatus(room.caseId)?.state === 'waiting');
    const st = env.store.queryCaseStatus(room.caseId)!;
    assert.equal(st.exit?.class, 'fault', '兄弟已先失败时顾问后返回非法动作严禁吞掉兄弟失败');
    assert.equal(st.exit?.reason, 'partial_failure');
  } finally {
    await env.cleanup();
  }
});
