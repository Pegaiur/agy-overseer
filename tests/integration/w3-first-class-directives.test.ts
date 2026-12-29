// tests/integration/w3-first-class-directives.test.ts — W3 一等协调者指令全链路集成测试（事务回滚、同号重放、16K salon 第二棒与去重、发前失败不误记账、brief 进新盲 Q2、历史兜底、salon 清票屏障）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore, type StoreHandle } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  buildMultiMemberPromptBundle,
  prepareSingleDispatchPromptContext,
} from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('waitUntil 超时');
}

function makeFakeDrivers(
  onStart: (ctx: DriverStartContextPort) => DriverRunHandlePort | Promise<DriverRunHandlePort>,
): DriverRegistryPort {
  const caps = {
    adapter: 'agy-acp',
    role: 'acp',
    stop: 'process' as const,
    inlinePeer: true,
    resumeSession: true,
    supportsImages: true,
    supportsWorktree: true,
    memoryIsolation: 'none' as const,
    defaultMemoryScope: null,
  };
  const makeAdapter = (id: 'agy-acp' | 'codex-gpt'): DriverPort => ({
    id,
    capabilities: { stop: 'process' },
    start: (ctx) => Promise.resolve(onStart(ctx)),
  });
  const map = new Map<string, DriverPort>([
    ['agy-acp', makeAdapter('agy-acp')],
    ['codex-gpt', makeAdapter('codex-gpt')],
  ]);
  return {
    getAdapter: (id) => map.get(id)!,
    hasAdapter: (id) => map.has(id),
    probe: async (id) => ({
      id,
      available: true,
      reason: null,
      warnings: [],
      capabilities: { ...caps, adapter: id, role: id === 'codex-gpt' ? 'gpt' : 'acp' },
    }),
    disposeAll: async () => {},
  };
}

function makeBindingWithDelivered(
  base: Record<string, unknown>,
  ctx: DriverStartContextPort,
): Record<string, unknown> {
  const meta = ctx.pendingDeliveryMeta;
  return {
    ...base,
    ...(meta?.deliveredReplyPostIds?.length ? { deliveredReplyPostIds: [...meta.deliveredReplyPostIds] } : {}),
    ...(meta?.deliveredDirectivePostIds?.length
      ? { deliveredDirectivePostIds: [...meta.deliveredDirectivePostIds] }
      : {}),
    ...(meta?.deliveredEntryPaths ? { deliveredEntryPaths: [...meta.deliveredEntryPaths] } : {}),
    ...(typeof meta?.deliveredPeerGuide === 'boolean' ? { deliveredPeerGuide: meta.deliveredPeerGuide } : {}),
  };
}

test('W3-I1：resumeCaseTx 预留失败原子回滚无孤立 control(resume) 帖，且同号重放严格比对 messageScope', async () => {
  const dir = makeTempDir('ovsr-w3-tx-');
  const projDir = path.join(dir, 'repo');
  fs.mkdirSync(projDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const started = store.startMultiMemberCase({
      requestId: 'req-start-tx',
      instanceId: 'inst-1',
      projectId: 'proj-w3',
      projectRoot: projDir,
      frozenCwd: projDir,
      workspace: { cwd: projDir, checkoutRoot: projDir, checkoutKey: `dir:${projDir}`, repoKey: `dir:${projDir}`, cwdRel: '.', gitState: 'non_git' },
      planInput: {
        template: 'salon',
        brief: '原始议题',
        startMode: 'sequential',
        maxRuns: 3,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
          { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
        ],
      },
    });
    // 暂停以进入 waiting
    const paused = store.pauseCase({
      requestId: 'req-pause-1',
      caseId: started.caseId,
      expectedRevision: 1,
      reason: 'manual_pause',
    });
    const postsBefore = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!.posts.length;

    // 1. 预留构建器抛错 -> 整笔回滚，绝不残留孤立 control(resume) 帖，revision/segment 保持原值
    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'req-resume-atomic',
          caseId: started.caseId,
          expectedRevision: paused.revision,
          message: '测试原子回滚',
          messageScope: 'public',
          buildReserveInput: () => {
            throw new ContractError(ERROR_CODES.BUSY, '模拟锁冲突', { reason: 'workspace_busy' });
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );
    const afterFail = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    assert.equal(afterFail.posts.length, postsBefore, '回滚后不得残留孤立 control(resume) 帖');
    assert.equal(afterFail.revision, paused.revision);
    assert.equal(afterFail.segment, 1);
    assert.equal(store.queryRequest('req-resume-atomic', 'internal_gather'), null);

    // 2. 用同一 requestId 正常恢复 -> 成功落唯一 control(resume) 帖并回填 receipt_json，Run 仅存 directivePostId
    let capturedDirectivePostId: number | undefined;
    const ok = store.resumeCase({
      requestId: 'req-resume-atomic',
      caseId: started.caseId,
      expectedRevision: paused.revision,
      message: '  规范化指令正文  ',
      messageScope: 'public',
      buildReserveInput: ({ caseId, segment, plan, directivePostId }) => {
        capturedDirectivePostId = directivePostId;
        return {
          caseId,
          segment,
          instanceId: 'inst-1',
          kind: 'resume',
          stage: plan.stage,
          triggerPost: { kind: 'note', toMembers: [...plan.targetMembers], payload: { kind: 'resume_turn', stage: plan.stage } },
          runs: plan.targetMembers.map((memberId) => ({
            memberId,
            adapter: 'agy-acp',
            purpose: 'consult',
            access: 'read',
            inputPayload: { brief: '原始议题', ...(directivePostId !== undefined ? { directivePostId } : {}) },
          })),
        };
      },
    });
    assert.equal(ok.replayed, false);
    assert.equal(typeof ok.directivePostId, 'number');
    assert.equal(ok.directivePostId, capturedDirectivePostId);
    assert.equal(ok.messageScope, 'public');

    const ctrl = store.queryRequest('req-resume-atomic', 'internal_gather')!;
    assert.equal(ctrl.postId, ok.directivePostId);
    assert.equal(ctrl.payload['message'], '规范化指令正文');
    assert.equal(ctrl.payload['messageScope'], 'public');
    assert.equal(ctrl.receipt['directivePostId'], ok.directivePostId);
    assert.equal(ctrl.receipt['messageScope'], 'public');
    const reservedRun = store.queryRunDetail(ok.runIds![0]!, 'internal_gather')!;
    assert.equal(reservedRun.input['directivePostId'], ok.directivePostId);
    assert.equal('resumeMessage' in reservedRun.input, false, '新 Run 严禁再向 input.resumeMessage 拷贝正文');

    // 3. 同号重放一致 -> replayed: true；messageScope 不同或省略 -> REQUEST_CONFLICT
    const replayed = store.resumeCase({
      requestId: 'req-resume-atomic',
      caseId: started.caseId,
      expectedRevision: paused.revision,
      message: '规范化指令正文',
      messageScope: 'public',
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.directivePostId, ok.directivePostId);
    assert.equal(replayed.messageScope, 'public');

    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'req-resume-atomic',
          caseId: started.caseId,
          expectedRevision: paused.revision,
          message: '规范化指令正文',
          messageScope: 'turn',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'req-resume-atomic',
          caseId: started.caseId,
          expectedRevision: paused.revision,
          message: '规范化指令正文',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-I2：salon 第二棒直达 16,384 字零截断指令、跨轮 delta 零重复注入，且发前失败绝不误记 deliveredDirectivePostIds', async () => {
  const dir = makeTempDir('ovsr-w3-salon16k-');
  const projDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'worktrees');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  const capturedPrompts: Array<{ readonly runId: string; readonly memberId: string; readonly segment: number; readonly rawPrompt: string }> = [];
  let failP2OnceBeforeStart = true;
  let turnCounter = 0;

  const drivers = makeFakeDrivers((ctx) => {
    capturedPrompts.push({
      runId: ctx.runId,
      memberId: ctx.memberId,
      segment: ctx.segment,
      rawPrompt: ctx.rawPrompt ?? '',
    });
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: true,
      stop: async () => null,
      wait: async (): Promise<DriverRunOutcomePort> => {
        const myTurn = ++turnCounter;
        const threadId = ctx.threadId ?? `thr-${ctx.memberId}`;
        // 在第 2 段 p2 首次尝试时模拟发前失败（onBound/onBeforeSend 均企图写入 deliveredDirectivePostIds，未调用 onStarted）
        if (ctx.segment === 2 && ctx.memberId === 'p2' && failP2OnceBeforeStart) {
          failP2OnceBeforeStart = false;
          await ctx.hooks?.onBound?.({ threadId, deliveredDirectivePostIds: [999] });
          await ctx.hooks?.onBeforeSend?.({
            binding: { threadId, deliveredDirectivePostIds: [999] },
          });
          return {
            status: 'blocked',
            reason: 'pre_start_sim',
            preStartBlocked: true,
            bindingPatch: { deliveredDirectivePostIds: [999] },
          };
        }

        await ctx.hooks?.onBeforeSend?.({
          binding: { threadId, deliveredDirectivePostIds: [999] },
        });
        await ctx.hooks?.onStarted?.({
          activityText: 'started',
          binding: makeBindingWithDelivered(
            {
              threadId,
              turnId: `turn-${myTurn}`,
              ...(ctx.sessionMeta ?? {}),
            },
            ctx,
          ),
        });

        // segment 1: p1 完成并触发暂停（ask_human）或我们让 p1 发起 ask_human 以便宿主 resume(message)
        if (ctx.segment === 1 && ctx.memberId === 'p1') {
          return {
            status: 'completed',
            reportText: '首轮完成，进入待命前暂停讨论。\n```ovsr-action\n{"action":"ask_human","question":"请指示本轮讨论方向"}\n```',
          };
        }
        // segment 2 p1：完成不收敛（隐式），进入 p2（触发发前失败）
        if (ctx.segment === 2 && ctx.memberId === 'p1') {
          return {
            status: 'completed',
            reportText: `p1 在段 2 已读指令并发表大段分析：${'评'.repeat(4000)}`,
          };
        }
        // segment 3 p2：重试成功，完成不收敛（隐式） -> 自动回绕进入段 3 新一轮 p1（delta！）-> p2（delta！）-> 双方显式 complete 收敛
        if (ctx.segment === 3 && ctx.memberId === 'p2') {
          const p2CountInSeg3 = capturedPrompts.filter((p) => p.segment === 3 && p.memberId === 'p2').length;
          if (p2CountInSeg3 === 1) {
            return {
              status: 'completed',
              reportText: 'p2 首次成功收到 16K 指令，继续进入下一轮核对。',
            };
          }
          return {
            status: 'completed',
            reportText: 'p2 第二次 delta 收敛。\n```ovsr-action\n{"action":"complete"}\n```',
          };
        }
        return {
          status: 'completed',
          reportText: 'p1 delta 收敛。\n```ovsr-action\n{"action":"complete"}\n```',
        };
      },
    };
  });

  const engine = new CaseEngine({
    instanceId: 'inst-w3-2',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir,
  });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-salon-16k-start',
        template: 'salon',
        startMode: 'sequential',
        salonEnd: 'unanimous',
        maxRuns: 10,
        projectPath: projDir,
        brief: '原始圆桌简报',
        members: [
          { id: 'p1', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
          { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;

    // 宿主以显式 public 注入精确 16,384 汉字指令
    const msg16k = `【十六千头标】${'核'.repeat(16370)}【十六千尾标】`;
    assert.equal(msg16k.length, 16384);

    const r2 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-salon-16k-resume',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        message: msg16k,
        messageScope: 'public',
      },
    })) as { directivePostId: number; messageScope: string; runIds: string[] };

    assert.equal(r2.messageScope, 'public');
    // 等待 seg 2 p1 完成 -> p2 发前失败 -> case 落 waiting
    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 2 && s.state === 'waiting';
    });

    // 验证发前失败的 p2 Run 绝对未记账 deliveredDirectivePostIds
    const seg2P2Prompt = capturedPrompts.find((p) => p.segment === 2 && p.memberId === 'p2')!;
    const seg2P2Run = store.queryRunDetail(seg2P2Prompt.runId, 'internal_gather')!;
    assert.equal(seg2P2Run.binding['deliveredDirectivePostIds'], undefined, '发前失败严禁记账 deliveredDirectivePostIds');

    // 验证 seg 2 p1 完整收到 16,384 字零截断且已落账
    const seg2P1Prompt = capturedPrompts.find((p) => p.segment === 2 && p.memberId === 'p1')!;
    assert.ok(seg2P1Prompt.rawPrompt.includes(msg16k), '首棒 p1 必须收到完整 16,384 字指令');
    const seg2P1Run = store.queryRunDetail(seg2P1Prompt.runId, 'internal_gather')!;
    assert.deepEqual(seg2P1Run.binding['deliveredDirectivePostIds'], [r2.directivePostId]);

    // 恢复 seg 3（无新 message），重跑 p2 -> p2 必须完整收到 16,384 字零截断，且随后 delta 轮 p1/p2 零重复注入！
    const st2 = store.queryCaseStatus(started.caseId)!;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-salon-16k-retry-p2',
        caseId: started.caseId,
        expectedRevision: st2.revision,
      },
    });

    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 3 && s.state === 'waiting' && s.exit?.reason === 'salon_converged';
    });

    const seg3P2First = capturedPrompts.filter((p) => p.segment === 3 && p.memberId === 'p2')[0]!;
    assert.ok(seg3P2First.rawPrompt.includes(msg16k), '第二棒 p2 必须完整直达 16,384 字指令零截断');
    const seg3P2FirstRun = store.queryRunDetail(seg3P2First.runId, 'internal_gather')!;
    assert.deepEqual(seg3P2FirstRun.binding['deliveredDirectivePostIds'], [r2.directivePostId]);

    // seg 3 后续回绕轮 p1 (delta) 与 p2 (delta) 严禁重复注入 msg16k！
    const seg3P1Delta = capturedPrompts.find((p) => p.segment === 3 && p.memberId === 'p1')!;
    const seg3P2Delta = capturedPrompts.filter((p) => p.segment === 3 && p.memberId === 'p2')[1]!;
    assert.ok(seg3P1Delta.rawPrompt.includes('[同一会话增量续聊]'), 'p1 应走 delta 连续链');
    assert.equal(seg3P1Delta.rawPrompt.includes('【十六千头标】'), false, 'p1 同连续链严禁重复注入已送达指令');
    assert.ok(seg3P2Delta.rawPrompt.includes('[同一会话增量续聊]'), 'p2 应走 delta 连续链');
    assert.equal(seg3P2Delta.rawPrompt.includes('【十六千头标】'), false, 'p2 同连续链严禁重复注入已送达指令');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-I3：brief 进新盲 Q2 不污染原 Q1 且不覆写 cases.brief；历史旧案 input.resumeMessage 兜底有效', async () => {
  const dir = makeTempDir('ovsr-w3-brief-');
  const projDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  const promptsByRun = new Map<string, string>();
  let failRev2InQ1 = true;

  const drivers = makeFakeDrivers((ctx) => {
    promptsByRun.set(ctx.runId, ctx.rawPrompt ?? '');
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: true,
      stop: async () => null,
      wait: async (): Promise<DriverRunOutcomePort> => {
        await ctx.hooks?.onStarted?.({
          activityText: 'started',
          binding: makeBindingWithDelivered({}, ctx),
        });
        if (ctx.memberId === 'c2' && failRev2InQ1) {
          failRev2InQ1 = false;
          return { status: 'failed', reason: 'transient_fail' };
        }
        return { status: 'completed', reportText: `${ctx.memberId} 盲审意见完毕。` };
      },
    };
  });

  const engine = new CaseEngine({ instanceId: 'inst-w3-3', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    const originalBrief = '不可覆写的原始委托简报';
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-blind-brief-start',
        template: 'consult',
        independentReview: true,
        maxRuns: 8,
        projectPath: projDir,
        brief: originalBrief,
        members: [
          { id: 'c1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
          { id: 'c2', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
        ],
      },
    })) as { caseId: string; solicitPostId: number };

    // 等待 Q1 部分失败 -> failed_incomplete
    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.state === 'waiting' && s.blockingBlind.state === 'failed_incomplete';
    });
    const stQ1Fail = store.queryCaseStatus(started.caseId)!;
    const q1Id = started.solicitPostId;

    // 1. 企图对原盲审 Q1 补跑附加 message -> Fail-Closed 拒收
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-q1-tamper',
            caseId: started.caseId,
            expectedRevision: stQ1Fail.revision,
            message: '企图篡改 Q1',
            messageScope: 'brief',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'reuse_solicit_forbids_message',
    );

    // 2. 显式 next='review' + messageScope='brief' 开启新盲 Q2
    const q2Resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-q2-brief',
        caseId: started.caseId,
        expectedRevision: stQ1Fail.revision,
        next: 'review',
        message: '新增共同验收约束：必须核查并发幂等',
        messageScope: 'brief',
      },
    })) as { directivePostId: number; messageScope: string; runIds: string[] };

    assert.equal(q2Resumed.messageScope, 'brief');
    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 2 && s.state === 'waiting' && s.exit?.reason === 'consult_gathered';
    });

    // 验证 cases.brief 绝对未被修改，且 Q2.id > directivePostId > Q1.id
    const detailAfterQ2 = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    assert.equal(detailAfterQ2.brief, originalBrief, '严禁覆写 cases.brief');
    assert.ok(detailAfterQ2.currentQ > q2Resumed.directivePostId);
    assert.ok(q2Resumed.directivePostId > q1Id);

    // 验证 Q2 双席均收到 [共同约束补充]
    for (const rid of q2Resumed.runIds) {
      const p = promptsByRun.get(rid) ?? '';
      assert.ok(p.includes('[共同约束补充]'), '新盲 Q2 必须注入共同约束附加段');
      assert.ok(p.includes('新增共同验收约束：必须核查并发幂等'));
      assert.ok(p.includes(originalBrief), '原始委托简报仍完整保留');
    }

    // 验证原 Q1 历史 Run 按当前最新帖子集合重算 prompt 仍严禁吸收晚于 Q1 的 #directivePostId
    const q1FirstRunId = detailAfterQ2.runs.find((r) => r.segment === 1)!.runId;
    const q1Recomputed = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: q1FirstRunId,
      memberId: 'c1',
      brief: originalBrief,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.equal(
      q1Recomputed.rawPrompt.includes('新增共同验收约束：必须核查并发幂等'),
      false,
      '创建时间早于控制帖的既有盲审 Q1 补卷绝不得吸收新 brief 约束',
    );

    // 3. 历史旧案 input.resumeMessage 只读兜底验证（single + multi 双路径）
    const singleStarted = store.startCase({
      requestId: 'req-legacy-single',
      instanceId: 'inst-w3-3',
      projectId: 'proj-w3',
      projectRoot: projDir,
      frozenCwd: projDir,
      workspace: { cwd: projDir, checkoutRoot: projDir, checkoutKey: `dir:${projDir}`, repoKey: `dir:${projDir}`, cwdRel: '.', gitState: 'non_git' },
      title: '历史旧案',
      brief: '旧案简报',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: '{"legacy":true}',
      inputPayload: { brief: '旧案简报', resumeMessage: '来自旧案的残留指令' },
    });
    const singlePrompt = prepareSingleDispatchPromptContext({
      store,
      caseId: singleStarted.caseId,
      segment: 1,
      brief: '旧案简报',
      resumeMessage: '来自旧案的残留指令',
    });
    assert.ok(singlePrompt.rawPrompt.includes('[协调者补充指令]\n来自旧案的残留指令'));
    const multiLegacyPrompt = buildMultiMemberPromptBundle({
      store,
      caseId: singleStarted.caseId,
      segment: 1,
      runId: singleStarted.runId,
      memberId: 'm1',
      brief: '旧案简报',
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.ok(multiLegacyPrompt.rawPrompt.includes('[协调者补充指令]\n来自旧案的残留指令'));
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-I4：salon 端到端清票屏障 — 新 public/brief 裁决清旧票防假收敛，turn 与无正文恢复保留旧票正常收敛', async () => {
  const runSalonBarrierScenario = async (
    resumeExtra: { readonly message?: string; readonly messageScope?: 'turn' | 'public' | 'brief' },
  ): Promise<{ readonly exitReason: string | null; readonly p2Prompt: string }> => {
    const dir = makeTempDir('ovsr-w3-barrier-');
    const projDir = path.join(dir, 'repo');
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    const store: StoreHandle = await openStore(path.join(dir, 'overseer-v4.sqlite'));
    const signals = createSignalsStore(path.join(dir, 'signals'));

    let p2Prompt = '';
    let p2Calls = 0;

    const drivers = makeFakeDrivers((ctx) => {
      if (ctx.memberId === 'p2') p2Prompt = ctx.rawPrompt ?? '';
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        stop: async () => null,
        wait: async (): Promise<DriverRunOutcomePort> => {
          await ctx.hooks?.onStarted?.({
            activityText: 'started',
            binding: makeBindingWithDelivered({}, ctx),
          });
          if (ctx.segment === 1 && ctx.memberId === 'p1') {
            return {
              status: 'completed',
              reportText: 'p1 显式同意收敛。\n```ovsr-action\n{"action":"complete"}\n```',
            };
          }
          if (ctx.segment === 1 && ctx.memberId === 'p2') {
            return {
              status: 'completed',
              reportText: 'p2 提问暂停。\n```ovsr-action\n{"action":"ask_human","question":"需要人类确认细节"}\n```',
            };
          }
          if (ctx.memberId === 'p2') {
            p2Calls += 1;
            return {
              status: 'completed',
              reportText: `p2 第 ${p2Calls} 次投票完成。\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
            };
          }
          // 若清票生效，会轮转到下一轮 p1；此处让 p1 发起 ask_human 停止以可观测非收敛结果
          return {
            status: 'completed',
            reportText: 'p1 再次发言（证明未假收敛）。\n```ovsr-action\n{"action":"ask_human","question":"已按新裁决重审"}\n```',
          };
        },
      };
    });

    const engine = new CaseEngine({ instanceId: 'inst-w3-4', store, drivers, signals, runsDir });
    const service = new SidecarService({ engine, store, drivers, runsDir });

    try {
      const started = (await service.handleCall({
        op: 'case',
        input: {
          action: 'start',
          requestId: 'req-b-start',
          template: 'salon',
          startMode: 'sequential',
          salonEnd: 'unanimous',
          maxRuns: 8,
          projectPath: projDir,
          brief: '清票屏障测试议题',
          members: [
            { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
            { id: 'p2', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
          ],
        },
      })) as { caseId: string };

      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
      const st1 = store.queryCaseStatus(started.caseId)!;
      assert.equal(st1.exit?.reason, 'ask_human');

      await service.handleCall({
        op: 'case',
        input: {
          action: 'resume',
          requestId: 'req-b-resume',
          caseId: started.caseId,
          expectedRevision: st1.revision,
          ...resumeExtra,
        },
      });

      await waitUntil(() => {
        const s = store.queryCaseStatus(started.caseId);
        return s?.segment === 2 && s.state === 'waiting';
      });
      const finalStatus = store.queryCaseStatus(started.caseId)!;
      return { exitReason: finalStatus.exit?.reason ?? null, p2Prompt };
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  // 1. 新 public 裁决 -> 清 p1 旧票 -> 不得假收敛（进入下一轮 p1 发言落 ask_human）
  const publicRes = await runSalonBarrierScenario({ message: '新增公共裁决：改用双阶段校验', messageScope: 'public' });
  assert.equal(publicRes.exitReason, 'ask_human', '新 public 裁决必须清掉 p1 旧票，禁止假收敛');
  assert.ok(publicRes.p2Prompt.includes('新增公共裁决：改用双阶段校验'));

  // 2. 新 brief 裁决 -> 清 p1 旧票 -> 不得假收敛
  const briefRes = await runSalonBarrierScenario({ message: '新增共同约束：补齐审计日志', messageScope: 'brief' });
  assert.equal(briefRes.exitReason, 'ask_human', '新 brief 裁决必须清掉 p1 旧票，禁止假收敛');
  assert.ok(briefRes.p2Prompt.includes('新增共同约束：补齐审计日志'));

  // 3. turn 恢复（answer_human 默认 turn）-> 保留 p1 旧票 -> p2 显式 complete 直接收敛 salon_converged
  const turnRes = await runSalonBarrierScenario({ message: '答复 p2：保持原方案' });
  assert.equal(turnRes.exitReason, 'salon_converged', 'turn 恢复必须保留 p1 旧票并正常收敛');

  // 4. 无正文恢复 -> 保留 p1 旧票 -> p2 显式 complete 直接收敛 salon_converged
  const emptyRes = await runSalonBarrierScenario({});
  assert.equal(emptyRes.exitReason, 'salon_converged', '无正文恢复必须保留 p1 旧票并正常收敛');
});
