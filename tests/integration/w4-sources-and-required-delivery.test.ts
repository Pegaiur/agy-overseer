// tests/integration/w4-sources-and-required-delivery.test.ts — Wave 4 集成测：受理期 sources[] 预检零副作用、确定性展开与冻结重放、盲审零锚定、运行期 required_artifact_too_large 故障归属/退款/hold恢复/兄弟保护、ask_peer 4000字/ask_reply 中性背景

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
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, type SidecarServiceOptions } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('waitUntil 超时');
}

function makeBindingWithDelivered(
  base: Record<string, unknown>,
  ctx: DriverStartContextPort,
): Record<string, unknown> {
  const meta = ctx.pendingDeliveryMeta;
  return {
    ...base,
    ...(meta?.deliveredReplyPostIds?.length ? { deliveredReplyPostIds: [...meta.deliveredReplyPostIds] } : {}),
    ...(meta?.deliveredDirectivePostIds?.length ? { deliveredDirectivePostIds: [...meta.deliveredDirectivePostIds] } : {}),
    ...(meta?.deliveredSourceKeys?.length ? { deliveredSourceKeys: [...meta.deliveredSourceKeys] } : {}),
    ...(meta?.deliveredEntryPaths ? { deliveredEntryPaths: [...meta.deliveredEntryPaths] } : {}),
    ...(typeof meta?.deliveredPeerGuide === 'boolean' ? { deliveredPeerGuide: meta.deliveredPeerGuide } : {}),
  };
}

function makeFakeDrivers(
  onStart: (ctx: DriverStartContextPort) => DriverRunHandlePort | Promise<DriverRunHandlePort>,
): DriverRegistryPort {
  const baseCaps = {
    stop: 'process' as const,
    inlinePeer: true,
    resumeSession: true,
    supportsImages: true,
    supportsWorktree: true,
    memoryIsolation: 'none' as const,
    defaultMemoryScope: null,
  };
  const makeAdapter = (id: 'agy-acp' | 'codex-gpt' | 'hermes-acp'): DriverPort => ({
    id,
    capabilities: { stop: 'process' },
    start: (ctx) => Promise.resolve(onStart(ctx)),
  });
  const map = new Map<string, DriverPort>([
    ['agy-acp', makeAdapter('agy-acp')],
    ['codex-gpt', makeAdapter('codex-gpt')],
    ['hermes-acp', makeAdapter('hermes-acp')],
  ]);
  return {
    getAdapter: (id) => map.get(id)!,
    hasAdapter: (id) => map.has(id),
    probe: async (id) => ({
      id,
      available: true,
      reason: null,
      warnings: [],
      capabilities: {
        ...baseCaps,
        adapter: id,
        role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
        inlinePeer: id !== 'codex-gpt',
        resumeSession: id !== 'hermes-acp',
      },
    }),
    disposeAll: async () => {},
  };
}

function makeSimpleHandle(
  ctx: DriverStartContextPort,
  outcome: DriverRunOutcomePort,
  bindingBase: Record<string, unknown> = {},
): DriverRunHandlePort {
  const runBinding = makeBindingWithDelivered(bindingBase, ctx);
  return {
    runId: ctx.runId,
    capabilities: { stop: 'process' },
    endTurnReceived: true,
    wait: async () => {
      await ctx.hooks?.onStarted?.({ activityText: 'started', binding: runBinding });
      return { ...outcome, bindingPatch: { ...runBinding, ...(outcome.bindingPatch ?? {}) } };
    },
    stop: async () => null,
  };
}

test('W4-I1：受理期 sources[] 超限/盲审未公开/跨检出均在建树与占写锁前拦截（TOO_LARGE、零建树、零锁、零入库）', async () => {
  const dir = makeTempDir('ovsr-w4-precheck-');
  const repoA = path.join(dir, 'repo-a');
  const repoB = path.join(dir, 'repo-b');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let worktreeCreateCalls = 0;
  const fakeWorktreeManager = {
    createWorktree: async () => {
      worktreeCreateCalls += 1;
      throw new Error('should_never_create_worktree_before_source_freeze');
    },
  } as unknown as NonNullable<SidecarServiceOptions['worktreeManager']>;

  let seq = 0;
  let failBlindB2Once = true;
  const drivers = makeFakeDrivers((ctx) => {
    seq += 1;
    const text = ctx.rawPrompt ?? ctx.brief ?? '';
    if (text.includes('上游未公开盲审') && ctx.memberId === 'b2' && failBlindB2Once) {
      failBlindB2Once = false;
      return makeSimpleHandle(ctx, { status: 'failed', reason: 'mock_fail', summary: 'b2-fail' });
    }
    const isHuge = text.includes('MAKE_HUGE_REPORT');
    const reportText = isHuge
      ? `HUGE_BEGIN_${'Z'.repeat(66_000)}_END\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``
      : `OK_REPORT_${seq}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``;
    return makeSimpleHandle(ctx, { status: 'completed', reportText, summary: `ok-${seq}` });
  });

  const engine = new CaseEngine({
    instanceId: 'sc-w4-pre',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir,
    worktreeManager: fakeWorktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir,
    worktreeManager: fakeWorktreeManager,
    probeWorkspaceFn: async (cwd) => ({
      cwd,
      checkoutRoot: cwd,
      checkoutKey: `dir:${cwd}`,
      repoKey: `dir:${cwd}`,
      cwdRel: '.',
      gitState: 'git',
    }),
  });

  try {
    const hugeUp = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-up-huge',
        brief: 'MAKE_HUGE_REPORT',
        projectPath: repoA,
        adapter: 'agy-acp',
        purpose: 'research',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(hugeUp.caseId)?.state === 'closed');

    const blindUp = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-up-blind',
        template: 'consult',
        brief: '上游未公开盲审',
        projectPath: repoA,
        independentReview: true,
        members: [
          { id: 'b1', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'b2', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(blindUp.caseId)?.state === 'waiting');
    const blindDetail = store.queryCaseDetailAllPosts(blindUp.caseId, { viewer: 'internal_gather' })!;
    const hiddenReplyPost = blindDetail.posts.find((p) => p.kind === 'reply')!;

    const otherRepoUp = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-up-repo-b',
        brief: 'repoB 正常产出',
        projectPath: repoB,
        adapter: 'agy-acp',
        purpose: 'research',
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(otherRepoUp.caseId)?.state === 'closed');

    const casesBefore = store.queryCaseListView({ limit: 50 }).cases.length;

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-down-too-large-single',
            brief: '下游写案',
            projectPath: repoA,
            adapter: 'agy-acp',
            purpose: 'implement',
            isolation: 'worktree',
            sources: [{ runId: hugeUp.runId }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.TOO_LARGE,
    );

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-down-too-large-multi',
            template: 'review_loop',
            brief: '下游多代理写审',
            projectPath: repoA,
            isolation: 'worktree',
            sources: [{ runId: hugeUp.runId }],
            members: [
              { id: 'author', role: 'author', workerId: 'worker', adapter: 'agy-acp' },
              { id: 'rev1', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.TOO_LARGE,
    );

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-down-blind-case',
            brief: '企图读未公开盲卷',
            projectPath: repoA,
            adapter: 'agy-acp',
            purpose: 'implement',
            isolation: 'worktree',
            sources: [{ caseId: blindUp.caseId }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'blind_review_pending',
    );
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-down-blind-post',
            brief: '企图读未公开盲帖',
            projectPath: repoA,
            adapter: 'agy-acp',
            purpose: 'implement',
            isolation: 'worktree',
            sources: [{ postId: hiddenReplyPost.id }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'blind_review_pending',
    );

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-down-cross-checkout',
            brief: '企图跨检出引用',
            projectPath: repoA,
            adapter: 'agy-acp',
            purpose: 'implement',
            isolation: 'worktree',
            sources: [{ caseId: otherRepoUp.caseId }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
    );

    assert.equal(worktreeCreateCalls, 0, '受理期 sources[] 拦截必须在创建工作树之前完成');
    assert.equal(store.queryCaseListView({ limit: 50 }).cases.length, casesBefore, '受理期拦截严禁落库新建 Case');
    assert.equal(store.queryRequest('req-down-too-large-single'), null);
    assert.equal(store.queryRequest('req-down-too-large-multi'), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W4-I2：sources[] 确定性展开（salon/盲审consult/single）、冻结重放不漂移、review_loop 零盲审锚定与 deliveredSourceKeys 跨轮零重复', async () => {
  const dir = makeTempDir('ovsr-w4-sources-');
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const promptsByRun = new Map<string, { memberId: string; prompt: string }>();
  let reviewCount = 0;

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const promptText = ctx.rawPrompt ?? ctx.brief ?? '';
    const briefText = ctx.brief ?? promptText;
    promptsByRun.set(ctx.runId, { memberId: rd.memberId, prompt: promptText });

    const agyDir = ctx.sessionDir ?? path.join(worktreesDir, 'sessions', ctx.runId);
    fs.mkdirSync(agyDir, { recursive: true });
    const sessionBinding =
      rd.adapter === 'agy-acp'
        ? { acpSessionId: `acp-${rd.caseId}-${rd.memberId}`, geminiDir: agyDir }
        : { threadId: `thr-${rd.caseId}-${rd.memberId}`, turnId: `turn-${ctx.runId}` };

    if (briefText.includes('UPSTREAM_SALON')) {
      return makeSimpleHandle(
        ctx,
        {
          status: 'completed',
          reportText: `SALON_CONVERGED_${rd.memberId}_TOKEN\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
          summary: `salon-${rd.memberId}`,
        },
        sessionBinding,
      );
    }
    if (briefText.includes('UPSTREAM_CONSULT')) {
      return makeSimpleHandle(
        ctx,
        {
          status: 'completed',
          reportText: `CONSULT_GATHER_${rd.memberId}_TOKEN\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
          summary: `consult-${rd.memberId}`,
        },
        sessionBinding,
      );
    }
    if (briefText.includes('DOWNSTREAM_RL')) {
      if (rd.memberId === 'rev1') {
        reviewCount += 1;
        const action =
          reviewCount === 1
            ? '{"action":"complete","outcome":"changes_requested","message":"首审需返工"}'
            : '{"action":"complete","outcome":"approve","message":"复审通过"}';
        return makeSimpleHandle(
          ctx,
          {
            status: 'completed',
            reportText: `REVIEW_ROUND_${reviewCount}\n\n\`\`\`ovsr-action\n${action}\n\`\`\``,
            summary: `rev-${reviewCount}`,
          },
          sessionBinding,
        );
      }
      const runBinding = makeBindingWithDelivered(sessionBinding, ctx);
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        wait: async () => {
          await ctx.hooks?.onStarted?.({ activityText: 'started', binding: runBinding });
          ctx.hooks?.onActivity?.('edit_file', 'edit_file', 'tool_call');
          const tcStage = (rd.input['turnContext'] as { stage?: string } | undefined)?.stage;
          const actionJson =
            tcStage === 'rework'
              ? '{"action":"complete","outcome":"changed"}'
              : '{"action":"complete"}';
          return {
            status: 'completed',
            reportText: `AUTHOR_TURN_${rd.runId}\n\n\`\`\`ovsr-action\n${actionJson}\n\`\`\``,
            summary: `author-${rd.runId}`,
            bindingPatch: runBinding,
          };
        },
        stop: async () => null,
      };
    }
    return makeSimpleHandle(
      ctx,
      {
        status: 'completed',
        reportText: `SINGLE_DELIVERY_TOKEN\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
        summary: 'single-ok',
      },
      sessionBinding,
    );
  });

  const engine = new CaseEngine({
    instanceId: 'sc-w4-src',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir,
    probeWorkspaceFn: async (cwd) => ({
      cwd,
      checkoutRoot: cwd,
      checkoutKey: `dir:${cwd}`,
      repoKey: `dir:${cwd}`,
      cwdRel: '.',
      gitState: 'non_git',
    }),
  });

  try {
    const salonUp = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-src-salon',
        template: 'salon',
        brief: 'UPSTREAM_SALON',
        projectPath: repoDir,
        startMode: 'sequential',
        salonEnd: 'unanimous',
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(salonUp.caseId)?.state === 'waiting');

    const consultUp = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-src-consult',
        template: 'consult',
        brief: 'UPSTREAM_CONSULT',
        projectPath: repoDir,
        independentReview: true,
        members: [
          { id: 'c1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'c2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    // 齐卷盲审 consult 自动广播 gather 并停靠 waiting
    await waitUntil(() => store.queryCaseStatus(consultUp.caseId)?.state === 'waiting');

    const singleUp = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-src-single',
        brief: 'UPSTREAM_SINGLE',
        projectPath: repoDir,
        adapter: 'agy-acp',
        purpose: 'research',
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(singleUp.caseId)?.state === 'closed');

    const downStartInput = {
      action: 'start',
      requestId: 'req-down-rl-1',
      template: 'review_loop',
      brief: 'DOWNSTREAM_RL',
      projectPath: repoDir,
      maxReworks: 1,
      sources: [
        { caseId: salonUp.caseId, label: '上游圆桌收敛' },
        { caseId: consultUp.caseId, label: '上游盲审齐卷' },
        { caseId: singleUp.caseId, label: '上游单席结论' },
      ],
      members: [
        { id: 'author', role: 'author', workerId: 'worker', adapter: 'agy-acp' },
        { id: 'rev1', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
      ],
    };
    const down = (await service.handleCall({ op: 'case', input: downStartInput })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(down.caseId)?.state === 'waiting' && reviewCount === 2);

    const downDetail = store.queryCaseDetailAllPosts(down.caseId, { viewer: 'internal_gather' })!;
    const frozenSources = downDetail.config['resolvedSources'] as Array<{
      sourceCaseId: string;
      sourceSegment: number;
      sourceRevision: number;
      artifacts: Array<{ sourceKey: string }>;
    }>;
    assert.equal(frozenSources.length, 3);
    assert.equal(frozenSources[0]!.artifacts.length, 2);
    assert.equal(frozenSources[1]!.artifacts.length, 2);
    assert.equal(frozenSources[2]!.artifacts.length, 1);

    const authorRuns = downDetail.runs.filter((r) => r.memberId === 'author');
    const revRuns = downDetail.runs.filter((r) => r.memberId === 'rev1');
    assert.equal(authorRuns.length, 2);
    assert.equal(revRuns.length, 2);

    const implPrompt = promptsByRun.get(authorRuns[0]!.runId)!.prompt;
    assert.ok(implPrompt.includes('SALON_CONVERGED_p1_TOKEN'));
    assert.ok(implPrompt.includes('SALON_CONVERGED_p2_TOKEN'));
    assert.ok(implPrompt.includes('CONSULT_GATHER_c1_TOKEN'));
    assert.ok(implPrompt.includes('CONSULT_GATHER_c2_TOKEN'));
    assert.ok(implPrompt.includes('SINGLE_DELIVERY_TOKEN'));

    for (const rr of revRuns) {
      const rp = promptsByRun.get(rr.runId)!.prompt;
      assert.equal(rp.includes('SALON_CONVERGED_p1_TOKEN'), false, '代码盲审席严禁注入上游 sources[]');
      assert.equal(rp.includes('CONSULT_GATHER_c1_TOKEN'), false, '代码盲审席严禁注入上游 sources[]');
      assert.equal(rp.includes('SINGLE_DELIVERY_TOKEN'), false, '代码盲审席严禁注入上游 sources[]');
    }

    const implDetail = store.queryRunDetail(authorRuns[0]!.runId, 'internal_gather')!;
    const deliveredKeys = implDetail.binding['deliveredSourceKeys'] as string[] | undefined;
    assert.equal(deliveredKeys?.length, 5, '首轮 markStartedTx 后必须精确记账 5 份去重 sourceKey');

    const reworkPrompt = promptsByRun.get(authorRuns[1]!.runId)!.prompt;
    assert.equal(reworkPrompt.includes('SALON_CONVERGED_p1_TOKEN'), false, '连续链 rework 跨轮零重复注入已交付 sources[]');
    assert.equal(reworkPrompt.includes('SINGLE_DELIVERY_TOKEN'), false, '连续链 rework 跨轮零重复注入已交付 sources[]');

    const salonRev = store.queryCaseStatus(salonUp.caseId)!.revision;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-salon-mutate',
        caseId: salonUp.caseId,
        expectedRevision: salonRev,
        next: 'continue',
        message: '上游新增发言',
      },
    });
    await waitUntil(() => store.queryCaseStatus(salonUp.caseId)?.state === 'waiting');
    assert.ok(store.queryCaseStatus(salonUp.caseId)!.segment >= 2);

    const replayed = (await service.handleCall({ op: 'case', input: downStartInput })) as {
      replayed?: boolean;
      caseId: string;
    };
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.caseId, down.caseId);
    const frozenAfterReplay = store.queryCaseDetailAllPosts(down.caseId, { viewer: 'internal_gather' })!
      .config['resolvedSources'] as typeof frozenSources;
    assert.deepEqual(frozenAfterReplay, frozenSources, '同号重放必须直接复用首次冻结结果，绝不重展已变化的上游 Case');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
