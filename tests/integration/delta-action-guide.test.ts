// tests/integration/delta-action-guide.test.ts — Wave 1 契约 1：delta 续聊阶段动作指引单源与优先分流回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CODEX_ADAPTER_ID,
  REVIEW_OUTCOMES,
  REWORK_OUTCOMES,
  compileCasePlan,
  parseOvsrAction,
  validateActionForStage,
} from '@ovsr/protocol';
import { probeWorkspace } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  buildDeliveredMetaBindingPatch,
  createFakeDriver,
  resolveUnifiedContext,
} from '@ovsr/drivers';
import {
  buildMultiMemberPromptBundle,
  collectResumeDeltaChain,
} from '@ovsr/sidecar';
import { setupGate3Env, waitUntilCondition } from '../support/gate3-harness.ts';

test('端到端 salon 持久续聊（salon_blind -> salon_turn）：delta 注入唯一顶层 complete 围栏且自然语言同意绝不计票', async () => {
  const capturedPrompts = new Map<string, string>();
  const runCounter = new Map<string, number>();

  const env = await setupGate3Env({
    prefix: 'ovsr-delta-salon-',
    extraDrivers: (reg) => {
      const codexFake = createFakeDriver({
        id: CODEX_ADAPTER_ID,
        capabilities: {
          stop: 'process',
          inlinePeer: true,
          resumeSession: true,
        },
        onStart: async (ctrl, ctx) => {
          const count = (runCounter.get(ctx.memberId) ?? 0) + 1;
          runCounter.set(ctx.memberId, count);
          const prompt = ctx.rawPrompt ?? ctx.brief;
          capturedPrompts.set(`${ctx.memberId}#${count}`, prompt);

          const tid = `thr-salon-${ctx.memberId}`;
          const turnId = `turn-${ctx.memberId}-${count}`;
          const deliveredPatch = buildDeliveredMetaBindingPatch(ctx.pendingDeliveryMeta) ?? {};
          await ctrl.triggerBeforeSend({ binding: { threadId: tid }, turnId });
          await ctrl.triggerStarted({ binding: { threadId: tid, ...deliveredPatch }, turnId });

          // 第 1 轮（salon_blind）：独立盲审发言
          // 第 2 轮（salon_turn delta #1）：故意仅用自然语言写同意收敛（无 ovsr-action 围栏），验证严禁猜票
          // 第 3 轮（salon_turn delta #2）：附带合法唯一顶层 ovsr-action complete 围栏，触发全票收敛
          let reportText: string;
          if (count === 1) {
            reportText = `成员 ${ctx.memberId} 独立盲审意见：建议统一单源装配。`;
          } else if (count === 2) {
            reportText = `成员 ${ctx.memberId} 公开轮发言：我完全同意上述方案，认为可以立即收敛结束讨论（{"action":"complete"} 仅作正文提及，无围栏）。`;
          } else {
            reportText = `成员 ${ctx.memberId} 最终确认收敛。\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``;
          }

          setImmediate(() => {
            if (!ctrl.settled) {
              ctrl.settle({
                status: 'completed',
                reportText,
                summary: `round-${count}`,
              });
            }
          });
        },
      });
      reg.registerAdapter(codexFake);
    },
  });

  try {
    const startRes = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-delta-salon-start',
        template: 'salon',
        startMode: 'blind_parallel',
        salonEnd: 'unanimous',
        maxRounds: 4,
        maxRuns: 10,
        projectPath: env.repoDir,
        brief: 'SALON_FULL_BRIEF_UNIQUE_TOKEN_DO_NOT_REPEAT_IN_DELTA',
        members: [
          {
            id: 'a1',
            role: 'peer',
            profile: 'gpt-expert',
            adapter: CODEX_ADAPTER_ID,
            access: 'read',
            canAsk: ['a2'],
            canHandover: ['a2'],
          },
          {
            id: 'a2',
            role: 'peer',
            profile: 'gpt-expert',
            adapter: CODEX_ADAPTER_ID,
            access: 'read',
            canAsk: ['a1'],
            canHandover: ['a1'],
          },
        ],
      },
    })) as { caseId: string };

    await waitUntilCondition(
      () => env.store.queryCaseStatus(startRes.caseId)?.state === 'waiting',
      8_000,
      'salon 未按预期全票收敛至 waiting',
    );

    const status = env.store.queryCaseStatus(startRes.caseId)!;
    assert.equal(status.exit?.reason, 'salon_converged');
    // 第 1 轮盲审 + 第 2 轮自然语言未计票 + 第 3 轮显式 complete 收敛 = 每人 3 轮
    assert.equal(runCounter.get('a1'), 3, '自然语言同意与裸 JSON 绝不可计票，必须继续进入下一公开轮');
    assert.equal(runCounter.get('a2'), 3);

    // 验证三轮闭合记账：salon_blind 隐藏白名单 -> salon_turn#1 首次公开 delta 补注白名单 -> salon_turn#2 省略不重复
    const detail = env.store.queryCaseDetail(startRes.caseId, { viewer: 'internal_gather', limit: 100 })!;
    for (const memberId of ['a1', 'a2'] as const) {
      const blindPrompt = capturedPrompts.get(`${memberId}#1`)!;
      const turn1Prompt = capturedPrompts.get(`${memberId}#2`)!;
      const turn2Prompt = capturedPrompts.get(`${memberId}#3`)!;

      const peerTarget = memberId === 'a1' ? 'a2' : 'a1';
      assert.equal(blindPrompt.includes('ask_peer'), false, `${memberId}#1 盲审轮严禁泄露 ask_peer 指引`);
      assert.equal(blindPrompt.includes('目标白名单'), false, `${memberId}#1 盲审轮严禁泄露协作者白名单`);
      assert.ok(turn1Prompt.includes('[同一会话增量续聊]'), `${memberId}#2 应进入真实 delta 续聊`);
      assert.equal(
        turn1Prompt.includes('SALON_FULL_BRIEF_UNIQUE_TOKEN_DO_NOT_REPEAT_IN_DELTA'),
        false,
        `${memberId}#2 delta 续聊不得重复注入完整 brief`,
      );
      assert.ok(
        turn1Prompt.includes('"action":"ask_peer"') && turn1Prompt.includes(`[${peerTarget}]`),
        `${memberId}#2 首次解除盲审公开 delta 必须补注 ask_peer 动作与实际目标 [${peerTarget}]`,
      );
      assert.ok(turn1Prompt.includes('```ovsr-action```'), `${memberId}#2 必须明示唯一顶层 ovsr-action 围栏`);
      assert.ok(turn1Prompt.includes('{"action":"complete"}'), `${memberId}#2 必须包含 complete 动作格式`);
      assert.ok(turn1Prompt.includes('不计票'), `${memberId}#2 必须明示自然语言同意或裸 JSON 不计票`);
      assert.ok(turn1Prompt.includes('"action":"ask_human"'), `${memberId}#2 必须保留 ask_human 出口`);

      assert.ok(turn2Prompt.includes('[同一会话增量续聊]'), `${memberId}#3 应继续增量续聊`);
      assert.equal(
        turn2Prompt.includes('"action":"ask_peer"'),
        false,
        `${memberId}#3 已交付白名单后的后续公开 delta 不得重复注入 ask_peer`,
      );
      assert.equal(
        turn2Prompt.includes('目标白名单'),
        false,
        `${memberId}#3 已交付白名单后的后续公开 delta 不得重复膨胀注入`,
      );

      // 验证账本真实 deliveredPeerGuide 记账
      const mRuns = detail.runs
        .filter((r) => r.memberId === memberId)
        .map((r) => env.store.queryRunDetail(r.runId, 'internal_gather')!);
      assert.equal(mRuns.length, 3);
      assert.equal(mRuns[0]!.binding['deliveredPeerGuide'], false, `${memberId}#1 盲审轮不得记为 true`);
      assert.equal(mRuns[1]!.binding['deliveredPeerGuide'], true, `${memberId}#2 首公开轮必须记账 deliveredPeerGuide=true`);
      assert.equal(mRuns[2]!.binding['deliveredPeerGuide'], false, `${memberId}#3 未重注轮次记录 false，链内查历史仍命中 true`);
    }
  } finally {
    await env.cleanup();
  }
});

test('契约 1 全场景矩阵：isInlineChild / ask_reply / salon_turn / rework(write|read|handover) / implement / consult 与 full 措辞对齐', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-delta-matrix-'));
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  try {
    const plan = compileCasePlan({
      template: 'review_loop',
      brief: 'MATRIX_FULL_BRIEF_SENTINEL',
      title: 'delta 指引全矩阵测试',
      maxReworks: 2,
      members: [
        {
          id: 'author',
          role: 'author',
          profile: 'worker',
          adapter: 'agy-acp',
          access: 'write',
          canAsk: ['helper'],
          canHandover: ['helper'],
        },
        {
          id: 'rev1',
          role: 'reviewer',
          profile: 'agy-expert',
          adapter: 'agy-acp',
          access: 'read',
        },
        {
          id: 'helper',
          role: 'advisor',
          profile: 'agy-expert',
          adapter: 'agy-acp',
          access: 'read',
        },
      ],
    });

    const wsProbe = await probeWorkspace(repoDir);
    const started = store.startMultiMemberCase({
      requestId: 'req-matrix-start',
      projectId: 'matrix-proj',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: wsProbe,
      planInput: {
        template: 'review_loop',
        brief: plan.brief,
        title: plan.title,
        maxReworks: 2,
        members: plan.members.map((m) => ({
          id: m.id,
          role: m.role,
          profile: m.profile,
          adapter: m.adapter,
          access: m.access,
          canAsk: [...m.canAsk],
          canHandover: [...m.canHandover],
        })),
      },
      compiledPlan: plan,
      instanceId: 'sc-matrix',
      runIdsByMember: { author: 'run-seed-author' },
    });

    // 1. full 模式 implement：验证已补齐「唯一顶层 ovsr-action 围栏」措辞
    const fullImpl = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-seed-author',
      memberId: 'author',
      brief: plan.brief,
      plan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: ['helper'],
      access: 'write',
    });
    assert.ok(fullImpl.rawPrompt.includes('唯一顶层 ```ovsr-action``` JSON 围栏'));
    assert.ok(fullImpl.rawPrompt.includes('{"action":"complete"}'));
    assert.ok(fullImpl.rawPrompt.includes('切勿附带 outcome'));
    assert.ok(fullImpl.rawPrompt.includes('目标白名单'));

    // 结算初始 author，为后续各场景 delta 续聊提供合法 resumedFromRunId
    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-seed-author',
      instanceId: 'sc-matrix',
      status: 'completed',
      reason: 'completed',
      delivery: { payload: { summary: 'v1', effective: true } },
    });

    const reserved = store.reserveCaseRuns({
      caseId: started.caseId,
      segment: 1,
      instanceId: 'sc-matrix',
      kind: 'resume',
      stage: 'rework',
      runs: [
        {
          runId: 'run-rework-write',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'implement',
          access: 'write',
          inputPayload: { turnContext: { stage: 'rework', cycle: 1 } },
        },
        {
          runId: 'run-rework-handover',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'implement',
          access: 'write',
          inputPayload: {
            nextStep: '接手完成边界修复',
            turnContext: { stage: 'rework', via: 'handover', cycle: 1 },
          },
        },
        {
          runId: 'run-rework-read',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            resumeKind: 'continue',
            turnContext: { stage: 'rework', cycle: 1 },
          },
        },
        {
          runId: 'run-impl-ask-return',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'implement',
          access: 'write',
          inputPayload: { turnContext: { stage: 'implement', via: 'ask_return' } },
        },
        {
          runId: 'run-impl-handover',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'implement',
          access: 'write',
          inputPayload: {
            nextStep: '继续收尾实现',
            turnContext: { stage: 'implement', via: 'handover' },
          },
        },
        {
          runId: 'run-impl-read',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            resumeKind: 'continue',
            turnContext: { stage: 'implement' },
          },
        },
        {
          runId: 'run-salon-turn-ask-return',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: { turnContext: { stage: 'salon_turn', via: 'ask_return' } },
        },
        {
          runId: 'run-consult-nonblind',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            independentBlind: false,
            turnContext: { stage: 'consult' },
          },
        },
        {
          runId: 'run-ask-reply-under-rework',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            question: '请确认返工方案中的字段兼容性',
            turnContext: { stage: 'rework', via: 'ask_reply' },
          },
        },
        {
          runId: 'run-inline-child',
          memberId: 'author',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            inlinePeerAsk: true,
            question: '轮内速查接口签名',
            turnContext: { stage: 'rework', via: 'ask_reply' },
          },
        },
      ],
    });
    assert.equal(reserved.ok, true);

    const buildDelta = (runId: string, access?: 'read' | 'write') =>
      buildMultiMemberPromptBundle({
        store,
        caseId: started.caseId,
        segment: 1,
        runId,
        memberId: 'author',
        brief: plan.brief,
        plan,
        runsDir,
        inlinePeerActive: false,
        allowedAskTargets: ['helper'],
        contextMode: 'delta',
        resumedFromRunId: 'run-seed-author',
        ...(access ? { access } : {}),
      }).rawPrompt;

    // 2. rework + write（常规 & handover）
    const reworkWritePrompt = buildDelta('run-rework-write', 'write');
    assert.equal(reworkWritePrompt.includes('MATRIX_FULL_BRIEF_SENTINEL'), false);
    assert.equal(reworkWritePrompt.includes('切勿附带 outcome'), false, 'rework 严禁沿用初次实现禁 outcome 指令');
    for (const outcome of REWORK_OUTCOMES) {
      assert.ok(reworkWritePrompt.includes(`"outcome":"${outcome}"`), `rework(write) 应包含 ${outcome}`);
    }
    assert.ok(reworkWritePrompt.includes('"action":"ask_human"'));
    assert.ok(reworkWritePrompt.includes('继续修订并交付更新'));

    const reworkHandoverPrompt = buildDelta('run-rework-handover', 'write');
    for (const outcome of REWORK_OUTCOMES) {
      assert.ok(reworkHandoverPrompt.includes(`"outcome":"${outcome}"`));
    }
    assert.ok(reworkHandoverPrompt.includes('禁止继续发起 ask_peer 或 handover'));
    assert.ok(reworkHandoverPrompt.includes('"action":"ask_human"'));

    // 3. rework + read（如 rework_disputed -> continue 只读续谈）
    const reworkReadPrompt = buildDelta('run-rework-read', 'read');
    assert.ok(reworkReadPrompt.includes('只读续谈'), 'rework(read) 默认导语与指引须标明只读续谈');
    assert.ok(reworkReadPrompt.includes('不得修改代码或声称已提交补丁'));
    assert.equal(reworkReadPrompt.includes('继续修订并交付更新'), false, '只读续谈不得要求修改代码或交付补丁');
    assert.ok(reworkReadPrompt.includes('"outcome":"disputed"'));
    assert.ok(reworkReadPrompt.includes('"outcome":"no_change"'));
    assert.equal(
      reworkReadPrompt.includes('"outcome":"changed"'),
      false,
      '只读续谈不应诱导输出 changed 示例',
    );
    assert.ok(reworkReadPrompt.includes('"action":"ask_human"'));
    // 验证按该指引输出的 disputed / no_change 均可通过协议阶段校验
    for (const recommended of ['disputed', 'no_change'] as const) {
      const parsed = parseOvsrAction(`只读说明\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"${recommended}"}\n\`\`\``);
      const checked = validateActionForStage(parsed, { stage: 'rework', cycle: 1 });
      assert.equal(checked.ok, true, `rework(read) 推荐的 ${recommended} 必须通过 validateActionForStage`);
    }

    // 4. implement 经 ask_return / handover / read 续谈
    const implAskReturnPrompt = buildDelta('run-impl-ask-return', 'write');
    assert.ok(implAskReturnPrompt.includes('{"action":"complete"}'));
    assert.ok(implAskReturnPrompt.includes('切勿附带 outcome'));
    assert.ok(implAskReturnPrompt.includes('"action":"ask_human"'));

    const implHandoverPrompt = buildDelta('run-impl-handover', 'write');
    assert.ok(implHandoverPrompt.includes('{"action":"complete"}'));
    assert.ok(implHandoverPrompt.includes('切勿附带 outcome'));
    assert.ok(implHandoverPrompt.includes('禁止继续发起 ask_peer 或 handover'));
    assert.ok(implHandoverPrompt.includes('"action":"ask_human"'));

    const implReadPrompt = buildDelta('run-impl-read', 'read');
    assert.ok(implReadPrompt.includes('只读续谈'));
    assert.ok(implReadPrompt.includes('不得修改代码'));
    assert.ok(implReadPrompt.includes('{"action":"complete"}'));
    assert.ok(implReadPrompt.includes('切勿附带 outcome'));
    assert.ok(implReadPrompt.includes('"action":"ask_human"'));

    // 5. salon_turn（含 full 与 delta via=ask_return）
    const salonTurnFullPrompt = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-salon-turn-ask-return',
      memberId: 'author',
      brief: plan.brief,
      plan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: ['helper'],
      access: 'read',
    }).rawPrompt;
    assert.ok(salonTurnFullPrompt.includes('唯一顶层 ```ovsr-action``` JSON 围栏'));
    assert.ok(salonTurnFullPrompt.includes('{"action":"complete"}'));
    assert.ok(salonTurnFullPrompt.includes('不计票'));

    const salonTurnDeltaPrompt = buildDelta('run-salon-turn-ask-return', 'read');
    assert.ok(salonTurnDeltaPrompt.includes('唯一顶层 ```ovsr-action``` JSON 围栏'));
    assert.ok(salonTurnDeltaPrompt.includes('{"action":"complete"}'));
    assert.ok(salonTurnDeltaPrompt.includes('不计票'));
    assert.ok(salonTurnDeltaPrompt.includes('"action":"ask_human"'));
    assert.equal(salonTurnDeltaPrompt.includes('目标白名单'), false);

    // 6. consult（非盲续聊）：保留 ask_human，不注入评审/返工 outcome 枚举
    const consultDeltaPrompt = buildDelta('run-consult-nonblind', 'read');
    assert.ok(consultDeltaPrompt.includes('"action":"ask_human"'));
    for (const outcome of [...REVIEW_OUTCOMES, ...REWORK_OUTCOMES]) {
      assert.equal(
        consultDeltaPrompt.includes(`"outcome":"${outcome}"`),
        false,
        `consult 非盲续聊不得注入不存在的 outcome 枚举：${outcome}`,
      );
    }

    // 7. 优先分流：via=ask_reply（非轮内，父阶段为 rework）绝不注入父阶段 complete/outcome
    const askReplyDeltaPrompt = buildDelta('run-ask-reply-under-rework', 'read');
    assert.ok(askReplyDeltaPrompt.includes('禁止继续发起 ask_peer 或 handover'));
    assert.ok(askReplyDeltaPrompt.includes('"action":"ask_human"'));
    assert.equal(askReplyDeltaPrompt.includes('"action":"complete"'), false, 'ask_reply 不得注入父阶段 complete');
    for (const outcome of REWORK_OUTCOMES) {
      assert.equal(askReplyDeltaPrompt.includes(`"outcome":"${outcome}"`), false);
    }

    // 8. 最高优先分流：isInlineChild=true 严禁注入 ask_human、交接或任何阶段完成动作
    const inlineChildDeltaPrompt = buildDelta('run-inline-child', 'read');
    assert.ok(inlineChildDeltaPrompt.includes('深度 1 轮内只读答疑回合'));
    assert.equal(inlineChildDeltaPrompt.includes('"action":"ask_human"'), false, '轮内子 Run 严禁注入 ask_human 围栏');
    assert.equal(inlineChildDeltaPrompt.includes('"action":"complete"'), false, '轮内子 Run 严禁注入阶段完成动作');
    assert.equal(inlineChildDeltaPrompt.includes('"action":"handover"'), false, '轮内子 Run 严禁注入交接动作');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Wave 1.4 deliveredPeerGuide 闭合记账：resolveUnifiedContext 透传、onStarted 失败防回写、显式 false 不回退与旧版 delta 不误判', async () => {
  // 1. resolveUnifiedContext 完整透传 deliveredPeerGuide（true / false 均不丢键）
  const unifiedTrue = resolveUnifiedContext({
    existingPendingMeta: { deliveredEntryPaths: ['AGENTS.md'], deliveredPeerGuide: true },
  });
  assert.equal(unifiedTrue.ok, true);
  if (unifiedTrue.ok) {
    assert.equal(unifiedTrue.pendingDeliveryMeta.deliveredPeerGuide, true);
  }
  const unifiedFalse = resolveUnifiedContext({
    existingPendingMeta: { deliveredPeerGuide: false },
  });
  assert.equal(unifiedFalse.ok, true);
  if (unifiedFalse.ok) {
    assert.equal(unifiedFalse.pendingDeliveryMeta.deliveredPeerGuide, false);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-peer-guide-acct-'));
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  try {
    const plan = compileCasePlan({
      template: 'salon',
      startMode: 'blind_parallel',
      brief: 'PEER_GUIDE_ACCOUNTING_BRIEF',
      members: [
        { id: 'a1', role: 'peer', profile: 'agy-expert', adapter: 'agy-acp', access: 'read', canAsk: ['a2'] },
        { id: 'a2', role: 'peer', profile: 'agy-expert', adapter: 'agy-acp', access: 'read', canAsk: ['a1'] },
      ],
    });
    const wsProbe = await probeWorkspace(repoDir);
    const started = store.startMultiMemberCase({
      requestId: 'req-pg-acct-1',
      projectId: 'pg-proj',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: wsProbe,
      planInput: {
        template: 'salon',
        startMode: 'blind_parallel',
        brief: plan.brief,
        members: plan.members.map((m) => ({
          id: m.id,
          role: m.role,
          profile: m.profile,
          adapter: m.adapter,
          access: m.access,
          canAsk: [...m.canAsk],
        })),
      },
      compiledPlan: plan,
      instanceId: 'sc-pg',
      runIdsByMember: { a1: 'run-pg-blind-a1', a2: 'run-pg-blind-a2' },
    });

    // 2. onStarted 失败（仅 markBeforeSend，started_at 为 null）后结算附带 deliveredPeerGuide:true -> applySettledRunRowInTx 必须剥离，严禁回写
    store.markBeforeSend({
      runId: 'run-pg-blind-a1',
      instanceId: 'sc-pg',
      binding: { acpSessionId: 's-a1', deliveredPeerGuide: true },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-pg-blind-a1',
      instanceId: 'sc-pg',
      status: 'blocked',
      reason: 'start_record_failed',
      bindingPatch: { acpSessionId: 's-a1', deliveredPeerGuide: true, deliveredEntryPaths: ['AGENTS.md'] },
    });
    const afterStartFail = store.queryRunDetail('run-pg-blind-a1', 'internal_gather')!;
    assert.equal(afterStartFail.startedAt, null);
    assert.equal(
      'deliveredPeerGuide' in afterStartFail.binding,
      false,
      'onStarted 未成功落账时，applySettledRunRowInTx 严禁经终态补丁回写 deliveredPeerGuide',
    );
    assert.equal('deliveredEntryPaths' in afterStartFail.binding, false);

    // 3. 模拟旧版 salon_blind(缺键) -> salon_turn#1(delta 缺键) 连续链：collectResumeDeltaChain 严禁把旧版 delta 误判为已交付
    store.markBeforeSend({ runId: 'run-pg-blind-a2', instanceId: 'sc-pg', binding: { acpSessionId: 's-a2' } });
    store.markStarted({ runId: 'run-pg-blind-a2', instanceId: 'sc-pg', binding: { acpSessionId: 's-a2' } });
    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-pg-blind-a2',
      instanceId: 'sc-pg',
      status: 'completed',
      reason: 'end_turn',
    });

    store.reserveCaseRuns({
      caseId: started.caseId,
      segment: 1,
      instanceId: 'sc-pg',
      kind: 'resume',
      stage: 'salon_turn',
      runs: [
        {
          runId: 'run-legacy-delta-t1',
          memberId: 'a2',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: { turnContext: { stage: 'salon_turn', round: 1 } },
          initialBinding: { resumedFromRunId: 'run-pg-blind-a2', acpSessionId: 's-a2' },
        },
        {
          runId: 'run-explicit-false-full',
          memberId: 'a1',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: { turnContext: { stage: 'salon_turn', round: 1 } },
        },
      ],
    });
    store.markStarted({ runId: 'run-legacy-delta-t1', instanceId: 'sc-pg', binding: { acpSessionId: 's-a2' } });
    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-legacy-delta-t1',
      instanceId: 'sc-pg',
      status: 'completed',
      reason: 'end_turn',
    });
    const legacyDeltaChain = collectResumeDeltaChain({
      store,
      caseId: started.caseId,
      memberId: 'a2',
      resumedFromRunId: 'run-legacy-delta-t1',
      allReplies: [],
    });
    assert.equal(
      legacyDeltaChain.hasDeliveredPeerGuide,
      false,
      '历史旧链中仅含盲审 full 与旧版 salon_turn#1(delta) 缺键时，绝不可误判为已交付白名单',
    );

    // 4. 显式 deliveredPeerGuide:false 的非盲 full 回合绝不触发历史回退
    store.markStarted({
      runId: 'run-explicit-false-full',
      instanceId: 'sc-pg',
      binding: { acpSessionId: 's-a1-full', deliveredPeerGuide: false },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-explicit-false-full',
      instanceId: 'sc-pg',
      status: 'completed',
      reason: 'end_turn',
    });
    const explicitFalseChain = collectResumeDeltaChain({
      store,
      caseId: started.caseId,
      memberId: 'a1',
      resumedFromRunId: 'run-explicit-false-full',
      allReplies: [],
    });
    assert.equal(
      explicitFalseChain.hasDeliveredPeerGuide,
      false,
      '显式 deliveredPeerGuide:false 绝不得触发历史 full 回退',
    );

    // 5. 启用轮内 MCP 与 canHandover 的首次公开 delta：明确同时注入 ovsr-peer/ask_peer、handover 与实际目标名
    const inlinePlan = compileCasePlan({
      template: 'salon',
      brief: 'INLINE_AND_HANDOVER_BRIEF',
      peerMode: 'inline',
      members: [
        { id: 'a1', workerId: 'worker', adapter: 'agy-acp', role: 'expert', access: 'read', canAsk: ['advisor1'], canHandover: ['a2'] },
        { id: 'a2', workerId: 'worker', adapter: 'agy-acp', role: 'expert', access: 'read', canAsk: ['advisor1'] },
        { id: 'advisor1', workerId: 'worker', adapter: 'agy-acp', role: 'advisor', access: 'read', canAsk: [] },
      ],
    });
    const inlineBundle = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-legacy-delta-t1',
      memberId: 'a1',
      brief: 'INLINE_AND_HANDOVER_BRIEF',
      plan: inlinePlan,
      runsDir,
      inlinePeerActive: true,
      allowedAskTargets: ['advisor1'],
      contextMode: 'delta',
      resumedFromRunId: 'run-explicit-false-full',
      access: 'read',
    });
    assert.ok(inlineBundle.rawPrompt.includes('ovsr-peer/ask_peer') && inlineBundle.rawPrompt.includes('[advisor1]'));
    assert.ok(inlineBundle.rawPrompt.includes('"action":"handover"') && inlineBundle.rawPrompt.includes('[a2]'));
    assert.equal(inlineBundle.pendingDeliveryMeta?.deliveredPeerGuide, true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
