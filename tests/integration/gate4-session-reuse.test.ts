// tests/integration/gate4-session-reuse.test.ts — Gate 4.1 离线集成测试：共享会话归属规划器、双键/跨案互斥与精确跨轮 delta 去重（含自产交付补丁省略）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverRunHandlePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  collectResumeDeltaChain,
  planMemberSessionReuse,
} from '@ovsr/sidecar';

function withTempDir(prefix: string): string {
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

function createScriptedCodexRegistry() {
  const startedContexts: DriverStartContextPort[] = [];
  const queue: Array<(ctx: DriverStartContextPort) => Promise<DriverRunHandlePort>> = [];

  const registry = new DriverRegistry({ enableProbeCache: false });
  const fakeCodexAdapter = {
    id: 'codex-gpt',
    label: 'Codex Scripted',
    transport: 'stdio' as const,
    implemented: true,
    capabilities: {
      adapter: 'codex-gpt',
      role: 'gpt' as const,
      stop: 'external' as const,
      inlinePeer: false,
      resumeSession: true,
      supportsImages: false,
      supportsWorktree: true,
      memoryIsolation: 'none' as const,
      defaultMemoryScope: null,
    },
    async probe() {
      return { id: 'codex-gpt', available: true, reason: null, warnings: [], capabilities: this.capabilities };
    },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      startedContexts.push(ctx);
      const fn = queue.shift();
      if (!fn) throw new Error(`No scripted Codex handler for run ${ctx.runId}`);
      return await fn(ctx);
    },
  };
  registry.registerAdapter(fakeCodexAdapter);

  const enqueue = (
    handler: (ctx: DriverStartContextPort) => Promise<{
      readonly threadId?: string;
      readonly turnId?: string;
      readonly status: 'completed' | 'blocked' | 'failed' | 'unknown';
      readonly reason?: string;
      readonly reportText?: string;
      readonly preStartBlocked?: boolean;
      readonly deliver?: boolean;
    }>,
  ) => {
    queue.push(async (ctx) => {
      const settledEvidence: StopEvidence = {
        protocolStop: true,
        forced: false,
        killExit: null,
        exitSeen: true,
        closeSeen: true,
        residualRisk: null,
      };
      const outcomePromise = (async () => {
        const res = await handler(ctx);
        const tid = res.threadId ?? ctx.threadId ?? `thr-${ctx.runId}`;
        const turnId = res.turnId ?? `turn-${ctx.runId}`;
        if (res.deliver !== false && !res.preStartBlocked) {
          await ctx.hooks?.onBound?.({
            ...(ctx.sessionMeta ?? {}),
            threadId: tid,
            ephemeral: ctx.ephemeral === true,
          });
          await ctx.hooks?.onBeforeSend?.({
            binding: { ...(ctx.sessionMeta ?? {}), threadId: tid, ephemeral: ctx.ephemeral === true },
          });
          await ctx.hooks?.onStarted?.({
            binding: {
              ...(ctx.sessionMeta ?? {}),
              threadId: tid,
              turnId,
              ephemeral: ctx.ephemeral === true,
              ...(ctx.pendingDeliveryMeta ?? {}),
            },
          });
        }
        return {
          status: res.status,
          reason: res.reason,
          reportText: res.reportText,
          endTurnReceived: res.status === 'completed',
          preStartBlocked: res.preStartBlocked,
          stopEvidence:
            res.status === 'unknown'
              ? {
                  protocolStop: false,
                  forced: true,
                  killExit: null,
                  exitSeen: false,
                  closeSeen: false,
                  residualRisk: 'process_still_alive' as const,
                }
              : settledEvidence,
          bindingPatch: res.preStartBlocked
            ? { ...(ctx.sessionMeta ?? {}), threadId: tid, ephemeral: ctx.ephemeral === true }
            : {
                ...(ctx.sessionMeta ?? {}),
                threadId: tid,
                turnId,
                ephemeral: ctx.ephemeral === true,
                ...(ctx.pendingDeliveryMeta ?? {}),
              },
        };
      })();
      return {
        runId: ctx.runId,
        capabilities: fakeCodexAdapter.capabilities,
        endTurnReceived: true,
        async stop() {
          return settledEvidence;
        },
        wait() {
          return outcomePromise;
        },
      };
    });
  };

  return { registry, startedContexts, enqueue };
}

test('Gate 4.1：共享会话规划器与跨轮 delta 去重（连续链、指纹冷启、external_thread_activity、已释放 unknown、跨案互斥、AGY 槽位与 Hermes adapter_not_enabled）', async () => {
  const dir = withTempDir('ovsr-g4-session-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);
  const { registry, startedContexts, enqueue } = createScriptedCodexRegistry();
  const agyDirCalls: DriverStartContextPort[] = [];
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
        agyDirCalls.push(ctx);
        await ctrl.triggerBeforeSend({ binding: { acpSessionId: 'acp-s1', geminiDir: ctx.sessionDir ?? '' } });
        await ctrl.triggerStarted();
        ctrl.settle({
          status: 'completed',
          reportText: 'AGY ok\n```ovsr-action\n{"action":"complete"}\n```',
          endTurnReceived: true,
          bindingPatch: { acpSessionId: 'acp-s1', geminiDir: ctx.sessionDir ?? '' },
        });
      },
      defaultScript: {
        autoSettle: true,
        outcome: {
          status: 'completed',
          reportText: 'AGY ok\n```ovsr-action\n{"action":"complete"}\n```',
          endTurnReceived: true,
          bindingPatch: { acpSessionId: 'acp-s1', geminiDir: '' },
        },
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

  const engine = new CaseEngine({ instanceId: 'sc-g4-1', store, drivers: registry, signals, runsDir, worktreesDir });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // 1. 持久非盲 consult：m1 + m2 首轮 seed -> 续聊 delta -> external_thread_activity 退预算 -> 下轮 prior_blocked 冷启
    enqueue(async () => ({
      threadId: 'thr-m1-chain',
      turnId: 'turn-m1-1',
      status: 'completed',
      reportText: 'M1_ROUND_1_SECRET_BODY',
    }));
    enqueue(async () => ({
      threadId: 'thr-m2-chain',
      turnId: 'turn-m2-1',
      status: 'completed',
      reportText: 'M2_ROUND_1_UNIQUE_BODY',
    }));

    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-g4-sess-1',
        brief: 'UNIQUE_BRIEF_TOKEN_G4',
        projectPath: repoDir,
        blind: false,
        ephemeral: false,
        maxRuns: 10,
        scope: ['src/core.ts'],
        members: [
          { id: 'm1', role: 'advisor', adapter: 'codex-gpt', model: 'gpt-5', thoughtLevel: 'high' },
          { id: 'm2', role: 'advisor', adapter: 'codex-gpt', model: 'gpt-5', thoughtLevel: 'high' },
        ],
      },
    })) as { caseId: string; runIds: string[] };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.remainingRuns, 8);
    const run1M1 = store.queryRunDetail(started.runIds[0]!, 'internal_gather')!;
    assert.equal(run1M1.binding['threadId'], 'thr-m1-chain');
    assert.equal(run1M1.turnId, 'turn-m1-1');

    // 跨案线程互斥：Case A 未闭案（waiting），Case B 传裸键 / codex-thread: / threadId 均报 BUSY/session_busy
    for (const conflictInput of [
      { requestId: 'req-cross-1', sessionKey: 'thr-m1-chain' },
      { requestId: 'req-cross-2', sessionKey: 'codex-thread:thr-m1-chain' },
      { requestId: 'req-cross-3', threadId: 'thr-m1-chain', ephemeral: false },
    ]) {
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'dispatch',
            input: {
              ...conflictInput,
              adapter: 'codex-gpt',
              brief: 'cross case conflict',
              projectPath: repoDir,
            },
          }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.BUSY &&
          err.reason === 'session_busy',
      );
    }

    // 第 2 轮 resume(continue, targetMembers:['m1']) -> 自动 resume + delta 去重
    enqueue(async () => ({
      threadId: 'thr-m1-chain',
      turnId: 'turn-m1-2',
      status: 'completed',
      reportText: 'M1_ROUND_2_DELTA_REPLY',
    }));

    const res2 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-g4-res-2',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        next: 'continue',
        targetMembers: ['m1'],
        message: '第二轮补充指令',
      },
    })) as { runIds: string[] };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const ctx2 = startedContexts.find((c) => c.runId === res2.runIds[0]!)!;
    assert.equal(ctx2.threadId, 'thr-m1-chain');
    assert.equal(ctx2.expectedLastTurnId, 'turn-m1-1');
    assert.ok(ctx2.rawPrompt?.includes('同一会话增量续聊'));
    assert.equal(ctx2.rawPrompt?.includes('UNIQUE_BRIEF_TOKEN_G4'), false, 'delta 应省略重复简报');
    assert.equal(ctx2.rawPrompt?.includes('M1_ROUND_1_SECRET_BODY'), false, 'delta 应去重同成员自产答卷');
    assert.ok(ctx2.rawPrompt?.includes('M2_ROUND_1_UNIQUE_BODY'), 'delta 应补充未读同伴答卷');

    const run2Detail = store.queryRunDetail(res2.runIds[0]!, 'internal_gather')!;
    assert.equal(run2Detail.binding['resumedFromRunId'], started.runIds[0]);
    assert.ok(
      Array.isArray(run2Detail.binding['deliveredReplyPostIds']) &&
        (run2Detail.binding['deliveredReplyPostIds'] as number[]).length === 1,
    );

    // 验证连续链已收集自产交付与已读答卷并集
    const allReplies = store.queryAllCaseReplies(started.caseId);
    const chainAfter2 = collectResumeDeltaChain({
      store,
      caseId: started.caseId,
      memberId: 'm1',
      resumedFromRunId: res2.runIds[0]!,
      allReplies,
    });
    assert.deepEqual([...chainAfter2.chainRunIds], [res2.runIds[0], started.runIds[0]]);
    assert.ok(chainAfter2.seenReplyPostIds.size >= 2, '连续链应收集自产 reply + 已投递同伴 reply');

    // 第 3 轮：模拟 external_thread_activity + preStartBlocked:true 退预算，不污染已读记账
    const st2 = store.queryCaseStatus(started.caseId)!;
    const remBeforeExt = st2.remainingRuns;
    enqueue(async () => ({
      threadId: 'thr-m1-chain',
      status: 'blocked',
      reason: 'external_thread_activity',
      preStartBlocked: true,
      deliver: false,
    }));

    const res3 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-g4-res-3',
        caseId: started.caseId,
        expectedRevision: st2.revision,
        next: 'continue',
        targetMembers: ['m1'],
        message: '触发外部线程活动',
      },
    })) as { runIds: string[] };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st3 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st3.remainingRuns, remBeforeExt, 'external_thread_activity 须退还预算');
    const run3Detail = store.queryRunDetail(res3.runIds[0]!, 'internal_gather')!;
    assert.equal(run3Detail.status, 'blocked');
    assert.equal(run3Detail.reason, 'external_thread_activity');
    assert.equal(run3Detail.binding['deliveredReplyPostIds'], undefined, '投递前阻断严禁污染已读记账');

    // 第 4 轮：上轮 blocked -> 本轮必须以 prior_blocked 冷启
    enqueue(async () => ({
      threadId: 'thr-m1-fresh-after-blocked',
      turnId: 'turn-m1-4',
      status: 'completed',
      reportText: 'M1_COLD_START_AFTER_BLOCKED',
    }));
    const res4 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-g4-res-4',
        caseId: started.caseId,
        expectedRevision: st3.revision,
        next: 'continue',
        targetMembers: ['m1'],
        message: '阻断后恢复',
      },
    })) as { runIds: string[] };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const ctx4 = startedContexts.find((c) => c.runId === res4.runIds[0]!)!;
    assert.equal(ctx4.threadId, undefined, 'prior_blocked 冷启不得继续传旧 threadId');
    assert.equal(ctx4.expectedLastTurnId, undefined);
    assert.equal((ctx4.sessionMeta as Record<string, unknown> | undefined)?.['sessionResetReason'], 'prior_blocked');
    assert.ok(ctx4.rawPrompt?.includes('UNIQUE_BRIEF_TOKEN_G4'), '冷启必须回归 full 上下文');

    // 第 5 轮：制造 unknown -> 显式 release -> 下轮必须以 prior_unknown 冷启，严禁越过它复用更早 completed 轮
    const st4 = store.queryCaseStatus(started.caseId)!;
    enqueue(async () => ({
      threadId: 'thr-m1-unk',
      turnId: 'turn-m1-5',
      status: 'unknown',
      reason: 'process_still_alive',
    }));
    const res5 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-g4-res-5',
        caseId: started.caseId,
        expectedRevision: st4.revision,
        next: 'continue',
        targetMembers: ['m1'],
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st5 = store.queryCaseStatus(started.caseId)!;
    assert.deepEqual(st5.unresolvedRunIds, [res5.runIds[0]]);

    const rel5 = (await service.handleCall({
      op: 'dispatch',
      input: {
        action: 'release',
        requestId: 'req-g4-rel-5',
        caseId: started.caseId,
        runId: res5.runIds[0]!,
        expectedRevision: st5.revision,
      },
    })) as { revision: number };

    enqueue(async () => ({
      threadId: 'thr-m1-after-unk',
      turnId: 'turn-m1-6',
      status: 'completed',
      reportText: 'M1_AFTER_RELEASED_UNKNOWN',
    }));
    const res6 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-g4-res-6',
        caseId: started.caseId,
        expectedRevision: rel5.revision,
        next: 'continue',
        targetMembers: ['m1'],
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const ctx6 = startedContexts.find((c) => c.runId === res6.runIds[0]!)!;
    assert.equal(ctx6.threadId, undefined);
    assert.equal((ctx6.sessionMeta as Record<string, unknown> | undefined)?.['sessionResetReason'], 'prior_unknown');

    // 直接验证共享规划器：指纹变更 -> fingerprint_changed；Hermes -> adapter_not_enabled
    const detailAfter6 = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 500 })!;
    const fpChangedPlan = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: detailAfter6,
      runId: 'run-probe-fp',
      memberId: 'm1',
      adapter: 'codex-gpt',
      access: 'read',
      purpose: 'consult',
      model: 'gpt-5-changed',
      thoughtLevel: 'high',
      mode: 'auto',
      cwd: repoDir,
      runInput: { turnContext: { stage: 'consult' } },
    });
    assert.equal(fpChangedPlan.mode, 'seed');
    assert.equal(fpChangedPlan.sessionResetReason, 'fingerprint_changed');

    const hermesPlan = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: detailAfter6,
      runId: 'run-probe-hermes',
      memberId: 'm1',
      adapter: 'hermes-acp',
      access: 'read',
      purpose: 'consult',
      cwd: repoDir,
      runInput: { turnContext: { stage: 'consult' } },
    });
    assert.equal(hermesPlan.mode, 'fresh');
    assert.equal(hermesPlan.sessionResetReason, 'adapter_not_enabled');

    // AGY 持久槽位 m1：目录缺失落 session_dir_missing 禁静默重建；目录存在则命中 resume + delta
    const agyCase = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-g4-agy-1',
        brief: 'AGY slot test',
        projectPath: repoDir,
        blind: false,
        maxRuns: 4,
        members: [
          { id: 'm1', role: 'advisor', adapter: 'agy-acp', model: 'gemini-helium', thoughtLevel: 'high' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(agyCase.caseId)?.state === 'waiting');
    const agyCtx1 = agyDirCalls[0]!;
    assert.equal(agyCtx1.memberSlot, 1);
    assert.equal(agyCtx1.sessionKey, `agy-dir:${agyCase.caseId}:m1`);
    assert.ok(agyCtx1.sessionDir?.endsWith(`gemini-case-${agyCase.caseId}-m1`));

    const agyDetail = store.queryCaseDetail(agyCase.caseId, { viewer: 'internal_gather', limit: 100 })!;
    const agyMissingDir = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: agyDetail,
      runId: 'run-agy-probe-1',
      memberId: 'm1',
      adapter: 'agy-acp',
      access: 'read',
      purpose: 'consult',
      model: 'gemini-helium',
      thoughtLevel: 'high',
      cwd: repoDir,
      worktreesDir,
      runInput: { turnContext: { stage: 'consult' } },
    });
    assert.equal(agyMissingDir.mode, 'seed');
    assert.equal(agyMissingDir.sessionResetReason, 'session_dir_missing');

    fs.mkdirSync(agyCtx1.sessionDir!, { recursive: true });
    const agyResumeOk = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: agyDetail,
      runId: 'run-agy-probe-2',
      memberId: 'm1',
      adapter: 'agy-acp',
      access: 'read',
      purpose: 'consult',
      model: 'gemini-helium',
      thoughtLevel: 'high',
      cwd: repoDir,
      worktreesDir,
      runInput: { turnContext: { stage: 'consult' } },
    });
    assert.equal(agyResumeOk.mode, 'resume');
    assert.equal(agyResumeOk.contextMode, 'delta');
    assert.equal(agyResumeOk.resumeSessionId, 'acp-s1');
    assert.equal(agyResumeOk.resumedFromRunId, agyCase.runIds[0]);

    // 验证 review_loop rework 连续链中本链自产交付省略补丁正文，同时保留评审意见
    enqueue(async () => ({
      threadId: 'thr-rl-author',
      turnId: 'turn-rl-i1',
      status: 'completed',
      reportText: 'Author I1 done\n```ovsr-action\n{"action":"complete"}\n```',
    }));
    enqueue(async () => ({
      threadId: 'thr-rl-rev1',
      turnId: 'turn-rl-r1',
      status: 'completed',
      reportText: 'REVIEWER_CHANGE_REQ_TOKEN\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
    }));
    enqueue(async () => ({
      threadId: 'thr-rl-author',
      turnId: 'turn-rl-i2',
      status: 'completed',
      reportText: 'Author I2 rework done\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
    }));
    enqueue(async () => ({
      threadId: 'thr-rl-rev2',
      turnId: 'turn-rl-r2',
      status: 'completed',
      reportText: 'Approved\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
    }));

    const rl = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-g4-rl-delta',
        policy: 'verify_loop',
        brief: 'RL_BRIEF_UNIQUE_TOKEN',
        projectPath: repoDir,
        maxRuns: 8,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', adapter: 'codex-gpt', model: 'gpt-5', thoughtLevel: 'high' },
          { id: 'r1', role: 'reviewer', adapter: 'codex-gpt', model: 'gpt-5', thoughtLevel: 'high' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const rlDetail = store.queryCaseDetail(rl.caseId, { viewer: 'internal_gather', limit: 200 })!;
    const reviewerRuns = rlDetail.runs.filter((r) => r.memberId === 'r1');
    assert.equal(reviewerRuns.length, 2);
    const firstRevCtx = startedContexts.find((c) => c.runId === reviewerRuns[0]!.runId)!;
    assert.equal(firstRevCtx.ephemeral, true, 'verify_loop 首次 reviewer 必须按 ephemeral:true 启动');
    const firstRevDetail = store.queryRunDetail(reviewerRuns[0]!.runId, 'internal_gather')!;
    assert.equal(firstRevDetail.binding['isolatedBlind'], true);
    assert.equal(firstRevDetail.binding['ephemeralReason'], 'forced_review');
    const authorRuns = rlDetail.runs.filter((r) => r.memberId === 'author');
    assert.equal(authorRuns.length, 2);
    const authorRun2Detail = store.queryRunDetail(authorRuns[1]!.runId, 'internal_gather')!;
    assert.equal(authorRun2Detail.binding['resumedFromRunId'], authorRuns[0]!.runId);
    const i2Ctx = startedContexts.find((c) => c.runId === authorRuns[1]!.runId)!;
    assert.ok(i2Ctx.rawPrompt?.includes('同一会话增量续聊'));
    assert.ok(i2Ctx.rawPrompt?.includes('REVIEWER_CHANGE_REQ_TOKEN'), 'rework 应传入最新评审意见');
    assert.equal(i2Ctx.rawPrompt?.includes('RL_BRIEF_UNIQUE_TOKEN'), false, 'rework delta 应省略重复简报');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
