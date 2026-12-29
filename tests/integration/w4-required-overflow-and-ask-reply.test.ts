// tests/integration/w4-required-overflow-and-ask-reply.test.ts — Wave 4 集成测：运行期必需工件超限精确故障归属/退款/hold恢复/轮内子 Run 保护、ask_peer 4000 字与 ask_reply 中性背景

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
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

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
    resolveEffectiveCapabilities: (id) => ({
      ok: true,
      capabilities: {
        ...baseCaps,
        adapter: id as 'agy-acp' | 'codex-gpt' | 'hermes-acp',
        role: id === 'codex-gpt' ? ('gpt' as const) : id === 'hermes-acp' ? ('hermes' as const) : ('acp' as const),
        inlinePeer: id !== 'codex-gpt',
        resumeSession: id !== 'hermes-acp',
      },
      unsatisfied: [],
      warnings: [],
    }),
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

test('W4-I3：运行期必需工件超限保留 required_artifact_too_large（非 context_prepare_failed）、退款/恢复 hold、轮内子 Run 不强切案、ask_peer 4000 字与 ask_reply 中性背景', async () => {
  const dir = makeTempDir('ovsr-w4-runtime-');
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const startedMembers: string[] = [];
  const promptsByRun = new Map<string, string>();
  let hugePostIdForInline = 0;

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const promptText = ctx.rawPrompt ?? ctx.brief ?? '';
    startedMembers.push(`${rd.caseId}:${rd.memberId}`);
    promptsByRun.set(ctx.runId, promptText);

    if (promptText.includes('SCENARIO_SALON_OVERSIZE')) {
      return makeSimpleHandle(ctx, {
        status: 'completed',
        reportText: `SALON_HUGE_${'A'.repeat(66_000)}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
        summary: 'huge-p1',
      });
    }

    if (promptText.includes('SCENARIO_ASK_RETURN_OVERSIZE')) {
      if (rd.memberId === 'p1') {
        const longQuestion = `长问询核查边界_${'问'.repeat(3750)}`;
        const actJson = JSON.stringify({ action: 'ask_peer', to: ['adv'], question: longQuestion });
        return makeSimpleHandle(ctx, {
          status: 'completed',
          reportText: `需要同伴答疑\n\n\`\`\`ovsr-action\n${actJson}\n\`\`\``,
          summary: 'ask-3800',
        });
      }
      return makeSimpleHandle(ctx, {
        status: 'completed',
        reportText: `HUGE_ASK_REPLY_${'B'.repeat(66_000)}`,
        summary: 'huge-ask-reply',
      });
    }

    if (promptText.includes('SCENARIO_INLINE_SEED_HUGE') && rd.memberId === 'seed_huge') {
      return makeSimpleHandle(ctx, {
        status: 'completed',
        reportText: `INLINE_HUGE_SEED_${'C'.repeat(66_000)}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
        summary: 'huge-seed',
      });
    }

    if (promptText.includes('SCENARIO_INLINE_TRIGGER_ASK') && rd.memberId === 'p1') {
      const parentRunId = ctx.runId;
      const runBinding = makeBindingWithDelivered({}, ctx);
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        wait: async () => {
          await ctx.hooks?.onStarted?.({ activityText: 'started', binding: runBinding });
          const token = engine.getPeerTokenForTest(parentRunId)!;
          let caughtErr: unknown;
          try {
            await engine.handleInlinePeerAsk(
              {
                parentRunId,
                token,
                to: 'adv',
                question: '请检查超大帖子引用',
                refs: [`#${hugePostIdForInline}`],
              },
              { isDraining: () => false },
            );
          } catch (e) {
            caughtErr = e;
          }
          assert.ok(caughtErr instanceof ContractError, `轮内子 Run 超限必须返回 ContractError, got=${String(caughtErr)}`);
          assert.equal(caughtErr.code, ERROR_CODES.TOO_LARGE, `caughtErr=${caughtErr.code}/${caughtErr.reason}: ${caughtErr.message} token=${String(token)}`);
          assert.equal(caughtErr.reason, 'required_artifact_too_large');
          assert.equal(store.queryCaseStatus(rd.caseId)?.state, 'running', '轮内子 Run 超限严禁独立强切案');
          return {
            status: 'completed',
            reportText: '父席妥善处理子 Run 超限并完成\n\n```ovsr-action\n{"action":"complete"}\n```',
            summary: 'parent-survived',
            bindingPatch: runBinding,
          };
        },
        stop: async () => null,
      };
    }

    return makeSimpleHandle(ctx, {
      status: 'completed',
      reportText: 'NORMAL_OK\n\n```ovsr-action\n{"action":"complete"}\n```',
      summary: 'ok',
    });
  });

  const engine = new CaseEngine({
    instanceId: 'sc-w4-rt',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir,
  });
  engine.setPeerServerEndpoint({ port: 12345, mcpEntryPath: 'fake', profile: 'next' });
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
    const scA = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rt-salon',
        template: 'salon',
        brief: 'SCENARIO_SALON_OVERSIZE',
        projectPath: repoDir,
        startMode: 'sequential',
        maxRuns: 4,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(scA.caseId)?.state === 'waiting');
    const detailA = store.queryCaseDetailAllPosts(scA.caseId, { viewer: 'internal_gather' })!;
    const p2Run = detailA.runs.find((r) => r.memberId === 'p2')!;
    assert.equal(p2Run.status, 'blocked');
    assert.equal(p2Run.reason, 'required_artifact_too_large', '必须保留精确原因而非折成 context_prepare_failed');
    assert.equal(detailA.remainingRuns, 3, 'p1 耗 1、p2 发前阻断必须退款，总剩余应为 4-1=3');
    assert.equal(startedMembers.includes(`${scA.caseId}:p2`), false, '超限必需工件绝不能发往驱动');
    const p2Detail = store.queryRunDetail(p2Run.runId, 'internal_gather')!;
    const p2Msg = String(p2Detail.result?.['summary'] ?? p2Detail.result?.['message'] ?? '');
    assert.ok(p2Msg.includes('post:#') && p2Msg.includes('65536'), '必须向协调者披露超限工件 ID 与字节上限');
    assert.equal(p2Detail.binding['deliveredReplyPostIds'], undefined, '发前失败严禁写已交付记账');

    const scB = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rt-ask-hold',
        template: 'salon',
        brief: 'SCENARIO_ASK_RETURN_OVERSIZE 中性核心议题',
        projectPath: repoDir,
        startMode: 'sequential',
        peerMode: 'end_turn',
        maxRuns: 6,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(scB.caseId)?.state === 'waiting');
    const detailB = store.queryCaseDetailAllPosts(scB.caseId, { viewer: 'internal_gather' })!;
    const advRun = detailB.runs.find((r) => r.memberId === 'adv')!;
    const advPrompt = promptsByRun.get(advRun.runId)!;
    assert.ok(advPrompt.includes('[委托简报]'), 'ask_reply 必须默认注入有界中性 brief');
    assert.ok(advPrompt.includes('SCENARIO_ASK_RETURN_OVERSIZE 中性核心议题'));
    assert.ok(advPrompt.includes('长问询核查边界_'), '3800 字 ask_peer 提问必须完整送达 ask_reply');

    const returnRun = detailB.runs.filter((r) => r.memberId === 'p1')[1]!;
    assert.equal(returnRun.status, 'blocked');
    assert.equal(returnRun.reason, 'required_artifact_too_large');
    assert.equal(Object.keys(detailB.returnHolds).length, 1, 'ask_return 发前超限必须恢复原 returnHold');

    const scC = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rt-inline',
        template: 'consult',
        brief: 'SCENARIO_INLINE_SEED_HUGE',
        projectPath: repoDir,
        independentReview: false,
        peerMode: 'inline',
        maxRuns: 8,
        members: [
          { id: 'seed_huge', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(scC.caseId)?.state === 'waiting');
    const detailC1 = store.queryCaseDetailAllPosts(scC.caseId, { viewer: 'internal_gather' })!;
    const hugeSeedReply = detailC1.posts.find((p) => p.kind === 'reply' && p.fromMember === 'seed_huge')!;
    hugePostIdForInline = hugeSeedReply.id;

    const revC1 = store.queryCaseStatus(scC.caseId)!.revision;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-rt-inline-trigger',
        caseId: scC.caseId,
        expectedRevision: revC1,
        next: 'continue',
        targetMembers: ['p1'],
        message: 'SCENARIO_INLINE_TRIGGER_ASK',
      },
    });
    await waitUntil(
      () => store.queryCaseStatus(scC.caseId)?.state === 'waiting' && store.queryCaseStatus(scC.caseId)!.segment >= 2,
    );
    const detailC2 = store.queryCaseDetailAllPosts(scC.caseId, { viewer: 'internal_gather' })!;
    const inlineChildRun = detailC2.runs.find((r) => r.memberId === 'adv' && r.status === 'blocked');
    const p1Seg2 = detailC2.runs.find((r) => r.segment === 2 && r.memberId === 'p1');
    const p1Seg2Detail = p1Seg2 ? store.queryRunDetail(p1Seg2.runId, 'internal_gather') : null;
    assert.ok(
      inlineChildRun,
      `轮内超限子 Run 必须独立落 blocked 终态，实际 runs=${JSON.stringify(detailC2.runs.map((r) => ({ seg: r.segment, m: r.memberId, s: r.status, r: r.reason })))} p1Result=${JSON.stringify(p1Seg2Detail?.result)}`,
    );
    assert.equal(inlineChildRun.reason, 'required_artifact_too_large');
    const p1Completed = detailC2.runs.filter((r) => r.memberId === 'p1').at(-1)!;
    assert.equal(p1Completed.status, 'completed', '轮内子 Run 超限后父 Run 必须完整跑完且不被强切');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
